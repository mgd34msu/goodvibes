import { readUtf8Or } from '@goodvibes/contracts';
import { readBoundedJsonStrict } from '@goodvibes/sandbox';
import { isBoundedJsonOversizeOrParseError, type EmailFolder } from './headers-and-attachments.ts';
import { extractCanonicalEmailAddress } from './inbound-supervisor.ts';
import { readMailContent, type MailContent, type MailPart } from './mail-content.ts';
import {
  cutText,
  MAIL_FETCH_MS,
  MailTextError,
  MAX_TEXT_BYTES,
  noteMissing,
  readLongTextJson,
  type MissingText,
} from './mail-text.ts';
import { buildContainedUrl } from './pinned-transport.ts';
import { placedAttachments, receivedAttachment, type ReceivedAttachment } from './received-attachments.ts';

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
  return from !== '' && mail.to.toLowerCase().split(/[\s<>(),;:"]+/).includes(from);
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

/** A few words about the mailbox; the shortest answer Gmail has. */
export const GMAIL_PROFILE = 'https://gmail.googleapis.com/gmail/v1/users/me/profile';

/** The address of the mailbox. */
export async function readGmailAddress(request: GmailRequest): Promise<string | undefined> {
  const resp = await request(GMAIL_PROFILE);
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

/** A part of a mail with what Gmail says about it. */
interface GmailPart extends MailPart {
  readonly raw: GmailMessagePart;
}

const MAX_GMAIL_PART_DEPTH = 32;
/** As base64 this is a little more than the longest text that is kept, so that a cut is noticed. */
const MAX_BASE64_BYTES = Math.ceil(MAX_TEXT_BYTES / 3) * 4 + 1024;

function headerOf(part: GmailMessagePart, name: string): string {
  return part.headers?.find((h) => h.name?.toLowerCase() === name)?.value ?? '';
}

function charsetOf(part: GmailMessagePart): string | undefined {
  return /charset=["']?([^"';\s]+)/i.exec(headerOf(part, 'content-type'))?.[1];
}

function gmailPart(raw: GmailMessagePart, depth = 0): GmailPart {
  const type = (raw.mimeType || (raw.parts?.length ? 'multipart/mixed' : 'text/plain')).toLowerCase();
  // An attached mail without an id can't be fetched as a whole, only what is in it.
  const isWrapper = type.startsWith('multipart/') || (type === 'message/rfc822' && !raw.body?.attachmentId);
  const contentId = headerOf(raw, 'content-id');
  return {
    type,
    raw,
    ...(raw.filename ? { filename: raw.filename } : {}),
    ...(/^\s*attachment\b/i.test(headerOf(raw, 'content-disposition')) ? { isAttached: true } : {}),
    ...(contentId ? { contentId } : {}),
    ...(isWrapper ? { parts: depth < MAX_GMAIL_PART_DEPTH ? (raw.parts ?? []).map((child) => gmailPart(child, depth + 1)) : [] } : {}),
  };
}

/**
 * The texts and files of a mail. Gmail can leave a long text out of the mail and give an id for it instead; `loadPart`
 * fetches that, as base64url, or returns undefined when it cannot be read.
 */
export async function readGmailContent(
  payload: GmailMessagePart,
  loadPart: (attachmentId: string) => Promise<string | undefined>,
): Promise<MailContent<GmailPart>> {
  return readMailContent(gmailPart(payload), async ({ raw }) => {
    const data = raw.body?.data || (raw.body?.attachmentId ? await loadPart(raw.body.attachmentId) : '');
    // Gmail hands on most texts as UTF-8 and still names the character set they came in.
    return data === undefined ? undefined : cutText(readUtf8Or(Buffer.from(data, 'base64url'), charsetOf(raw)));
  });
}

function attachmentsInGmailMail(gmailId: string, content: MailContent<GmailPart>): ReceivedAttachment[] {
  return placedAttachments(content, ({ type, filename, raw }) => {
    const charset = charsetOf(raw);
    return receivedAttachment({
      filename,
      contentType: `${type}${charset ? `; charset=${charset}` : ''}`,
      sizeBytes: raw.body?.size ?? 0,
      place: { in: 'gmail', mail: gmailId, part: raw.partId ?? '' },
    });
  });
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
  /** False when `text` is not what the mail says but the beginning of it that Gmail lists it with. */
  readonly isTextRead: boolean;
  /** Whether something of the text is missing that another try can bring. */
  readonly isIncomplete: boolean;
  /** What it has attached; undefined when only the outside of the mail could be read. */
  readonly attachments?: readonly ReceivedAttachment[] | undefined;
  readonly receivedAt?: number | undefined;
  header(name: string): string | undefined;
}

const MESSAGES_URL = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/';
const METADATA_QUERY = `?format=metadata${['From', 'To', 'Reply-To', 'Subject', 'Message-ID', 'In-Reply-To', 'References'].map((h) => `&metadataHeaders=${h}`).join('')}`;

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
  let isIncomplete = false;
  const loadPart = async (attachmentId: string): Promise<string | undefined> => {
    try {
      const url = buildContainedUrl(`${mailUrl}/attachments/`, attachmentId, '', 'Gmail attachmentId');
      const resp = await request(url, Math.max(1, deadlineAt - Date.now()));
      if (!resp.ok) {
        await resp.body?.cancel().catch(() => {});
        throw new MailTextError('refused', resp.status === 429 || resp.status >= 500);
      }
      return ((await readLongTextJson(resp, MAX_BASE64_BYTES)) as { data?: string }).data ?? '';
    } catch (err) {
      const fault = err instanceof MailTextError ? err : undefined;
      if (options.mayWait && fault?.mayPass !== false) throw err;
      isIncomplete ||= fault?.missing !== 'too-long';
      return undefined;
    }
  };

  const resp = await request(`${mailUrl}?format=full`, MAIL_FETCH_MS);
  if (!resp.ok) {
    await resp.body?.cancel().catch(() => {});
    return resp.status === 404 ? 'gone' : 'failed';
  }
  let mail: GmailMessageJson | undefined;
  let content: MailContent<GmailPart> | undefined;
  let missing: MissingText | undefined;
  try {
    mail = (await readLongTextJson(resp, MAX_BASE64_BYTES)) as GmailMessageJson;
    content = await readGmailContent(mail?.payload ?? {}, loadPart);
    if (content.isUnread && !content.hasText) missing = 'refused';
  } catch (err) {
    const fault = err instanceof MailTextError ? err : undefined;
    // An answer that broke off early, or a mail that can wait for a better moment
    if ((!fault && !mail) || (fault?.mayPass !== false && options.mayWait)) return 'failed';
    missing = fault?.missing ?? 'refused';
    isIncomplete = missing !== 'too-long';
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
    text: content?.hasText ? content.text : noteMissing(snippet ?? '', missing),
    isTextRead: content?.isUnread === false,
    isIncomplete,
    ...(content ? { attachments: attachmentsInGmailMail(id, content) } : {}),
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
