"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import ThreadList from "@/components/ThreadList";
import ComposeEmail from "@/components/ComposeEmail";
import ConversationView from "@/components/ConversationView";
import DealActionPanel from "@/components/DealActionPanel";
import SignOutButton from "@/components/SignOutButton";
import { createClient } from "@/lib/supabase";
import type { Lead, EmailThread, EmailMessage } from "@/lib/types";

export default function AuditCrmPortal() {
  const supabase = createClient();
  const [leads, setLeads] = useState<Lead[]>([]);
  const [threads, setThreads] = useState<EmailThread[]>([]);
  const [composeOpen, setComposeOpen] = useState(false);
  const [messages, setMessages] = useState<EmailMessage[]>([]);
  const [selectedLead, setSelectedLead] = useState<Lead | null>(null);
  const [selectedThread, setSelectedThread] = useState<EmailThread | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [syncResult, setSyncResult] = useState<string | null>(null);
  const [lastActivity, setLastActivity] = useState<Record<string, string>>({});

  const loadLeads = useCallback(async () => {
    const [leadsRes, threadsRes] = await Promise.all([
      supabase.from("leads").select("*").order("created_at", { ascending: false }),
      supabase.from("email_threads").select("lead_id,last_message_at"),
    ]);
    // Latest email activity per lead (inbound + outbound)
    const map: Record<string, string> = {};
    for (const t of (threadsRes.data as Pick<EmailThread, "lead_id" | "last_message_at">[] | null) ?? []) {
      if (!map[t.lead_id] || t.last_message_at > map[t.lead_id]) {
        map[t.lead_id] = t.last_message_at;
      }
    }
    setLastActivity(map);

    // Sort inbox by most recent email activity
    const sorted = ((leadsRes.data as Lead[] | null) ?? []).sort(
      (a, b) => new Date(map[b.id] ?? 0).getTime() - new Date(map[a.id] ?? 0).getTime()
    );
    setLeads(sorted);
    // Keep the open lead in sync — panel edits (stage, specs, quotes)
    // would otherwise show stale data until re-selecting.
    setSelectedLead((prev) =>
      prev ? (sorted.find((l) => l.id === prev.id) ?? null) : null
    );
  }, [supabase]);

  const loadThreads = useCallback(
    async (leadId: string) => {
      const { data } = await supabase
        .from("email_threads")
        .select("*")
        .eq("lead_id", leadId)
        .order("last_message_at", { ascending: false });
      const list = (data as EmailThread[] | null) ?? [];
      setThreads(list);
      setSelectedThread((prev) =>
        prev && list.some((t) => t.id === prev.id) ? prev : (list[0] ?? null)
      );
    },
    [supabase]
  );

  const loadMessages = useCallback(
    async (threadId: string) => {
      const { data } = await supabase
        .from("email_messages")
        .select("*")
        .eq("thread_id", threadId)
        .order("sent_at", { ascending: true });
      setMessages((data as EmailMessage[] | null) ?? []);
    },
    [supabase]
  );

  const syncInbox = useCallback(async () => {
    setSyncing(true);
    setSyncResult(null);
    try {
      const res = await fetch("/api/emails/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ limit: 50 }),
      });
      const json = await res.json();
      if (!res.ok) {
        setSyncResult(`Sync failed: ${json.error ?? res.status}`);
      } else {
        setSyncResult(
          `Synced ${json.inserted} new / ${json.skipped} duplicate of ${json.fetched} fetched`
        );
        await loadLeads();
        if (selectedLead) loadThreads(selectedLead.id);
      }
    } catch (err) {
      setSyncResult(`Sync failed: ${(err as Error).message}`);
    } finally {
      setSyncing(false);
    }
  }, [loadLeads, loadThreads, selectedLead]);

  // Full mailbox backfill: walks every message oldest → newest in batches,
  // one API call per batch so no single request times out.
  const syncAllMail = useCallback(async () => {
    setSyncing(true);
    setSyncResult(null);
    // Discover the real folder names on the server ("Sent" vs "INBOX.Sent" etc.)
    const folderRes = await fetch("/api/emails/sync");
    const folderJson = await folderRes.json().catch(() => ({}));
    const folders: string[] = folderJson.folders ?? ["INBOX"];
    let totalInserted = 0;
    let totalSkipped = 0;
    try {
      for (const folder of folders) {
        let after = 0;
        let done = false;
        while (!done) {
          const res = await fetch("/api/emails/sync", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ backfill: true, folder, after }),
          });
          const json = await res.json();
          if (!res.ok) {
            setSyncResult(`Backfill failed (${folder}): ${json.error ?? res.status}`);
            return;
          }
          after = json.after;
          done = json.done;
          totalInserted += json.inserted;
          totalSkipped += json.skipped;
          setSyncResult(
            `Backfilling ${folder}… ${after}/${json.total} — ${totalInserted} new so far`
          );
        }
      }
      setSyncResult(
        `Backfill complete: ${totalInserted} new / ${totalSkipped} duplicate`
      );
      await loadLeads();
      if (selectedLead) loadThreads(selectedLead.id);
    } catch (err) {
      setSyncResult(`Backfill failed: ${(err as Error).message}`);
    } finally {
      setSyncing(false);
    }
  }, [loadLeads, loadThreads, selectedLead]);

  useEffect(() => {
    loadLeads();

    const channel = supabase
      .channel("portal-realtime")
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "email_messages" },
        () => {
          if (selectedThread) loadMessages(selectedThread.id);
          loadLeads();
        }
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "email_threads" },
        () => {
          loadLeads();
          if (selectedLead) loadThreads(selectedLead.id);
        }
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [supabase, selectedThread, selectedLead, loadLeads, loadMessages, loadThreads]);

  useEffect(() => {
    if (selectedLead) loadThreads(selectedLead.id);
    else {
      setThreads([]);
      setSelectedThread(null);
    }
  }, [selectedLead, loadThreads]);

  useEffect(() => {
    if (selectedThread) loadMessages(selectedThread.id);
    else setMessages([]);
  }, [selectedThread, loadMessages]);

  const selectLead = (lead: Lead) => {
    setSelectedLead(lead);
    setThreads([]);
    setMessages([]);
    setSelectedThread(null);
  };

  // FK cascades remove threads → messages/notes, and lead → quotes/audits.
  const deleteLead = async (lead: Lead) => {
    const name = lead.company_name || lead.contact_email || "this lead";
    if (
      !confirm(
        `Delete "${name}" and ALL linked records (conversations, emails, notes, quotations, audits)? This cannot be undone.`
      )
    )
      return;
    const res = await fetch("/api/threads/delete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ leadId: lead.id }),
    });
    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      alert(`Delete failed: ${j.error ?? res.status}`);
      return;
    }
    if (selectedLead?.id === lead.id) {
      setSelectedLead(null);
      setThreads([]);
      setMessages([]);
      setSelectedThread(null);
    }
    await loadLeads();
  };

  const deleteLeadsBulk = async (items: Lead[]) => {
    if (
      !confirm(
        `Delete ${items.length} lead(s) and ALL linked records (conversations, emails, notes, quotations, audits)? This cannot be undone.`
      )
    )
      return;
    const res = await fetch("/api/threads/delete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ leadIds: items.map((l) => l.id) }),
    });
    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      alert(`Delete failed: ${j.error ?? res.status}`);
      return;
    }
    if (selectedLead && items.some((l) => l.id === selectedLead.id)) {
      setSelectedLead(null);
      setThreads([]);
      setMessages([]);
      setSelectedThread(null);
    }
    await loadLeads();
  };

  const deleteThread = async (thread: EmailThread) => {
    const isOnlyThread = threads.length <= 1;
    if (
      !confirm(
        `Delete this conversation and all its messages/notes?${
          isOnlyThread
            ? " This is the only conversation — the lead record (and its quotations/audits) will also be removed."
            : ""
        }`
      )
    )
      return;
    const res = await fetch("/api/threads/delete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ threadId: thread.id }),
    });
    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      alert(`Delete failed: ${j.error ?? res.status}`);
      return;
    }
    if (isOnlyThread) {
      // Thread delete already removed it; now remove the empty lead too
      await fetch("/api/threads/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ leadId: thread.lead_id }),
      });
      if (selectedLead?.id === thread.lead_id) {
        setSelectedLead(null);
        setThreads([]);
        setMessages([]);
        setSelectedThread(null);
      }
      await loadLeads();
    } else {
      const remaining = threads.filter((t) => t.id !== thread.id);
      setThreads(remaining);
      if (selectedThread?.id === thread.id) {
        setSelectedThread(remaining[0] ?? null);
        setMessages([]);
      }
    }
  };

  return (
    <div className="flex flex-col h-screen bg-slate-100">
      <header className="flex items-center justify-between px-5 py-3 bg-slate-900 text-white shadow">
        <div className="flex items-center gap-3">
          <span className="text-lg">📬</span>
          <div>
            <h1 className="font-semibold leading-tight">Audit CRM Portal</h1>
            <p className="text-[11px] text-slate-400">KGS Africa · Email automation & audit pipeline</p>
          </div>
        </div>
        <div className="flex items-center gap-3">
          {syncResult && (
            <span className="text-xs text-slate-300 max-w-xs truncate">{syncResult}</span>
          )}
          <button
            onClick={() => setComposeOpen(true)}
            className="text-sm font-medium px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 transition-colors"
          >
            ✉️ New email
          </button>
          <Link
            href="/dashboard"
            className="text-sm font-medium px-4 py-2 rounded-lg bg-slate-700 hover:bg-slate-600 transition-colors"
          >
            Dashboard
          </Link>
          <SignOutButton />
          <button
            onClick={syncInbox}
            disabled={syncing}
            className="text-sm font-medium px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-500 disabled:opacity-50 transition-colors"
          >
            {syncing ? "Syncing…" : "⟳ Sync inbox"}
          </button>
          <button
            onClick={syncAllMail}
            disabled={syncing}
            title="Import the entire mailbox history (INBOX + Sent), oldest first"
            className="text-sm font-medium px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 transition-colors"
          >
            ⤓ Sync all mail
          </button>
        </div>
      </header>
      <div className="flex flex-1 min-h-0">
        <ThreadList
          leads={leads}
          threads={threads}
          lastActivity={lastActivity}
          selectedLead={selectedLead}
          selectedThread={selectedThread}
          onSelectLead={selectLead}
          onSelectThread={setSelectedThread}
          onDeleteLead={deleteLead}
          onDeleteThread={deleteThread}
          onDeleteLeads={deleteLeadsBulk}
        />
        <ConversationView
          thread={selectedThread}
          emails={messages}
          lead={selectedLead}
          onSent={() => selectedThread && loadMessages(selectedThread.id)}
        />
        <DealActionPanel
          lead={selectedLead}
          thread={selectedThread}
          onLeadUpdated={loadLeads}
        />
      </div>

      <ComposeEmail
        open={composeOpen}
        leads={leads}
        onClose={() => setComposeOpen(false)}
        onSent={() => {
          loadLeads();
          if (selectedThread) loadMessages(selectedThread.id);
        }}
      />
    </div>
  );
}
