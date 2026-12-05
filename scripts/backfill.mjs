// One-off full-mailbox backfill: IMAP -> Supabase directly (no Next.js hop).
// Resumable via /tmp/backfill_state.json. Safe to re-run (dedupe on
// provider_message_id). Attachments are NOT stored (storage quota); bodies
// are capped to keep rows small.
//
// Usage: node scripts/backfill.mjs [workers=2] [batch=200]

import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import { createClient } from "@supabase/supabase-js";
import { createHash } from "crypto";
import fs from "fs";

// --- env ------------------------------------------------------------------
for (const line of fs.readFileSync(".env.local", "utf8").split("\n")) {
  const m = line.match(/^([A-Z_]+)=(.*)$/);
  if (m) process.env[m[1]] = m[2].replace(/\\\$/g, "$").replace(/^'|'$/g, "");
}

const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY
);

const IMAP = {
  host: process.env.IMAP_HOST,
  port: Number(process.env.IMAP_PORT ?? 993),
  secure: true,
  auth: { user: process.env.IMAP_USER, pass: process.env.IMAP_PASSWORD },
  logger: false,
};
const OUR = (process.env.IMAP_USER ?? "").toLowerCase();
const FOLDERS = ["INBOX", "INBOX.Sent", "INBOX.Archive"];
const STATE_FILE = "/tmp/backfill_state.json";
const WORKERS = Number(process.argv[2] ?? 2);
const BATCH = Number(process.argv[3] ?? 200);
const MAX_CHUNK_BYTES = 8 * 1024 * 1024;
const TEXT_CAP = 100_000;
const HTML_CAP = 200_000;

const state = fs.existsSync(STATE_FILE)
  ? JSON.parse(fs.readFileSync(STATE_FILE, "utf8"))
  : {};
const saveState = () => fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 1));

function fallbackId(m) {
  const raw = [m.fromAddress, m.toAddress, m.subject, m.date.toISOString(), (m.text ?? "").slice(0, 500)].join("|");
  return `hash:${createHash("sha256").update(raw).digest("hex")}`;
}

async function connect() {
  const c = new ImapFlow(IMAP);
  // Swallow socket errors here — in-flight ops reject and the worker retries
  c.on("error", () => {});
  await c.connect();
  return c;
}

async function fetchRange(client, folder, from, to) {
  const lock = await client.getMailboxLock(folder);
  const out = [];
  try {
    for await (const m of client.fetch(`${from}:${to}`, { envelope: true, source: true })) {
      if (!m.source) continue;
      const p = await simpleParser(m.source);
      const fromV = (Array.isArray(p.from) ? p.from : [p.from])?.[0]?.value?.[0];
      const toV = (Array.isArray(p.to) ? p.to : [p.to])?.[0]?.value?.[0];
      out.push({
        messageId: p.messageId ?? null,
        fromAddress: fromV?.address ?? "",
        fromName: fromV?.name ?? null,
        toAddress: toV?.address ?? "",
        subject: p.subject ?? "(no subject)",
        date: p.date instanceof Date ? p.date : p.date ? new Date(p.date) : new Date(m.envelope?.date ?? Date.now()),
        text: p.text ?? null,
        html: typeof p.html === "string" ? p.html : null,
      });
    }
  } finally {
    lock.release();
  }
  return out;
}

async function processBatch(messages, tag) {
  const stats = { inserted: 0, skipped: 0, errors: [] };
  const phase = (name, t) => console.log(`    ${tag} ${name}: ${((Date.now() - t) / 1000).toFixed(0)}s`);
  let pt = Date.now();

  // normalize
  const pending = [];
  const emails = new Set();
  for (const msg of messages) {
    const counterpart = msg.fromAddress.toLowerCase() === OUR ? msg.toAddress : msg.fromAddress;
    const direction = msg.fromAddress.toLowerCase() === OUR ? "outbound" : "inbound";
    if (!counterpart) { stats.skipped++; continue; }
    pending.push({ msg, counterpart, direction });
    emails.add(counterpart);
  }
  const emailList = [...emails];

  // leads: bulk fetch
  const leadByEmail = new Map();
  for (let i = 0; i < emailList.length; i += 200) {
    const { data } = await supabase.from("leads").select("id, contact_email, specs")
      .in("contact_email", emailList.slice(i, i + 200));
    for (const l of data ?? []) leadByEmail.set(l.contact_email, { id: l.id, specs: l.specs ?? {} });
  }
  // leads: bulk create missing
  const firstByEmail = new Map();
  for (const p of pending) if (!firstByEmail.has(p.counterpart)) firstByEmail.set(p.counterpart, p);
  const missing = emailList.filter((e) => !leadByEmail.has(e)).map((email) => {
    const p = firstByEmail.get(email);
    const isOut = p.direction === "outbound";
    return {
      company_name: (isOut ? p.msg.toAddress : p.msg.fromName) || email,
      contact_name: p.msg.fromName || email,
      contact_email: email,
      specs: {},
    };
  });
  for (let i = 0; i < missing.length; i += 100) {
    const { data, error } = await supabase.from("leads")
      .insert(missing.slice(i, i + 100)).select("id, contact_email, specs");
    if (error) { stats.errors.push(`leads: ${error.message}`); continue; }
    for (const l of data ?? []) leadByEmail.set(l.contact_email, { id: l.id, specs: l.specs ?? {} });
  }

  phase("leads", pt); pt = Date.now();

  // threads: bulk fetch latest per lead
  const leadIds = [...new Set([...leadByEmail.values()].map((l) => l.id))];
  const threadByLead = new Map();
  for (let i = 0; i < leadIds.length; i += 200) {
    const { data } = await supabase.from("email_threads")
      .select("id, lead_id, last_message_at")
      .in("lead_id", leadIds.slice(i, i + 200))
      .order("last_message_at", { ascending: false });
    for (const t of data ?? []) if (!threadByLead.has(t.lead_id)) threadByLead.set(t.lead_id, t.id);
  }
  const subjectByLead = new Map();
  for (const p of pending) {
    const lead = leadByEmail.get(p.counterpart);
    if (lead && !subjectByLead.has(lead.id)) subjectByLead.set(lead.id, p.msg.subject);
  }
  const missingThreads = leadIds.filter((id) => !threadByLead.has(id))
    .map((lead_id) => ({ lead_id, subject: subjectByLead.get(lead_id) ?? "(no subject)" }));
  for (let i = 0; i < missingThreads.length; i += 100) {
    const { data, error } = await supabase.from("email_threads")
      .insert(missingThreads.slice(i, i + 100)).select("id, lead_id");
    if (error) { stats.errors.push(`threads: ${error.message}`); continue; }
    for (const t of data ?? []) threadByLead.set(t.lead_id, t.id);
  }

  phase("threads", pt); pt = Date.now();

  // message rows
  const rows = [];
  const threadLatest = new Map();
  const leadLatest = new Map();
  for (const { msg, counterpart, direction } of pending) {
    const lead = leadByEmail.get(counterpart);
    const threadId = lead && threadByLead.get(lead.id);
    if (!lead || !threadId) { stats.errors.push(`${counterpart}: no lead/thread`); continue; }
    const sentAt = msg.date.toISOString();
    rows.push({
      thread_id: threadId,
      direction,
      sender_email: msg.fromAddress,
      recipient_email: msg.toAddress,
      subject: msg.subject,
      body_text: (msg.text ?? "").slice(0, TEXT_CAP),
      body_html: msg.html ? msg.html.slice(0, HTML_CAP) : null,
      provider_message_id: msg.messageId ?? fallbackId(msg),
      sent_at: sentAt,
      attachments: [],
    });
    if (!threadLatest.has(threadId) || sentAt > threadLatest.get(threadId)) threadLatest.set(threadId, sentAt);
    if (!leadLatest.has(lead.id) || sentAt > leadLatest.get(lead.id)) leadLatest.set(lead.id, sentAt);
  }

  // Pre-filter duplicates in bulk — a single dup in a chunk otherwise forces
  // ~200 slow per-row fallback inserts.
  const pmids = rows.map((r) => r.provider_message_id);
  const existing = new Set();
  for (let i = 0; i < pmids.length; i += 500) {
    const { data } = await supabase
      .from("email_messages")
      .select("provider_message_id")
      .in("provider_message_id", pmids.slice(i, i + 500));
    for (const r of data ?? []) existing.add(r.provider_message_id);
  }
  const fresh = rows.filter((r) => !existing.has(r.provider_message_id));
  stats.skipped += rows.length - fresh.length;

  phase("rows", pt); pt = Date.now();

  // insert rows in byte-sized chunks, 3 uploads in flight
  const chunks = [];
  let cur = [], bytes = 0;
  for (const row of fresh) {
    const size = JSON.stringify(row).length;
    if (cur.length && bytes + size > MAX_CHUNK_BYTES) { chunks.push(cur); cur = []; bytes = 0; }
    cur.push(row); bytes += size;
  }
  if (cur.length) chunks.push(cur);

  const insertChunk = async (batch) => {
    const { error } = await supabase.from("email_messages").insert(batch);
    if (!error) { stats.inserted += batch.length; return; }
    for (const row of batch) {
      const { error: e2 } = await supabase.from("email_messages").insert(row);
      if (e2) {
        if (e2.code === "23505") stats.skipped++;
        else stats.errors.push(`${row.provider_message_id}: ${e2.message.slice(0, 100)}`);
      } else stats.inserted++;
    }
  };
  for (let i = 0; i < chunks.length; i += 3) {
    await Promise.all(chunks.slice(i, i + 3).map(insertChunk));
  }

  phase("msg-insert", pt); pt = Date.now();

  // deferred timestamp updates, 50 in flight
  const updates = [
    ...[...threadLatest].map(([id, d]) => () =>
      supabase.from("email_threads").update({ last_message_at: d }).eq("id", id)),
    ...[...leadLatest].map(([id, d]) => () =>
      supabase.from("leads").update({ last_contacted_at: d }).eq("id", id)),
  ];
  for (let i = 0; i < updates.length; i += 50) {
    await Promise.all(updates.slice(i, i + 50).map((fn) => fn()));
  }

  phase("ts-updates", pt);
  if (stats.errors.length) console.log(`  ${tag} errors(${stats.errors.length}):`, stats.errors.slice(0, 3));
  return stats;
}

async function worker(folder, w, total) {
  const tag = `${folder}#${w}`;
  try {
    let after = state[folder]?.workers?.[w] ?? w * BATCH;
    while (after < total) {
      const to = Math.min(after + BATCH, total);
      const t0 = Date.now();
      // Connect → fetch → disconnect per batch: the IMAP server drops
      // connections that sit idle during the (slow) Supabase upload phase.
      let messages;
      try {
        const client = await connect();
        try {
          messages = await fetchRange(client, folder, after + 1, to);
        } finally {
          await client.logout().catch(() => {});
        }
      } catch (err) {
        console.log(`${tag} fetch error at ${after}: ${err?.message ?? err} — retrying in 15s`);
        await new Promise((r) => setTimeout(r, 15000));
        continue;
      }
      const fetchMs = Date.now() - t0;
      const t1 = Date.now();
      const stats = await processBatch(messages, tag);
      const dbMs = Date.now() - t1;
      after = after + WORKERS * BATCH; // workers interleave: w*B, +W*B, ...
      state[folder] ??= {};
      state[folder].workers ??= {};
      state[folder].workers[w] = after;
      state[folder].total = total;
      saveState();
      console.log(
        `${new Date().toISOString().slice(11, 19)} ${tag} ${after}/${total} ` +
        `fetched=${messages.length} +${stats.inserted}i ${stats.skipped}s ` +
        `${stats.errors.length}e fetch=${(fetchMs / 1000).toFixed(0)}s db=${(dbMs / 1000).toFixed(0)}s`
      );
    }
  } catch (err) {
    console.log(`${tag} worker crashed: ${err?.message ?? err} — restarting in 30s`);
    await new Promise((r) => setTimeout(r, 30000));
    return worker(folder, w, total);
  }
}

for (const folder of FOLDERS) {
  const probe = await connect();
  const lock = await probe.getMailboxLock(folder);
  const status = await probe.status(folder, { messages: true });
  lock.release();
  await probe.logout();
  const total = status?.messages ?? 0;
  console.log(`=== ${folder}: ${total} messages ===`);
  if (!total) continue;
  state[folder] ??= {};
  state[folder].total = total;
  state[folder].workers ??= {};
  // reset cursors if total shrank or first run
  const cursors = state[folder].workers;
  const jobs = [];
  for (let w = 0; w < WORKERS; w++) {
    const expected = w * BATCH;
    const cur = cursors[w];
    // worker covers ranges starting at w*BATCH stepping WORKERS*BATCH
    // if cursor missing or beyond total, restart at its offset
    if (cur == null || cur >= total) state[folder].workers[w] = expected;
    jobs.push(worker(folder, w, total));
  }
  saveState();
  await Promise.all(jobs);
  console.log(`=== ${folder} DONE ===`);
}
console.log("ALL DONE");
process.exit(0);
