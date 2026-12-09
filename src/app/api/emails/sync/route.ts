import { NextResponse } from "next/server";
import { createHash } from "crypto";
import { supabaseAdmin } from "@/lib/supabase";
import {
  fetchMailboxMessages,
  getMailboxMessageCount,
  listMailboxFolders,
  type SyncedEmail,
} from "@/lib/mailbox";
import { uploadAttachment, type AttachmentMeta } from "@/lib/storage";

// Folders that are never worth syncing as conversations
const SKIP_FOLDER = /draft|trash|junk|spam|bin|deleted/i;

// Resolves which folders to sync: explicit list, or INBOX + sent/archive-like
// folders auto-discovered on the server (names vary: "Sent", "INBOX.Sent"…).
async function resolveFolders(requested?: string[]): Promise<string[]> {
  if (requested?.length) return requested;
  const all = await listMailboxFolders();
  const inbox = all.find((f) => f.toUpperCase() === "INBOX") ?? "INBOX";
  const extras = all.filter(
    (f) =>
      f !== inbox &&
      !SKIP_FOLDER.test(f) &&
      /sent|archive/i.test(f)
  );
  return [inbox, ...extras];
}

// Vercel serverless cap — IMAP fetch + parse runs ~0.5-1s/message, so batches
// must stay small enough to finish inside the function limit.
export const maxDuration = 60;
export const dynamic = "force-dynamic";

const BACKFILL_BATCH = 20;

// Domains that count as "us" — mail to/from these addresses never becomes a
// lead; the counterpart is the first non-own address instead. Defaults to the
// IMAP account's domain so kgs@/ravi@@kgsafrica.com are both treated as self.
function ownDomains(ourAddress: string): string[] {
  const raw =
    process.env.OWN_EMAIL_DOMAINS ?? ourAddress.split("@")[1] ?? "";
  return raw
    .split(",")
    .map((d) => d.trim().toLowerCase().replace(/^@/, ""))
    .filter(Boolean);
}

const isOwnAddress = (addr: string, domains: string[]) => {
  const a = addr.toLowerCase();
  return domains.some((d) => a === d || a.endsWith(`@${d}`));
};

// Thread key: normalized subject — strips Re:/Fwd: prefixes, case, whitespace.
// Each unique (lead, subject) pair gets its own conversation.
function subjectKey(subject: string | null | undefined): string {
  let s = (subject ?? "").toLowerCase();
  let prev = "";
  while (prev !== s) {
    prev = s;
    s = s.replace(/^\s*(re|fw|fwd)\s*:\s*/i, "");
  }
  return s.replace(/\s+/g, " ").trim();
}

// Best-effort client name from notification-style subjects, e.g.
// "New enquiry: Mit Desai — ISO 9001" or "FW: Offer … (Sams Tissue Products)".
function guessClientName(subject: string | null | undefined): {
  company?: string;
  contact?: string;
} {
  const s = subject ?? "";
  const out: { company?: string; contact?: string } = {};
  const enquiry = s.match(/enquir\w*\s*[:\-–]\s*([^—–\-(|]+)/i);
  if (enquiry?.[1]) {
    const name = enquiry[1].trim().replace(/\s+/g, " ");
    if (name) out.contact = name;
  }
  const paren = s.match(/\(([^()]{2,80})\)\s*$/);
  if (paren?.[1] && !/^(re|fw|fwd)/i.test(paren[1])) out.company = paren[1].trim();
  return out;
}

// Deterministic dedupe key for messages lacking a Message-ID header
function fallbackMessageId(msg: SyncedEmail): string {
  const raw = [
    msg.fromAddress,
    msg.toAddress,
    msg.subject,
    msg.date.toISOString(),
    (msg.text ?? "").slice(0, 500),
  ].join("|");
  return `hash:${createHash("sha256").update(raw).digest("hex")}`;
}

interface BatchResult {
  inserted: number;
  skipped: number;
  errors: string[];
}

// Inserts one batch of messages into leads/threads/messages. Shared by the
// incremental sync and the paginated backfill.
async function processMessages(
  messages: SyncedEmail[],
  ourAddress: string,
  opts: { attachments?: boolean } = {}
): Promise<BatchResult> {
  const result: BatchResult = { inserted: 0, skipped: 0, errors: [] };
  const withAttachments = opts.attachments !== false;
  const domains = ownDomains(ourAddress);
  // Bulk-insert buffers — one INSERT per ~100 messages instead of per message
  const rows: Record<string, unknown>[] = [];
  const threadLatest = new Map<string, string>();
  const leadLatest = new Map<string, string>();

  // Tombstones — messages deleted in the CRM must never be re-imported.
  // provider_message_id holds either the real Message-ID or the fallback hash.
  const { data: tombRows } = await supabaseAdmin
    .from("deleted_messages")
    .select("provider_message_id");
  const deletedIds = new Set(
    (tombRows ?? []).map((r) => r.provider_message_id as string)
  );

  // Phase A — normalize counterparts, drop empties.
  // Any own-domain address counts as "us": outbound when the sender is ours,
  // otherwise inbound from the external sender. Internal mail (both sides
  // own-domain) is skipped — it isn't a client conversation.
  interface Pending {
    msg: SyncedEmail;
    counterpart: string;
    direction: "inbound" | "outbound";
    pid: string;
  }
  const pending: Pending[] = [];
  const counterpartSet = new Set<string>();
  for (const msg of messages) {
    const fromOwn = isOwnAddress(msg.fromAddress, domains);
    const toOwn = isOwnAddress(msg.toAddress, domains);
    const direction = fromOwn ? "outbound" : "inbound";
    const counterpart = fromOwn
      ? toOwn
        ? ""
        : msg.toAddress
      : msg.fromAddress;
    if (!counterpart || isOwnAddress(counterpart, domains)) {
      result.skipped++;
      continue;
    }
    const pid = msg.messageId ?? fallbackMessageId(msg);
    if (deletedIds.has(pid)) {
      result.skipped++;
      continue;
    }
    pending.push({ msg, counterpart, direction, pid });
  }

  // Skip messages already in the DB before doing lead/thread work — avoids
  // the slow chunk-insert → per-row 23505 fallback for duplicate backfills.
  const pendingPids = pending.map((p) => p.pid);
  const existingPids = new Set<string>();
  for (let i = 0; i < pendingPids.length; i += 200) {
    const { data } = await supabaseAdmin
      .from("email_messages")
      .select("provider_message_id")
      .in("provider_message_id", pendingPids.slice(i, i + 200));
    for (const r of data ?? [])
      existingPids.add(r.provider_message_id as string);
  }
  const fresh = pending.filter((p) => {
    if (existingPids.has(p.pid)) {
      result.skipped++;
      return false;
    }
    return true;
  });
  if (!fresh.length) return result;
  for (const p of fresh) counterpartSet.add(p.counterpart);

  // Phase B — bulk-fetch existing leads for all counterparts (~1 query/200)
  const leadByEmail = new Map<
    string,
    {
      id: string;
      specs: Record<string, unknown> | null;
      company_name: string | null;
      contact_name: string | null;
      contact_email: string | null;
    }
  >();
  const emails = [...counterpartSet];
  for (let i = 0; i < emails.length; i += 200) {
    const { data } = await supabaseAdmin
      .from("leads")
      .select("id, contact_email, specs, company_name, contact_name")
      .in("contact_email", emails.slice(i, i + 200));
    for (const l of data ?? []) {
      leadByEmail.set(l.contact_email as string, {
        id: l.id as string,
        specs: (l.specs as Record<string, unknown>) ?? {},
        company_name: (l.company_name as string | null) ?? null,
        contact_name: (l.contact_name as string | null) ?? null,
        contact_email: (l.contact_email as string | null) ?? null,
      });
    }
  }

  // Phase C — bulk-create missing leads
  const firstMsgByEmail = new Map<string, Pending>();
  for (const p of fresh) if (!firstMsgByEmail.has(p.counterpart)) firstMsgByEmail.set(p.counterpart, p);
  const missingLeads = emails
    .filter((e) => !leadByEmail.has(e))
    .map((email) => {
      const p = firstMsgByEmail.get(email)!;
      const isOut = p.direction === "outbound";
      const guessed = guessClientName(p.msg.subject);
      return {
        company_name:
          guessed.company ??
          (isOut ? p.msg.toAddress : p.msg.fromName) ??
          email,
        contact_name: guessed.contact ?? p.msg.fromName ?? email,
        contact_email: email,
        specs: {},
      };
    });
  for (let i = 0; i < missingLeads.length; i += 100) {
    const { data, error } = await supabaseAdmin
      .from("leads")
      .insert(missingLeads.slice(i, i + 100))
      .select("id, contact_email, specs, company_name, contact_name");
    if (error) {
      result.errors.push(`lead insert: ${error.message}`);
      continue;
    }
    for (const l of data ?? []) {
      leadByEmail.set(l.contact_email as string, {
        id: l.id as string,
        specs: (l.specs as Record<string, unknown>) ?? {},
        company_name: (l.company_name as string | null) ?? null,
        contact_name: (l.contact_name as string | null) ?? null,
        contact_email: (l.contact_email as string | null) ?? null,
      });
    }
  }

  // Phase D — bulk-fetch existing threads for all leads, keyed by
  // (lead_id, normalized subject). Each unique client+subject gets its own
  // conversation; missing ones are created in bulk.
  const leadIds = [...new Set([...leadByEmail.values()].map((l) => l.id))];
  const threadByKey = new Map<string, string>();
  const threadKey = (leadId: string, subject: string) =>
    `${leadId}|${subjectKey(subject)}`;
  for (let i = 0; i < leadIds.length; i += 200) {
    const { data } = await supabaseAdmin
      .from("email_threads")
      .select("id, lead_id, subject")
      .in("lead_id", leadIds.slice(i, i + 200));
    for (const t of data ?? []) {
      threadByKey.set(
        threadKey(t.lead_id as string, t.subject as string),
        t.id as string
      );
    }
  }
  const missingThreads = new Map<string, { lead_id: string; subject: string }>();
  for (const p of fresh) {
    const lead = leadByEmail.get(p.counterpart);
    if (!lead) continue;
    const key = threadKey(lead.id, p.msg.subject);
    if (!threadByKey.has(key) && !missingThreads.has(key)) {
      missingThreads.set(key, {
        lead_id: lead.id,
        subject: p.msg.subject || "(no subject)",
      });
    }
  }
  const newThreads = [...missingThreads.entries()].map(([key, t]) => ({
    ...t,
    _key: key,
  }));
  for (let i = 0; i < newThreads.length; i += 100) {
    const slice = newThreads.slice(i, i + 100);
    const { data, error } = await supabaseAdmin
      .from("email_threads")
      .insert(slice.map(({ _key, ...t }) => t))
      .select("id, lead_id, subject");
    if (error) {
      result.errors.push(`thread insert: ${error.message}`);
      continue;
    }
    for (const t of data ?? []) {
      threadByKey.set(
        threadKey(t.lead_id as string, t.subject as string),
        t.id as string
      );
    }
  }

  // Phase E — build message rows (attachments + AI extraction per message)
  for (const { msg, counterpart, direction, pid } of fresh) {
    const lead = leadByEmail.get(counterpart);
    const threadId = lead
      ? threadByKey.get(threadKey(lead.id, msg.subject))
      : undefined;
    if (!lead || !threadId) {
      result.errors.push(`${counterpart}: could not resolve lead/thread`);
      continue;
    }

    try {
      const providerMessageId = pid;
      const sentAt = msg.date.toISOString();

      // Upload attachments up-front; metadata is stored on the message row.
      // Skipped during bulk backfill — old attachments would blow through
      // Supabase Storage quota; new mail still gets them via incremental sync.
      let metas: AttachmentMeta[] = [];
      if (withAttachments && msg.attachments.length) {
        for (const att of msg.attachments) {
          const meta = await uploadAttachment(
            threadId,
            att.filename,
            att.content,
            att.contentType
          );
          if (meta) metas.push(meta);
        }
      }

      rows.push({
        thread_id: threadId,
        direction,
        sender_email: msg.fromAddress,
        recipient_email: msg.toAddress,
        subject: msg.subject,
        body_text: (msg.text ?? "").slice(0, 500_000),
        body_html: msg.html ? msg.html.slice(0, 1_000_000) : null,
        provider_message_id: providerMessageId,
        sent_at: sentAt,
        attachments: metas,
      });

      // Defer timestamp updates — applied once per entity after the inserts
      if (!threadLatest.has(threadId) || sentAt > threadLatest.get(threadId)!)
        threadLatest.set(threadId, sentAt);
      if (!leadLatest.has(lead.id) || sentAt > leadLatest.get(lead.id)!)
        leadLatest.set(lead.id, sentAt);
    } catch (err) {
      result.errors.push(`${counterpart}: ${(err as Error).message}`);
    }
  }

  // Bulk insert message rows in byte-sized chunks — email bodies can be
  // ~1MB each, so count-based chunks blow past the API payload limit.
  // On chunk failure fall back to per-row inserts (isolates 23505 dupes).
  const MAX_CHUNK_BYTES = 8 * 1024 * 1024;
  let chunk: Record<string, unknown>[] = [];
  let chunkBytes = 0;

  const flushChunk = async () => {
    if (!chunk.length) return;
    const batch = chunk;
    chunk = [];
    chunkBytes = 0;
    const { error } = await supabaseAdmin.from("email_messages").insert(batch);
    if (!error) {
      result.inserted += batch.length;
      return;
    }
    for (const row of batch) {
      const { error: rowErr } = await supabaseAdmin.from("email_messages").insert(row);
      if (rowErr) {
        if (rowErr.code === "23505") result.skipped++;
        else result.errors.push(String(row.provider_message_id) + ": " + rowErr.message.slice(0, 120));
      } else {
        result.inserted++;
      }
    }
  };

  for (const row of rows) {
    const size = JSON.stringify(row).length;
    if (chunk.length && chunkBytes + size > MAX_CHUNK_BYTES) await flushChunk();
    chunk.push(row);
    chunkBytes += size;
  }
  await flushChunk();

  // Apply deferred last_message_at / last_contacted_at updates
  await Promise.all(
    [...threadLatest].map(([id, d]) =>
      supabaseAdmin.from("email_threads").update({ last_message_at: d }).eq("id", id)
    )
  );
  await Promise.all(
    [...leadLatest].map(([id, d]) =>
      supabaseAdmin.from("leads").update({ last_contacted_at: d }).eq("id", id)
    )
  );

  return result;
}

// GET /api/emails/sync — lists the folders that will be synced
export async function GET() {
  try {
    const folders = await resolveFolders();
    return NextResponse.json({ ok: true, folders });
  } catch (err) {
    return NextResponse.json(
      { error: (err as Error).message },
      { status: 500 }
    );
  }
}

export async function POST(req: Request) {
  const body = await req.json().catch(() => ({}));
  const ourAddress = (process.env.IMAP_USER ?? "").toLowerCase();

  if (!process.env.IMAP_USER || !process.env.IMAP_PASSWORD) {
    return NextResponse.json(
      { error: "IMAP_USER and IMAP_PASSWORD must be set in .env.local" },
      { status: 500 }
    );
  }

  // --- Backfill mode: one bounded batch per call, oldest → newest ---------
  // Body: { backfill: true, folder: "INBOX"|"Sent", after: <seq number> }
  // Returns { done, folder, after, total, ...counts } so the client can loop.
  if (body.backfill === true) {
    const folder = typeof body.folder === "string" ? body.folder : "INBOX";
    const after = Math.max(0, Number(body.after ?? 0) || 0);

    try {
      const total = await getMailboxMessageCount(folder);
      if (after >= total) {
        return NextResponse.json({
          ok: true, done: true, folder, after: total, total,
          fetched: 0, inserted: 0, skipped: 0, errors: [],
        });
      }

      const batchSize = Math.min(
        Math.max(1, Number(body.batch) || BACKFILL_BATCH),
        500
      );
      const to = Math.min(after + batchSize, total);
      const t0 = Date.now();
      const messages = await fetchMailboxMessages(
        folder,
        undefined,
        `${after + 1}:${to}`
      );
      const fetchMs = Date.now() - t0;
      const t1 = Date.now();
      const batch = await processMessages(messages, ourAddress, {
        attachments: false,
      });
      console.log(
        `[backfill] ${folder} ${after + 1}-${to}: fetch=${fetchMs}ms db=${Date.now() - t1}ms`
      );

      return NextResponse.json({
        ok: true,
        done: to >= total,
        folder,
        after: to,
        total,
        fetched: messages.length,
        ...batch,
      });
    } catch (err) {
      return NextResponse.json(
        { error: `${folder}: ${(err as Error).message}` },
        { status: 500 }
      );
    }
  }

  // --- Incremental sync: only mail newer than each folder's last sync -----
  const requested = Array.isArray(body.folders) ? body.folders : undefined;
  const folders = await resolveFolders(requested);
  const full = body.full === true;
  const limit = full ? undefined : (body.limit ?? 50);

  // Per-folder watermarks; first run falls back to the newest stored message
  const { data: states } = await supabaseAdmin
    .from("sync_state")
    .select("folder,last_sync_at");
  const sinceMap = new Map(
    (states ?? []).map((s) => [s.folder as string, new Date(s.last_sync_at as string)])
  );
  let fallbackSince: Date | undefined;
  if (sinceMap.size === 0 || folders.some((f) => !sinceMap.has(f))) {
    const { data: latest } = await supabaseAdmin
      .from("email_messages")
      .select("sent_at")
      .order("sent_at", { ascending: false })
      .limit(1);
    const ts = latest?.[0]?.sent_at as string | undefined;
    fallbackSince = ts ? new Date(ts) : undefined;
  }

  const totals = { fetched: 0, inserted: 0, skipped: 0 };
  const errors: string[] = [];

  for (const folder of folders) {
    const since = full ? undefined : (sinceMap.get(folder) ?? fallbackSince);
    let messages: SyncedEmail[];
    try {
      messages = await fetchMailboxMessages(folder, limit, undefined, since);
    } catch (err) {
      errors.push(`${folder}: ${(err as Error).message}`);
      continue;
    }
    totals.fetched += messages.length;

    const batch = await processMessages(messages, ourAddress);
    totals.inserted += batch.inserted;
    totals.skipped += batch.skipped;
    errors.push(...batch.errors);

    // Advance the folder watermark — next sync starts from this point
    await supabaseAdmin.from("sync_state").upsert(
      { folder, last_sync_at: new Date().toISOString() },
      { onConflict: "folder" }
    );
  }

  return NextResponse.json({ ok: true, ...totals, errors });
}
