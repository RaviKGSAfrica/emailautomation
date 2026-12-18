// One-off migration: consolidate clients by normalized email subject.
// - Threads sharing a normalized subject merge into the most recent thread.
// - Their leads merge into that thread's lead (quotes/audits re-pointed).
// - Only emptied duplicate shells are deleted — no message/note/quote loss.
// Usage: node scripts/migrate_subject_clients.mjs [--dry-run]

const URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
const KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const DRY = process.argv.includes("--dry-run");
if (!URL || !KEY) {
  console.error("Missing NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY");
  process.exit(1);
}
const H = {
  apikey: KEY,
  Authorization: `Bearer ${KEY}`,
  "Content-Type": "application/json",
  Prefer: "return=representation",
};

async function api(path, opts = {}) {
  const res = await fetch(`${URL}/rest/v1/${path}`, { headers: H, ...opts });
  if (!res.ok) throw new Error(`${opts.method ?? "GET"} ${path}: ${res.status} ${await res.text()}`);
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}
const getAll = async (table, select) => {
  const out = [];
  for (let off = 0; ; off += 1000) {
    const rows = await api(`${table}?select=${select}&limit=1000&offset=${off}`);
    out.push(...rows);
    if (rows.length < 1000) break;
  }
  return out;
};
const patch = (table, query, body) =>
  api(`${table}?${query}`, { method: "PATCH", body: JSON.stringify(body) });
const del = (table, query) => api(`${table}?${query}`, { method: "DELETE" });

// Must mirror subjectKey() in src/app/api/emails/sync/route.ts
function subjectKey(subject) {
  let s = (subject ?? "").toLowerCase();
  let prev = "";
  while (prev !== s) {
    prev = s;
    s = s.replace(/^\s*(re|fw|fwd)\s*:\s*/i, "");
  }
  return s.replace(/\s+/g, " ").trim();
}
const meaningful = (t) => {
  const n = subjectKey(t.subject);
  return n && t.subject !== "(no subject)" ? n : null;
};

const threads = await getAll(
  "email_threads",
  "id,lead_id,subject,last_message_at,client_name"
);
const leads = await getAll("leads", "id,specs,company_name");
const leadById = new Map(leads.map((l) => [l.id, l]));

// Group meaningful-subject threads by normalized subject
const groups = new Map();
for (const t of threads) {
  const n = meaningful(t);
  if (!n) continue;
  (groups.get(n) ?? groups.set(n, []).get(n)).push(t);
}

let mergedThreads = 0;
let mergedLeads = 0;
const log = [];

for (const [norm, list] of groups) {
  if (list.length < 2) continue;
  // Canonical = most recently active thread
  list.sort(
    (a, b) =>
      new Date(b.last_message_at).getTime() - new Date(a.last_message_at).getTime()
  );
  const canon = list[0];
  const dupThreads = list.slice(1);
  const canonLeadId = canon.lead_id;

  // client_name: keep canonical's, else newest non-null from the group
  const namePick =
    canon.client_name ??
    dupThreads.find((t) => t.client_name)?.client_name ??
    null;
  const maxMsgAt = list
    .map((t) => t.last_message_at)
    .sort()
    .at(-1);

  // Other leads involved → will be merged into canonLeadId
  const orphanLeadIds = [
    ...new Set(dupThreads.map((t) => t.lead_id).filter((id) => id !== canonLeadId)),
  ];

  log.push(
    `subject "${norm}": ${list.length} threads → keep ${canon.id} (lead ${canonLeadId}), merge ${dupThreads.length} threads, ${orphanLeadIds.length} orphan leads`
  );
  if (DRY) continue;

  for (const t of dupThreads) {
    await patch("email_messages", `thread_id=eq.${t.id}`, {
      thread_id: canon.id,
    });
    await patch("thread_notes", `thread_id=eq.${t.id}`, {
      thread_id: canon.id,
    });
    await del("email_threads", `id=eq.${t.id}`);
    mergedThreads++;
  }

  await patch("email_threads", `id=eq.${canon.id}`, {
    last_message_at: maxMsgAt,
    ...(namePick && !canon.client_name ? { client_name: namePick } : {}),
  });

  // Merge orphan leads: re-point quotes/audits, fold specs, delete shell
  for (const oid of orphanLeadIds) {
    const orphan = leadById.get(oid);
    await patch("email_threads", `lead_id=eq.${oid}`, { lead_id: canonLeadId });
    await patch("quotations", `lead_id=eq.${oid}`, { lead_id: canonLeadId });
    await patch("audits", `lead_id=eq.${oid}`, { lead_id: canonLeadId });
    // Shallow-merge specs into canonical lead if it has none
    const canonLead = leadById.get(canonLeadId);
    const oSpecs = orphan?.specs ?? {};
    const cSpecs = canonLead?.specs ?? {};
    if (Object.keys(oSpecs).length && !Object.keys(cSpecs).length) {
      await patch("leads", `id=eq.${canonLeadId}`, { specs: oSpecs });
    }
    // Safety: only delete if truly empty now
    const remaining = await api(
      `email_threads?lead_id=eq.${oid}&select=id&limit=1`
    );
    const quotesLeft = await api(
      `quotations?lead_id=eq.${oid}&select=id&limit=1`
    );
    const auditsLeft = await api(`audits?lead_id=eq.${oid}&select=id&limit=1`);
    if (!remaining.length && !quotesLeft.length && !auditsLeft.length) {
      await del("leads", `id=eq.${oid}`);
      mergedLeads++;
    } else {
      log.push(`  ⚠ lead ${oid} still has children — kept`);
    }
  }
}

console.log(log.join("\n") || "No duplicate-subject groups found.");
console.log(
  DRY
    ? "\n(dry run — nothing changed)"
    : `\nDone: ${mergedThreads} threads merged, ${mergedLeads} leads merged.`
);
