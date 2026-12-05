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
import { extractAuditSpecs } from "@/lib/extract";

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

const BACKFILL_BATCH = 200;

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
  opts: { extract?: boolean; attachments?: boolean } = {}
): Promise<BatchResult> {
  const result: BatchResult = { inserted: 0, skipped: 0, errors: [] };
  const extract = opts.extract !== false;
  const withAttachments = opts.attachments !== false;
  // Bulk-insert buffers — one INSERT per ~100 messages instead of per message
  const rows: Record<string, unknown>[] = [];
  const threadLatest = new Map<string, string>();
  const leadLatest = new Map<string, string>();

  // Phase A — normalize counterparts, drop empties
  interface Pending {
    msg: SyncedEmail;
    counterpart: string;
    direction: "inbound" | "outbound";
  }
  const pending: Pending[] = [];
  const counterpartSet = new Set<string>();
  for (const msg of messages) {
    const counterpart =
      msg.fromAddress.toLowerCase() === ourAddress ? msg.toAddress : msg.fromAddress;
    const direction =
      msg.fromAddress.toLowerCase() === ourAddress ? "outbound" : "inbound";
    if (!counterpart) {
      result.skipped++;
      continue;
    }
    counterpartSet.add(counterpart);
    pending.push({ msg, counterpart, direction });
  }

  // Phase B — bulk-fetch existing leads for all counterparts (~1 query/200)
  const leadByEmail = new Map<
    string,
    { id: string; specs: Record<string, unknown> | null }
  >();
  const emails = [...counterpartSet];
  for (let i = 0; i < emails.length; i += 200) {
    const { data } = await supabaseAdmin
      .from("leads")
      .select("id, contact_email, specs")
      .in("contact_email", emails.slice(i, i + 200));
    for (const l of data ?? []) {
      leadByEmail.set(l.contact_email as string, {
        id: l.id as string,
        specs: (l.specs as Record<string, unknown>) ?? {},
      });
    }
  }

  // Phase C — bulk-create missing leads
  const firstMsgByEmail = new Map<string, Pending>();
  for (const p of pending) if (!firstMsgByEmail.has(p.counterpart)) firstMsgByEmail.set(p.counterpart, p);
  const missingLeads = emails
    .filter((e) => !leadByEmail.has(e))
    .map((email) => {
      const p = firstMsgByEmail.get(email)!;
      const isOut = p.direction === "outbound";
      return {
        company_name: (isOut ? p.msg.toAddress : p.msg.fromName) || email,
        contact_name: p.msg.fromName || email,
        contact_email: email,
        specs: {},
      };
    });
  for (let i = 0; i < missingLeads.length; i += 100) {
    const { data, error } = await supabaseAdmin
      .from("leads")
      .insert(missingLeads.slice(i, i + 100))
      .select("id, contact_email, specs");
    if (error) {
      result.errors.push(`lead insert: ${error.message}`);
      continue;
    }
    for (const l of data ?? []) {
      leadByEmail.set(l.contact_email as string, {
        id: l.id as string,
        specs: (l.specs as Record<string, unknown>) ?? {},
      });
    }
  }

  // Phase D — bulk-fetch latest thread per lead, create missing threads
  const leadIds = [...new Set([...leadByEmail.values()].map((l) => l.id))];
  const threadByLead = new Map<string, string>();
  for (let i = 0; i < leadIds.length; i += 200) {
    const { data } = await supabaseAdmin
      .from("email_threads")
      .select("id, lead_id, last_message_at")
      .in("lead_id", leadIds.slice(i, i + 200))
      .order("last_message_at", { ascending: false });
    for (const t of data ?? []) {
      if (!threadByLead.has(t.lead_id)) threadByLead.set(t.lead_id, t.id);
    }
  }
  const firstSubjectByLead = new Map<string, string>();
  for (const p of pending) {
    const lead = leadByEmail.get(p.counterpart);
    if (lead && !firstSubjectByLead.has(lead.id)) firstSubjectByLead.set(lead.id, p.msg.subject);
  }
  const missingThreads = leadIds
    .filter((id) => !threadByLead.has(id))
    .map((lead_id) => ({ lead_id, subject: firstSubjectByLead.get(lead_id) ?? "(no subject)" }));
  for (let i = 0; i < missingThreads.length; i += 100) {
    const { data, error } = await supabaseAdmin
      .from("email_threads")
      .insert(missingThreads.slice(i, i + 100))
      .select("id, lead_id");
    if (error) {
      result.errors.push(`thread insert: ${error.message}`);
      continue;
    }
    for (const t of data ?? []) threadByLead.set(t.lead_id, t.id);
  }

  // Phase E — build message rows (attachments + AI extraction per message)
  for (const { msg, counterpart, direction } of pending) {
    const lead = leadByEmail.get(counterpart);
    const threadId = lead ? threadByLead.get(lead.id) : undefined;
    if (!lead || !threadId) {
      result.errors.push(`${counterpart}: could not resolve lead/thread`);
      continue;
    }

    try {
      const providerMessageId = msg.messageId ?? fallbackMessageId(msg);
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

      // AI extraction on inbound mail — fills lead.specs (shown in the
      // DealActionPanel "Extracted specs" card). Skipped during bulk
      // backfill for speed; latest values win.
      if (extract && direction === "inbound" && msg.text?.trim()) {
        const specs = await extractAuditSpecs(msg.text);
        if (specs && Object.keys(specs).length > 0) {
          const merged = { ...((lead.specs as Record<string, unknown>) ?? {}), ...specs };
          await supabaseAdmin
            .from("leads")
            .update({ specs: merged })
            .eq("id", lead.id);
          lead.specs = merged;
        }
      }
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
        extract: false,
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

  // --- Incremental sync: latest N messages per folder ---------------------
  const requested = Array.isArray(body.folders) ? body.folders : undefined;
  const folders = await resolveFolders(requested);
  const full = body.full === true;
  const limit = full ? undefined : (body.limit ?? 50);

  const totals = { fetched: 0, inserted: 0, skipped: 0 };
  const errors: string[] = [];

  for (const folder of folders) {
    let messages: SyncedEmail[];
    try {
      messages = await fetchMailboxMessages(folder, limit);
    } catch (err) {
      errors.push(`${folder}: ${(err as Error).message}`);
      continue;
    }
    totals.fetched += messages.length;

    const batch = await processMessages(messages, ourAddress);
    totals.inserted += batch.inserted;
    totals.skipped += batch.skipped;
    errors.push(...batch.errors);
  }

  return NextResponse.json({ ok: true, ...totals, errors });
}
