import { readBoundedJsonStrict } from '@goodvibes/sandbox';
import type { EmailFolder } from './headers-and-attachments.ts';
import { extractCanonicalEmailAddress } from './inbound-supervisor.ts';

/** Asks Gmail for one URL, with the authorization and the time limit of the account it is for. */
export type GmailRequest = (url: string) => Promise<Response>;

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
