import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";

export interface SyncedAttachment {
  filename: string;
  contentType: string;
  size: number;
  content: Buffer;
}

export interface SyncedEmail {
  messageId: string | null;
  fromAddress: string;
  fromName: string | null;
  toAddress: string;
  subject: string;
  date: Date;
  text: string | null;
  html: string | null;
  attachments: SyncedAttachment[];
}

// Connects to the configured IMAP mailbox (mail.kgsafrica.com:993) and returns
// messages from the given folder. Pass limit=undefined to fetch the entire folder.
// Pass seqRange (e.g. "1:200") to fetch an explicit IMAP sequence range.
export async function fetchMailboxMessages(
  folder = "INBOX",
  limit?: number,
  seqRange?: string
): Promise<SyncedEmail[]> {
  const client = new ImapFlow({
    host: process.env.IMAP_HOST ?? "mail.kgsafrica.com",
    port: Number(process.env.IMAP_PORT ?? 993),
    secure: true, // SSL/TLS on 993
    auth: {
      user: process.env.IMAP_USER!,
      pass: process.env.IMAP_PASSWORD!,
    },
    logger: false,
  });

  const messages: SyncedEmail[] = [];

  try {
    await client.connect();
    const lock = await client.getMailboxLock(folder);
    try {
      let range = seqRange ?? "1:*";
      if (limit != null && !seqRange) {
        const status = await client.status(folder, { messages: true });
        const total = status ? (status.messages ?? 0) : 0;
        if (total === 0) return [];
        range = `${Math.max(1, total - limit + 1)}:*`;
      }

      for await (const msg of client.fetch(range, { envelope: true, source: true })) {
        if (!msg.source) continue;
        const parsed = await simpleParser(msg.source);

        const fromGroups = parsed.from
          ? Array.isArray(parsed.from)
            ? parsed.from
            : [parsed.from]
          : [];
        const toGroups = parsed.to
          ? Array.isArray(parsed.to)
            ? parsed.to
            : [parsed.to]
          : [];
        const from = fromGroups[0]?.value?.[0];
        const to = toGroups[0]?.value?.[0];
        const date =
          parsed.date instanceof Date
            ? parsed.date
            : parsed.date
              ? new Date(parsed.date)
              : new Date(msg.envelope?.date ?? Date.now());

        messages.push({
          messageId: parsed.messageId ?? null,
          fromAddress: from?.address ?? "",
          fromName: from?.name ?? null,
          toAddress: to?.address ?? "",
          subject: parsed.subject ?? "(no subject)",
          date,
          text: parsed.text ?? null,
          html: typeof parsed.html === "string" ? parsed.html : null,
          attachments: (parsed.attachments ?? [])
            .filter((a) => a.filename && a.content)
            .map((a) => ({
              filename: a.filename!,
              contentType: a.contentType ?? "application/octet-stream",
              size: a.size ?? a.content!.length,
              content: a.content as Buffer,
            })),
        });
      }
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => {});
  }

  return messages;
}

// Lists all mailbox folder paths (e.g. ["INBOX", "INBOX.Sent", "INBOX.Archive"]).
export async function listMailboxFolders(): Promise<string[]> {
  const client = new ImapFlow({
    host: process.env.IMAP_HOST ?? "mail.kgsafrica.com",
    port: Number(process.env.IMAP_PORT ?? 993),
    secure: true,
    auth: {
      user: process.env.IMAP_USER!,
      pass: process.env.IMAP_PASSWORD!,
    },
    logger: false,
  });
  try {
    await client.connect();
    const boxes = await client.list();
    return boxes.map((b) => b.path);
  } finally {
    await client.logout().catch(() => {});
  }
}

// Total number of messages currently in a folder (for backfill progress).
export async function getMailboxMessageCount(folder = "INBOX"): Promise<number> {
  const client = new ImapFlow({
    host: process.env.IMAP_HOST ?? "mail.kgsafrica.com",
    port: Number(process.env.IMAP_PORT ?? 993),
    secure: true,
    auth: {
      user: process.env.IMAP_USER!,
      pass: process.env.IMAP_PASSWORD!,
    },
    logger: false,
  });
  try {
    await client.connect();
    const lock = await client.getMailboxLock(folder);
    try {
      const status = await client.status(folder, { messages: true });
      return status ? (status.messages ?? 0) : 0;
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => {});
  }
}

export async function fetchInboxMessages(limit = 50): Promise<SyncedEmail[]> {
  return fetchMailboxMessages("INBOX", limit);
}
