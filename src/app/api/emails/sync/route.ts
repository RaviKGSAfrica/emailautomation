import { NextResponse } from "next/server";
import { createHash } from "crypto";
import { supabaseAdmin } from "@/lib/supabase";
import { fetchMailboxMessages, type SyncedEmail } from "@/lib/mailbox";
import { uploadAttachment, type AttachmentMeta } from "@/lib/storage";

const DEFAULT_FOLDERS = ["INBOX", "Sent"];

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

export async function POST(req: Request) {
  const body = await req.json().catch(() => ({}));
  const folders: string[] = body.folders?.length ? body.folders : DEFAULT_FOLDERS;
  const full = body.full === true;
  const limit = full ? undefined : (body.limit ?? 50);
  const ourAddress = (process.env.IMAP_USER ?? "").toLowerCase();

  if (!process.env.IMAP_USER || !process.env.IMAP_PASSWORD) {
    return NextResponse.json(
      { error: "IMAP_USER and IMAP_PASSWORD must be set in .env.local" },
      { status: 500 }
    );
  }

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

    for (const msg of messages) {
      const counterpart =
        msg.fromAddress.toLowerCase() === ourAddress ? msg.toAddress : msg.fromAddress;
      const direction =
        msg.fromAddress.toLowerCase() === ourAddress ? "outbound" : "inbound";

      if (!counterpart) {
        totals.skipped++;
        continue;
      }

      try {
        // Find or create the lead by counterpart address
        let { data: lead } = await supabaseAdmin
          .from("leads")
          .select("id")
          .eq("contact_email", counterpart)
          .maybeSingle();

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
            .select("id")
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
          if (msgErr.code === "23505") totals.skipped++;
          else errors.push(`${counterpart}: ${msgErr.message}`);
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

        totals.inserted++;
      } catch (err) {
        errors.push(`${counterpart}: ${(err as Error).message}`);
      }
    }
  }

  return NextResponse.json({ ok: true, ...totals, errors });
}
