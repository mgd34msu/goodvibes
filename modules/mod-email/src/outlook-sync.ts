/** Mails from the inbox of Outlook: those that came in since the last time, and those further down. */
import { PageTrail } from '@goodvibes/contracts';
import { readFittingJson } from '@goodvibes/sandbox';
import {
  mailApi,
  OUTLOOK_MAILBOX,
  outlookAttachments,
  outlookContent,
  showsPictures,
  type AccountRequest,
  type OutlookPart,
} from './api-attachments.ts';
import { addressHeader, replyAddresses } from './headers-and-attachments.ts';
import type { WrittenText } from './mail-content.ts';
import { notGiven } from './mail-handover.ts';
import { KEEP_AFTER_MS, MailTextError, readLongTextJson, type MissingText } from './mail-text.ts';
import { fetchInTurn, STEP_MAILS, type FetchedMail, type WalkStep, type WalkWish } from './mailbox-backfill.ts';
import type { FoundMail } from './mail-repair.ts';
import { buildContainedUrl, isSafeRemotePathSegment } from './pinned-transport.ts';

interface OutlookPerson {
  readonly emailAddress?: { readonly name?: string; readonly address?: string };
}

/** A mail as Outlook lists it. */
interface OutlookMail {
  readonly id?: string;
  /** False too when the only attachments are pictures in the text. */
  readonly hasAttachments?: boolean;
  readonly conversationId?: string;
  readonly internetMessageId?: string;
  readonly subject?: string;
  readonly body?: { readonly contentType?: string; readonly content?: string };
  readonly bodyPreview?: string;
  readonly receivedDateTime?: string;
  readonly from?: OutlookPerson;
  readonly toRecipients?: readonly OutlookPerson[];
  readonly replyTo?: readonly OutlookPerson[];
}

/** Who sent a mail and who got it, and where its answers go when that is not its sender. */
function peopleOf(m: OutlookMail): { readonly from: string; readonly to: string; readonly replyTo?: string | undefined } {
  const header = (people: readonly OutlookPerson[] = []): string => addressHeader(people.map((p) => p.emailAddress ?? {}));
  const replyTo = replyAddresses(header(m.replyTo), m.from?.emailAddress?.address ?? '');
  return { from: header(m.from ? [m.from] : []), to: header(m.toRecipients), ...(replyTo ? { replyTo } : {}) };
}

/** When a mail came in, in milliseconds; 0 when Outlook does not say. */
function receivedAt(m: OutlookMail): number {
  return m.receivedDateTime ? Date.parse(m.receivedDateTime) || 0 : 0;
}

const INBOX = `${OUTLOOK_MAILBOX}/mailFolders/inbox/messages`;
const LISTED = '$select=id,conversationId,internetMessageId,subject,bodyPreview,from,toRecipients,replyTo,receivedDateTime,hasAttachments';

/** A time as Outlook compares it, to the second. */
function second(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 19)}Z`;
}

/** One page of the inbox, in the order Outlook gives it, and where the next one is. */
async function listInbox(
  request: AccountRequest, url: string, signal: AbortSignal | undefined,
): Promise<{ readonly mails: readonly OutlookMail[]; readonly nextLink?: string | undefined }> {
  const resp = await request(url, signal);
  if (!resp.ok) throw await notGiven('Outlook', 'the list of mails', resp);
  const page = (await readFittingJson(resp, 'Outlook')) as {
    readonly value?: readonly OutlookMail[];
    readonly '@odata.nextLink'?: unknown;
  };
  const next = page['@odata.nextLink'];
  return {
    mails: page.value ?? [],
    ...(typeof next === 'string' && next.startsWith('https://graph.microsoft.com/v1.0/') ? { nextLink: next } : {}),
  };
}

/**
 * The text of one mail as Outlook has it, and with `item` its addresses when it was asked for. `retry` tells that only
 * a passing fault kept it from being read; the preview stands in.
 */
async function readBody(
  m: OutlookMail, request: AccountRequest, signal: AbortSignal | undefined,
): Promise<WrittenText & { readonly isHtml: boolean; readonly retry: boolean; readonly item?: OutlookMail | undefined }> {
  let rawBody = m.body?.content ?? '';
  let contentType = m.body?.contentType?.toLowerCase() ?? '';
  let item: OutlookMail | undefined;
  let retry = false;
  let missing: MissingText | undefined;
  if (!rawBody) {
    try {
      const url = buildContainedUrl(
        `${OUTLOOK_MAILBOX}/messages/`, m.id!, '?$select=subject,body,from,toRecipients,replyTo', 'Microsoft Graph messageId',
      );
      const resp = await request(url, signal);
      if (resp.ok) {
        item = (await readLongTextJson(resp, 'Outlook')) as OutlookMail;
        rawBody = item.body?.content ?? '';
        contentType = item.body?.contentType?.toLowerCase() ?? '';
      } else {
        await resp.body?.cancel().catch(() => {});
        retry = resp.status === 429 || resp.status >= 500;
        missing = 'refused';
      }
    } catch (err) {
      const fault = err instanceof MailTextError ? err : undefined;
      retry = fault?.mayPass ?? true;
      missing = fault?.missing ?? 'refused';
    }
  }
  if (!rawBody) return { text: m.bodyPreview ?? '', ...(missing ? { missing } : {}), isHtml: false, retry, item };
  return { text: rawBody, isHtml: contentType === 'html', retry: false, item };
}

/** A mail in Outlook as it is there now; undefined when it is gone. */
export async function readOutlookMail(request: AccountRequest, outlookId: string, signal: AbortSignal): Promise<FoundMail | undefined> {
  const files = await outlookAttachments(mailApi('Outlook', request, signal), outlookId);
  if (!files) return undefined;
  const body = await readBody({ id: outlookId }, request, signal);
  if (body.retry) throw new Error('Outlook did not send the mail');
  const { text, attachments } = await outlookContent(body, files);
  return {
    ...(text && !body.missing ? { text } : {}),
    isIncomplete: body.missing !== undefined,
    attachments,
    ...(body.item ? { ...peopleOf(body.item), subject: body.item.subject } : {}),
  };
}

/** A listed mail with its text and what it has attached. `isRefused` when Outlook does not send the text right now. */
async function fetchListed(
  m: OutlookMail, request: AccountRequest, signal: AbortSignal | undefined,
): Promise<{ readonly mail: FetchedMail; readonly isRefused: boolean }> {
  const readFiles = async (): Promise<readonly OutlookPart[] | undefined> => {
    try {
      return await outlookAttachments(mailApi('Outlook', request, signal), m.id!);
    } catch {
      return undefined;
    }
  };
  const listed = m.hasAttachments ? readFiles() : undefined;
  const body = await readBody(m, request, signal);
  const files = await (listed ?? (showsPictures(body) ? readFiles() : []));
  signal?.throwIfAborted();
  const { text, attachments } = await outlookContent(body, files ?? []);
  const { from, to, replyTo } = peopleOf(m);
  return {
    isRefused: body.retry,
    mail: {
      remoteId: m.id!,
      threadId: m.conversationId || undefined,
      messageId: m.internetMessageId || undefined,
      fromAddr: from || 'unknown@outlook.com',
      toAddr: to || 'me@outlook.com',
      replyTo,
      subject: m.subject || '(no subject)',
      body: text,
      receivedAt: receivedAt(m) || Date.now(),
      received: files ? attachments : 'not known',
      isIncomplete: body.missing !== undefined,
    },
  };
}

/**
 * The newest mails are looked at every time. When more came in since the last sync than that, all of them are fetched
 * page by page, the oldest first. `syncedUntil` is the time up to which nothing is missing; the next sync goes on from
 * there, and at once when it `goesOn`.
 */
export async function syncOutlook(request: AccountRequest, options: {
  readonly limit: number;
  readonly syncedUntil?: string | undefined;
  readonly isStored: (outlookId: string) => boolean;
  readonly signal: AbortSignal;
}): Promise<{ readonly messages: readonly FetchedMail[]; readonly syncedUntil?: string | undefined; readonly goesOn: boolean }> {
  const { isStored, signal } = options;
  const keepAt = Date.now() + KEEP_AFTER_MS;
  const messages: FetchedMail[] = [];
  const taken = new Set<string>();
  let isCutShort = false;

  /** Takes one mail in. False: it has to wait for the next sync, and so has everything after it. */
  const take = async (m: OutlookMail): Promise<boolean> => {
    signal.throwIfAborted();
    if (!m.id || !isSafeRemotePathSegment(m.id) || taken.has(m.id) || isStored(m.id)) return true;
    isCutShort = messages.length > 0 && Date.now() > keepAt;
    if (isCutShort) return false;
    const { mail, isRefused } = await fetchListed(m, request, signal);
    if (isRefused && messages.length > 0) return false;
    taken.add(m.id);
    messages.push(mail);
    return true;
  };

  const top = Math.min(STEP_MAILS, Math.max(1, options.limit));
  const newest = await listInbox(request, `${INBOX}?$top=${top}&${LISTED}`, signal);
  // The oldest first, so that a sync that stops early has everything up to where it stopped.
  const listed = [...newest.mails].sort((a, b) => receivedAt(a) - receivedAt(b));
  const since = options.syncedUntil ? Date.parse(options.syncedUntil) || 0 : undefined;
  const oldestListed = listed.map(receivedAt).find((at) => at > 0);
  const moreCameIn = since !== undefined
    && oldestListed !== undefined
    && oldestListed >= since
    && (newest.nextLink !== undefined || listed.length >= top);

  let until = since ?? (listed.length === 0 ? 0 : undefined);
  for (const m of listed) {
    if (!(await take(m))) break;
    if (!moreCameIn) until = Math.max(until ?? 0, receivedAt(m));
  }
  if (moreCameIn) {
    let link: string | undefined = `${INBOX}?$filter=receivedDateTime%20ge%20${second(since)}&$orderby=receivedDateTime%20asc&$top=50&${LISTED}`;
    const known = new Set<string | undefined>();
    const trail = new PageTrail();
    paging: while (link !== undefined) {
      isCutShort = messages.length > 0 && Date.now() > keepAt;
      if (isCutShort) break;
      let page: Awaited<ReturnType<typeof listInbox>>;
      try {
        page = await listInbox(request, link, signal);
      } catch (err) {
        if (messages.length === 0) throw err;
        break;
      }
      const knownBefore = known.size;
      for (const m of page.mails) {
        if (!(await take(m))) break paging;
        known.add(m.id);
        until = Math.max(until ?? 0, receivedAt(m));
      }
      link = page.nextLink;
      if (link !== undefined && !trail.goesOnTo(link, known.size - knownBefore)) break;
    }
  }
  return {
    messages,
    ...(until !== undefined ? { syncedUntil: new Date(until).toISOString() } : {}),
    goesOn: isCutShort,
  };
}

/** What the mails with this Message-ID in the inbox are called there; undefined when Outlook does not look for such a one. */
export async function outlookIdsInInbox(request: AccountRequest, messageId: string, signal: AbortSignal): Promise<readonly string[] | undefined> {
  const filter = encodeURIComponent(`internetMessageId eq '${messageId.replaceAll("'", "''")}'`);
  const resp = await request(`${INBOX}?$filter=${filter}&$select=id&$top=50`, signal);
  if (resp.status === 400) {
    await resp.body?.cancel().catch(() => {});
    return undefined;
  }
  if (!resp.ok) throw await notGiven('Outlook', 'the list of mails', resp);
  const { value = [] } = (await readFittingJson(resp, 'Outlook')) as { readonly value?: readonly OutlookMail[] };
  return value.flatMap(({ id }) => id ?? []);
}

/**
 * What to ask Outlook for so that it finds the mails with these words, wherever a search here looks for them. Signs that
 * it takes for more than letters are left out.
 */
function outlookSearch(words: readonly string[]): string {
  return words
    .flatMap((word) => word.toLowerCase().split(/[^\p{L}\p{M}\p{N}@._'&-]+/u))
    .map((word) => word.replace(/^[-'.&]+|[-'.&]+$/g, ''))
    .filter(Boolean)
    .map((word) => `(${word} OR to:${word} OR attachment:${word})`)
    .join(' AND ');
}

/** A search ends after so many mails, however many hold its words. */
const MAX_SEARCH_HITS = 1_000;

/** One step down the inbox: the next mails that are not stored. */
export async function walkOutlook(
  request: AccountRequest,
  wish: WalkWish,
  isStored: (outlookId: string) => boolean,
  signal: AbortSignal,
): Promise<WalkStep<FetchedMail>> {
  const { place } = wish;
  const at = place?.at ?? Date.now();
  const isSearch = wish.words.length > 0;
  const search = outlookSearch(wish.words);
  if (isSearch && !search) return { mails: [], place: { at }, isDone: true };
  /** The day of a mail for a search, which knows no times; the next one, as the mailbox can be in any time zone. */
  const dayOf = (time: number): string => new Date(time + 24 * 3600_000).toISOString().slice(0, 10);
  const searchUntil = (day: string | undefined): string => (
    `${INBOX}?$search=${encodeURIComponent(`"${search}${day === undefined ? '' : ` AND received<=${day}`}"`)}&$top=100&${LISTED}`
  );
  const begun = place?.searched ?? { day: place && dayOf(at), hits: 0 };
  let { day, hits } = begun;
  const from = place?.link ?? (isSearch
    ? searchUntil(day)
    : `${INBOX}?${place ? `$filter=receivedDateTime%20le%20${second(at + 1_000)}&` : ''}$orderby=receivedDateTime%20desc&$top=100&${LISTED}`);
  const known = new Set<string | undefined>();
  const trail = new PageTrail();
  const wanted: OutlookMail[] = [];
  /** The page the next step begins with. */
  let link: string | undefined = from;
  while (link !== undefined && wanted.length < STEP_MAILS) {
    const page = await listInbox(request, link, signal);
    const knownBefore = known.size;
    for (const { id } of page.mails) known.add(id);
    const found = page.mails.filter(({ id }) => id !== undefined && isSafeRemotePathSegment(id) && !isStored(id));
    const room = STEP_MAILS - wanted.length;
    wanted.push(...found.slice(0, room));
    if (found.length > room) break;
    link = page.nextLink;
    hits += page.mails.length;
    const last = page.mails.map(receivedAt).findLast((time) => time > 0);
    if (isSearch && link === undefined && hits >= MAX_SEARCH_HITS && last !== undefined && dayOf(last) !== day) {
      day = dayOf(last);
      hits = 0;
      link = searchUntil(day);
    }
    if (link !== undefined && !trail.goesOnTo(link, known.size - knownBefore)) {
      if (wanted.length === 0) throw new Error('Outlook sent the same page of its inbox again and again');
      break;
    }
  }
  // Outlook answers four requests at a time, and a mail can take two.
  const { fetched, upTo, fault } = await fetchInTurn(wanted, 2, async (m) => {
    const { mail, isRefused } = await fetchListed(m, request, signal);
    if (isRefused && m !== wanted[0]) throw new Error('Outlook does not send more mails right now');
    return mail;
  });
  signal.throwIfAborted();
  if (fault !== undefined && fetched.size === 0) throw fault;
  const isWhole = upTo === wanted.length;
  const lowest = wanted.slice(0, upTo).map(receivedAt).findLast((time) => time > 0) ?? at;
  return {
    mails: wanted.flatMap((m) => fetched.get(m) ?? []),
    // When some did not come, a search looks at the same pages again, where the others are stored then.
    place: {
      at: lowest,
      ...(!isSearch ? {} : !isWhole ? { link: from, searched: begun } : link !== undefined ? { link, searched: { day, hits } } : {}),
    },
    isDone: isWhole && link === undefined,
  };
}
