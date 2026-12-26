/** Mails that were fetched from an IMAP server before, looked at again wherever their account has them now. */
import { isWrittenInAscii } from '@goodvibes/contracts';
import { redactKnownValues, redactLocalText } from '@goodvibes/redaction';
import { sanitizeInboundHeader, UNRESOLVED_MAIL_SECRET_REF_RE } from './headers-and-attachments.ts';
import {
  inlineImapListChunks,
  parseImapFetchItems,
  parseImapSelectMetadata,
  parseListedMailboxes,
  quoteImapString,
} from './imap-protocol.ts';
import { mailDate, parseHeaderBlock, readSectionPiece, shownHeaders, type ImapMailbox } from './imap.ts';
import { isOnlyText, readMailContent } from './mail-content.ts';
import { MAX_TEXT_BYTES } from './mail-text.ts';
import { decodeMimeBody, decodeTransferEncoding, parseBodyStructure, type ImapPart } from './mime.ts';
import type { FoundMail, MailAnswer } from './old-mails.ts';
import {
  connectPinnedMailSocket,
  createLineSocketReader,
  resolveSafeMailDestination,
  type ImapResponseChunk,
} from './pinned-transport.ts';
import { attachmentsInImapMail, type AttachmentPlace } from './received-attachments.ts';

export interface KnownMail {
  /** The number it had in the inbox, for as long as the server numbers its mails the way `uidValidity` stands for. */
  readonly uid: number;
  readonly isNumberedBy: (uidValidity: number) => boolean;
  readonly messageId: string | null;
}

interface Connection {
  /** Send a command and return the tag its answer ends with. */
  readonly send: (command: string) => string;
  /** `status`: `OK done`, `NO not now`. */
  readonly answerTo: (tag: string) => Promise<{ readonly isOk: boolean; readonly status: string; readonly chunks: readonly ImapResponseChunk[] }>;
  readonly end: () => void;
}

/** The mail server answered that it does not send something; the message is its reason. */
class NotSentError extends Error {}

/** What became of mails that were looked for. */
interface LookedFor<M, T> {
  readonly found: ReadonlyMap<M, T>;
  /** The mails the server could not say anything about, or did not send, with its reason. */
  readonly refused: ReadonlyMap<M, string>;
  /**
   * Why the server could not be reached any more, and the mail that was being asked for when the connection broke.
   * Without it, a mail that is in neither list is gone.
   */
  readonly lost?: { readonly why: unknown; readonly at: M | undefined };
}

/** An answer about a mailbox that is listed but not there, or not for this user (RFC 5530 and what older servers say). */
const IS_CLOSED_TO_USER = /\[(?:NOPERM|NONEXISTENT|CANNOT)\]|permission denied|access denied|not (?:permitted|authori[sz]ed)|(?:does not|doesn't) exist|no such/i;

async function signIn(mailbox: ImapMailbox): Promise<Connection> {
  const { user, pass, signal } = mailbox;
  const { host, addresses } = !mailbox.socketFactory || mailbox.dnsLookupFn
    ? await resolveSafeMailDestination(mailbox.host, 'IMAP', mailbox.dnsLookupFn)
    : { host: mailbox.host.trim(), addresses: [] as readonly string[] };
  if (UNRESOLVED_MAIL_SECRET_REF_RE.test(user.trim()) || UNRESOLVED_MAIL_SECRET_REF_RE.test(pass.trim())) {
    throw new Error('Refused IMAP fetch: credentials contain an unresolved secret reference');
  }
  const port = Math.max(1, Math.min(65535, Math.floor(mailbox.port || 993)));
  const sock = mailbox.socketFactory
    ? await mailbox.socketFactory(host, port)
    : await connectPinnedMailSocket({ host, port, addresses, implicitTls: true, label: 'IMAP', signal });
  // This may take as long as it needs; only a server that says nothing for a minute counts as gone.
  const io = createLineSocketReader(sock, { idleTimeoutMs: 60_000, commandDeadlineMs: Infinity, sessionDeadlineMs: Infinity, signal });
  let sent = 0;
  const connection: Connection = {
    send: (command) => {
      sent += 1;
      io.sendLine(`M${sent} ${command}`);
      return `M${sent}`;
    },
    answerTo: async (tag) => {
      const chunks = await io.readImapChunksUntilTag(tag);
      const status = redactKnownValues(chunks[chunks.length - 1]?.line ?? '', [pass]).replace(/^\S+\s+/, '');
      return { isOk: /^OK\b/i.test(status), status, chunks };
    },
    end: () => {
      if (!sock.destroyed && !io.isClosed()) {
        try { io.sendLine('M0 LOGOUT'); } catch { /* ignore */ }
      }
      io.detach();
      sock.destroy();
    },
  };
  try {
    const { isOk } = await connection.answerTo(connection.send(`LOGIN ${quoteImapString(user, 'user')} ${quoteImapString(pass, 'pass')}`));
    if (!isOk) throw new Error('IMAP LOGIN failed');
    return connection;
  } catch (err) {
    connection.end();
    throw err;
  }
}

/** The mailboxes besides the inbox in which a mail can be, the most likely first and the bin last. */
function otherMailboxes(listLines: readonly string[]): string[] {
  const rank = (attrs: readonly string[]): number => {
    if (attrs.includes('\\all')) return 0;
    if (attrs.includes('\\archive')) return 1;
    if (attrs.includes('\\junk')) return 3;
    return attrs.includes('\\trash') ? 4 : 2;
  };
  const listed = parseListedMailboxes(listLines)
    .filter((m) => m.mailbox.toUpperCase() !== 'INBOX')
    .map((m) => ({ name: m.mailbox, rank: rank(m.attrs) }))
    .sort((a, b) => a.rank - b.rank);
  // A mailbox that shows all mails of the account leaves out only the spam and the bin.
  const isAllInOne = listed[0]?.rank === 0;
  return listed.filter((m) => !isAllInOne || m.rank === 0 || m.rank > 2).map((m) => m.name);
}

/**
 * Find mails and `read` each of them: in the inbox by its number, else by its Message-ID, in the other mailboxes too.
 * `read` returns nothing for a number the open mailbox does not have. A mail at which the connection breaks counts as
 * refused when the server takes a new one, over which the others are looked for.
 */
async function readKnownMails<M extends KnownMail, T>(
  mailbox: ImapMailbox,
  mails: readonly M[],
  read: (connection: Connection, uid: number, mail: M) => Promise<T | undefined>,
): Promise<LookedFor<M, T>> {
  const found = new Map<M, T>();
  const refused = new Map<M, string>();
  /** The mail that is being asked for, and those at which a connection broke; they are not asked for a second time. */
  let asking: M | undefined;
  const broke = new Set<M>();
  let connection = await signIn(mailbox);
  let openMailbox: string | undefined;

  const ask = async (command: string): Promise<readonly ImapResponseChunk[]> => {
    const { isOk, status, chunks } = await connection.answerTo(connection.send(command));
    if (!isOk) throw new NotSentError(status);
    return chunks;
  };
  /** Ask the server for something. Without its answer nobody knows whether these mails are there. */
  const askAbout = async <A>(unknown: readonly M[], work: () => Promise<A>): Promise<A | undefined> => {
    try {
      return await work();
    } catch (err) {
      if (!(err instanceof NotSentError)) {
        connection.end();
        if (mailbox.signal?.aborted) throw err;
        if (asking) broke.add(asking);
        connection = await signIn(mailbox);
        if (openMailbox !== undefined) await ask(`EXAMINE ${openMailbox}`);
      }
      for (const mail of unknown) refused.set(mail, err instanceof Error ? err.message : String(err));
      return undefined;
    }
  };
  const open = async (name: string, unknown: readonly M[]): Promise<readonly ImapResponseChunk[] | undefined> => {
    openMailbox = undefined;
    const answer = await askAbout(unknown, () => ask(`EXAMINE ${name}`).catch((err: unknown) => {
      if (name !== 'INBOX' && err instanceof NotSentError && IS_CLOSED_TO_USER.test(err.message)) return undefined;
      throw err;
    }));
    if (answer) openMailbox = name;
    return answer;
  };
  const askFor = async (mail: M, uids: () => Promise<readonly number[]>): Promise<void> => {
    asking = mail;
    await askAbout([mail], async () => {
      for (const uid of await uids()) {
        const answer = found.has(mail) ? undefined : await read(connection, uid, mail);
        if (answer !== undefined) found.set(mail, answer);
      }
    });
    asking = undefined;
  };
  const wanted = (): M[] => mails.filter((m) => !found.has(m) && !broke.has(m) && m.messageId !== null && /^[\x20-\x7e]+$/.test(m.messageId));
  const searchOpenMailbox = async (): Promise<void> => {
    for (const mail of wanted()) {
      await askFor(mail, async () => {
        const chunks = await ask(`UID SEARCH HEADER Message-ID ${quoteImapString(mail.messageId!, 'Message-ID')}`);
        return chunks.flatMap(({ line }) => /^\*\s+SEARCH\b([\d\s]*)/i.exec(line)?.[1]?.match(/\d+/g) ?? []).map(Number);
      });
    }
  };
  try {
    const inbox = await open('INBOX', mails);
    if (inbox) {
      const { uidValidity } = parseImapSelectMetadata(inbox.map((c) => c.line));
      for (const mail of mails) if (mail.isNumberedBy(uidValidity ?? 0)) await askFor(mail, async () => [mail.uid]);
      await searchOpenMailbox();
    }
    const list = wanted().length > 0 ? await askAbout(wanted(), () => ask('LIST "" "*"')) : undefined;
    for (const name of otherMailboxes(inlineImapListChunks(list ?? []))) {
      if (wanted().length > 0 && await open(quoteImapString(name, 'mailbox'), wanted())) await searchOpenMailbox();
    }
    for (const mail of found.keys()) refused.delete(mail);
    return { found, refused };
  } catch (err) {
    if (mailbox.signal?.aborted) throw err;
    return { found, refused: new Map(), lost: { why: err, at: asking } };
  } finally {
    connection.end();
  }
}

/** A little less than the most a server may send at once. */
const PIECE_BYTES = 200 * 1024;
/** So many pieces are asked for before the first of them is here; a server far away is then not waited for each time. */
const PIECES_AHEAD = 4;

/** A part of a mail; of one that is longer than `enough` bytes at least so many. */
async function readSection({ send, answerTo }: Connection, uid: number, section: string, enough = Infinity): Promise<Buffer | undefined> {
  const pieces: Buffer[] = [];
  const asked: Array<{ readonly tag: string; readonly from: number }> = [];
  let next = 0;
  const askForNext = (): void => {
    asked.push({ tag: send(`UID FETCH ${uid} (BODY.PEEK[${section}]<${next}.${PIECE_BYTES}>)`), from: next });
    next += PIECE_BYTES;
  };
  askForNext();
  for (let piece = asked.shift(); piece; piece = asked.shift()) {
    const { isOk, status, chunks } = await answerTo(piece.tag);
    if (!isOk) {
      // The answers to the other pieces would be taken for those of the next mail.
      for (const { tag } of asked) await answerTo(tag);
      throw new NotSentError(status);
    }
    const sent = readSectionPiece(chunks, section);
    if (!sent) return pieces.length === 0 ? undefined : Buffer.concat(pieces);
    // Some servers send all of it, whatever they were asked for
    if (sent.origin === undefined) return sent.bytes;
    if (sent.origin !== piece.from) throw new Error('The mail server sent the wrong part of the file');
    pieces.push(sent.bytes);
    if (sent.bytes.length < PIECE_BYTES) return Buffer.concat(pieces);
    // Bun closes an encrypted connection that is written to while it still hands over what came in, so that ends first.
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    while (asked.length < PIECES_AHEAD && next <= enough) askForNext();
  }
  return Buffer.concat(pieces);
}

/** A file attached to a mail; undefined when it is not in the mail account any more. */
export async function fetchImapFile(
  mailbox: ImapMailbox,
  mail: KnownMail,
  place: Extract<AttachmentPlace, { in: 'imap' }>,
): Promise<Buffer | undefined> {
  const { found, refused, lost } = await readKnownMails(mailbox, [mail], async (connection, uid) => {
    const raw = await readSection(connection, uid, place.section);
    return raw && decodeTransferEncoding(raw, place.encoding);
  });
  if (lost) throw lost.why;
  const reason = refused.get(mail);
  if (reason !== undefined) throw new Error(`The mail server did not send the file: ${reason}`);
  return found.get(mail);
}

/** Whether a text can have been stored wrong: HTML lost where its links go, and some sets write letters as others. */
function wasReadWrong(part: ImapPart): boolean {
  return part.parts?.some(wasReadWrong)
    ?? (/^text\/(?:html|enriched|richtext)$/.test(part.type) || (part.charset !== undefined && isWrittenInAscii(part.charset)));
}

/** Whether a server has another mail under the number a stored one had. 4.3.0 kept an id with what looked like a password in it hidden. */
export function isOtherMail(stored: string | null, found: string | undefined): boolean {
  const id = sanitizeInboundHeader(found ?? '');
  return stored !== null && id !== '' && id !== stored && redactLocalText(id) !== stored;
}

/**
 * Stored mails as the mailbox has them now; one that the connection did not last for is missing from the answer. A text
 * is only fetched where the stored one can be wrong: a mail that is a single plain text was read whole otherwise.
 */
export async function readStoredImapMails<M extends KnownMail & { readonly isTextBroken: boolean }>(
  mailbox: ImapMailbox,
  mails: readonly M[],
): Promise<Map<M, MailAnswer>> {
  const { found, refused, lost } = await readKnownMails(mailbox, mails, async (connection, uid, stored): Promise<FoundMail | undefined> => {
    const { send, answerTo } = connection;
    const structureTag = send(`UID FETCH ${uid} (UID INTERNALDATE BODYSTRUCTURE)`);
    const headerTag = send(`UID FETCH ${uid} (BODY.PEEK[HEADER.FIELDS (FROM TO REPLY-TO SUBJECT DATE MESSAGE-ID CONTENT-TYPE)]<0.32768>)`);
    const answers = [await answerTo(structureTag), await answerTo(headerTag)] as const;
    for (const { isOk, status } of answers) if (!isOk) throw new NotSentError(status);
    const lines = inlineImapListChunks(answers[0].chunks);
    const header = answers[1].chunks.find((c) => c.literalBytes && /\bBODY\[HEADER\b/i.test(c.line))?.literalBytes;
    const at = lines.findIndex((line) => /^\*\s+\d+\s+FETCH\b.*\bBODYSTRUCTURE\b/i.test(line));
    const items = at === -1 ? undefined : parseImapFetchItems(lines.slice(at, -1).join(''));
    const structure = items?.bodyStructure;
    if (structure === undefined) return undefined;
    const headers = header ? parseHeaderBlock(header, structure) : undefined;
    if (isOtherMail(stored.messageId, headers?.get('message-id'))) return undefined;
    const shown = { ...(headers ? shownHeaders(headers) : {}), receivedAt: mailDate(headers?.get('date'), items?.internalDate) };
    const mail = parseBodyStructure(structure);
    if (!mail || (isOnlyText(mail) && !stored.isTextBroken && !wasReadWrong(mail))) return { ...shown, isIncomplete: false, attachments: [] };
    const content = await readMailContent(mail, async (part) => {
      try {
        const raw = await readSection(connection, uid, part === mail ? 'TEXT' : part.section, MAX_TEXT_BYTES);
        return raw && {
          text: decodeMimeBody(raw.subarray(0, MAX_TEXT_BYTES), part.encoding, part.charset),
          ...(raw.length > MAX_TEXT_BYTES ? { missing: 'too-long' as const } : {}),
        };
      } catch (err) {
        if (err instanceof NotSentError) return undefined;
        throw err;
      }
    });
    return {
      ...shown,
      ...(content.isUnread ? {} : { text: content.text }),
      isIncomplete: content.isUnread,
      attachments: attachmentsInImapMail(content),
    };
  });
  const answers = new Map<M, MailAnswer>(found);
  for (const mail of refused.keys()) answers.set(mail, 'refused');
  if (!lost) for (const mail of mails) if (!answers.has(mail)) answers.set(mail, 'gone');
  if (lost?.at) answers.set(lost.at, 'interrupted');
  return answers;
}
