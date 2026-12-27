import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import type { TableReads } from '@goodvibes/kernel';
import type { MailContent } from './mail-content.ts';
import { sanitizeMimeContentType, sanitizeMimeFilename, type ImapPart } from './mime.ts';

/**
 * What a fetched mail has attached. The list is kept with the mail; the files stay in the mail account until somebody
 * opens one, and `place` tells where it lies there.
 */
export type AttachmentPlace =
  | { readonly in: 'imap'; readonly section: string; readonly encoding: string }
  | { readonly in: 'gmail'; readonly mail: string; readonly part: string }
  /**
   * `index`: which of the attachments of the mail it is. `link`: the address of a file kept online that the mail only
   * points to; null when Outlook did not tell it.
   */
  | { readonly in: 'outlook'; readonly mail: string; readonly attachment: string; readonly index: number; readonly link?: string | null };

export interface ReceivedAttachment {
  readonly filename: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly place: AttachmentPlace;
  /** Before which character of the text it stands in the mail; missing for one behind the text. */
  readonly textAt?: number | undefined;
}

/** What a mail has attached; it is looked up later where the mail service did not say at once. */
export type MailAttachments = readonly ReceivedAttachment[] | 'not known';

/** An attachment as it is listed with its mail. */
export interface ListedAttachment {
  readonly id: string;
  readonly emailId: string;
  readonly filename: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly createdAt: number;
  /** Before which character of the text it stands in the mail; missing for one behind the text. */
  readonly textAt?: number | undefined;
  /** Where the file is when it is kept online and the mail only points to it. */
  readonly link?: string | undefined;
}

/** A name for a file that came without one. */
function nameFor(contentType: string): string {
  const type = contentType.split(';', 1)[0]!;
  if (type === 'text/calendar') return 'invite.ics';
  if (type === 'message/rfc822') return 'mail.eml';
  const ending = type === 'image/jpeg' ? 'jpg'
    : type === 'image/svg+xml' ? 'svg'
    : /^(?:image|audio|video|application)\/([a-z0-9]{2,5})$/.exec(type)?.[1];
  return `${type.startsWith('image/') ? 'image' : 'attachment'}${ending ? `.${ending}` : ''}`;
}

export function receivedAttachment(raw: {
  readonly filename?: string | undefined;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly place: AttachmentPlace;
}): ReceivedAttachment {
  // Marks that turn the direction of writing can make "gpj.exe" look like "exe.jpg".
  const clean = (text: string): string => text.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim();
  const contentType = sanitizeMimeContentType(clean(raw.contentType));
  const filename = clean(raw.filename ?? '');
  return {
    filename: filename ? sanitizeMimeFilename(filename) : nameFor(contentType),
    contentType,
    sizeBytes: Math.max(0, Math.floor(raw.sizeBytes) || 0),
    place: raw.place,
  };
}

/** The files of a mail with their places in its text. */
export function placedAttachments<P>({ text, hasText, files }: MailContent<P>, listed: (part: P) => ReceivedAttachment): ReceivedAttachment[] {
  return files.map(({ part, at }) => ({ ...listed(part), ...(hasText && at < text.length ? { textAt: at } : {}) }));
}

export function attachmentsInImapMail(content: MailContent<ImapPart>): ReceivedAttachment[] {
  return placedAttachments(content, (part) => receivedAttachment({
    filename: part.filename,
    contentType: `${part.type}${part.charset ? `; charset=${part.charset}` : ''}`,
    // The server tells the size as base64: lines of 78 characters with their ends, and four characters for three bytes.
    sizeBytes: part.encoding === 'base64' ? ((part.size - 2 * Math.floor((part.size - 1) / 78)) * 3) / 4 : part.size,
    place: { in: 'imap', section: part.section, encoding: part.encoding },
  }));
}

/** Keep the list of what a mail has attached, beside files that were added to it here. Of a list that is known already only the places in the text change. */
export function keepReceivedAttachments(db: Database, emailId: string, attachments: readonly ReceivedAttachment[]): void {
  if (attachments.length === 0) return;
  const known = db.query<{ readonly id: string; readonly place: string }, [string]>(
    'SELECT id, remote_place AS place FROM mod_email_attachments WHERE email_id = ? AND remote_place IS NOT NULL',
  ).all(emailId);
  if (known.length > 0) {
    // The same file can have got another link since. A mail can have thousands of files, so each is looked up only once.
    const withoutLink = (place: AttachmentPlace): string => JSON.stringify({ ...place, link: undefined });
    const now = new Map(attachments.map(({ place, textAt }) => [withoutLink(place), textAt ?? null]));
    const move = db.query('UPDATE mod_email_attachments SET text_at = ? WHERE id = ?');
    for (const { id, place } of known) {
      const textAt = now.get(withoutLink(JSON.parse(place) as AttachmentPlace));
      if (textAt !== undefined) move.run(textAt, id);
    }
    return;
  }
  const insert = db.query(
    `INSERT INTO mod_email_attachments (id, email_id, filename, content_type, size_bytes, content_base64, created_at, remote_place, text_at)
     VALUES (?, ?, ?, ?, ?, '', ?, ?, ?)`,
  );
  const now = Date.now();
  for (const { filename, contentType, sizeBytes, place, textAt } of attachments) {
    insert.run(`att_${randomUUID().slice(0, 13)}`, emailId, filename, contentType, sizeBytes, now, JSON.stringify(place), textAt ?? null);
  }
}

const OF_MAILS = `
  SELECT id, email_id AS emailId, filename, content_type AS contentType, size_bytes AS sizeBytes, created_at AS createdAt,
    text_at AS textAt, json_extract(remote_place, '$.link') AS link
  FROM mod_email_attachments WHERE email_id IN (SELECT value FROM json_each(?)) ORDER BY created_at ASC, rowid ASC`;

type RowOfMails = Omit<ListedAttachment, 'textAt' | 'link'> & { readonly textAt: number | null; readonly link: string | null };

/** What the mails with these ids have attached, in the order in which it stands there. */
export function attachmentsOfMails(db: Database, emailIds: readonly string[]): Map<string, ListedAttachment[]> {
  return byMail(emailIds.length === 0 ? [] : db.query<RowOfMails, [string]>(OF_MAILS).all(JSON.stringify(emailIds)));
}

/** The same for mails of a list. */
export async function attachmentsOfListed(
  reads: TableReads, emailIds: readonly string[], signal: AbortSignal | undefined,
): Promise<Map<string, ListedAttachment[]>> {
  return byMail(emailIds.length === 0 ? [] : await reads.rows<RowOfMails>(OF_MAILS, [JSON.stringify(emailIds)], signal));
}

function byMail(rows: Iterable<RowOfMails>): Map<string, ListedAttachment[]> {
  const found = new Map<string, ListedAttachment[]>();
  for (const { textAt, link, ...row } of rows) {
    const attachment = { ...row, ...(textAt !== null ? { textAt } : {}), ...(link !== null ? { link } : {}) };
    const list = found.get(row.emailId);
    if (list) list.push(attachment);
    else found.set(row.emailId, [attachment]);
  }
  return found;
}
