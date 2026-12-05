"use client";

import { useRef, useState } from "react";
import type { Lead } from "@/lib/types";
import RichTextEditor from "@/components/RichTextEditor";

interface Props {
  open: boolean;
  leads: Lead[];
  onClose: () => void;
  onSent: () => void;
}

interface OutgoingAttachment {
  name: string;
  contentType: string;
  data: string;
}

const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;

function escapeHtml(s: string) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function htmlToPlainText(html: string) {
  const div = document.createElement("div");
  div.innerHTML = html;
  return div.innerText || div.textContent || "";
}

export default function ComposeEmail({ open, leads, onClose, onSent }: Props) {
  const [to, setTo] = useState("");
  const [subject, setSubject] = useState("");
  const [bodyHtml, setBodyHtml] = useState("");
  const [files, setFiles] = useState<OutgoingAttachment[]>([]);
  const [sending, setSending] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  if (!open) return null;

  const reset = () => {
    setTo("");
    setSubject("");
    setBodyHtml("");
    setFiles([]);
  };

  const onPickFiles = (list: FileList | null) => {
    if (!list) return;
    for (const file of Array.from(list)) {
      if (file.size > MAX_ATTACHMENT_BYTES) {
        alert(`${file.name} exceeds the 8 MB limit`);
        continue;
      }
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = reader.result as string;
        setFiles((prev) => [
          ...prev,
          {
            name: file.name,
            contentType: file.type || "application/octet-stream",
            data: dataUrl.split(",")[1] ?? "",
          },
        ]);
      };
      reader.readAsDataURL(file);
    }
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const send = async (format?: "eml", saveOnly = false) => {
    const text = htmlToPlainText(bodyHtml).trim();
    if (!to.trim() || !subject.trim() || !text) return;
    setSending(true);
    try {
      const res = await fetch("/api/emails/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          toEmail: to.trim(),
          subject,
          bodyText: text,
          bodyHtml,
          attachments: files,
          ...(format ? { format } : {}),
          ...(saveOnly ? { saveOnly: true } : {}),
        }),
      });

      if (format === "eml") {
        if (!res.ok) {
          const j = await res.json().catch(() => ({}));
          alert(`Failed: ${j.error ?? res.status}`);
          return;
        }
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `message-${Date.now()}.eml`;
        a.click();
        URL.revokeObjectURL(url);
        return;
      }

      const json = await res.json();
      if (!res.ok) {
        alert(`${saveOnly ? "Save" : "Send"} failed: ${json.error ?? res.status}`);
        return;
      }
      reset();
      onSent();
      onClose();
    } finally {
      setSending(false);
    }
  };

  const contactEmails = [...new Set(leads.map((l) => l.contact_email).filter(Boolean))] as string[];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4">
      <div className="w-full max-w-2xl bg-white rounded-2xl shadow-2xl flex flex-col max-h-[90vh]">
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200">
          <h2 className="font-semibold text-slate-900">New email</h2>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-600 text-xl leading-none">
            ✕
          </button>
        </div>

        <div className="p-5 space-y-3 overflow-y-auto">
          <div>
            <label className="block text-xs font-medium text-slate-500 mb-1">To</label>
            <input
              value={to}
              onChange={(e) => setTo(e.target.value)}
              list="known-contacts"
              placeholder="name@company.com — pick a known contact or type a new address"
              className="w-full text-sm border border-slate-300 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
            <datalist id="known-contacts">
              {contactEmails.map((e) => (
                <option key={e} value={e!} />
              ))}
            </datalist>
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-500 mb-1">Subject</label>
            <input
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              placeholder="Subject"
              className="w-full text-sm border border-slate-300 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-500 mb-1">Message</label>
            <RichTextEditor
              value={bodyHtml}
              onChange={setBodyHtml}
              placeholder="Write your email…"
            />
          </div>

          {files.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {files.map((f, i) => (
                <span
                  key={`${f.name}-${i}`}
                  className="text-[11px] bg-slate-100 border border-slate-200 rounded-md px-2 py-1 flex items-center gap-1.5"
                >
                  📎 {f.name}
                  <button
                    type="button"
                    className="text-slate-400 hover:text-rose-500"
                    onClick={() => setFiles((p) => p.filter((_, j) => j !== i))}
                  >
                    ✕
                  </button>
                </span>
              ))}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between px-5 py-4 border-t border-slate-200">
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="text-sm px-3 py-2 rounded-lg border border-slate-300 text-slate-600 hover:bg-slate-50"
          >
            📎 Attach
          </button>
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={(e) => onPickFiles(e.target.files)}
          />
          <div className="flex gap-2">
            <button
              onClick={() => send("eml")}
              disabled={sending || !htmlToPlainText(bodyHtml).trim() || !to.trim() || !subject.trim()}
              title="Download as .eml to send from your own mailbox"
              className="text-sm px-4 py-2 rounded-lg border border-slate-300 text-slate-600 hover:bg-slate-50 disabled:opacity-50"
            >
              Download .eml
            </button>
            <button
              onClick={() => send(undefined, true)}
              disabled={sending || !htmlToPlainText(bodyHtml).trim() || !to.trim() || !subject.trim()}
              title="Store this email in the CRM as a sent record — nothing is actually emailed"
              className="text-sm px-5 py-2 rounded-lg bg-blue-600 text-white font-medium hover:bg-blue-700 disabled:opacity-50"
            >
              {sending ? "Saving…" : "Save"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
