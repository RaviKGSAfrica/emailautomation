"use client";

import { useState } from "react";
import type { Lead, EmailThread } from "@/lib/types";

interface Props {
  leads: Lead[];
  threads: EmailThread[];
  lastActivity?: Record<string, string>;
  selectedLead: Lead | null;
  selectedThread: EmailThread | null;
  onSelectLead: (lead: Lead) => void;
  onSelectThread: (thread: EmailThread) => void;
  onDeleteLead?: (lead: Lead) => void;
  onDeleteThread?: (thread: EmailThread) => void;
  onDeleteLeads?: (leads: Lead[]) => void;
}

const STAGE_COLORS: Record<string, string> = {
  new: "bg-slate-100 text-slate-600",
  qualified: "bg-blue-100 text-blue-700",
  quoted: "bg-amber-100 text-amber-700",
  won: "bg-emerald-100 text-emerald-700",
  lost: "bg-rose-100 text-rose-700",
};

function initials(name: string) {
  return name
    .split(/\s+/)
    .map((w) => w[0])
    .slice(0, 2)
    .join("")
    .toUpperCase();
}

const AVATAR_COLORS = [
  "bg-indigo-500",
  "bg-emerald-500",
  "bg-amber-500",
  "bg-rose-500",
  "bg-sky-500",
  "bg-violet-500",
];

function avatarColor(seed: string) {
  let h = 0;
  for (const c of seed) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return AVATAR_COLORS[h % AVATAR_COLORS.length];
}

export default function ThreadList({
  leads,
  threads,
  lastActivity = {},
  selectedLead,
  selectedThread,
  onSelectLead,
  onSelectThread,
  onDeleteLead,
  onDeleteThread,
  onDeleteLeads,
}: Props) {
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const toggle = (id: string) =>
    setChecked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const checkedLeads = leads.filter((l) => checked.has(l.id));
  const allChecked = leads.length > 0 && checked.size === leads.length;
  return (
    <aside className="w-80 shrink-0 border-r border-slate-200 bg-white flex flex-col">
      {/* Leads folder */}
      <div className="px-4 py-3 border-b border-slate-100">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
            Leads & Inboxes
          </h2>
          {onDeleteLeads && leads.length > 0 && (
            <label className="flex items-center gap-1.5 text-[11px] text-slate-500 cursor-pointer">
              <input
                type="checkbox"
                checked={allChecked}
                onChange={() =>
                  setChecked(allChecked ? new Set() : new Set(leads.map((l) => l.id)))
                }
                className="accent-blue-600"
              />
              All
            </label>
          )}
        </div>
        {checkedLeads.length > 0 && onDeleteLeads && (
          <div className="mt-2 flex items-center gap-2">
            <span className="text-[11px] font-medium text-slate-600">
              {checkedLeads.length} selected
            </span>
            <button
              onClick={() => {
                onDeleteLeads(checkedLeads);
                setChecked(new Set());
              }}
              className="text-[11px] font-medium px-2 py-1 rounded-md bg-red-600 text-white hover:bg-red-500"
            >
              🗑 Delete
            </button>
            <button
              onClick={() => setChecked(new Set())}
              className="text-[11px] text-slate-500 hover:text-slate-700"
            >
              Clear
            </button>
          </div>
        )}
      </div>
      <div className="flex-1 overflow-y-auto">
        {leads.length === 0 && (
          <p className="px-4 py-6 text-sm text-slate-400">
            No leads yet — click <strong>Sync inbox</strong> to pull emails.
          </p>
        )}
        {leads.map((lead) => {
          const active = selectedLead?.id === lead.id;
          return (
            <div
              key={lead.id}
              onClick={() => onSelectLead(lead)}
              className={`w-full flex items-center gap-3 px-4 py-3 text-left border-b border-slate-50 transition-colors cursor-pointer ${
                active ? "bg-blue-50" : "hover:bg-slate-50"
              }`}
            >
              {onDeleteLeads && (
                <input
                  type="checkbox"
                  checked={checked.has(lead.id)}
                  onChange={() => toggle(lead.id)}
                  onClick={(e) => e.stopPropagation()}
                  className="accent-blue-600 shrink-0"
                />
              )}
              <span
                className={`h-9 w-9 shrink-0 rounded-full ${avatarColor(
                  lead.company_name
                )} text-white text-xs font-bold flex items-center justify-center`}
              >
                {initials(lead.company_name || lead.contact_email || "?")}
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex items-center justify-between gap-2">
                  <span
                    className={`truncate text-sm ${
                      active ? "font-semibold text-slate-900" : "font-medium text-slate-700"
                    }`}
                  >
                    {lead.company_name || lead.contact_email}
                  </span>
                  <span
                    className={`shrink-0 text-[10px] font-medium px-1.5 py-0.5 rounded-full ${
                      STAGE_COLORS[lead.status] ?? "bg-slate-100 text-slate-600"
                    }`}
                  >
                    {lead.stage ?? lead.status}
                  </span>
                </span>
                <span className="block truncate text-xs text-slate-500">
                  {lead.contact_email}
                </span>
                <span className="block text-[10px] text-slate-400 mt-0.5">
                  {lastActivity[lead.id]
                    ? `Last email ${new Date(lastActivity[lead.id]).toLocaleString()}`
                    : "No emails yet"}
                </span>
              </span>
              {onDeleteLead && (
                <span
                  role="button"
                  title="Delete lead and all linked records"
                  onClick={(e) => {
                    e.stopPropagation();
                    onDeleteLead(lead);
                  }}
                  className="shrink-0 text-slate-300 hover:text-red-500 text-sm px-1"
                >
                  🗑
                </span>
              )}
            </div>
          );
        })}
      </div>

      {/* Threads folder */}
      {selectedLead && (
        <>
          <div className="px-4 py-3 border-y border-slate-100 bg-slate-50">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
              Conversations
            </h2>
          </div>
          <div className="max-h-56 overflow-y-auto">
            {threads.length === 0 && (
              <p className="px-4 py-4 text-xs text-slate-400">No conversations yet</p>
            )}
            {threads.map((thread) => {
              const active = selectedThread?.id === thread.id;
              return (
                <div
                  key={thread.id}
                  onClick={() => onSelectThread(thread)}
                  className={`w-full px-4 py-2.5 text-left border-b border-slate-50 cursor-pointer flex items-center gap-2 ${
                    active ? "bg-blue-50 border-l-2 border-l-blue-600" : "hover:bg-slate-50"
                  }`}
                >
                  <span className="min-w-0 flex-1">
                    {thread.client_name && (
                      <span className="block truncate text-[10px] font-semibold text-violet-600">
                        {thread.client_name}
                      </span>
                    )}
                    <span className="block truncate text-sm font-medium text-slate-800">
                      {thread.subject}
                    </span>
                    <span className="block text-[11px] text-slate-400">
                      {new Date(thread.last_message_at).toLocaleString()}
                    </span>
                  </span>
                  {onDeleteThread && (
                    <span
                      role="button"
                      title="Delete conversation"
                      onClick={(e) => {
                        e.stopPropagation();
                        onDeleteThread(thread);
                      }}
                      className="shrink-0 text-slate-300 hover:text-red-500 text-xs px-1"
                    >
                      🗑
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}
    </aside>
  );
}
