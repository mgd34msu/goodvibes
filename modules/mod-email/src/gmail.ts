import { readUtf8Or } from '@goodvibes/contracts';
import { readBoundedJsonStrict } from '@goodvibes/sandbox';
import { attachmentsInGmailMail } from './api-attachments.ts';
import { isBoundedJsonOversizeOrParseError, type EmailFolder } from './headers-and-attachments.ts';
import { extractCanonicalEmailAddress } from './inbound-supervisor.ts';
import {
  cutText,
  MAIL_FETCH_MS,
  MailTextError,
  MAX_TEXT_BYTES,
  noteMissing,
  readLongTextJson,
  type MissingText,
} from './mail-text.ts';
import { stripHtmlToText } from './mime.ts';
import { buildContainedUrl } from './pinned-transport.ts';
import type { ReceivedAttachment } from './received-attachments.ts';

/** Asks Gmail for one URL, with the authorization of the account it is for; it may take 15 seconds unless told otherwise. */
export type GmailRequest = (url: string, maxMs?: number) => Promise<Response>;

/** The labels that decide where a mail lies; Gmail's others (read state, categories, own labels) are not kept. */
const FOLDER_LABELS: ReadonlySet<string> = new Set(['INBOX', 'SENT', 'DRAFT', 'SPAM', 'TRASH']);

export function gmailFolderLabels(labelIds: readonly string[] | undefined): string[] {
  return (labelIds ?? []).filter((label) => FOLDER_LABELS.has(label));
}

const isDiscarded = (labels: readonly string[]): boolean => labels.includes('SPAM') || labels.includes('TRASH');

export interface GmailAddresses {
  readonly from: string;
  readonly to: string;
}

function isToOneself(mail: GmailAddresses): boolean {
  const from = extractCanonicalEmailAddress(mail.from);
  const to: readonly string[] = mail.to.toLowerCase().match(/[^\s<>(),;:"]+@[^\s<>(),;:"]+/g) ?? [];
  return from !== '' && to.includes(from);
}

/**
 * The folder of a stored mail by Gmail's own labels. Received mail that is not in the inbox was archived, sorted away
 * by a filter, or thrown away. Sent mail has the inbox label too when its conversation was moved to the inbox; only
 * one to oneself counts as received then.
 */
export function storedGmailFolder(labels: readonly string[], mail: GmailAddresses): EmailFolder {
  if (labels.includes('DRAFT')) return 'drafts';
  const isInInbox = labels.includes('INBOX') && !isDiscarded(labels);
  if (labels.includes('SENT') && !(isInInbox && isToOneself(mail))) return 'sent';
  return isInInbox ? 'inbox' : 'archive';
}

/** The folder of a mail that is not stored yet; undefined for spam and trash, which are left in Gmail. */
export function gmailFolder(labels: readonly string[], mail: GmailAddresses): EmailFolder | undefined {
  return isDiscarded(labels) ? undefined : storedGmailFolder(labels, mail);
}

/** What happened to a mail in Gmail since the last sync. */
export interface GmailMailChange {
  readonly id: string;
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly deleted?: boolean | undefined;
}

/** The address of the mailbox. */
export async function readGmailAddress(request: GmailRequest): Promise<string | undefined> {
  const resp = await request('https://gmail.googleapis.com/gmail/v1/users/me/profile');
  if (!resp.ok) {
    await resp.body?.cancel().catch(() => {});
    return undefined;
  }
  const { emailAddress } = (await readBoundedJsonStrict(resp, 64 * 1024, 'Gmail profile')) as { emailAddress?: unknown };
  return typeof emailAddress === 'string' ? emailAddress : undefined;
}

export interface GmailMessagePart {
  /** Where the part stands in its mail; the whole mail has an empty one. */
  readonly partId?: string | undefined;
  readonly mimeType?: string | undefined;
  readonly filename?: string | undefined;
  readonly headers?: ReadonlyArray<{ readonly name?: string; readonly value?: string }> | undefined;
  readonly body?: { readonly data?: string | undefined; readonly size?: number | undefined; readonly attachmentId?: string | undefined } | undefined;
  readonly parts?: readonly GmailMessagePart[] | undefined;
}

export function partHeader(part: GmailMessagePart, name: string): string {
  return part.headers?.find((h) => h.name?.toLowerCase() === name)?.value ?? '';
}

export function partCharset(part: GmailMessagePart): string | undefined {
  return /charset=["']?([^"';\s]+)/i.exec(partHeader(part, 'content-type'))?.[1];
}

const MAX_GMAIL_PART_DEPTH = 32;
const MAX_GMAIL_PART_NODES = 2_000;
/** As base64 this is a little more than the longest text that is kept, so that a cut is noticed. */
const MAX_BASE64_BYTES = Math.ceil(MAX_TEXT_BYTES / 3) * 4 + 1024;

/**
 * The text of a mail: its plain text, else what its HTML says, else the snippet. Gmail can leave a long text out of
 * the mail and give an id for it instead; `loadPart` fetches that, as base64url.
 */
export async function extractGmailBody(
  payload?: GmailMessagePart,
  snippet?: string,
  loadPart?: (attachmentId: string) => Promise<string>,
): Promise<string> {
  const found: { plain?: GmailMessagePart; html?: GmailMessagePart } = {};
  let visitedNodes = 0;
  const walk = (part?: GmailMessagePart, depth = 0): void => {
    if (!part || depth > MAX_GMAIL_PART_DEPTH || visitedNodes >= MAX_GMAIL_PART_NODES) return;
    visitedNodes += 1;
    const mime = (part.mimeType ?? '').toLowerCase();
    if ((part.body?.data || part.body?.attachmentId) && !part.filename) {
      if (mime === 'text/plain' || !mime) found.plain ??= part;
      else if (mime === 'text/html') found.html ??= part;
    }
    if (Array.isArray(part.parts)) {
      for (const child of part.parts) walk(child, depth + 1);
    }
  };
  walk(payload, 0);
  for (const part of [found.plain, found.html]) {
    if (!part?.body) continue;
    const { data, attachmentId } = part.body;
    const bytes = Buffer.from(data || (attachmentId ? await loadPart?.(attachmentId) : undefined) || '', 'base64url');
    // Gmail hands on most texts as UTF-8 and still names the character set they came in.
    const { text, missing } = cutText(readUtf8Or(bytes, partCharset(part)));
    if (text.trim()) return noteMissing(part === found.html ? stripHtmlToText(text) : text.trim(), missing);
  }
  return snippet ?? '';
}

interface GmailMessageJson {
  readonly threadId?: string;
  readonly labelIds?: string[];
  readonly historyId?: string;
  readonly internalDate?: string;
  readonly snippet?: string;
  readonly payload?: GmailMessagePart;
}

export interface GmailMail extends Pick<GmailMessageJson, 'threadId' | 'historyId'> {
  /** The labels that decide where the mail lies. */
  readonly labels: readonly string[];
  readonly text: string;
  /** What it has attached; undefined when only the outside of the mail could be read. */
  readonly attachments?: readonly ReceivedAttachment[] | undefined;
  readonly receivedAt?: number | undefined;
  header(name: string): string | undefined;
}

const MESSAGES_URL = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/';
const METADATA_QUERY = `?format=metadata${['From', 'To', 'Subject', 'Message-ID', 'In-Reply-To', 'References'].map((h) => `&metadataHeaders=${h}`).join('')}`;

/**
 * One mail with its text. `gone` when there is nothing to fetch, now or later; `failed` when the next sync has to try
 * again. When only the text cannot be read, the mail comes with the snippet and a note; if that may pass and the mail
 * can wait (`mayWait`), it counts as failed.
 */
export async function fetchGmailMail(
  request: GmailRequest,
  id: string,
  options: { readonly mayWait: boolean },
): Promise<GmailMail | 'gone' | 'failed'> {
  const deadlineAt = Date.now() + MAIL_FETCH_MS;
  let mailUrl: string;
  try {
    mailUrl = buildContainedUrl(MESSAGES_URL, id, '', 'Gmail messageId');
  } catch {
    return 'gone';
  }
  const loadPart = async (attachmentId: string): Promise<string> => {
    const url = buildContainedUrl(`${mailUrl}/attachments/`, attachmentId, '', 'Gmail attachmentId');
    const resp = await request(url, Math.max(1, deadlineAt - Date.now()));
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      throw new MailTextError('refused', resp.status === 429 || resp.status >= 500);
    }
    return ((await readLongTextJson(resp, MAX_BASE64_BYTES)) as { data?: string }).data ?? '';
  };

  const resp = await request(`${mailUrl}?format=full`, MAIL_FETCH_MS);
  if (!resp.ok) {
    await resp.body?.cancel().catch(() => {});
    return resp.status === 404 ? 'gone' : 'failed';
  }
  let mail: GmailMessageJson | undefined;
  let text: string | undefined;
  let attachments: ReceivedAttachment[] | undefined;
  let missing: MissingText | undefined;
  try {
    mail = (await readLongTextJson(resp, MAX_BASE64_BYTES)) as GmailMessageJson;
    attachments = attachmentsInGmailMail(id, mail?.payload);
    text =await extractGmailBody(mail?.payload, mail?.snippet, loadPart);
  } catch (err) {
    const fault = err instanceof MailTextError ? err : undefined;
    // An answer that broke off early, or a mail that can wait for a better moment
    if ((!fault && !mail) || (fault?.mayPass !== false && options.mayWait)) return 'failed';
    missing = fault?.missing ?? 'refused';
  }
  if (missing && !mail) {
    try {
      const metaResp = await request(`${mailUrl}${METADATA_QUERY}`);
      if (!metaResp.ok) {
        await metaResp.body?.cancel().catch(() => {});
        return metaResp.status === 404 ? 'gone' : 'failed';
      }
      mail = (await readBoundedJsonStrict(metaResp, 128 * 1024, 'Gmail message metadata')) as GmailMessageJson;
    } catch (err) {
      return isBoundedJsonOversizeOrParseError(err) ? 'gone' : 'failed';
    }
  }
  if (!mail || typeof mail !== 'object') return 'gone';
  const { threadId, historyId, labelIds, snippet, payload } = mail;
  const receivedAt = Number.parseInt(mail.internalDate ?? '', 10);
  return {
    ...(threadId ? { threadId } : {}),
    ...(historyId ? { historyId } : {}),
    labels: gmailFolderLabels(labelIds),
    text: text ?? noteMissing(snippet ?? '', missing),
    ...(attachments ? { attachments } : {}),
    ...(receivedAt > 0 ? { receivedAt } : {}),
    header: (name) => payload?.headers?.find((h) => h.name?.toLowerCase() === name)?.value?.trim() || undefined,
  };
}

const LIST_PAGE_SIZE = 500;
const MAX_LIST_PAGES = 50;

/**
 * The ids of all mails with a label, newest first; for sent mail also those thrown away since.
 * `complete` is false when there are more than were listed.
 */
export async function listGmailIds(
  request: GmailRequest,
  label: 'INBOX' | 'SENT' | 'DRAFT',
  afterMs?: number,
): Promise<{ readonly ids: readonly string[]; readonly complete: boolean }> {
  const ids: string[] = [];
  const filter = `${afterMs !== undefined ? `&q=after:${Math.max(0, Math.floor(afterMs / 1000))}` : ''}${label === 'SENT' ? '&includeSpamTrash=true' : ''}`;
  let pageToken: string | undefined;
  for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
    const resp = await request(
      `https://gmail.googleapis.com/gmail/v1/users/me/messages?labelIds=${label}&maxResults=${LIST_PAGE_SIZE}${filter}${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`,
    );
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      throw new Error(`Gmail message list failed: HTTP ${resp.status}`);
    }
    const data = (await readBoundedJsonStrict(resp, 256 * 1024, 'Gmail list')) as {
      messages?: Array<{ id?: string }>;
      nextPageToken?: string;
    };
    for (const m of data.messages ?? []) if (m.id) ids.push(m.id);
    if (!data.nextPageToken || data.nextPageToken === pageToken) return { ids, complete: !data.nextPageToken };
    pageToken = data.nextPageToken;
  }
  return { ids, complete: false };
}
