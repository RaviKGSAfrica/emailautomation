"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import SignOutButton from "@/components/SignOutButton";
import { createClient } from "@/lib/supabase";
import type { Lead, Quotation } from "@/lib/types";
import { formatZAR } from "@/lib/format";

interface QuoteEvent {
  id: string;
  quotation_id: string | null;
  approval_token: string;
  event_type: "open" | "click";
  created_at: string;
}

const STALE_DAYS = 7;

const STATUS_OPTIONS = ["new", "qualified", "quoted", "won", "lost"] as const;

const STATUS_STYLES: Record<string, string> = {
  new: "bg-slate-100 text-slate-600",
  qualified: "bg-blue-100 text-blue-700",
  quoted: "bg-amber-100 text-amber-700",
  won: "bg-emerald-100 text-emerald-700",
  lost: "bg-rose-100 text-rose-700",
};

// Summary-card color themes — soft tinted surface + saturated accent,
// consistent with the status badges used elsewhere.
const CARD_THEMES: Record<string, { bg: string; border: string; accent: string; dot: string }> = {
  all: {
    bg: "bg-indigo-50/60",
    border: "border-indigo-200",
    accent: "text-indigo-700",
    dot: "bg-indigo-500",
  },
  new: {
    bg: "bg-slate-50",
    border: "border-slate-200",
    accent: "text-slate-700",
    dot: "bg-slate-400",
  },
  qualified: {
    bg: "bg-sky-50/60",
    border: "border-sky-200",
    accent: "text-sky-700",
    dot: "bg-sky-500",
  },
  quoted: {
    bg: "bg-amber-50/70",
    border: "border-amber-200",
    accent: "text-amber-700",
    dot: "bg-amber-500",
  },
  won: {
    bg: "bg-emerald-50/60",
    border: "border-emerald-200",
    accent: "text-emerald-700",
    dot: "bg-emerald-500",
  },
  lost: {
    bg: "bg-rose-50/60",
    border: "border-rose-200",
    accent: "text-rose-700",
    dot: "bg-rose-500",
  },
};

// Lifecycle stage → display label + bar color for pipeline-by-stage
const STAGE_LABELS: Record<string, string> = {
  NEW: "New",
  QUOTED: "Quoted",
  AUDIT_SCHEDULED: "Audit scheduled",
  AUDIT_IN_PROGRESS: "Audit in progress",
  CERTIFIED: "Won",
  LOST: "Lost",
};

const STAGE_COLORS: Record<string, string> = {
  NEW: "bg-slate-400",
  QUOTED: "bg-amber-500",
  AUDIT_SCHEDULED: "bg-sky-500",
  AUDIT_IN_PROGRESS: "bg-indigo-500",
  CERTIFIED: "bg-emerald-500",
  LOST: "bg-rose-400",
};

// Manual pipeline status → lifecycle stage (mirrors DealActionPanel pills)
const STATUS_STAGE = {
  new: "NEW",
  qualified: "NEW",
  quoted: "QUOTED",
  won: "CERTIFIED",
  lost: "LOST",
} as const;

export default function DashboardPage() {
  const supabase = createClient();
  const [leads, setLeads] = useState<Lead[]>([]);
  const [quotes, setQuotes] = useState<Quotation[]>([]);
  const [events, setEvents] = useState<QuoteEvent[]>([]);
  const [threadNames, setThreadNames] = useState<Map<string, string>>(new Map());
  const [loading, setLoading] = useState(true);
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [clientFilter, setClientFilter] = useState("");
  const [viewMonth, setViewMonth] = useState(""); // "YYYY-MM"
  const [viewYear, setViewYear] = useState(""); // "YYYY"

  const load = useCallback(async () => {
    // Don't toggle `loading` here — realtime events call load() too, and
    // flipping it would flash "Loading…" over the table on every change.
    const [leadsRes, quotesRes, eventsRes, threadsRes] = await Promise.all([
      supabase
        .from("leads")
        .select("*")
        .order("last_contacted_at", { ascending: false, nullsFirst: false }),
      supabase.from("quotations").select("*").order("created_at", { ascending: false }),
      supabase.from("quote_events").select("*"),
      supabase
        .from("email_threads")
        .select("lead_id,client_name,last_message_at")
        .not("client_name", "is", null)
        .order("last_message_at", { ascending: false }),
    ]);
    setLeads((leadsRes.data as Lead[] | null) ?? []);
    setQuotes((quotesRes.data as Quotation[] | null) ?? []);
    setEvents((eventsRes.data as QuoteEvent[] | null) ?? []);
    // Latest named thread per lead wins — that's the client's display name
    const names = new Map<string, string>();
    for (const t of (threadsRes.data as { lead_id: string; client_name: string }[] | null) ?? []) {
      if (t.client_name && !names.has(t.lead_id)) names.set(t.lead_id, t.client_name);
    }
    setThreadNames(names);
    setLoading(false);
  }, [supabase]);

  useEffect(() => {
    load();
    const channel = supabase
      .channel("dashboard-realtime")
      .on("postgres_changes", { event: "*", schema: "public", table: "leads" }, load)
      .on("postgres_changes", { event: "*", schema: "public", table: "email_messages" }, load)
      .on("postgres_changes", { event: "*", schema: "public", table: "quotations" }, load)
      .on("postgres_changes", { event: "*", schema: "public", table: "quote_events" }, load)
      .on("postgres_changes", { event: "*", schema: "public", table: "email_threads" }, load)
      .subscribe();
    return () => {
      supabase.removeChannel(channel);
    };
  }, [supabase, load]);

  // ---- Period view: scope dashboard data to a month or year -------------
  const periodRange = useMemo(() => {
    if (viewMonth) {
      const [y, m] = viewMonth.split("-").map(Number);
      return { start: new Date(y, m - 1, 1), end: new Date(y, m, 1) };
    }
    if (viewYear) {
      const y = Number(viewYear);
      return { start: new Date(y, 0, 1), end: new Date(y + 1, 0, 1) };
    }
    return null;
  }, [viewMonth, viewYear]);

  const inPeriod = useCallback(
    (iso?: string | null) => {
      if (!periodRange) return true;
      if (!iso) return false;
      const t = new Date(iso).getTime();
      return t >= periodRange.start.getTime() && t < periodRange.end.getTime();
    },
    [periodRange]
  );

  const periodLeads = useMemo(
    () => leads.filter((l) => inPeriod(l.created_at)),
    [leads, inPeriod]
  );
  const periodQuotes = useMemo(
    () => quotes.filter((q) => inPeriod(q.created_at)),
    [quotes, inPeriod]
  );
  const periodEvents = useMemo(
    () => events.filter((e) => inPeriod(e.created_at)),
    [events, inPeriod]
  );

  // Years available for the period picker (from lead + quote creation dates)
  const availableYears = useMemo(() => {
    const years = new Set<number>();
    for (const l of leads) if (l.created_at) years.add(new Date(l.created_at).getFullYear());
    for (const q of quotes) if (q.created_at) years.add(new Date(q.created_at).getFullYear());
    return [...years].sort((a, b) => b - a);
  }, [leads, quotes]);

  // Client display name: per-conversation override → company → email
  const displayName = (lead: Lead) =>
    threadNames.get(lead.id) ?? lead.company_name ?? lead.contact_email ?? "—";

  const filtered = useMemo(() => {
    const q = clientFilter.trim().toLowerCase();
    return periodLeads.filter((l) => {
      if (statusFilter !== "all" && l.status !== statusFilter) return false;
      if (
        q &&
        !l.company_name?.toLowerCase().includes(q) &&
        !l.contact_email?.toLowerCase().includes(q) &&
        !l.contact_name?.toLowerCase().includes(q) &&
        !threadNames.get(l.id)?.toLowerCase().includes(q)
      )
        return false;
      return true;
    });
  }, [periodLeads, statusFilter, clientFilter, threadNames]);

  const counts = useMemo(() => {
    const c: Record<string, number> = { all: periodLeads.length };
    for (const s of STATUS_OPTIONS) c[s] = periodLeads.filter((l) => l.status === s).length;
    return c;
  }, [periodLeads]);

  // The quote that counts per client: an ACCEPTED (won) quote always wins —
  // otherwise the ★ selected one, else the most recent non-draft. Without
  // this, a win on an older quote is hidden by a newer sent quote.
  const chosenQuotes = useMemo(() => {
    const byLead = new Map<string, Quotation[]>();
    for (const q of periodQuotes) {
      const list = byLead.get(q.lead_id) ?? [];
      list.push(q);
      byLead.set(q.lead_id, list);
    }
    const chosen: Quotation[] = [];
    for (const list of byLead.values()) {
      const sorted = [...list].sort(
        (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
      );
      const sel =
        sorted.find((q) => q.status === "ACCEPTED") ??
        sorted.find((q) => q.is_active) ??
        sorted.find((q) => q.status !== "DRAFT");
      if (sel) chosen.push(sel);
    }
    return chosen;
  }, [periodQuotes]);

  // Total value of won (ACCEPTED) quotes in the current period view
  const wonValue = useMemo(
    () =>
      chosenQuotes
        .filter((q) => q.status === "ACCEPTED")
        .reduce((s, q) => s + Number(q.total_amount || 0), 0),
    [chosenQuotes]
  );

  // ---- Quote analytics ----
  const analytics = useMemo(() => {
    const live = chosenQuotes.filter((q) => q.status !== "DRAFT");
    const totalQuoted = live.reduce((s, q) => s + Number(q.total_amount || 0), 0);
    const decided = chosenQuotes.filter((q) => q.status === "ACCEPTED" || q.status === "REJECTED");
    const accepted = chosenQuotes.filter((q) => q.status === "ACCEPTED");
    const acceptanceRate = decided.length ? Math.round((accepted.length / decided.length) * 100) : null;
    const avgDeal = accepted.length
      ? accepted.reduce((s, q) => s + Number(q.total_amount || 0), 0) / accepted.length
      : null;

    // Pipeline by stage: lead count + open quote value per stage
    const leadById = new Map(periodLeads.map((l) => [l.id, l]));
    const byStage = new Map<string, { count: number; value: number }>();
    for (const l of periodLeads) {
      const stage = l.stage ?? l.status ?? "UNKNOWN";
      const cur = byStage.get(stage) ?? { count: 0, value: 0 };
      cur.count++;
      byStage.set(stage, cur);
    }
    for (const q of live) {
      const lead = leadById.get(q.lead_id);
      const stage = lead?.stage ?? lead?.status ?? "UNKNOWN";
      const cur = byStage.get(stage) ?? { count: 0, value: 0 };
      cur.value += Number(q.total_amount || 0);
      byStage.set(stage, cur);
    }
    const pipeline = [...byStage.entries()]
      .map(([stage, v]) => ({ stage, ...v }))
      .sort((a, b) => b.value - a.value);

    // Engagement per quotation
    const engagement = new Map<string, { opens: number; clicks: number }>();
    for (const e of periodEvents) {
      if (!e.quotation_id) continue;
      const cur = engagement.get(e.quotation_id) ?? { opens: 0, clicks: 0 };
      if (e.event_type === "open") cur.opens++;
      else cur.clicks++;
      engagement.set(e.quotation_id, cur);
    }

    return { totalQuoted, acceptanceRate, avgDeal, decidedCount: decided.length, pipeline, engagement };
  }, [chosenQuotes, periodLeads, periodEvents]);

  // ---- Quotes over time: monthly + yearly breakdown ---------------------
  const quoteTimeline = useMemo(() => {
    interface Bucket {
      count: number;
      value: number;
      accepted: number;
      acceptedValue: number;
    }
    const bump = (map: Map<string, Bucket>, key: string, q: Quotation) => {
      const cur = map.get(key) ?? { count: 0, value: 0, accepted: 0, acceptedValue: 0 };
      cur.count++;
      cur.value += Number(q.total_amount || 0);
      if (q.status === "ACCEPTED") {
        cur.accepted++;
        cur.acceptedValue += Number(q.total_amount || 0);
      }
      map.set(key, cur);
    };
    const byMonth = new Map<string, Bucket>();
    const byYear = new Map<string, Bucket>();
    for (const q of chosenQuotes) {
      if (q.status === "DRAFT") continue;
      const d = new Date(q.created_at);
      bump(byMonth, `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`, q);
      bump(byYear, String(d.getFullYear()), q);
    }
    const fmt = (m: Map<string, Bucket>) =>
      [...m.entries()]
        .map(([period, v]) => ({ period, ...v }))
        .sort((a, b) => b.period.localeCompare(a.period));
    return { months: fmt(byMonth), years: fmt(byYear) };
  }, [chosenQuotes]);

  // ---- Quotes & wins by standard and enquiry type ------------------------
  const quoteBreakdown = useMemo(() => {
    interface Bucket {
      count: number;
      value: number;
      accepted: number;
      acceptedValue: number;
      clients: Map<string, string>;
    }
    const leadById = new Map(leads.map((l) => [l.id, l]));
    const bump = (map: Map<string, Bucket>, key: string, q: Quotation) => {
      const cur = map.get(key) ?? { count: 0, value: 0, accepted: 0, acceptedValue: 0, clients: new Map<string, string>() };
      cur.count++;
      cur.value += Number(q.total_amount || 0);
      if (q.status === "ACCEPTED") {
        cur.accepted++;
        cur.acceptedValue += Number(q.total_amount || 0);
      }
      const lead = leadById.get(q.lead_id);
      if (lead) cur.clients.set(lead.id, displayName(lead));
      map.set(key, cur);
    };
    const byStandard = new Map<string, Bucket>();
    const byType = new Map<string, Bucket>();
    for (const q of chosenQuotes) {
      if (q.status === "DRAFT") continue;
      bump(byStandard, q.standard?.trim() || "(no standard)", q);
      bump(byType, q.enquiry_type?.trim() || "(no type)", q);
    }
    const toRows = (m: Map<string, Bucket>) =>
      [...m.entries()]
        .map(([label, v]) => ({ label, ...v, clients: [...v.clients.values()].sort() }))
        .sort((a, b) => b.value - a.value);
    return { standards: toRows(byStandard), types: toRows(byType) };
  }, [chosenQuotes, leads, threadNames]);

  // ---- Pipeline board: leads grouped by status, movable via dropdown ----
  const board = useMemo(() => {
    const map = new Map<string, Lead[]>();
    for (const s of STATUS_OPTIONS) map.set(s, []);
    for (const l of leads) {
      const key = STATUS_OPTIONS.includes(l.status as (typeof STATUS_OPTIONS)[number])
        ? l.status
        : "new";
      map.get(key)!.push(l);
    }
    for (const list of map.values()) {
      list.sort(
        (a, b) =>
          new Date(b.last_contacted_at ?? 0).getTime() -
          new Date(a.last_contacted_at ?? 0).getTime()
      );
    }
    return map;
  }, [leads]);

  const moveLead = useCallback(
    async (leadId: string, status: string) => {
      // Keep lifecycle stage in sync — same mapping as the portal pipeline
      // pills, so Stage column / pipeline analytics / templates agree.
      const stage = STATUS_STAGE[status as keyof typeof STATUS_STAGE];
      setLeads((prev) =>
        prev.map((l) =>
          l.id === leadId ? { ...l, status: status as Lead["status"], stage } : l
        )
      );
      await supabase.from("leads").update({ status, stage }).eq("id", leadId);
      // Winning the deal accepts its quote so win metrics reflect it
      if (status === "won") {
        const { data: leadQuotes } = await supabase
          .from("quotations")
          .select("id, status, is_active, created_at")
          .eq("lead_id", leadId)
          .order("created_at", { ascending: false });
        const qs = leadQuotes ?? [];
        if (!qs.some((q) => q.status === "ACCEPTED")) {
          const target =
            qs.find((q) => q.is_active) ?? qs.find((q) => q.status !== "DRAFT");
          if (target) {
            await supabase
              .from("quotations")
              .update({ status: "ACCEPTED", accepted_at: new Date().toISOString() })
              .eq("id", target.id);
            setQuotes((prev) =>
              prev.map((q) =>
                q.id === target.id
                  ? { ...q, status: "ACCEPTED", accepted_at: new Date().toISOString() }
                  : q
              )
            );
          }
        }
      }
    },
    [supabase]
  );

  // Counted quote per lead (ACCEPTED → ★ → latest non-draft)
  const quoteByLead = useMemo(
    () => new Map(chosenQuotes.map((q) => [q.lead_id, q])),
    [chosenQuotes]
  );

  // Unique standards across each client's non-draft quotes (for the table column)
  const standardsByLead = useMemo(() => {
    const map = new Map<string, Set<string>>();
    for (const q of quotes) {
      const std = q.standard?.trim();
      if (q.status === "DRAFT" || !std) continue;
      const set = map.get(q.lead_id) ?? new Set<string>();
      set.add(std);
      map.set(q.lead_id, set);
    }
    return map;
  }, [quotes]);

  // Export the currently filtered client list as CSV (opens in Excel)
  const exportCsv = () => {
    const esc = (v: unknown) => {
      const s = v == null ? "" : String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const header = [
      "Client", "Company", "Standards", "Email", "Phone",
      "Status", "Stage", "Quote status", "Quote value", "Created", "Last contact",
    ];
    const rows = filtered.map((l) => {
      const q = quoteByLead.get(l.id);
      return [
        displayName(l),
        l.company_name ?? "",
        standardsByLead.has(l.id) ? [...standardsByLead.get(l.id)!].join(", ") : "",
        l.contact_email ?? "",
        l.phone ?? "",
        l.status,
        l.stage ? (STAGE_LABELS[l.stage] ?? l.stage) : "",
        q?.status ?? "",
        q ? Number(q.total_amount || 0) : "",
        l.created_at ? new Date(l.created_at).toLocaleDateString() : "",
        l.last_contacted_at ? new Date(l.last_contacted_at).toLocaleDateString() : "",
      ].map(esc).join(",");
    });
    const csv = "﻿" + [header.map(esc).join(","), ...rows].join("\r\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `clients-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  // ---- Follow-up reminders: active leads with no contact in STALE_DAYS ----
  const needsAttention = useMemo(() => {
    const cutoff = Date.now() - STALE_DAYS * 86400000;
    return leads
      .filter((l) => !["won", "lost"].includes(l.status))
      .filter((l) => !l.last_contacted_at || new Date(l.last_contacted_at).getTime() < cutoff)
      .sort(
        (a, b) =>
          new Date(a.last_contacted_at ?? 0).getTime() -
          new Date(b.last_contacted_at ?? 0).getTime()
      );
  }, [leads]);

  return (
    <div className="min-h-screen bg-slate-100">
      <header className="flex items-center justify-between px-5 py-3 bg-slate-900 text-white shadow">
        <div className="flex items-center gap-3">
          <span className="text-lg">📊</span>
          <div>
            <h1 className="font-semibold leading-tight">Client Dashboard</h1>
            <p className="text-[11px] text-slate-400">KGS Africa · Audit CRM</p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Link
            href="/portal"
            className="text-sm font-medium px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 transition-colors"
          >
            Open inbox →
          </Link>
          <SignOutButton />
        </div>
      </header>

      <main className="max-w-6xl mx-auto p-6 space-y-5">
        {/* Summary cards */}
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
          {(["all", ...STATUS_OPTIONS] as const).map((s) => {
            const theme = CARD_THEMES[s];
            const active = statusFilter === s;
            return (
              <button
                key={s}
                onClick={() => setStatusFilter(s)}
                className={`relative rounded-xl border p-3 text-left transition-all hover:-translate-y-0.5 hover:shadow-md ${
                  active
                    ? `${theme.bg} ${theme.border} ring-2 ring-offset-1 ${theme.accent.replace("text-", "ring-")}`
                    : "border-slate-200 bg-white hover:border-slate-300"
                }`}
              >
                <span
                  className={`absolute left-3 top-3 h-2 w-2 rounded-full ${theme.dot}`}
                />
                <div className={`text-2xl font-bold pl-4 ${theme.accent}`}>
                  {counts[s] ?? 0}
                </div>
                <div className="text-[11px] font-semibold uppercase tracking-wide text-slate-500 pl-4 mt-0.5">
                  {s === "all" ? "All clients" : s}
                </div>
                {s === "won" && wonValue > 0 && (
                  <div className="text-[11px] font-bold text-emerald-600 pl-4 mt-0.5">
                    {formatZAR(wonValue)} won
                  </div>
                )}
              </button>
            );
          })}
        </div>

        {/* Quote analytics */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          {(
            [
              ["bg-indigo-500", "Total quoted", formatZAR(analytics.totalQuoted), `${chosenQuotes.filter((q) => q.status !== "DRAFT").length} client quotes counted`],
              ["bg-emerald-500", "Acceptance rate", analytics.acceptanceRate != null ? `${analytics.acceptanceRate}%` : "—", `${analytics.decidedCount} decided quotes`],
              ["bg-violet-500", "Avg accepted deal", analytics.avgDeal != null ? formatZAR(Math.round(analytics.avgDeal)) : "—", "per won quote"],
              ["bg-amber-500", "Open pipeline value", formatZAR(chosenQuotes.filter((q) => q.status === "SENT").reduce((s, q) => s + Number(q.total_amount || 0), 0)), `${chosenQuotes.filter((q) => q.status === "SENT").length} awaiting response`],
            ] as const
          ).map(([dot, label, value, sub]) => (
            <div
              key={label}
              className="rounded-xl border border-slate-200 bg-white p-4"
            >
              <div className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-slate-400">
                <span className={`h-1.5 w-1.5 rounded-full ${dot}`} />
                {label}
              </div>
              <div className="text-2xl font-bold text-slate-900 mt-1">{value}</div>
              <div className="text-xs text-slate-400 mt-0.5">{sub}</div>
            </div>
          ))}
        </div>

        {/* Quotes by month / year */}
        {(quoteTimeline.months.length > 0 || quoteTimeline.years.length > 0) && (
          <div className="bg-white border border-slate-200 rounded-xl p-4">
            <h3 className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 mb-3">
              Quotes & wins by period
            </h3>
            <div className="grid sm:grid-cols-2 gap-4">
              {(
                [
                  ["By month", quoteTimeline.months],
                  ["By year", quoteTimeline.years],
                ] as const
              ).map(([title, rows]) => (
                <div key={title}>
                  <div className="text-xs font-semibold text-slate-500 mb-1.5">{title}</div>
                  <div className="space-y-1">
                    {rows.map((r) => (
                      <div
                        key={r.period}
                        className="flex items-center justify-between gap-2 text-xs border-b border-slate-50 pb-1"
                      >
                        <span className="font-medium text-slate-700 w-16 shrink-0">
                          {r.period}
                        </span>
                        <span className="text-slate-500 flex-1">
                          {r.count} quote{r.count === 1 ? "" : "s"}
                          {r.accepted > 0 && (
                            <span className="text-emerald-600">
                              {" "}· {r.accepted} won ({formatZAR(r.acceptedValue)})
                            </span>
                          )}
                        </span>
                        <span className="font-semibold text-slate-800 shrink-0">
                          {formatZAR(r.value)}
                        </span>
                      </div>
                    ))}
                    {rows.length === 0 && (
                      <p className="text-xs text-slate-400">No quotations</p>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Quotes & wins by standard / enquiry type */}
        {(quoteBreakdown.standards.length > 0 || quoteBreakdown.types.length > 0) && (
          <div className="bg-white border border-slate-200 rounded-xl p-4">
            <h3 className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 mb-3">
              Quotes & wins by standard / type
            </h3>
            <div className="grid sm:grid-cols-2 gap-4">
              {(
                [
                  ["By standard", quoteBreakdown.standards],
                  ["By enquiry type", quoteBreakdown.types],
                ] as const
              ).map(([title, rows]) => (
                <div key={title}>
                  <div className="text-xs font-semibold text-slate-500 mb-1.5">{title}</div>
                  <div className="space-y-1">
                    {rows.map((r) => (
                      <div
                        key={r.label}
                        className="flex items-center justify-between gap-2 text-xs border-b border-slate-50 pb-1"
                      >
                        <span className="font-medium text-slate-700 flex-1 min-w-0">
                          <span className="block truncate">{r.label}</span>
                          {r.clients.length > 0 && (
                            <span className="block text-[10px] font-normal text-slate-400 truncate">
                              {r.clients.slice(0, 4).join(", ")}
                              {r.clients.length > 4 ? ` +${r.clients.length - 4} more` : ""}
                            </span>
                          )}
                        </span>
                        <span className="text-slate-500 shrink-0">
                          {r.count} ·{" "}
                          {r.accepted > 0 ? (
                            <span className="text-emerald-600">
                              {r.accepted} won ({formatZAR(r.acceptedValue)})
                            </span>
                          ) : (
                            "0 won"
                          )}
                        </span>
                        <span className="font-semibold text-slate-800 shrink-0 w-24 text-right">
                          {formatZAR(r.value)}
                        </span>
                      </div>
                    ))}
                    {rows.length === 0 && (
                      <p className="text-xs text-slate-400">No quotations</p>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Pipeline by stage */}
        {analytics.pipeline.length > 0 && (
          <div className="bg-white border border-slate-200 rounded-xl p-4">
            <h3 className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 mb-3">
              Pipeline by stage
            </h3>
            <div className="space-y-2">
              {analytics.pipeline.map(({ stage, count, value }) => {
                const max = Math.max(...analytics.pipeline.map((p) => p.value), 1);
                const bar = STAGE_COLORS[stage] ?? "bg-blue-500/80";
                return (
                  <div key={stage} className="flex items-center gap-3">
                    <span className="w-36 shrink-0 text-xs font-medium text-slate-600 truncate">
                      <span className={`inline-block h-2 w-2 rounded-full mr-1.5 ${bar}`} />
                      {STAGE_LABELS[stage] ?? stage}{" "}
                      <span className="text-slate-400">({count})</span>
                    </span>
                    <div className="flex-1 h-5 bg-slate-100 rounded-md overflow-hidden">
                      <div
                        className={`h-full ${bar} rounded-md`}
                        style={{ width: `${Math.max((value / max) * 100, value > 0 ? 4 : 0)}%` }}
                      />
                    </div>
                    <span className="w-24 shrink-0 text-right text-xs font-semibold text-slate-700">
                      {formatZAR(value)}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Pipeline board */}
        <div>
          <h3 className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 mb-3">
            Pipeline board
          </h3>
          <div className="flex gap-3 overflow-x-auto pb-2">
            {STATUS_OPTIONS.map((status) => {
              const cards = board.get(status) ?? [];
              return (
                <div
                  key={status}
                  className="w-64 shrink-0 bg-slate-200/60 rounded-xl p-2.5 flex flex-col max-h-[480px]"
                >
                  <div className="flex items-center justify-between px-1.5 pb-2">
                    <span className="text-xs font-semibold text-slate-600 capitalize">
                      {status}
                    </span>
                    <span className="text-[11px] font-bold text-slate-500 bg-white/70 rounded-full px-2 py-0.5">
                      {cards.length}
                    </span>
                  </div>
                  <div className="space-y-2 overflow-y-auto">
                    {cards.map((lead) => (
                      <div
                        key={lead.id}
                        className="bg-white rounded-lg border border-slate-200 p-3 shadow-sm"
                      >
                        <div className="text-sm font-medium text-slate-900 truncate">
                          {displayName(lead)}
                        </div>
                        <div className="text-[11px] text-slate-500 truncate mt-0.5">
                          {lead.contact_name} · {lead.contact_email}
                        </div>
                        <div className="flex items-center justify-between mt-2">
                          <span className="text-[10px] text-slate-400">
                            {lead.last_contacted_at
                              ? `${Math.max(0, Math.floor((Date.now() - new Date(lead.last_contacted_at).getTime()) / 86400000))}d ago`
                              : "no contact"}
                          </span>
                          <select
                            value={lead.status}
                            onChange={(e) => moveLead(lead.id, e.target.value)}
                            className="text-[10px] border border-slate-200 rounded px-1 py-0.5 bg-slate-50 text-slate-600"
                          >
                            {STATUS_OPTIONS.map((s) => (
                              <option key={s} value={s}>
                                {s}
                              </option>
                            ))}
                          </select>
                        </div>
                      </div>
                    ))}
                    {cards.length === 0 && (
                      <p className="text-[11px] text-slate-400 text-center py-4">Empty</p>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* Needs attention */}
        {needsAttention.length > 0 && (
          <div className="bg-amber-50 border border-amber-200 rounded-xl p-4">
            <h3 className="text-[11px] font-semibold uppercase tracking-wider text-amber-600 mb-3">
              ⚠ Needs follow-up — no contact in {STALE_DAYS}+ days ({needsAttention.length})
            </h3>
            <div className="flex flex-wrap gap-2">
              {needsAttention.slice(0, 12).map((lead) => (
                <Link
                  key={lead.id}
                  href="/portal"
                  className="text-xs bg-white border border-amber-200 rounded-lg px-3 py-1.5 hover:border-amber-400 transition-colors"
                  title={`${displayName(lead)} · last contact ${
                    lead.last_contacted_at
                      ? new Date(lead.last_contacted_at).toLocaleDateString()
                      : "never"
                  }`}
                >
                  {displayName(lead)}
                  <span className="ml-1.5 text-amber-600 font-medium">
                    {lead.last_contacted_at
                      ? `${Math.floor((Date.now() - new Date(lead.last_contacted_at).getTime()) / 86400000)}d`
                      : "never"}
                  </span>
                </Link>
              ))}
              {needsAttention.length > 12 && (
                <span className="text-xs text-amber-700 self-center">
                  +{needsAttention.length - 12} more
                </span>
              )}
            </div>
          </div>
        )}

        {/* Period + filters */}
        <div className="flex flex-wrap items-center gap-3">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
            Period
          </span>
          <input
            type="month"
            value={viewMonth}
            onChange={(e) => {
              setViewMonth(e.target.value);
              if (e.target.value) setViewYear("");
            }}
            className="text-sm border border-slate-300 rounded-lg px-3 py-2 bg-white"
            title="View a specific month"
          />
          <select
            value={viewYear}
            onChange={(e) => {
              setViewYear(e.target.value);
              if (e.target.value) setViewMonth("");
            }}
            className="text-sm border border-slate-300 rounded-lg px-3 py-2 bg-white"
            title="View a specific year"
          >
            <option value="">All years</option>
            {availableYears.map((y) => (
              <option key={y} value={y}>
                {y}
              </option>
            ))}
          </select>
          {(viewMonth || viewYear) && (
            <button
              onClick={() => {
                setViewMonth("");
                setViewYear("");
              }}
              className="text-xs font-medium px-3 py-2 rounded-lg border border-slate-300 text-slate-600 hover:bg-slate-50"
            >
              All time
            </button>
          )}
          <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-400 ml-2">
            Status
          </span>
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="text-sm border border-slate-300 rounded-lg px-3 py-2 bg-white"
          >
            <option value="all">All statuses</option>
            {STATUS_OPTIONS.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
          <input
            value={clientFilter}
            onChange={(e) => setClientFilter(e.target.value)}
            placeholder="Search client, contact or email…"
            className="flex-1 min-w-56 text-sm border border-slate-300 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-blue-500"
          />
          <button
            onClick={exportCsv}
            className="text-sm font-medium px-4 py-2 rounded-lg border border-slate-300 text-slate-700 bg-white hover:bg-slate-50 transition-colors"
            title="Download the filtered client list as a spreadsheet"
          >
            ⬇ Excel
          </button>
          <span className="text-xs text-slate-500">
            {filtered.length} of {periodLeads.length} clients
            {periodRange && " (in selected period)"}
          </span>
        </div>

        {/* Table */}
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-slate-50 text-left text-[11px] uppercase tracking-wider text-slate-500">
                <th className="px-4 py-3 font-semibold">Client</th>
                <th className="px-4 py-3 font-semibold">Standards</th>
                <th className="px-4 py-3 font-semibold">Amount</th>
                <th className="px-4 py-3 font-semibold">Status</th>
                <th className="px-4 py-3 font-semibold">Stage</th>
                <th className="px-4 py-3 font-semibold">Last communication</th>
              </tr>
            </thead>
            <tbody>
              {loading && (
                <tr>
                  <td colSpan={6} className="px-4 py-10 text-center text-slate-400">
                    Loading…
                  </td>
                </tr>
              )}
              {!loading && filtered.length === 0 && (
                <tr>
                  <td colSpan={6} className="px-4 py-10 text-center text-slate-400">
                    No clients match the current filters
                  </td>
                </tr>
              )}
              {filtered.map((lead) => (
                <tr
                  key={lead.id}
                  className="border-t border-slate-100 hover:bg-slate-50 transition-colors"
                >
                  <td className="px-4 py-3">
                    <div className="font-medium text-slate-900">
                      {displayName(lead)}
                    </div>
                    <div className="text-xs text-slate-400">{lead.contact_email}</div>
                  </td>
                  <td className="px-4 py-3 text-slate-600">
                    {(() => {
                      const set = standardsByLead.get(lead.id);
                      return set?.size ? [...set].join(", ") : "—";
                    })()}
                  </td>
                  <td className="px-4 py-3">
                    {(() => {
                      const q = quoteByLead.get(lead.id);
                      return q ? (
                        <span
                          className={`text-xs font-semibold ${
                            q.status === "ACCEPTED" ? "text-emerald-600" : "text-slate-700"
                          }`}
                        >
                          {formatZAR(Number(q.total_amount || 0))}
                        </span>
                      ) : (
                        <span className="text-xs text-slate-400">—</span>
                      );
                    })()}
                  </td>
                  <td className="px-4 py-3">
                    <select
                      value={lead.status}
                      onChange={(e) => moveLead(lead.id, e.target.value)}
                      className={`text-[11px] font-medium px-2 py-1 rounded-full capitalize border-0 cursor-pointer ${
                        STATUS_STYLES[lead.status] ?? "bg-slate-100 text-slate-600"
                      }`}
                    >
                      {STATUS_OPTIONS.map((s) => (
                        <option key={s} value={s}>
                          {s}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td className="px-4 py-3">
                    <span className="text-xs text-slate-500">
                      {lead.stage ? (STAGE_LABELS[lead.stage] ?? lead.stage) : "—"}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-slate-600">
                    {lead.last_contacted_at
                      ? new Date(lead.last_contacted_at).toLocaleString()
                      : "Never"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {/* Recent quotations with engagement */}
        {periodQuotes.length > 0 && (
          <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
            <div className="px-4 py-3 border-b border-slate-100">
              <h3 className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">
                Recent quotations — email engagement
              </h3>
            </div>
            <table className="w-full text-sm">
              <thead>
                <tr className="bg-slate-50 text-left text-[11px] uppercase tracking-wider text-slate-500">
                  <th className="px-4 py-2.5 font-semibold">Quote</th>
                  <th className="px-4 py-2.5 font-semibold">Client</th>
                  <th className="px-4 py-2.5 font-semibold">Amount</th>
                  <th className="px-4 py-2.5 font-semibold">Status</th>
                  <th className="px-4 py-2.5 font-semibold">Opens</th>
                  <th className="px-4 py-2.5 font-semibold">Link clicks</th>
                  <th className="px-4 py-2.5 font-semibold">Created</th>
                  <th className="px-4 py-2.5 font-semibold">Sent</th>
                </tr>
              </thead>
              <tbody>
                {periodQuotes.slice(0, 10).map((q) => {
                  const lead = leads.find((l) => l.id === q.lead_id);
                  const eng = analytics.engagement.get(q.id) ?? { opens: 0, clicks: 0 };
                  return (
                    <tr key={q.id} className="border-t border-slate-100">
                      <td className="px-4 py-2.5 font-mono text-xs text-slate-700">
                        {q.is_active && <span title="Selected for follow-up">★ </span>}
                        {q.quote_number}
                      </td>
                      <td className="px-4 py-2.5 text-slate-600">
                        {lead ? displayName(lead) : "—"}
                      </td>
                      <td className="px-4 py-2.5 text-slate-700">
                        {formatZAR(q.total_amount)}
                      </td>
                      <td className="px-4 py-2.5">
                        <span
                          className={`text-[11px] font-medium px-2 py-0.5 rounded-full ${
                            q.status === "ACCEPTED"
                              ? "bg-emerald-100 text-emerald-700"
                              : q.status === "SENT"
                                ? "bg-blue-100 text-blue-700"
                                : "bg-slate-100 text-slate-600"
                          }`}
                        >
                          {q.status}
                        </span>
                      </td>
                      <td className="px-4 py-2.5 text-slate-600">{eng.opens}</td>
                      <td className="px-4 py-2.5 text-slate-600">{eng.clicks}</td>
                      <td className="px-4 py-2.5 text-xs text-slate-400">
                        {q.created_at
                          ? new Date(q.created_at).toLocaleDateString()
                          : "—"}
                      </td>
                      <td className="px-4 py-2.5 text-xs text-slate-400">
                        {q.sent_at ? new Date(q.sent_at).toLocaleDateString() : "—"}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </main>
    </div>
  );
}
