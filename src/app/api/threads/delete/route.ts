import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase";

// Deletes threads or entire leads, first recording every message's
// provider_message_id in deleted_messages so IMAP sync never re-imports them.
// Accepts single ids or arrays for bulk deletes.
export async function POST(req: Request) {
  const body = await req.json().catch(() => ({}));
  const threadIds: string[] = [
    ...(body.threadId ? [body.threadId] : []),
    ...(Array.isArray(body.threadIds) ? body.threadIds : []),
  ];
  const leadIds: string[] = [
    ...(body.leadId ? [body.leadId] : []),
    ...(Array.isArray(body.leadIds) ? body.leadIds : []),
  ];
  if (!threadIds.length && !leadIds.length) {
    return NextResponse.json({ error: "threadId(s) or leadId(s) required" }, { status: 400 });
  }

  // Resolve every thread in scope (explicit ids + all threads of the leads)
  const scoped = new Set(threadIds);
  if (leadIds.length) {
    const { data: threads } = await supabaseAdmin
      .from("email_threads")
      .select("id")
      .in("lead_id", leadIds);
    for (const t of threads ?? []) scoped.add(t.id as string);
  }
  const allThreadIds = [...scoped];
  if (!allThreadIds.length && !leadIds.length) {
    return NextResponse.json({ ok: true, deleted: 0 });
  }

  // Tombstone every message before the cascade removes them
  let tombstoned = 0;
  if (allThreadIds.length) {
    const { data: msgs } = await supabaseAdmin
      .from("email_messages")
      .select("provider_message_id")
      .in("thread_id", allThreadIds);
    const ids = [
      ...new Set(
        (msgs ?? [])
          .map((m) => m.provider_message_id as string | null)
          .filter((id): id is string => !!id)
      ),
    ];
    if (ids.length) {
      const { error } = await supabaseAdmin
        .from("deleted_messages")
        .upsert(
          ids.map((provider_message_id) => ({ provider_message_id })),
          { onConflict: "provider_message_id", ignoreDuplicates: true }
        );
      if (error) {
        return NextResponse.json({ error: error.message }, { status: 500 });
      }
      tombstoned = ids.length;
    }
  }

  // Lead deletes cascade their threads/messages/quotes/audits. For mixed
  // requests, explicitly delete only threads not covered by the lead cascade.
  if (leadIds.length) {
    const { error } = await supabaseAdmin
      .from("leads")
      .delete()
      .in("id", leadIds);
    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 });
    }
  }
  if (threadIds.length) {
    let idsToDelete = threadIds;
    if (leadIds.length) {
      const { data: leadThreads } = await supabaseAdmin
        .from("email_threads")
        .select("id, lead_id")
        .in("id", threadIds);
      idsToDelete = (leadThreads ?? [])
        .filter((t) => !leadIds.includes(t.lead_id as string))
        .map((t) => t.id as string);
    }
    if (idsToDelete.length) {
      const { error } = await supabaseAdmin
        .from("email_threads")
        .delete()
        .in("id", idsToDelete);
      if (error) {
        return NextResponse.json({ error: error.message }, { status: 500 });
      }
    }
  }

  return NextResponse.json({
    ok: true,
    tombstoned,
    leads: leadIds.length,
    threads: threadIds.length,
  });
}
