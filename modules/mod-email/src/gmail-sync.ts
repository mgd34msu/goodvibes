/** Mails from Gmail: those that came in or were moved since the last time, and those further down. */
import { PageTrail } from '@goodvibes/contracts';
import { readBoundedJsonStrict } from '@goodvibes/sandbox';
import {
  fetchGmailMail,
  gmailFolder,
  gmailFolderLabels,
  gmailIdPages,
  readGmailProfile,
  type GmailMail,
  type GmailMailChange,
  type GmailRequest,
} from './gmail.ts';
import { replyAddresses, type EmailFolder } from './headers-and-attachments.ts';
import { notGiven } from './mail-handover.ts';
import { KEEP_AFTER_MS, MAX_LIST_BYTES, noteMissing } from './mail-text.ts';
import { fetchInTurn, STEP_MAILS, type FetchedMail, type WalkStep, type WalkWish } from './mail-walks.ts';
import { isSafeRemotePathSegment } from './pinned-transport.ts';

export interface GmailSync {
  readonly messages: readonly FetchedMail[];
  /** Moves and removals, oldest first. */
  readonly changes: readonly GmailMailChange[];
  /** Up to where everything is here; the next sync goes on from there. */
  readonly nextHistoryId?: string | undefined;
  /** Gmail did not know any more what changed since the last sync. */
  readonly historyReset: boolean;
  /** Whether more can be fetched now. */
  readonly goesOn: boolean;
}

/** A mail for the store; undefined for spam and trash, which are left in Gmail. */
function fetchedMail(remoteId: string, mail: GmailMail): FetchedMail | undefined {
  const from = mail.header('from');
  const to = mail.header('to');
  const folder = gmailFolder(mail.labels, { from: from ?? '', to: to ?? '' });
  if (!folder) return undefined;
  return {
    remoteId,
    threadId: mail.threadId,
    messageId: mail.header('message-id'),
    inReplyTo: mail.header('in-reply-to'),
    references: mail.header('references'),
    fromAddr: from ?? 'unknown@gmail.com',
    toAddr: to ?? (folder === 'sent' || folder === 'drafts' ? '' : 'me@gmail.com'),
    replyTo: replyAddresses(mail.header('reply-to'), from ?? ''),
    subject: mail.header('subject') || '(no subject)',
    body: mail.text,
    receivedAt: mail.receivedAt ?? Date.now(),
    folder,
    flags: mail.labels,
    received: mail.attachments ?? 'not known',
    isIncomplete: mail.isIncomplete,
  };
}

function laterHistory(a: string | undefined, b: string | undefined): string | undefined {
  if (a === undefined || b === undefined) return a ?? b;
  if (!/^\d+$/.test(a) || !/^\d+$/.test(b)) return b;
  return BigInt(b) > BigInt(a) ? b : a;
}

/** What happened in the mailbox since some point. */
interface History {
  readonly entries: ReadonlyArray<{ readonly id?: string | undefined; readonly mails: readonly string[] }>;
  readonly changes: readonly GmailMailChange[];
  /** The mails that came in and are still there. */
  readonly mails: readonly string[];
  readonly latest?: string | undefined;
  /** Not all of it was read. */
  readonly goesOn: boolean;
}

interface HistoryMail {
  readonly message?: { readonly id?: string; readonly labelIds?: string[] };
  readonly labelIds?: string[];
}

/** Undefined when Gmail does not know that point any more, which is so after about a week. */
async function readHistory(
  request: GmailRequest, since: string, limit: number, isWanted: (id: string) => boolean,
): Promise<History | undefined> {
  const entries: Array<History['entries'][number]> = [];
  const changes: GmailMailChange[] = [];
  const mails = new Set<string>();
  const deleted = new Set<string>();
  const entryIds = new Set<string | undefined>();
  const trail = new PageTrail();
  let latest: string | undefined;
  let pageToken: string | undefined;
  let goesOn = false;
  do {
    const resp = await request(
      `https://gmail.googleapis.com/gmail/v1/users/me/history?startHistoryId=${encodeURIComponent(since)}&historyTypes=messageAdded&historyTypes=messageDeleted&historyTypes=labelAdded&historyTypes=labelRemoved&maxResults=500${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`,
    );
    if (!resp.ok) {
      if (resp.status !== 404 || pageToken !== undefined) throw await notGiven('Gmail', 'the list of new mails', resp);
      await resp.body?.cancel().catch(() => {});
      return undefined;
    }
    const page = (await readBoundedJsonStrict(resp, MAX_LIST_BYTES, 'Gmail history')) as {
      readonly historyId?: string;
      readonly nextPageToken?: string;
      readonly history?: ReadonlyArray<{
        readonly id?: string;
        readonly messagesAdded?: readonly HistoryMail[];
        readonly messagesDeleted?: readonly HistoryMail[];
        readonly labelsAdded?: readonly HistoryMail[];
        readonly labelsRemoved?: readonly HistoryMail[];
      }>;
    };
    latest = laterHistory(latest, page.historyId);
    const entriesBefore = entryIds.size;
    for (const entry of page.history ?? []) {
      entryIds.add(entry.id);
      const added: string[] = [];
      for (const { message } of entry.messagesAdded ?? []) {
        const labels = message?.labelIds ?? [];
        if (message?.id && !labels.includes('SPAM') && !labels.includes('TRASH')) added.push(message.id);
      }
      for (const [moved, isAdded] of [[entry.labelsRemoved, false], [entry.labelsAdded, true]] as const) {
        for (const { message, labelIds } of moved ?? []) {
          const labels = gmailFolderLabels(labelIds);
          if (!message?.id || labels.length === 0) continue;
          changes.push({ id: message.id, added: isAdded ? labels : [], removed: isAdded ? [] : labels });
          // Taken out of spam, or put back into the inbox, before it was ever fetched
          if (isAdded && labels.includes('INBOX')) added.push(message.id);
        }
      }
      for (const { message } of entry.messagesDeleted ?? []) {
        if (!message?.id) continue;
        changes.push({ id: message.id, added: [], removed: [], deleted: true });
        deleted.add(message.id);
      }
      entries.push({ id: entry.id, mails: added });
      for (const id of added) if (isWanted(id)) mails.add(id);
    }
    pageToken = page.nextPageToken;
    goesOn = pageToken !== undefined && (mails.size >= limit || !trail.goesOnTo(pageToken, entryIds.size - entriesBefore));
  } while (pageToken !== undefined && !goesOn);
  // A draft gets a new id each time Gmail saves it; versions that are gone again need no fetching.
  return { entries, changes, mails: [...mails].filter((id) => !deleted.has(id)), latest, goesOn };
}

/**
 * What came in or was moved since `startHistoryId`, the oldest first, up to `limit` mails. Without it, or when Gmail does
 * not know it any more, the newest mails.
 */
export async function syncGmail(
  request: GmailRequest,
  startHistoryId: string | undefined,
  limit: number,
  options: { readonly isStored?: ((gmailId: string) => boolean) | undefined; readonly signal?: AbortSignal | undefined } = {},
): Promise<GmailSync> {
  const keepAt = Date.now() + KEEP_AFTER_MS;
  const isWanted = (id: string): boolean => isSafeRemotePathSegment(id) && !options.isStored?.(id);
  const history = startHistoryId === undefined ? undefined : await readHistory(request, startHistoryId, limit, isWanted);
  let latest = history?.latest;
  let wanted = history?.mails ?? [];
  if (!history) {
    // Read before the list, so that what comes in meanwhile is in the history after it.
    latest = (await readGmailProfile(request).catch(() => undefined))?.historyId;
    for await (const { ids } of gmailIdPages(request, { maxResults: String(Math.min(STEP_MAILS, Math.max(1, limit))) })) {
      wanted = [...new Set(ids)].filter(isWanted);
      break;
    }
  }
  const messages: FetchedMail[] = [];
  const waiting = new Set(wanted);
  let latestOfMails: string | undefined;
  for (const id of wanted.slice(0, limit)) {
    if (options.signal?.aborted || (messages.length > 0 && Date.now() > keepAt)) break;
    const mail = await fetchGmailMail(request, id, { mayWait: messages.length > 0 });
    // The next sync tries it again.
    if (mail === 'failed') continue;
    waiting.delete(id);
    if (mail === 'gone') continue;
    latestOfMails = laterHistory(latestOfMails, mail.historyId);
    const fetched = fetchedMail(id, mail);
    if (fetched) messages.push(fetched);
  }
  let nextHistoryId = history ? startHistoryId : undefined;
  if (waiting.size === 0 && !history?.goesOn) {
    nextHistoryId = latest ?? latestOfMails ?? nextHistoryId;
  } else {
    // Up to the last entry before the first mail that is still to be fetched
    for (const entry of history?.entries ?? []) {
      if (entry.mails.some((id) => waiting.has(id))) break;
      nextHistoryId = laterHistory(nextHistoryId, entry.id);
    }
  }
  return {
    messages,
    changes: history?.changes ?? [],
    nextHistoryId,
    historyReset: startHistoryId !== undefined && !history,
    goesOn: waiting.size < wanted.length && (waiting.size > 0 || history?.goesOn === true),
  };
}

/** How Gmail finds the mails of a folder here. */
const FOLDERS: Readonly<Record<EmailFolder, { readonly label?: string; readonly q?: string }>> = {
  inbox: { label: 'INBOX' },
  sent: { label: 'SENT' },
  drafts: { label: 'DRAFT' },
  archive: { q: '-in:inbox -in:sent -in:drafts' },
};

/** One step down the mailbox: the next mails that are not stored. */
export async function walkGmail(
  request: GmailRequest,
  wish: WalkWish,
  isStored: (gmailId: string) => boolean,
  signal: AbortSignal,
): Promise<WalkStep<FetchedMail>> {
  const { label, q } = wish.folder === undefined ? {} : FOLDERS[wish.folder];
  const at = wish.place?.at ?? Date.now();
  const query = [
    '-in:chats',
    q,
    wish.until === undefined ? undefined : `after:${Math.max(0, Math.floor(wish.until / 1000))}`,
    wish.place === undefined ? undefined : `before:${Math.floor(at / 1000) + 2}`,
    ...wish.words.map((word) => word.replaceAll('"', ' ').trim()).filter(Boolean).map((word) => `"${word}"`),
  ].filter(Boolean).join(' ');
  const wanted: string[] = [];
  let isEnd = false;
  for await (const { ids, isLast } of gmailIdPages(request, { ...(label ? { labelIds: label } : {}), q: query })) {
    wanted.push(...ids.filter((id) => isSafeRemotePathSegment(id) && !isStored(id)));
    isEnd = isLast && wanted.length <= STEP_MAILS;
    if (wanted.length >= STEP_MAILS || signal.aborted) break;
  }
  wanted.length = Math.min(wanted.length, STEP_MAILS);
  const { fetched, upTo, fault } = await fetchInTurn(wanted, 5, async (id) => {
    let refusal: number | undefined;
    const mail = await fetchGmailMail(async (url) => {
      const resp = await request(url);
      if (resp.status === 429 || resp.status === 403) refusal = resp.status;
      return resp;
    }, id, { mayWait: false });
    if (refusal !== undefined) throw new Error(`Gmail does not send more mails right now: HTTP ${refusal}`);
    return mail;
  });
  signal.throwIfAborted();
  if (fault !== undefined && fetched.size === 0) throw fault;
  if (wanted.length > 1 && [...fetched.values()].every((mail) => mail === 'failed')) throw new Error('Gmail did not send the mails');
  const mails: FetchedMail[] = [];
  let lowest = at;
  for (const [i, id] of wanted.entries()) {
    const mail = fetched.get(id);
    if (mail === undefined || mail === 'gone') continue;
    if (mail === 'failed') {
      // Gmail sends the others. This one is asked for again; see old-mails.ts.
      mails.push({
        remoteId: id, fromAddr: 'unknown@gmail.com', toAddr: '', subject: '(no subject)', body: noteMissing('', 'refused'), receivedAt: lowest,
        folder: wish.folder, received: 'not known', isIncomplete: true,
      });
      continue;
    }
    if (i < upTo) lowest = mail.receivedAt ?? lowest;
    const kept = fetchedMail(id, mail);
    if (kept) mails.push(kept);
  }
  return { mails, place: { at: lowest }, isDone: isEnd && upTo === wanted.length };
}
