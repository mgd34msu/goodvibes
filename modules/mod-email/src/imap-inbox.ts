/** Mails from the inbox of an IMAP server: those that came in since the last time, and those further down. */
import type * as net from 'node:net';
import type * as tls from 'node:tls';
import { stripHtmlToText } from '@goodvibes/documents/html-text';
import { redactKnownValues } from '@goodvibes/redaction';
import { Pace } from '@goodvibes/sandbox';
import { assertSignInIsRead, sanitizeInboundHeader } from './headers-and-attachments.ts';
import {
  parseImapFetchItems,
  parseImapSelectMetadata,
  parseSearchedUids,
  quoteImapString,
  withLiteral,
  type ImapSelectMetadata,
} from './imap-protocol.ts';
import {
  fetchWholeText,
  FIRST_TEXT_BYTES,
  mailDate,
  NEXT_TEXT_BYTES,
  NO_SIGN_IN,
  parseHeaderBlock,
  readSectionPiece,
  refusedByServer,
  shownHeaders,
  UNKNOWN_SENDER,
  type ImapFetchedMessage,
  type ImapMailbox,
} from './imap.ts';
import { readMailContent, type WrittenText } from './mail-content.ts';
import { KEEP_AFTER_MS, noteMissing, type MissingText } from './mail-text.ts';
import { STEP_MAILS, type WalkStep, type WalkWish } from './mailbox-backfill.ts';
import { decodeMimeBody, parseBodyStructure, type ImapPart } from './mime.ts';
import {
  connectPinnedMailSocket,
  createLineSocketReader,
  resolveSafeMailDestination,
  TooLongAnswerError,
  type ImapResponseChunk,
} from './pinned-transport.ts';
import { attachmentsInImapMail } from './received-attachments.ts';

type Reader = ReturnType<typeof createLineSocketReader>;

/** A connection on which the inbox is open. */
interface Inbox extends ImapSelectMetadata {
  readonly io: Reader;
  readonly end: () => void;
}

/** The server answered that it does not send something; the message is its reason. */
class RefusedError extends Error {}

interface Answer {
  readonly chunks: readonly ImapResponseChunk[];
  readonly isOk: boolean;
  /** `OK done`, `NO not now`. */
  readonly status: string;
}

async function answerTo(io: Reader, tag: string, pass: string): Promise<Answer> {
  const chunks = await io.readImapChunksUntilTag(tag);
  const status = redactKnownValues(chunks.pop()?.line ?? '', [pass]).replace(/^\S+\s+/, '');
  return { chunks, isOk: /^OK\b/i.test(status), status };
}

function ask(io: Reader, tag: string, command: string, pass: string): Promise<Answer> {
  io.sendLine(`${tag} ${command}`);
  return answerTo(io, tag, pass);
}

/** Opens the inbox as often as it is needed; the address of the server is looked up once. */
async function inboxOpener(mailbox: ImapMailbox): Promise<() => Promise<Inbox>> {
  const { user, pass, signal } = mailbox;
  const { host, addresses } = !mailbox.socketFactory || mailbox.dnsLookupFn
    ? await resolveSafeMailDestination(mailbox.host, 'IMAP', mailbox.dnsLookupFn, signal)
    : { host: mailbox.host.trim(), addresses: [] as readonly string[] };
  assertSignInIsRead(user, pass);
  const port = Math.max(1, Math.min(65535, Math.floor(mailbox.port || 993)));
  return async () => {
    const sock: net.Socket | tls.TLSSocket = mailbox.socketFactory
      ? await mailbox.socketFactory(host, port)
      : await connectPinnedMailSocket({ host, port, addresses, implicitTls: true, label: 'IMAP', signal });
    const io = createLineSocketReader(sock, { signal });
    const end = (): void => {
      if (!io.isClosed()) {
        try { io.sendLine('A9 LOGOUT'); } catch { /* ignore */ }
      }
      io.detach();
      sock.destroy();
    };
    try {
      const login = await ask(io, 'A1', `LOGIN ${quoteImapString(user, 'user')} ${quoteImapString(pass, 'pass')}`, pass);
      if (!login.isOk) throw new Error(refusedByServer(NO_SIGN_IN, login.status));
      const selected = await ask(io, 'A2', 'SELECT INBOX', pass);
      if (!selected.isOk) throw new Error(refusedByServer('did not open the inbox', selected.status));
      return { ...parseImapSelectMetadata(selected.chunks.map((chunk) => chunk.line)), io, end };
    } catch (err) {
      end();
      throw err;
    }
  };
}

/** What a server said about one mail. */
interface FetchRecord extends ReturnType<typeof parseImapFetchItems> {
  /** Its place in the inbox, from the oldest on. */
  readonly position: number;
  readonly header: Buffer | string;
  readonly text?: Buffer | undefined;
}

/** The end of a line behind which a part of a mail comes. The line can hold names of files that others chose. */
const PART_FOLLOWS = /BODY(?:\.PEEK)?\[([^[\]]*)\]\s*(?:<\d+>)?\s*\{\d+\+?\}$/i;
/** An answer nobody asked for; it can stand between those about mails. */
const IS_NEWS = /^\*\s+(?:\d+\s+(?:EXISTS|RECENT|EXPUNGE)|OK|NO|BAD|BYE|FLAGS|CAPABILITY)\b/i;

async function fetchRecords(io: Reader, tag: string, command: string, pass: string): Promise<FetchRecord[]> {
  const { chunks, isOk, status } = await ask(io, tag, command, pass);
  if (!isOk) throw new RefusedError(refusedByServer('did not send what was asked for', status));
  const records: FetchRecord[] = [];
  // What stands in quotes, literals and lists of a mail cannot pass for its number or its flags.
  let items: string | undefined;
  let position = 0;
  let isBehindLiteral = false;
  let header: Buffer | string = '';
  let text: Buffer | undefined;
  const close = (): void => {
    if (items !== undefined) records.push({ ...parseImapFetchItems(items), position, header, ...(text ? { text } : {}) });
    items = undefined;
  };
  const pace = new Pace();
  for (const chunk of chunks) {
    const { line, literalBytes } = chunk;
    if (pace.isDue()) await pace.rest();
    const start = /^\*\s+(\d+)\s+FETCH\b/i.exec(line);
    if (start || (!isBehindLiteral && IS_NEWS.test(line))) close();
    if (start) {
      items = '';
      position = Number(start[1]);
      isBehindLiteral = false;
      header = '';
      text = undefined;
    }
    if (items === undefined) continue;
    const separator = items === '' || isBehindLiteral ? '' : ' ';
    const part = literalBytes && PART_FOLLOWS.exec(line)?.[1]?.toUpperCase();
    isBehindLiteral = literalBytes !== undefined && part === undefined;
    if (part?.startsWith('HEADER')) header = literalBytes!;
    else if (part === 'TEXT') text = literalBytes;
    items += separator + (isBehindLiteral ? withLiteral(chunk) : line);
  }
  close();
  return records;
}

const mailItems = (withStructure: boolean): string => `(UID FLAGS INTERNALDATE ${withStructure ? 'BODYSTRUCTURE ' : ''}`
  + 'BODY.PEEK[HEADER.FIELDS (FROM TO REPLY-TO SUBJECT DATE MESSAGE-ID IN-REPLY-TO REFERENCES CONTENT-TYPE CONTENT-TRANSFER-ENCODING)] '
  + `BODY.PEEK[TEXT]<0.${FIRST_TEXT_BYTES}>)`;

/** The mails to be fetched, all at once or each by itself. */
interface Wanted {
  readonly all: string;
  readonly each: ReadonlyArray<{ readonly fetch: string; readonly uid?: number | undefined; readonly arrivedAt?: number | undefined }>;
}

function byNumber(mails: ReadonlyArray<{ readonly uid: number; readonly internalDate?: number | undefined }>): Wanted {
  return {
    all: `UID FETCH ${mails.map(({ uid }) => uid).join(',')}`,
    each: mails.map(({ uid, internalDate }) => ({ fetch: `UID FETCH ${uid}`, uid, arrivedAt: internalDate })),
  };
}

function byPosition(from: number, to: number): Wanted {
  return { all: `FETCH ${from}:${to}`, each: Array.from({ length: to - from + 1 }, (_, i) => ({ fetch: `FETCH ${from + i}` })) };
}

interface ReadMail {
  /** Missing when there is nothing in the mail. */
  readonly message?: ImapFetchedMessage | undefined;
  /** Whether something of the text did not come. */
  readonly isCut: boolean;
}

/** Reads the texts of mails over one connection. */
class MailReader {
  private asked = 0;
  private hasNoRoom = false;
  private readonly pace = new Pace();

  constructor(private readonly inbox: Inbox, private readonly mailbox: ImapMailbox) {}

  /** A mail can have thousands of receivers and files. */
  private async rest(): Promise<void> {
    if (this.pace.isDue()) await this.pace.rest();
  }

  /** `isPlain`: the server was not asked for the structure, so a mail with parts shows only its beginning. */
  async read(record: FetchRecord, fetch: string, isPlain: boolean): Promise<ReadMail> {
    const { io, uidValidity } = this.inbox;
    const { signal, user } = this.mailbox;
    const headers = parseHeaderBlock(record.header, record.bodyStructure);
    // The address is read before the names are decoded, so that a name cannot pass for one.
    const rawFrom = sanitizeInboundHeader(headers.get('from') ?? '');
    const shown = shownHeaders(headers);
    const id = (name: string): string | undefined => sanitizeInboundHeader(headers.get(name) ?? '') || undefined;
    const contentType = headers.get('content-type') ?? 'text/plain';
    const charset = /charset=["']?([^"';\s]+)/i.exec(contentType)?.[1];
    await this.rest();
    const structure = record.bodyStructure === undefined ? undefined : parseBodyStructure(record.bodyStructure);
    await this.rest();
    const encoding = headers.get('content-transfer-encoding') ?? '7bit';
    const start = record.text ?? Buffer.alloc(0);
    const isText = /^text\//i.test(contentType);
    // Without a structure the header tells what the mail is; of one with parts only the beginning is shown, as it is.
    const mail: ImapPart = structure
      ?? { type: isText ? contentType.split(';', 1)[0]!.trim().toLowerCase() : 'text/plain', section: '1', encoding, size: start.length };
    const readWhole = async (part: ImapPart, section: string, first: Buffer, asked: number): Promise<WrittenText> => {
      this.asked += 1;
      const { bytes, missing } = await fetchWholeText(io, { tag: `A4T${this.asked}`, fetch, section, start: first, asked, signal });
      return { text: await decodeMimeBody(bytes, part.encoding, part.charset ?? charset), ...(missing ? { missing } : {}) };
    };
    const readText = async (part: ImapPart): Promise<WrittenText | undefined> => {
      // The beginning of a mail that is only one text came with its headers.
      if (part === mail) return structure || isText ? readWhole(part, 'TEXT', start, FIRST_TEXT_BYTES) : { text: await decodeMimeBody(start, encoding, charset) };
      if (this.hasNoRoom) return undefined;
      // The server stopped sending or the connection broke off. The mails read so far are kept, and the next time goes on
      // with this one; as the very first it is kept without this text, so that it cannot hold up the others.
      const notSent: WrittenText = { text: '', missing: 'refused' };
      if (io.isClosed()) return notSent;
      this.asked += 1;
      const tag = `A4P${this.asked}`;
      const asked = part.size > FIRST_TEXT_BYTES ? NEXT_TEXT_BYTES : FIRST_TEXT_BYTES;
      // A text that cannot be fetched, because the mail was removed meanwhile for example, costs only itself.
      try {
        const { chunks, isOk } = await ask(io, tag, `${fetch} (BODY.PEEK[${part.section}]<0.${asked}>)`, this.mailbox.pass);
        const piece = isOk ? readSectionPiece(chunks, part.section) : undefined;
        return piece && await readWhole(part, part.section, piece.bytes, asked);
      } catch (err) {
        if (signal?.aborted) throw err;
        // An answer the memory has no room for ends the connection; the other mails are kept with what came for them.
        this.hasNoRoom = err instanceof TooLongAnswerError;
        return io.isClosed() && !this.hasNoRoom ? notSent : undefined;
      }
    };
    const content = await readMailContent(mail, readText);
    await this.rest();
    const isCut = content.missing.includes('refused');
    const attachments = attachmentsInImapMail(content);
    let body = content.text;
    if (content.isUnread && !content.hasText) {
      // In place of a text that could not be read: the beginning of the mail as it is.
      const raw = await decodeMimeBody(start, encoding, charset);
      body = (/"text"\s+"plain"/i.test(record.bodyStructure ?? '') ? raw : stripHtmlToText(raw, { keepsLines: true })).trim();
    }
    if (!shown.from && !body && attachments.length === 0) return { isCut };
    const receivedAt = mailDate(headers.get('date'), record.internalDate);
    const messageId = id('message-id');
    const inReplyTo = id('in-reply-to');
    const references = id('references');
    return {
      isCut,
      message: {
        ...(record.uid !== undefined ? { uid: record.uid } : {}),
        ...(uidValidity !== undefined ? { uidValidity } : {}),
        ...(record.flags.length > 0 ? { flags: record.flags } : {}),
        ...(messageId ? { messageId } : {}),
        ...(inReplyTo ? { inReplyTo } : {}),
        ...(references ? { references } : {}),
        fromAddr: shown.from || UNKNOWN_SENDER,
        ...(rawFrom ? { rawFromAddr: rawFrom } : {}),
        toAddr: shown.to || user,
        ...(shown.replyTo ? { replyTo: shown.replyTo } : {}),
        subject: shown.subject || '(no subject)',
        body,
        ...(receivedAt !== undefined ? { receivedAt } : {}),
        ...(record.internalDate !== undefined ? { arrivedAt: record.internalDate } : {}),
        ...(attachments.length > 0 ? { attachments } : {}),
        isIncomplete: content.isUnread || content.missing.length > 0 || (isPlain && !isText),
      },
    };
  }
}

const OTHER_NUMBERS = 'The mail server gave the mails of the inbox other numbers meanwhile. The next sync reads them again';

interface FetchedMails {
  readonly messages: readonly ImapFetchedMessage[];
  /** Whether some of the last ones that were asked for are still to come. */
  readonly isCutShort: boolean;
}

/** A mail that did not come, while others did. It is asked for again; see mail-repair.ts. */
function unsentMail(inbox: Inbox, user: string, { uid, arrivedAt }: Wanted['each'][number], why: MissingText): ImapFetchedMessage {
  return {
    ...(uid !== undefined ? { uid } : {}),
    ...(inbox.uidValidity !== undefined ? { uidValidity: inbox.uidValidity } : {}),
    ...(arrivedAt !== undefined ? { receivedAt: arrivedAt, arrivedAt } : {}),
    fromAddr: UNKNOWN_SENDER,
    toAddr: user,
    subject: '(no subject)',
    body: noteMissing('', why),
    isIncomplete: true,
  };
}

/**
 * Mails that did not come in one answer, because the memory has no room for it or the server refuses one of them, each by
 * itself. Anything else that goes wrong ends it, so that no mail is taken for fetched that was not.
 */
async function fetchOneByOne(open: () => Promise<Inbox>, first: Inbox, wanted: Wanted, mailbox: ImapMailbox, why: unknown): Promise<FetchedMails> {
  const { signal, user, pass } = mailbox;
  const messages: ImapFetchedMessage[] = [];
  const refused: Array<Wanted['each'][number]> = [];
  let connection: { readonly inbox: Inbox; readonly reader: MailReader } | undefined;
  let fault: unknown;
  let isCutShort = false;
  let withoutRoom = 0;
  const disconnect = (): void => {
    connection?.inbox.end();
    connection = undefined;
  };
  try {
    for (const mail of wanted.each) {
      if (!connection) {
        const inbox = await open();
        connection = { inbox, reader: new MailReader(inbox, mailbox) };
        if (first.uidValidity !== undefined && inbox.uidValidity !== undefined && first.uidValidity !== inbox.uidValidity) {
          throw new Error(OTHER_NUMBERS);
        }
      }
      try {
        const [record] = await fetchRecords(connection.inbox.io, 'A3', `${mail.fetch} ${mailItems(false)}`, pass);
        // Without one it was removed meanwhile.
        const { message, isCut }: ReadMail = record
          ? await connection.reader.read({ ...record, uid: record.uid ?? mail.uid }, mail.fetch, true)
          : { isCut: false };
        isCutShort = isCut && messages.length > 0;
        if (isCutShort) break;
        if (message) messages.push(message);
        if (connection.inbox.io.isClosed()) disconnect();
      } catch (err) {
        if (err instanceof RefusedError) {
          refused.push(mail);
          fault ??= err;
          continue;
        }
        disconnect();
        if (signal?.aborted || !(err instanceof TooLongAnswerError)) throw err;
        withoutRoom += 1;
        if (mail.uid !== undefined) {
          messages.push(unsentMail(first, user, mail, 'no-room'));
        } else if (messages.length === 0 && withoutRoom >= 2) {
          break;
        }
      }
    }
  } catch (err) {
    fault = err;
    isCutShort = true;
  } finally {
    disconnect();
  }
  if (messages.length === 0) throw fault ?? why;
  for (const mail of refused) if (mail.uid !== undefined) messages.push(unsentMail(first, user, mail, 'refused'));
  return { messages, isCutShort };
}

/** Fetches mails, the `oldest` or the `newest` first. The answer says when it stopped before the last of them. */
async function fetchMails(
  open: () => Promise<Inbox>, inbox: Inbox, wanted: Wanted, mailbox: ImapMailbox, first: 'oldest' | 'newest',
): Promise<FetchedMails> {
  const keepAt = Date.now() + KEEP_AFTER_MS;
  let records: FetchRecord[];
  try {
    records = await fetchRecords(inbox.io, 'A3', `${wanted.all} ${mailItems(true)}`, mailbox.pass);
  } catch (err) {
    if (mailbox.signal?.aborted || !(err instanceof TooLongAnswerError || (err instanceof RefusedError && wanted.each.length > 1))) throw err;
    inbox.end();
    return fetchOneByOne(open, inbox, wanted, mailbox, err);
  }
  const place = ({ uid = Number.MAX_SAFE_INTEGER }: FetchRecord): number => (first === 'oldest' ? uid : -uid);
  records.sort((a, b) => place(a) - place(b));
  const reader = new MailReader(inbox, mailbox);
  const messages: ImapFetchedMessage[] = [];
  for (const [i, record] of records.entries()) {
    if (messages.length > 0 && Date.now() > keepAt) return { messages, isCutShort: true };
    const { message, isCut } = await reader.read(record, record.uid !== undefined ? `UID FETCH ${record.uid}` : `FETCH ${record.position}`, false);
    // The next time starts with this mail and gets it whole. Only as the very first is it kept as it is.
    if (isCut && messages.length > 0) return { messages, isCutShort: true };
    if (message) messages.push(message);
    if (isCut && inbox.io.isClosed()) return { messages, isCutShort: i < records.length - 1 };
  }
  return { messages, isCutShort: false };
}

/** So many numbers are asked for at once. */
const UID_WINDOW = 5_000;
const MAX_UID_WINDOWS = 16;

/** The mails that came in after the one with this number, the oldest first, up to `limit`. */
async function mailsAfter({ io, uidNext }: Inbox, sinceUid: number, limit: number, pass: string): Promise<{ readonly uids: readonly number[]; readonly hasMore: boolean }> {
  const found = new Set<number>();
  const look = async (tag: string, range: string): Promise<void> => {
    for (const { uid } of await fetchRecords(io, tag, `UID FETCH ${range} (UID)`, pass)) {
      // The range "101:*" also gives the last mail there is when that has a lower number.
      if (uid !== undefined && Number.isSafeInteger(uid) && uid > sinceUid) found.add(uid);
    }
  };
  const from = sinceUid + 1;
  const last = uidNext !== undefined && uidNext > from ? uidNext - 1 : undefined;
  let next = from;
  if (last === undefined || last - from <= UID_WINDOW) {
    await look('A2U', `${from}:*`);
    next = Infinity;
  }
  for (let n = 0; last !== undefined && next <= last && found.size <= limit; n += 1) {
    const end = n === MAX_UID_WINDOWS - 1 ? last : Math.min(last, next + UID_WINDOW - 1);
    await look(n === 0 ? 'A2U' : `A2U${n}`, `${next}:${end}`);
    next = end + 1;
  }
  return { uids: [...found].sort((a, b) => a - b).slice(0, limit), hasMore: found.size > limit || (last !== undefined && next <= last) };
}

/**
 * The mails that came in after the one numbered `sinceUid`, the oldest first; the newest there are when the server does
 * not know that number any more. `goesOn` when more of them can be fetched now.
 */
export async function fetchNewViaImap(config: ImapMailbox & {
  readonly limit?: number | undefined;
  readonly sinceUid?: number | undefined;
  readonly expectedUidValidity?: number | undefined;
}): Promise<{ readonly messages: readonly ImapFetchedMessage[]; readonly goesOn: boolean }> {
  const open = await inboxOpener(config);
  const inbox = await open();
  try {
    if (inbox.exists === 0) return { messages: [], goesOn: false };
    const limit = Math.max(1, Math.min(STEP_MAILS, config.limit ?? 10));
    const { sinceUid, expectedUidValidity } = config;
    const isRenumbered = expectedUidValidity !== undefined && inbox.uidValidity !== undefined && expectedUidValidity !== inbox.uidValidity;
    if (sinceUid === undefined || sinceUid <= 0 || isRenumbered) {
      const { messages } = await fetchMails(open, inbox, byPosition(Math.max(1, inbox.exists - limit + 1), inbox.exists), config, 'oldest');
      return { messages: inOrder(messages), goesOn: false };
    }
    const { uids, hasMore } = await mailsAfter(inbox, sinceUid, limit, config.pass);
    if (uids.length === 0) return { messages: [], goesOn: false };
    const { messages, isCutShort } = await fetchMails(open, inbox, byNumber(uids.map((uid) => ({ uid }))), config, 'oldest');
    const fresh = messages.filter(({ uid }) => uid === undefined || uid > sinceUid);
    return { messages: inOrder(fresh), goesOn: fresh.length > 0 && (hasMore || isCutShort) };
  } finally {
    inbox.end();
  }
}

/** Which of these numbers are still in the inbox. Some mail programs only mark a mail as deleted there when they move it. */
export async function numbersInInbox(mailbox: ImapMailbox, uids: readonly number[], numbering: number): Promise<ReadonlySet<number>> {
  const inbox = await (await inboxOpener(mailbox))();
  try {
    if ((inbox.uidValidity ?? 0) !== numbering) throw new Error(OTHER_NUMBERS);
    const there = new Set<number>();
    for (let at = 0; inbox.exists !== 0 && at < uids.length; at += NUMBERS_PER_COMMAND) {
      const asked = uids.slice(at, at + NUMBERS_PER_COMMAND).join(',');
      for (const { uid, flags } of await fetchRecords(inbox.io, `A2N${at}`, `UID FETCH ${asked} (UID FLAGS)`, mailbox.pass)) {
        if (uid !== undefined && !flags.some((flag) => /^\\deleted$/i.test(flag))) there.add(uid);
      }
    }
    return there;
  } finally {
    inbox.end();
  }
}

function inOrder(messages: readonly ImapFetchedMessage[]): ImapFetchedMessage[] {
  return [...messages].sort((a, b) => (a.uid ?? Number.MAX_SAFE_INTEGER) - (b.uid ?? Number.MAX_SAFE_INTEGER));
}

export async function fetchRecentViaImap(config: Parameters<typeof fetchNewViaImap>[0]): Promise<ImapFetchedMessage[]> {
  return [...(await fetchNewViaImap(config)).messages];
}

const isAscii = (text: string): boolean => /^[\x20-\x7e]*$/.test(text);

/**
 * The mails between two numbers that hold all words in their addresses, subject or text. A server that only knows ASCII
 * is asked for the longest part of each word that it understands, and can name mails that do not hold the word.
 */
async function searchInbox(io: Reader, range: string, words: readonly string[], pass: string): Promise<number[]> {
  const plain = words.filter(isAscii).map((word) => {
    const quoted = quoteImapString(word, 'word');
    return `OR OR OR FROM ${quoted} TO ${quoted} SUBJECT ${quoted} BODY ${quoted}`;
  });
  // Letters beyond ASCII may only be sent by themselves, each time after the server said that it waits for them.
  const others = words.filter((word) => !isAscii(word));
  const searchInAscii = (): Promise<number[]> => searchInbox(io, range, words.flatMap((word) => (
    word.split(/[^\x20-\x7e]+/).sort((a, b) => b.length - a.length)[0] || []
  )), pass);
  let line = `A2S UID SEARCH ${others.length > 0 ? 'CHARSET UTF-8 ' : ''}UID ${range}${plain.map((one) => ` ${one}`).join('')}`;
  for (const word of others) {
    io.sendLine(`${line} TEXT {${Buffer.byteLength(word)}}`);
    const { ready } = await io.readImapUntilContinuationOrTag('A2S');
    if (!ready) return searchInAscii();
    line = word;
  }
  io.sendLine(line);
  const { chunks, isOk, status } = await answerTo(io, 'A2S', pass);
  if (!isOk && others.length > 0) return searchInAscii();
  if (!isOk) throw new Error(refusedByServer('did not search the inbox', status));
  return parseSearchedUids(chunks.map((chunk) => chunk.line));
}

const FIRST_WINDOW = 500;
const LARGEST_WINDOW = 8_000;
const ENOUGH_OLDER = 20;
/** A command holds the numbers of so many mails. */
const NUMBERS_PER_COMMAND = 500;

/**
 * One step down the inbox. It looks at the numbers below those it has seen, some hundred at a time, and fetches the first
 * mails that `isStored` does not know.
 */
export async function walkInbox(
  mailbox: ImapMailbox,
  wish: WalkWish,
  isStored: (uid: number, numbering: number, messageId: string) => boolean,
): Promise<WalkStep<ImapFetchedMessage>> {
  const { pass } = mailbox;
  const keepAt = Date.now() + KEEP_AFTER_MS;
  const open = await inboxOpener(mailbox);
  const inbox = await open();
  try {
    const { io, exists, uidNext, uidValidity: numbering = 0 } = inbox;
    const known = wish.place?.numbering === numbering ? wish.place : undefined;
    let at = known?.at ?? Date.now();
    if (exists === 0) return { mails: [], place: { at, uid: 1, numbering }, isDone: true };
    let below = known?.uid ?? uidNext;
    if (below === undefined) {
      const [last] = await fetchRecords(io, 'A2T', 'UID FETCH * (UID)', pass);
      below = (last?.uid ?? 0) + 1;
    }
    const wanted: Array<{ readonly uid: number; readonly internalDate?: number | undefined }> = [];
    let window = FIRST_WINDOW;
    let isDone = false;
    looking: while (below > 1 && Date.now() < keepAt) {
      const startedAt = Date.now();
      const from = Math.max(1, below - window);
      const range = `${from}:${below - 1}`;
      const hits = wish.words.length > 0 ? (await searchInbox(io, range, wish.words, pass)).sort((a, b) => b - a) : undefined;
      const ranges = hits
        ? Array.from({ length: Math.ceil(hits.length / NUMBERS_PER_COMMAND) }, (_, i) => hits.slice(i * NUMBERS_PER_COMMAND, (i + 1) * NUMBERS_PER_COMMAND).join(','))
        : [range];
      let seen = 0;
      for (const [n, uids] of ranges.entries()) {
        const mails = (await fetchRecords(io, `A2W${n}`, `UID FETCH ${uids} (UID INTERNALDATE BODY.PEEK[HEADER.FIELDS (MESSAGE-ID)]<0.1000>)`, pass))
          .flatMap(({ uid, internalDate, header }) => (uid !== undefined && uid >= from && uid < below! ? [{ uid, internalDate, header }] : []))
          .sort((a, b) => b.uid - a.uid);
        seen += mails.length;
        const isOlder = ({ internalDate }: typeof mails[number]): boolean => wish.until !== undefined && internalDate !== undefined && internalDate < wish.until;
        // A few older ones can have been moved here since.
        if (mails.length >= ENOUGH_OLDER && mails.every(isOlder)) {
          isDone = true;
          break looking;
        }
        for (const mail of mails) {
          at = mail.internalDate ?? at;
          if (isOlder(mail) || isStored(mail.uid, numbering, sanitizeInboundHeader(parseHeaderBlock(mail.header).get('message-id') ?? ''))) continue;
          wanted.push(mail);
          if (wanted.length < STEP_MAILS) continue;
          below = mail.uid;
          break looking;
        }
      }
      below = from;
      // Where many mails were moved away, the numbers lie far apart. A search can take long over many mails.
      window = seen < 50 && Date.now() - startedAt < 2_000 ? Math.min(window * 2, LARGEST_WINDOW) : FIRST_WINDOW;
    }
    isDone ||= below <= 1;
    if (wanted.length === 0) return { mails: [], place: { at, uid: below, numbering }, isDone };
    const { messages, isCutShort } = await fetchMails(open, inbox, byNumber(wanted), mailbox, 'newest');
    if (!isCutShort) return { mails: messages, place: { at, uid: below, numbering }, isDone };
    const lowest = Math.min(...messages.map(({ uid = Infinity }) => uid));
    return {
      mails: messages,
      place: { at: wanted.find(({ uid }) => uid === lowest)?.internalDate ?? at, uid: lowest, numbering },
      isDone: false,
    };
  } finally {
    inbox.end();
  }
}
