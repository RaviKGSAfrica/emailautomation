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
  ourAddress: string
): Promise<BatchResult> {
  const result: BatchResult = { inserted: 0, skipped: 0, errors: [] };

  for (const msg of messages) {
    const counterpart =
      msg.fromAddress.toLowerCase() === ourAddress ? msg.toAddress : msg.fromAddress;
    const direction =
      msg.fromAddress.toLowerCase() === ourAddress ? "outbound" : "inbound";

    if (!counterpart) {
      result.skipped++;
      continue;
    }

    try {
      // Find or create the lead by counterpart address
      let lead: { id: string; specs: Record<string, unknown> | null } | null = null;
      const { data: found } = await supabaseAdmin
        .from("leads")
        .select("id, specs")
        .eq("contact_email", counterpart)
        .maybeSingle();
      lead = found;

      if (!lead) {
        const isOutbound = direction === "outbound";
        const { data: created, error: leadErr } = await supabaseAdmin
          .from("leads")
          .insert({
            company_name: (isOutbound ? msg.toAddress : msg.fromName) || counterpart,
            contact_name: msg.fromName || counterpart,
            contact_email: counterpart,
            specs: {},
          })
          .select("id, specs")
          .single();
        if (leadErr) throw leadErr;
        lead = created;
      }

      // Reuse the lead's most recent thread
      const { data: threads } = await supabaseAdmin
        .from("email_threads")
        .select("id")
        .eq("lead_id", lead.id)
        .order("last_message_at", { ascending: false })
        .limit(1);

      let threadId = threads?.[0]?.id;
      if (!threadId) {
        const { data: thread, error: threadErr } = await supabaseAdmin
          .from("email_threads")
          .insert({ lead_id: lead.id, subject: msg.subject })
          .select("id")
          .single();
        if (threadErr) throw threadErr;
        threadId = thread.id;
      }

      const providerMessageId = msg.messageId ?? fallbackMessageId(msg);

      const { data: saved, error: msgErr } = await supabaseAdmin
        .from("email_messages")
        .insert({
          thread_id: threadId,
          direction,
          sender_email: msg.fromAddress,
          recipient_email: msg.toAddress,
          subject: msg.subject,
          body_text: msg.text,
          body_html: msg.html,
          provider_message_id: providerMessageId,
          sent_at: msg.date.toISOString(),
        })
        .select("id")
        .single();

      if (msgErr) {
        // 23505 = unique violation on provider_message_id → already synced
        if (msgErr.code === "23505") result.skipped++;
        else result.errors.push(`${counterpart}: ${msgErr.message}`);
        continue;
      }

      // Upload attachments to storage and record metadata on the message
      if (msg.attachments.length && saved?.id) {
        const metas: AttachmentMeta[] = [];
        for (const att of msg.attachments) {
          const meta = await uploadAttachment(
            threadId,
            att.filename,
            att.content,
            att.contentType
          );
          if (meta) metas.push(meta);
        }
        if (metas.length) {
          await supabaseAdmin
            .from("email_messages")
            .update({ attachments: metas })
            .eq("id", saved.id);
        }
      }

      await supabaseAdmin
        .from("email_threads")
        .update({ last_message_at: msg.date.toISOString() })
        .eq("id", threadId);
      await supabaseAdmin
        .from("leads")
        .update({ last_contacted_at: msg.date.toISOString() })
        .eq("id", lead.id);

      // AI extraction on inbound mail — fills lead.specs (shown in the
      // DealActionPanel "Extracted specs" card). Latest values win.
      if (direction === "inbound" && msg.text?.trim()) {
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

      result.inserted++;
    } catch (err) {
      result.errors.push(`${counterpart}: ${(err as Error).message}`);
    }
  }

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

      const to = Math.min(after + BACKFILL_BATCH, total);
      const messages = await fetchMailboxMessages(
        folder,
        undefined,
        `${after + 1}:${to}`
      );
      const batch = await processMessages(messages, ourAddress);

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
