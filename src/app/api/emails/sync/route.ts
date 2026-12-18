import { NextResponse } from "next/server";
import { createHash } from "crypto";
import { simpleParser } from "mailparser";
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

// ALL client mail arrives via kgs@ → ravi@, so every own→own message gets
// scanned for an external counterpart — embedded message/rfc822 parts and
// forwarded header blocks (From:/To:/Sent:/Subject:). Internal notes yield
// no external address and are skipped by the caller.
async function extractForwardedClient(
  msg: SyncedEmail,
  domains: string[]
): Promise<{ email: string; name?: string } | null> {
  const cleanEmail = (a: string) =>
    a.replace(/^mailto:/i, "").trim().toLowerCase();
  const pick = (addr: string | undefined | null, name?: string | null) => {
    if (!addr) return null;
    const email = cleanEmail(addr);
    if (!email || isOwnAddress(email, domains)) return null;
    return { email, name: name ?? undefined };
  };

  // Embedded .eml attachment — most reliable source of the original sender
  for (const att of msg.attachments) {
    if (att.contentType !== "message/rfc822" || !att.content?.length) continue;
    try {
      const p = await simpleParser(att.content);
      const from = p.from?.value?.[0];
      const hit = pick(from?.address, from?.name);
      if (hit) return hit;
    } catch {
      /* ignore malformed attachment */
    }
  }

  // Body header block: "From: Name <client@x.com>" followed shortly by
  // Sent:/Date:/To:/Subject: lines (Outlook/Gmail/Apple forward formats)
  const text = msg.text ?? "";
  const fromLines = [...text.matchAll(/^\s*from:\s*(.+)$/gim)].map((m) => ({
    line: m[1],
    index: m.index ?? 0,
  }));
  for (const { line, index } of fromLines) {
    const window = text.slice(index, index + 600);
    if (!/^(sent|date|to|subject|cc):/im.test(window)) continue;
    const addr =
      line.match(/<([^>\s]+@[^>\s]+)>/)?.[1] ??
      line.match(/[\w.+-]+@[\w-]+\.[\w.]+/)?.[0];
    const name = line
      .replace(/<[^>]*>/g, " ")
      .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, " ")
      .replace(/[<>]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    const hit = pick(addr, name || undefined);
    if (hit) return hit;
  }

  // Fallback: outbound-copy forwards (From: kgs@, To: client@) — the client
  // is the recipient, not the sender.
  const toLines = [...text.matchAll(/^\s*to:\s*(.+)$/gim)].map((m) => ({
    line: m[1],
    index: m.index ?? 0,
  }));
  for (const { line, index } of toLines) {
    const window = text.slice(index, index + 600);
    if (!/^(sent|date|from|subject|cc):/im.test(window)) continue;
    const addr =
      line.match(/<([^>\s]+@[^>\s]+)>/)?.[1] ??
      line.match(/[\w.+-]+@[\w-]+\.[\w.]+/)?.[0];
    const hit = pick(addr);
    if (hit) return hit;
  }
  return null;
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
  // Parenthesised company hints — handles one level of nesting, e.g.
  // "(MKT PROJECTS (PTY)LTD)" or "(Okuhle Engineering (Pty) Ltd)". Skips
  // legal-entity/noise suffixes like "(KGS Certification)" — that's us.
  const NOISE =
    /^(re|fw|fwd|pty|ltd|pty\)?\s*ltd|kgs|kgs certification|certification|proposal|quote|audit)s?$/i;
  const parenRe = /\((?:[^()]|\([^()]*\))*\)/g;
  const candidates = [...s.matchAll(parenRe)]
    .map((m) =>
      m[0]
        .slice(1, -1)
        // strip inner entity suffixes: "(PTY)", "(Ltd)", "(Pty) Ltd"
        .replace(/\((?:pty|ltd|pty\)?\s*ltd)\)/gi, "")
        .replace(/\s+/g, " ")
        .trim()
    )
    .filter(Boolean);
  for (let i = candidates.length - 1; i >= 0; i--) {
    const c = candidates[i];
    if (!NOISE.test(c) && !/^(re|fw|fwd)/i.test(c)) {
      out.company = c;
      break;
    }
  }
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
    counterpartName?: string;
    forwarded?: boolean;
    direction: "inbound" | "outbound";
    pid: string;
  }
  const pending: Pending[] = [];
  const batchSeen = new Set<string>();
  for (const msg of messages) {
    const fromOwn = isOwnAddress(msg.fromAddress, domains);
    const toOwn = isOwnAddress(msg.toAddress, domains);
    let direction: "inbound" | "outbound" = fromOwn ? "outbound" : "inbound";
    let counterpart = fromOwn
      ? toOwn
        ? ""
        : msg.toAddress
      : msg.fromAddress;
    // Own → own mail is usually internal — unless it's a forwarded client
    // email, in which case the real counterpart is the original sender.
    let counterpartName: string | undefined;
    let forwarded = false;
    if (!counterpart && fromOwn && toOwn) {
      const client = await extractForwardedClient(msg, domains);
      if (client) {
        counterpart = client.email;
        counterpartName = client.name;
        direction = "inbound";
        forwarded = true;
      }
    }
    if (!counterpart || isOwnAddress(counterpart, domains)) {
      result.skipped++;
      continue;
    }
    const pid = msg.messageId ?? fallbackMessageId(msg);
    if (deletedIds.has(pid) || batchSeen.has(pid)) {
      result.skipped++;
      continue;
    }
    batchSeen.add(pid);
    pending.push({ msg, counterpart, counterpartName, forwarded, direction, pid });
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

  // ---- Client resolution: subject-first -------------------------------
  // A "client" is a unique normalized email subject — the same subject lands
  // in the same lead/thread regardless of sender, and the same sender writing
  // about different subjects becomes separate clients. Mail without a usable
  // subject falls back to the counterpart email address.
  const subjectNorm = (p: Pending) => {
    const norm = subjectKey(p.msg.subject);
    return norm && p.msg.subject !== "(no subject)" ? norm : null;
  };
  const groups = new Map<string, number[]>();
  fresh.forEach((p, i) => {
    const norm = subjectNorm(p);
    const key = norm ? `sub:${norm}` : `email:${p.counterpart}`;
    const arr = groups.get(key) ?? [];
    arr.push(i);
    groups.set(key, arr);
  });

  // All existing threads → global subject→client map + per-lead thread map
  interface ThreadRow {
    id: string;
    lead_id: string;
    subject: string;
  }
  const { data: allThreads } = await supabaseAdmin
    .from("email_threads")
    .select("id, lead_id, subject");
  const subjectClient = new Map<string, { leadId: string; threadId: string }>();
  const threadByLeadSubject = new Map<string, string>();
  for (const t of (allThreads ?? []) as ThreadRow[]) {
    const norm = subjectKey(t.subject);
    threadByLeadSubject.set(`${t.lead_id}|${norm}`, t.id);
    const meaningful = norm && t.subject !== "(no subject)";
    if (meaningful && !subjectClient.has(norm)) {
      subjectClient.set(norm, { leadId: t.lead_id, threadId: t.id });
    }
  }

  // Fetch leads referenced by subject matches + leads for email fallbacks
  interface LeadRow {
    id: string;
    contact_email: string | null;
    specs: Record<string, unknown> | null;
    company_name: string | null;
    contact_name: string | null;
  }
  const leadByEmail = new Map<string, LeadRow>();
  const addLeadRow = (l: LeadRow) => {
    if (l.contact_email) leadByEmail.set(l.contact_email, l);
  };
  const neededLeadIds = [
    ...new Set([...subjectClient.values()].map((v) => v.leadId)),
  ];
  const emailFallbacks = [
    ...new Set(
      fresh.filter((p) => !subjectNorm(p)).map((p) => p.counterpart)
    ),
  ];
  for (let i = 0; i < neededLeadIds.length; i += 200) {
    const { data } = await supabaseAdmin
      .from("leads")
      .select("id, contact_email, specs, company_name, contact_name")
      .in("id", neededLeadIds.slice(i, i + 200));
    for (const l of (data ?? []) as LeadRow[]) addLeadRow(l);
  }
  for (let i = 0; i < emailFallbacks.length; i += 200) {
    const { data } = await supabaseAdmin
      .from("leads")
      .select("id, contact_email, specs, company_name, contact_name")
      .in("contact_email", emailFallbacks.slice(i, i + 200));
    for (const l of (data ?? []) as LeadRow[]) addLeadRow(l);
  }

  // Resolve every group to {leadId, threadId}; queue lead/thread creation
  const resolution: ({ leadId: string; threadId: string } | undefined)[] =
    new Array(fresh.length);
  const leadToCreate: { groupKey: string; p: Pending }[] = [];
  const threadToCreate: { groupKey: string; leadId?: string; subject: string }[] = [];
  const pendingThreadLead = new Map<string, string>();

  for (const [key, idxs] of groups) {
    const first = fresh[idxs[0]];
    const isSubject = key.startsWith("sub:");

    if (isSubject) {
      const norm = key.slice(4);
      const hit = subjectClient.get(norm);
      if (hit) {
        for (const i of idxs) resolution[i] = hit;
        continue;
      }
      // New client — create lead then thread below
      leadToCreate.push({ groupKey: key, p: first });
      threadToCreate.push({
        groupKey: key,
        subject: first.msg.subject || "(no subject)",
      });
      continue;
    }

    // Email fallback (no usable subject)
    const lead = leadByEmail.get(first.counterpart);
    if (lead) {
      const tid = threadByLeadSubject.get(`${lead.id}|(no subject)`);
      if (tid) {
        for (const i of idxs) resolution[i] = { leadId: lead.id, threadId: tid };
      } else {
        threadToCreate.push({ groupKey: key, leadId: lead.id, subject: "(no subject)" });
        for (const i of idxs) resolution[i] = undefined;
      }
      // remember lead for thread creation step
      pendingThreadLead.set(key, lead.id);
    } else {
      leadToCreate.push({ groupKey: key, p: first });
      threadToCreate.push({ groupKey: key, subject: "(no subject)" });
    }
  }

  // Insert new leads (one per new client — low volume per sync)
  const groupLeadId = new Map<string, string>();
  for (const { groupKey, p } of leadToCreate) {
    const isOut = p.direction === "outbound";
    const guessed = guessClientName(p.msg.subject);
    // For forwarded mail the envelope sender is the forwarder (kgs@) —
    // never use its display name; fall back to the client email instead.
    const senderName =
      p.counterpartName ?? (p.forwarded ? undefined : p.msg.fromName);
    const { data, error } = await supabaseAdmin
      .from("leads")
      .insert({
        company_name:
          guessed.company ?? (isOut ? p.msg.toAddress : senderName) ?? p.counterpart,
        contact_name: guessed.contact ?? senderName ?? p.counterpart,
        contact_email: p.counterpart,
        // Any real inbound enquiry is already a qualified lead
        status: "qualified",
        specs: {},
      })
      .select("id")
      .single();
    if (error || !data) {
      result.errors.push(`lead insert (${p.counterpart}): ${error?.message ?? "no id"}`);
      continue;
    }
    groupLeadId.set(groupKey, data.id as string);
  }

  // Insert new threads and resolve remaining groups
  for (const t of threadToCreate) {
    const leadId = t.leadId ?? groupLeadId.get(t.groupKey) ?? pendingThreadLead.get(t.groupKey);
    if (!leadId) continue;
    const { data, error } = await supabaseAdmin
      .from("email_threads")
      .insert({ lead_id: leadId, subject: t.subject })
      .select("id")
      .single();
    if (error || !data) {
      result.errors.push(`thread insert (${t.subject}): ${error?.message ?? "no id"}`);
      continue;
    }
    const tid = data.id as string;
    threadByLeadSubject.set(`${leadId}|${subjectKey(t.subject)}`, tid);
    const norm = subjectKey(t.subject);
    if (norm && t.subject !== "(no subject)" && !subjectClient.has(norm)) {
      subjectClient.set(norm, { leadId, threadId: tid });
    }
    const idxs = groups.get(t.groupKey) ?? [];
    for (const i of idxs) resolution[i] = { leadId, threadId: tid };
  }

  // Phase E — build message rows (attachments per message)
  for (let i = 0; i < fresh.length; i++) {
    const { msg, counterpart, direction, pid } = fresh[i];
    const r = resolution[i];
    if (!r) {
      result.errors.push(`${counterpart}: could not resolve lead/thread`);
      continue;
    }
    const threadId = r.threadId;
    const leadId = r.leadId;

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
      if (!leadLatest.has(leadId) || sentAt > leadLatest.get(leadId)!)
        leadLatest.set(leadId, sentAt);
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
      const sinceMsgs = await fetchMailboxMessages(folder, limit, undefined, since);
      if (full || !since) {
        messages = sinceMsgs;
      } else {
        // Safety net: SINCE uses the server's INTERNALDATE — mail moved into
        // the folder or carrying an old date can predate the watermark and be
        // missed forever. Always union in the newest few messages; pid dedupe
        // filters the overlap.
        const latest = await fetchMailboxMessages(folder, 15);
        const seen = new Set<string>();
        messages = [...sinceMsgs, ...latest].filter((m) => {
          const k = m.messageId ?? fallbackMessageId(m);
          if (seen.has(k)) return false;
          seen.add(k);
          return true;
        });
      }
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
