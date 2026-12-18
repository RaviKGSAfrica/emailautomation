"use client";

import { useEffect, useState } from "react";
import { createClient } from "@/lib/supabase";
import type { Audit, EmailThread, Lead, Quotation, ThreadNote } from "@/lib/types";
import { formatZAR } from "@/lib/format";

interface Props {
  lead: Lead | null;
  thread: EmailThread | null;
  onLeadUpdated: () => void;
}

const PIPELINE = ["new", "qualified", "quoted", "won", "lost"] as const;

function Card({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="bg-white border border-slate-200 rounded-xl p-4">
      <h4 className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 mb-3">
        {title}
      </h4>
      {children}
    </div>
  );
}

const ENQUIRY_TYPES = ["Audit", "Training", "Others"] as const;
const ITEM_LABELS = ["YEAR 1", "YEAR 2", "YEAR 3", "TRAINING", "OTHERS"] as const;

// Manually captured audit details — stored in leads.specs, feeds {{standards}}
// etc. in email templates.
const SPEC_FIELDS = [
  { key: "standards", label: "Standards", placeholder: "ISO 9001:2015, ISO 14001" },
  { key: "requested_scope", label: "Scope", placeholder: "Certification audit" },
  { key: "employee_count", label: "Employees", placeholder: "85" },
  { key: "preferred_window", label: "Preferred window", placeholder: "Next quarter" },
  { key: "urgency", label: "Urgency", placeholder: "low / medium / high" },
  { key: "industry", label: "Industry", placeholder: "Manufacturing" },
] as const;

interface QuoteDraft {
  standard: string;
  enquiryType: string;
  years: string[];
}

const emptyDraft = (): QuoteDraft => ({
  standard: "",
  enquiryType: "Audit",
  years: ["", "", "", "", ""],
});

function draftPayload(d: QuoteDraft) {
  const items = ITEM_LABELS.map((description, i) => ({
    description,
    amount: Number(d.years[i]) || 0,
  }));
  return { items, total_amount: items.reduce((s, i) => s + i.amount, 0) };
}

function draftFromQuote(q: Quotation): QuoteDraft {
  return {
    standard: q.standard ?? "",
    enquiryType: q.enquiry_type ?? "Audit",
    years: ITEM_LABELS.map((label) => {
      const it = q.items?.find((x) => x.description.toUpperCase() === label);
      return it ? String(it.amount) : "";
    }),
  };
}

function QuoteEditor({
  draft,
  onChange,
}: {
  draft: QuoteDraft;
  onChange: (d: QuoteDraft) => void;
}) {
  const total = draft.years.reduce((s, y) => s + (Number(y) || 0), 0);
  const setYear = (idx: number, value: string) => {
    const years = [...draft.years];
    years[idx] = value;
    onChange({ ...draft, years });
  };
  return (
    <div className="space-y-1.5">
      <input
        value={draft.standard}
        onChange={(e) => onChange({ ...draft, standard: e.target.value })}
        placeholder="Standard (e.g. ISO 9001:2026)"
        className="w-full text-xs border border-slate-300 rounded-lg px-2 py-1.5"
      />
      <select
        value={draft.enquiryType}
        onChange={(e) => onChange({ ...draft, enquiryType: e.target.value })}
        className="w-full text-xs border border-slate-300 rounded-lg px-2 py-1.5 bg-white"
      >
        {ENQUIRY_TYPES.map((t) => (
          <option key={t} value={t}>
            {t}
          </option>
        ))}
      </select>
      {ITEM_LABELS.map((label, i) => (
        <div key={label} className="flex items-center gap-2">
          <span className="w-14 shrink-0 text-[11px] font-semibold text-slate-500">
            {label}
          </span>
          <input
            type="number"
            value={draft.years[i] ?? ""}
            onChange={(e) => setYear(i, e.target.value)}
            placeholder="Amount (ZAR)"
            className="flex-1 min-w-0 text-xs border border-slate-300 rounded-lg px-2 py-1.5"
          />
        </div>
      ))}
      <div className="text-xs font-semibold text-slate-700 pt-1 border-t border-slate-200">
        Total: {formatZAR(total)}
      </div>
    </div>
  );
}

export default function DealActionPanel({ lead, thread, onLeadUpdated }: Props) {
  const supabase = createClient();
  const [quotes, setQuotes] = useState<Quotation[]>([]);
  const [audits, setAudits] = useState<Audit[]>([]);
  const [draft, setDraft] = useState<QuoteDraft>(emptyDraft());
  const [notes, setNotes] = useState<ThreadNote[]>([]);
  const [noteBody, setNoteBody] = useState("");
  const [editingLead, setEditingLead] = useState(false);
  const [editingQuote, setEditingQuote] = useState<{
    id: string;
    draft: QuoteDraft;
  } | null>(null);
  const [specForm, setSpecForm] = useState<Record<string, string>>({});
  const [specSaved, setSpecSaved] = useState(false);
  const [threadClientName, setThreadClientName] = useState("");
  const [leadForm, setLeadForm] = useState({
    company_name: "",
    contact_name: "",
    contact_email: "",
    phone: "",
  });

  useEffect(() => {
    if (!lead) {
      setQuotes([]);
      setAudits([]);
      return;
    }
    supabase
      .from("quotations")
      .select("*")
      .eq("lead_id", lead.id)
      .order("created_at", { ascending: false })
      .then(({ data }) => setQuotes((data as Quotation[] | null) ?? []));
    supabase
      .from("audits")
      .select("*")
      .eq("lead_id", lead.id)
      .order("created_at", { ascending: false })
      .then(({ data }) => setAudits((data as Audit[] | null) ?? []));
  }, [lead, supabase]);

  useEffect(() => {
    setThreadClientName(thread?.client_name ?? "");
  }, [thread?.id, thread?.client_name]);

  const [threadNameSaved, setThreadNameSaved] = useState(false);
  const saveThreadClientName = async () => {
    if (!thread || !lead) return;
    const name = threadClientName.trim();
    // The name this thread was displaying before the edit — every other
    // thread showing the same client name gets renamed too (cross-sell
    // threads under different leads included). Threads with a different
    // custom name are untouched.
    const oldEffective = (thread.client_name ?? lead.company_name ?? "").trim();
    const { error } = await supabase
      .from("email_threads")
      .update({ client_name: name || null })
      .eq("id", thread.id);
    if (error) {
      alert(`Could not save client name: ${error.message}`);
      return;
    }
    if (oldEffective) {
      const [{ data: allThreads }, { data: allLeads }] = await Promise.all([
        supabase.from("email_threads").select("id,lead_id,client_name"),
        supabase.from("leads").select("id,company_name"),
      ]);
      const companyByLead = new Map(
        (allLeads ?? []).map((l) => [l.id, l.company_name as string | null])
      );
      const targets = (allThreads ?? []).filter((t) => {
        if (t.id === thread.id) return false;
        const disp = (
          (t.client_name as string | null) ??
          companyByLead.get(t.lead_id as string) ??
          ""
        ).trim();
        return disp === oldEffective;
      });
      await Promise.all(
        targets.map((t) =>
          supabase
            .from("email_threads")
            .update({ client_name: name || null })
            .eq("id", t.id)
        )
      );
    }
    setThreadNameSaved(true);
    setTimeout(() => setThreadNameSaved(false), 2000);
  };

  useEffect(() => {
    setEditingLead(false);
    if (lead) {
      setLeadForm({
        company_name: lead.company_name ?? "",
        contact_name: lead.contact_name ?? "",
        contact_email: lead.contact_email ?? "",
        phone: lead.phone ?? "",
      });
      const specs = (lead.specs ?? {}) as Record<string, unknown>;
      setSpecForm(
        Object.fromEntries(
          SPEC_FIELDS.map((f) => [
            f.key,
            Array.isArray(specs[f.key]) ? (specs[f.key] as unknown[]).join(", ") : String(specs[f.key] ?? ""),
          ])
        )
      );
    }
  }, [lead?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const saveLead = async () => {
    if (!lead) return;
    const oldName = (lead.company_name ?? "").trim();
    const newName = (leadForm.company_name ?? "").trim();
    await supabase.from("leads").update(leadForm).eq("id", lead.id);
    // Propagate: threads that explicitly overrode their name with the old
    // company name get renamed too. Threads with no override follow the lead
    // automatically; threads with a different custom name are untouched.
    if (oldName && newName && oldName !== newName) {
      await supabase
        .from("email_threads")
        .update({ client_name: newName })
        .eq("lead_id", lead.id)
        .eq("client_name", oldName);
    }
    setEditingLead(false);
    onLeadUpdated();
  };

  // Team notes for the selected thread (internal only — never emailed)
  useEffect(() => {
    if (!thread) {
      setNotes([]);
      return;
    }
    supabase
      .from("thread_notes")
      .select("*")
      .eq("thread_id", thread.id)
      .order("created_at", { ascending: false })
      .then(({ data }) => setNotes((data as ThreadNote[] | null) ?? []));
  }, [thread, supabase]);

  const addNote = async () => {
    if (!thread || !noteBody.trim()) return;
    const author =
      typeof window !== "undefined"
        ? localStorage.getItem("portal-author") || "team"
        : "team";
    const { data } = await supabase
      .from("thread_notes")
      .insert({ thread_id: thread.id, author, body: noteBody.trim() })
      .select()
      .single();
    if (data) setNotes((prev) => [data as ThreadNote, ...prev]);
    setNoteBody("");
  };

  if (!lead) {
    return (
      <aside className="w-80 shrink-0 border-l border-slate-200 bg-slate-50 flex items-center justify-center p-6">
        <p className="text-sm text-slate-400 text-center">
          Select a lead to see deal actions
        </p>
      </aside>
    );
  }

  const updatePipeline = async (status: Lead["status"]) => {
    // Keep the lifecycle stage in sync so template gating, dashboard
    // stage column and quote automation all reflect the manual move.
    const stage = {
      new: "NEW",
      qualified: "NEW",
      quoted: "QUOTED",
      won: "CERTIFIED",
      lost: "LOST",
    }[status];
    const { error } = await supabase
      .from("leads")
      .update({ status, stage })
      .eq("id", lead.id);
    if (error) alert(`Could not update pipeline: ${error.message}`);
    onLeadUpdated();
  };

  // Select which quotation is used for follow-up emails & dashboard analytics
  const selectQuote = async (quoteId: string) => {
    await supabase.from("quotations").update({ is_active: false }).eq("lead_id", lead.id);
    await supabase.from("quotations").update({ is_active: true }).eq("id", quoteId);
    const { data } = await supabase
      .from("quotations")
      .select("*")
      .eq("lead_id", lead.id)
      .order("created_at", { ascending: false });
    setQuotes((data as Quotation[] | null) ?? []);
  };

  const createQuote = async () => {
    if (!thread) return;
    const quoteNumber = `QT-${new Date().getFullYear()}-${Math.random()
      .toString(36)
      .slice(2, 8)
      .toUpperCase()}`;
    const { items, total_amount } = draftPayload(draft);
    await supabase.from("quotations").insert({
      lead_id: lead.id,
      quote_number: quoteNumber,
      currency: "ZAR",
      mandays: 0,
      total_amount,
      items,
      standard: draft.standard.trim() || null,
      enquiry_type: draft.enquiryType || null,
    });
    setDraft(emptyDraft());
    const { data } = await supabase
      .from("quotations")
      .select("*")
      .eq("lead_id", lead.id)
      .order("created_at", { ascending: false });
    setQuotes((data as Quotation[] | null) ?? []);
  };

  const saveQuoteEdit = async () => {
    if (!editingQuote) return;
    const { items, total_amount } = draftPayload(editingQuote.draft);
    await supabase
      .from("quotations")
      .update({
        items,
        total_amount,
        currency: "ZAR",
        standard: editingQuote.draft.standard.trim() || null,
        enquiry_type: editingQuote.draft.enquiryType || null,
      })
      .eq("id", editingQuote.id);
    setEditingQuote(null);
    const { data } = await supabase
      .from("quotations")
      .select("*")
      .eq("lead_id", lead.id)
      .order("created_at", { ascending: false });
    setQuotes((data as Quotation[] | null) ?? []);
  };

  const saveSpecs = async () => {
    if (!lead) return;
    const specs: Record<string, unknown> = { ...((lead.specs ?? {}) as Record<string, unknown>) };
    for (const f of SPEC_FIELDS) {
      const v = (specForm[f.key] ?? "").trim();
      if (!v) {
        delete specs[f.key];
      } else if (f.key === "standards") {
        specs[f.key] = v.split(",").map((s) => s.trim()).filter(Boolean);
      } else if (f.key === "employee_count") {
        specs[f.key] = Number(v) || v;
      } else {
        specs[f.key] = v;
      }
    }
    const { error } = await supabase.from("leads").update({ specs }).eq("id", lead.id);
    if (!error) {
      setSpecSaved(true);
      setTimeout(() => setSpecSaved(false), 2000);
    } else {
      alert(`Save failed: ${error.message}`);
    }
    onLeadUpdated();
  };

  const specs = lead.specs ?? {};
  const managedKeys = new Set<string>(SPEC_FIELDS.map((f) => f.key));
  const specEntries = Object.entries(specs).filter(
    ([k, v]) => !managedKeys.has(k) && v != null && v !== ""
  );

  return (
    <aside className="w-80 shrink-0 border-l border-slate-200 bg-slate-50 overflow-y-auto p-4 space-y-4">
      {/* Lead summary — editable CRM record */}
      <div className="bg-white border border-slate-200 rounded-xl p-4">
        {editingLead ? (
          <div className="space-y-2">
            {(
              [
                ["company_name", "Company"],
                ["contact_name", "Contact name"],
                ["contact_email", "Contact email"],
                ["phone", "Phone"],
              ] as const
            ).map(([key, label]) => (
              <div key={key}>
                <label className="block text-[10px] font-semibold uppercase tracking-wide text-slate-400 mb-0.5">
                  {label}
                </label>
                <input
                  value={leadForm[key]}
                  onChange={(e) => setLeadForm((f) => ({ ...f, [key]: e.target.value }))}
                  className="w-full text-xs border border-slate-300 rounded-lg px-2 py-1.5 focus:outline-none focus:ring-2 focus:ring-blue-500"
                />
              </div>
            ))}
            <div className="flex gap-2 pt-1">
              <button
                onClick={saveLead}
                className="flex-1 text-xs font-medium px-3 py-1.5 rounded-lg bg-blue-600 text-white hover:bg-blue-700"
              >
                Save
              </button>
              <button
                onClick={() => setEditingLead(false)}
                className="text-xs px-3 py-1.5 rounded-lg border border-slate-300 text-slate-600 hover:bg-slate-50"
              >
                Cancel
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <h3 className="font-semibold text-slate-900 truncate">{lead.company_name}</h3>
                <p className="text-xs text-slate-500 mt-1 truncate">
                  {lead.contact_name} · {lead.contact_email}
                </p>
                {lead.phone && <p className="text-xs text-slate-400 mt-0.5">{lead.phone}</p>}
              </div>
              <button
                onClick={() => setEditingLead(true)}
                title="Edit lead details"
                className="text-slate-400 hover:text-blue-600 text-sm shrink-0"
              >
                ✏️
              </button>
            </div>
            <div className="flex gap-2 mt-3">
              <span className="text-[11px] font-medium px-2 py-1 rounded-full bg-slate-100 text-slate-600">
                {lead.stage ?? lead.status}
              </span>
              {thread?.client_name && (
                <span className="text-[11px] font-medium px-2 py-1 rounded-full bg-violet-100 text-violet-700">
                  {thread.client_name}
                </span>
              )}
            </div>
            {thread && (
              <div className="mt-3 pt-3 border-t border-slate-100">
                <label className="block text-[10px] font-semibold uppercase tracking-wide text-slate-400 mb-0.5">
                  Client name (this conversation)
                </label>
                <div className="flex gap-1.5">
                  <input
                    value={threadClientName}
                    onChange={(e) => setThreadClientName(e.target.value)}
                    onBlur={saveThreadClientName}
                    onKeyDown={(e) => e.key === "Enter" && saveThreadClientName()}
                    placeholder={lead.company_name || "Client name"}
                    className="flex-1 min-w-0 text-xs border border-slate-300 rounded-lg px-2 py-1.5 focus:outline-none focus:ring-2 focus:ring-blue-500"
                  />
                  <button
                    onClick={saveThreadClientName}
                    className="text-[10px] font-medium px-2 py-1 rounded-md bg-slate-700 text-white hover:bg-slate-600 shrink-0"
                  >
                    {threadNameSaved ? "✓ Saved" : "Set"}
                  </button>
                </div>
                <p className="text-[10px] text-slate-400 mt-1">
                  Applies to this thread only — saved permanently; new replies
                  with the same subject keep it. Clear the field + Set to remove.
                </p>
              </div>
            )}
          </>
        )}
      </div>

      <Card title="Pipeline">
        <div className="flex flex-wrap gap-1.5">
          {PIPELINE.map((s) => (
            <button
              key={s}
              onClick={() => updatePipeline(s)}
              className={`text-xs px-2.5 py-1 rounded-full border transition-colors ${
                lead.status === s
                  ? "bg-blue-600 text-white border-blue-600"
                  : "bg-white text-slate-600 border-slate-300 hover:border-blue-400"
              }`}
            >
              {s}
            </button>
          ))}
        </div>
      </Card>

      <Card title="Audit details">
        <div className="space-y-2">
          {SPEC_FIELDS.map((f) => (
            <div key={f.key}>
              <label className="block text-[10px] font-semibold uppercase tracking-wide text-slate-400 mb-0.5">
                {f.label}
              </label>
              <input
                value={specForm[f.key] ?? ""}
                onChange={(e) =>
                  setSpecForm((s) => ({ ...s, [f.key]: e.target.value }))
                }
                placeholder={f.placeholder}
                className="w-full text-xs border border-slate-300 rounded-lg px-2 py-1.5 focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>
          ))}
          <button
            onClick={saveSpecs}
            className="w-full text-xs font-medium px-3 py-1.5 rounded-lg bg-slate-800 text-white hover:bg-slate-700"
          >
            {specSaved ? "✓ Saved" : "Save details"}
          </button>
        </div>
        {specEntries.length > 0 && (
          <dl className="space-y-1.5 mt-3 pt-3 border-t border-slate-100">
            {specEntries.map(([k, v]) => (
              <div key={k} className="flex justify-between gap-2 text-xs">
                <dt className="text-slate-500 capitalize">{k.replace(/_/g, " ")}</dt>
                <dd className="text-slate-800 font-medium text-right truncate">
                  {Array.isArray(v) ? v.join(", ") : String(v)}
                </dd>
              </div>
            ))}
          </dl>
        )}
      </Card>

      <Card title="Quotations">
        {quotes.length === 0 && <p className="text-xs text-slate-400">No quotations yet</p>}
        <div className="space-y-2">
          {quotes.map((q) => (
            <div
              key={q.id}
              className="border border-slate-200 rounded-lg p-2.5 text-xs bg-slate-50"
            >
              <div className="flex justify-between items-center">
                <span className="font-mono font-medium text-slate-700">{q.quote_number}</span>
                <div className="flex items-center gap-1.5">
                  {q.is_active && (
                    <span className="px-1.5 py-0.5 rounded-full text-[10px] font-semibold bg-amber-100 text-amber-700">
                      ★ follow-up
                    </span>
                  )}
                  <select
                    value={q.status}
                    onChange={async (e) => {
                      const status = e.target.value;
                      await supabase
                        .from("quotations")
                        .update({
                          status,
                          ...(status === "ACCEPTED"
                            ? { accepted_at: new Date().toISOString() }
                            : {}),
                          ...(status === "SENT" && !q.sent_at
                            ? { sent_at: new Date().toISOString() }
                            : {}),
                        })
                        .eq("id", q.id);
                      const { data } = await supabase
                        .from("quotations")
                        .select("*")
                        .eq("lead_id", lead.id)
                        .order("created_at", { ascending: false });
                      setQuotes((data as Quotation[] | null) ?? []);
                      onLeadUpdated();
                    }}
                    className={`px-1.5 py-0.5 rounded-full text-[10px] font-semibold border-0 cursor-pointer ${
                      q.status === "ACCEPTED"
                        ? "bg-emerald-100 text-emerald-700"
                        : q.status === "SENT"
                          ? "bg-blue-100 text-blue-700"
                          : q.status === "REJECTED"
                            ? "bg-red-100 text-red-700"
                            : "bg-slate-200 text-slate-600"
                    }`}
                  >
                    {["DRAFT", "SENT", "ACCEPTED", "REJECTED"].map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              {!q.is_active && q.status !== "ACCEPTED" && (
                <button
                  onClick={() => selectQuote(q.id)}
                  className="mt-1.5 text-[10px] text-blue-600 hover:underline"
                >
                  Use for follow-up →
                </button>
              )}
              {(q.status === "SENT" || q.status === "DRAFT") && (
                <button
                  onClick={async () => {
                    await supabase
                      .from("quotations")
                      .update({ status: "ACCEPTED", accepted_at: new Date().toISOString() })
                      .eq("id", q.id);
                    const { data } = await supabase
                      .from("quotations")
                      .select("*")
                      .eq("lead_id", lead.id)
                      .order("created_at", { ascending: false });
                    setQuotes((data as Quotation[] | null) ?? []);
                    onLeadUpdated();
                  }}
                  className="mt-1.5 ml-2 text-[10px] text-emerald-600 hover:underline"
                >
                  ✓ Mark accepted (client replied)
                </button>
              )}
              {(q.standard || q.enquiry_type) && (
                <div className="text-[11px] text-slate-500 mt-1">
                  {[q.standard, q.enquiry_type].filter(Boolean).join(" · ")}
                </div>
              )}
              {editingQuote?.id === q.id ? (
                <div className="mt-2 space-y-1.5">
                  <QuoteEditor
                    draft={editingQuote.draft}
                    onChange={(d) => setEditingQuote({ id: q.id, draft: d })}
                  />
                  <div className="flex gap-1.5">
                    <button
                      onClick={saveQuoteEdit}
                      className="text-[10px] font-medium px-2 py-1 rounded bg-blue-600 text-white hover:bg-blue-700"
                    >
                      Save
                    </button>
                    <button
                      onClick={() => setEditingQuote(null)}
                      className="text-[10px] px-2 py-1 rounded border border-slate-300 text-slate-600"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              ) : (
                <div className="mt-1">
                  {q.items && q.items.length > 0 && (
                    <ul className="space-y-0.5 mb-1">
                      {q.items.map((it, i) => (
                        <li key={i} className="flex justify-between gap-2 text-slate-500">
                          <span className="truncate">{it.description}</span>
                          <span className="shrink-0">{formatZAR(it.amount)}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                  <div className="text-slate-600 flex items-center gap-1.5">
                    <span className="font-semibold">{formatZAR(q.total_amount)}</span>
                    {!(q.status === "ACCEPTED" && lead.status === "won") && (
                      <button
                        onClick={() => setEditingQuote({ id: q.id, draft: draftFromQuote(q) })}
                        title="Edit quote"
                        className="text-slate-400 hover:text-blue-600 text-[10px]"
                      >
                        ✏️
                      </button>
                    )}
                    {!(q.status === "ACCEPTED" && lead.status === "won") && (
                    <button
                      onClick={async () => {
                        if (!confirm(`Delete quotation ${q.quote_number}? This cannot be undone.`))
                          return;
                        await supabase.from("quotations").delete().eq("id", q.id);
                        const { data } = await supabase
                          .from("quotations")
                          .select("*")
                          .eq("lead_id", lead.id)
                          .order("created_at", { ascending: false });
                        setQuotes((data as Quotation[] | null) ?? []);
                        onLeadUpdated();
                      }}
                      title="Delete quote"
                      className="text-slate-400 hover:text-red-600 text-[10px]"
                    >
                      🗑
                    </button>
                    )}
                  </div>
                </div>
              )}
              {q.status === "SENT" && q.approval_token && (
                <div className="mt-1.5 text-[10px] text-blue-600 break-all font-mono">
                  /api/quotes/track?token={q.approval_token.slice(0, 12)}…&e=click
                </div>
              )}
            </div>
          ))}
        </div>
        {thread && (
          <div className="mt-3 space-y-2">
            <QuoteEditor draft={draft} onChange={setDraft} />
            <button
              onClick={createQuote}
              className="w-full text-xs font-medium px-3 py-2 rounded-lg bg-slate-800 text-white hover:bg-slate-700"
            >
              Create quotation
            </button>
          </div>
        )}
      </Card>

      <Card title="Audits">
        {audits.length === 0 && <p className="text-xs text-slate-400">No audits yet</p>}
        <div className="space-y-2">
          {audits.map((a) => (
            <div key={a.id} className="text-xs border-l-2 border-slate-200 pl-2.5 py-0.5">
              <div className="font-medium text-slate-700 capitalize">
                {a.type} — {a.status}
              </div>
              {a.recertify_due_at && (
                <div className="text-slate-400">recertify {a.recertify_due_at}</div>
              )}
            </div>
          ))}
        </div>
      </Card>

      {thread && (
        <Card title="Team notes (internal)">
          <div className="space-y-2 mb-3 max-h-48 overflow-y-auto">
            {notes.length === 0 && (
              <p className="text-xs text-slate-400">No internal notes yet</p>
            )}
            {notes.map((n) => (
              <div key={n.id} className="text-xs bg-amber-50 border border-amber-100 rounded-lg p-2">
                <div className="flex justify-between text-[10px] text-slate-400 mb-0.5">
                  <span className="font-semibold text-amber-700">{n.author}</span>
                  <span>{new Date(n.created_at).toLocaleString()}</span>
                </div>
                <p className="text-slate-700 whitespace-pre-wrap">{n.body}</p>
              </div>
            ))}
          </div>
          <textarea
            value={noteBody}
            onChange={(e) => setNoteBody(e.target.value)}
            placeholder="Add an internal note (not sent to client)…"
            rows={2}
            className="w-full text-xs border border-slate-300 rounded-lg px-2 py-1.5 mb-2 focus:outline-none focus:ring-2 focus:ring-blue-500"
          />
          <button
            onClick={addNote}
            disabled={!noteBody.trim()}
            className="w-full text-xs font-medium px-3 py-1.5 rounded-lg bg-slate-700 text-white hover:bg-slate-600 disabled:opacity-50"
          >
            Add note
          </button>
        </Card>
      )}
    </aside>
  );
}
