import { isUtf8 } from 'node:buffer';
import type * as net from 'node:net';
import type * as tls from 'node:tls';
import { readCharacters } from '@goodvibes/contracts';
import { redactKnownValues } from '@goodvibes/redaction';
import type { DnsLookupFn } from '@goodvibes/sandbox';
import {
  formatDecodedAddressHeader,
  isImapBufferLimitError,
  sanitizeInboundHeader,
  UNRESOLVED_MAIL_SECRET_REF_RE,
} from './headers-and-attachments.ts';
import {
  buildImapAppendHeader,
  inlineImapListChunks,
  parseImapFetchItems,
  parseImapSelectMetadata,
  parseSpecialUseMailboxes,
  quoteImapString,
} from './imap-protocol.ts';
import { MAX_TEXT_BYTES, noteMissing, type MissingText } from './mail-text.ts';
import {
  decodeMimeBody,
  decodeRfc2047,
  parseBodyStructure,
  selectBodyParts,
  stripHtmlToText,
} from './mime.ts';
import {
  connectPinnedMailSocket,
  createLineSocketReader,
  resolveSafeMailDestination,
  setNamedIn,
  type ImapResponseChunk,
} from './pinned-transport.ts';
import { attachmentsInImapMail, type ReceivedAttachment } from './received-attachments.ts';

export interface ImapFetchedMessage {
  readonly uid?: number | undefined;
  readonly uidValidity?: number | undefined;
  readonly flags?: readonly string[] | undefined;
  readonly messageId?: string | undefined;
  readonly inReplyTo?: string | undefined;
  readonly references?: string | undefined;
  readonly fromAddr: string;
  readonly rawFromAddr?: string | undefined;
  readonly toAddr: string;
  readonly subject: string;
  readonly body: string;
  /** The date of the mail, in milliseconds; missing only when neither the mail nor the server gives one. */
  readonly receivedAt?: number | undefined;
  /** When the server took the mail in, in milliseconds. */
  readonly arrivedAt?: number | undefined;
  readonly attachments?: readonly ReceivedAttachment[] | undefined;
  /**
   * Set when the text did not come whole, for a reason that may be gone with another try: `cut` when `body` is the
   * beginning of the text with a note, `raw` when it is the beginning of the raw mail.
   */
  readonly incomplete?: 'cut' | 'raw' | undefined;
}

export interface ImapMailbox {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly pass: string;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly socketFactory?: ((host: string, port: number) => Promise<net.Socket | tls.TLSSocket>) | undefined;
  readonly signal?: AbortSignal | undefined;
}

/**
 * The date written in the mail. When there is none, or it lies in the future seen from the moment the server
 * took the mail in, that moment counts instead.
 */
function mailDate(dateHeader: string | undefined, internalDate: number | undefined): number | undefined {
  const written = dateHeader ? Date.parse(dateHeader.replace(/\([^()]*\)/g, ' ').trim()) : Number.NaN;
  const latest = (internalDate ?? Date.now()) + 24 * 3600_000;
  return written > 0 && written <= latest ? written : internalDate;
}

function parseHeaderBlock(raw: Buffer | string, structure = ''): Map<string, string> {
  const map = new Map<string, string>();
  let rawHeaders = raw.toString();
  if (typeof raw !== 'string' && !isUtf8(raw)) {
    // Older programs write names and subjects as they are, in the character set of the text.
    const named = /^content-type:(?:[^\r\n]|\r?\n[ \t])*?charset=["']?([^"';\s]+)/im.exec(raw.toString('latin1'))?.[1];
    rawHeaders = readCharacters(raw, named ?? setNamedIn(structure));
  }
  // Unfold RFC 5322 folded headers
  const unfolded = rawHeaders.replace(/\r?\n[ \t]+/g, ' ');
  for (const line of unfolded.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const val = line.slice(colon + 1).trim();
    // H-16: Keep first-seen singleton header value (never let a duplicate second `From:` overwrite
    // the first/DKIM-bound `From:` header).
    if (key && val && !map.has(key)) map.set(key, val);
  }
  return map;
}

/** Append an RFC 5322 draft message to the server's `\Drafts` mailbox via RFC 3501 `APPEND`. */
export async function appendDraftViaImap(config: {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly pass: string;
  readonly rawMessage: string;
  readonly mailbox?: string | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly socketFactory?: ((host: string, port: number) => Promise<net.Socket | tls.TLSSocket>) | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<{ readonly mailbox: string; readonly appended: boolean }> {
  const resolved = !config.socketFactory || config.dnsLookupFn
    ? await resolveSafeMailDestination(config.host, 'IMAP', config.dnsLookupFn)
    : { host: config.host.trim(), addresses: [] as readonly string[] };
  if (UNRESOLVED_MAIL_SECRET_REF_RE.test(config.user.trim()) || UNRESOLVED_MAIL_SECRET_REF_RE.test(config.pass.trim())) {
    throw new Error('Refused IMAP APPEND: credentials contain an unresolved secret reference');
  }
  const host = resolved.host;
  const port = Math.max(1, Math.min(65535, Math.floor(config.port || 993)));
  let sock: net.Socket | tls.TLSSocket;
  if (config.socketFactory) {
    sock = await config.socketFactory(host, port);
  } else {
    sock = await connectPinnedMailSocket({
      host,
      port,
      addresses: resolved.addresses,
      implicitTls: true,
      label: 'IMAP',
      signal: config.signal,
    });
  }

  let io: ReturnType<typeof createLineSocketReader> | null = null;
  try {
    io = createLineSocketReader(sock, { signal: config.signal });
    io.sendLine(`A1 LOGIN ${quoteImapString(config.user, 'user')} ${quoteImapString(config.pass, 'pass')}`);
    const loginLines = await io.readImapUntilTag('A1');
    if (!/^A1 OK\b/i.test(loginLines[loginLines.length - 1] ?? '')) {
      throw new Error('IMAP LOGIN failed');
    }

    let mailbox = config.mailbox?.trim();
    if (!mailbox) {
      io.sendLine('A2 LIST "" "*"');
      const listChunks = await io.readImapChunksUntilTag('A2');
      const special = parseSpecialUseMailboxes(inlineImapListChunks(listChunks));
      mailbox = special.drafts ?? 'Drafts';
    }

    const normalizedRaw = config.rawMessage.replace(/\r\n|\r|\n/g, '\r\n');
    const appendHeader = buildImapAppendHeader('A3', mailbox, normalizedRaw, ['\\Draft', '\\Seen']);
    io.sendLine(appendHeader.commandLine);
    const cont = await io.readImapUntilContinuationOrTag('A3');
    if (!cont.ready) {
      throw new Error(`IMAP APPEND rejected: ${redactKnownValues(cont.lines[cont.lines.length - 1] ?? 'no continuation', [config.pass])}`);
    }
    sock.write(`${normalizedRaw}\r\n`);
    const appendLines = await io.readImapUntilTag('A3');
    if (!/^A3 OK\b/i.test(appendLines[appendLines.length - 1] ?? '')) {
      throw new Error(`IMAP APPEND failed: ${redactKnownValues(appendLines[appendLines.length - 1] ?? 'unknown error', [config.pass])}`);
    }
    if (!io.isClosed()) {
      try { io.sendLine('A9 LOGOUT'); } catch { /* ignore */ }
    }
    return { mailbox, appended: true };
  } finally {
    try { io?.detach(); } catch { /* ignore */ }
    try { sock.destroy(); } catch { /* ignore */ }
  }
}

/** The first piece of a text, fetched along with the headers: enough for most mails. */
const FIRST_TEXT_BYTES = 16_384;
/** Further pieces of a longer text; the reader takes at most 256 KiB at once. */
const NEXT_TEXT_BYTES = 200 * 1024;
/** Time for the texts of one sync. It lies below the limit of the connection, so what has arrived is always kept. */
const TEXT_FETCH_BUDGET_MS = 35_000;

function incompleteness(isTextRead: boolean, missing: MissingText | undefined): Pick<ImapFetchedMessage, 'incomplete'> {
  if (!isTextRead) return { incomplete: 'raw' };
  return missing && missing !== 'too-long' ? { incomplete: 'cut' } : {};
}

/** The bytes a server answered for one section of a mail, sent as a literal or as a quoted string. */
export function readSectionPiece(
  chunks: readonly ImapResponseChunk[],
  section: string,
): { readonly origin: number | undefined; readonly bytes: Buffer } | undefined {
  const re = new RegExp(`BODY\\[${section.replace(/\./g, '\\.')}\\]\\s*(?:<(\\d+)>)?\\s*(?:\\{\\d+\\}$|"((?:\\\\.|[^"\\\\])*)")`, 'i');
  for (const chunk of chunks) {
    const m = re.exec(chunk.line);
    if (!m) continue;
    const bytes = m[2] !== undefined ? Buffer.from(m[2].replace(/\\(.)/g, '$1'), 'utf8') : chunk.literalBytes;
    if (bytes) return { origin: m[1] !== undefined ? Number.parseInt(m[1], 10) : undefined, bytes };
  }
  return undefined;
}

/**
 * Fetch the rest of a text whose first piece (`start`, for which `asked` bytes were requested) is already here.
 * A server that breaks off midway costs the rest of this one text, never the sync.
 */
async function fetchWholeText(
  io: ReturnType<typeof createLineSocketReader>,
  input: {
    readonly tag: string;
    /** `UID FETCH <uid>` or `FETCH <seq>`. */
    readonly fetch: string;
    readonly section: string;
    readonly start: Buffer;
    readonly asked: number;
    readonly deadlineAt: number;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<{ readonly bytes: Buffer; readonly missing?: MissingText | undefined }> {
  // Fewer bytes than asked for: that was all. More: the server does not cut texts and sent all of it.
  if (input.start.length !== input.asked) return { bytes: input.start };
  const pieces = [input.start];
  let have = input.start.length;
  const result = (missing?: MissingText): { bytes: Buffer; missing?: MissingText | undefined } => ({
    bytes: Buffer.concat(pieces),
    ...(missing ? { missing } : {}),
  });
  for (let n = 1; ; n += 1) {
    if (have >= MAX_TEXT_BYTES) return result('too-long');
    if (Date.now() > input.deadlineAt) return result('no-time');
    if (io.isClosed()) return result('refused');
    const tag = `${input.tag}N${n}`;
    const asked = Math.min(NEXT_TEXT_BYTES, MAX_TEXT_BYTES - have);
    let chunks: ImapResponseChunk[];
    try {
      io.sendLine(`${tag} ${input.fetch} (BODY.PEEK[${input.section}]<${have}.${asked}>)`);
      chunks = await io.readImapChunksUntilTag(tag);
    } catch (err) {
      if (input.signal?.aborted) throw err;
      return result('refused');
    }
    if (!new RegExp(`^${tag}\\s+OK\\b`, 'i').test(chunks[chunks.length - 1]?.line ?? '')) return result('refused');
    const piece = readSectionPiece(chunks, input.section);
    if (!piece || piece.bytes.length === 0) return result();
    if (piece.origin === undefined) return { bytes: piece.bytes };
    if (piece.origin !== have) return result('refused');
    pieces.push(piece.bytes);
    have += piece.bytes.length;
    if (piece.bytes.length < asked) return result();
  }
}

/** Real RFC 3501 IMAP-over-TLS reader with UIDVALIDITY/UID cursoring, literal-safe parsing, and MIME decoding. */
export async function fetchRecentViaImap(config: ImapMailbox & {
  readonly limit?: number | undefined;
  readonly sinceUid?: number | undefined;
  readonly expectedUidValidity?: number | undefined;
}): Promise<ImapFetchedMessage[]> {
  return (await fetchViaImap(config)).messages;
}

export interface ImapReread {
  readonly messages: readonly ImapFetchedMessage[];
  /** False when the server has numbered its mails anew since; then nothing was read. */
  readonly isSameNumbering: boolean;
  /** The mails that were not looked at, for lack of time. Those neither here nor in `messages` are gone from the server. */
  readonly notReached: ReadonlySet<number>;
}

/** Read mails again that were fetched before, at most 25 of them, given by their UIDs. */
export async function rereadViaImap(config: ImapMailbox & {
  readonly uids: readonly number[];
  readonly uidValidity: number;
}): Promise<ImapReread> {
  const { messages, uidValidity, notReached } = await fetchViaImap({
    ...config,
    limit: config.uids.length,
    expectedUidValidity: config.uidValidity,
  });
  return { messages, isSameNumbering: (uidValidity ?? 0) === config.uidValidity, notReached };
}

async function fetchViaImap(config: ImapMailbox & {
  readonly limit?: number | undefined;
  readonly sinceUid?: number | undefined;
  readonly expectedUidValidity?: number | undefined;
  /** Fetch these mails instead of new ones. */
  readonly uids?: readonly number[] | undefined;
}): Promise<{
  readonly messages: ImapFetchedMessage[];
  readonly uidValidity: number | undefined;
  readonly notReached: ReadonlySet<number>;
}> {
  const textDeadlineAt = Date.now() + TEXT_FETCH_BUDGET_MS;
  const resolved = !config.socketFactory || config.dnsLookupFn
    ? await resolveSafeMailDestination(config.host, 'IMAP', config.dnsLookupFn)
    : { host: config.host.trim(), addresses: [] as readonly string[] };
  if (UNRESOLVED_MAIL_SECRET_REF_RE.test(config.user.trim()) || UNRESOLVED_MAIL_SECRET_REF_RE.test(config.pass.trim())) {
    throw new Error('Refused IMAP fetch: credentials contain an unresolved secret reference');
  }
  const host = resolved.host;
  const port = Math.max(1, Math.min(65535, Math.floor(config.port || 993)));
  let sock: net.Socket | tls.TLSSocket;
  if (config.socketFactory) {
    sock = await config.socketFactory(host, port);
  } else {
    sock = await connectPinnedMailSocket({
      host,
      port,
      addresses: resolved.addresses,
      implicitTls: true,
      label: 'IMAP',
      signal: config.signal,
    });
  }

  let io: ReturnType<typeof createLineSocketReader> | null = null;
  try {
    io = createLineSocketReader(sock, { signal: config.signal });
    io.sendLine(`A1 LOGIN ${quoteImapString(config.user, 'user')} ${quoteImapString(config.pass, 'pass')}`);
    const loginLines = await io.readImapUntilTag('A1');
    if (!/^A1 OK\b/i.test(loginLines[loginLines.length - 1] ?? '')) throw new Error('IMAP LOGIN failed');

    io.sendLine('A2 SELECT INBOX');
    const selLines = await io.readImapUntilTag('A2');
    const selStatusLine = selLines[selLines.length - 1] ?? '';
    if (!/^A2\s+OK\b/i.test(selStatusLine)) {
      throw new Error(`IMAP SELECT INBOX failed: ${redactKnownValues(selStatusLine || 'missing tagged response', [config.pass])}`);
    }
    const selMeta = parseImapSelectMetadata(selLines);
    const notReached = new Set(config.uids);
    const result = (messages: ImapFetchedMessage[]): Awaited<ReturnType<typeof fetchViaImap>> => ({
      messages,
      uidValidity: selMeta.uidValidity,
      notReached,
    });
    const uidValidityChanged =
      config.expectedUidValidity !== undefined
      && selMeta.uidValidity !== undefined
      && config.expectedUidValidity !== selMeta.uidValidity;
    if (selMeta.exists === 0) notReached.clear();
    if (selMeta.exists === 0 || (config.uids && uidValidityChanged)) {
      if (!io.isClosed()) {
        try { io.sendLine('A9 LOGOUT'); } catch { /* ignore */ }
      }
      return result([]);
    }

    const maxFetch = Math.max(1, Math.min(25, config.limit ?? 10));
    const useUidRange = typeof config.sinceUid === 'number' && config.sinceUid > 0 && !uidValidityChanged;
    const boundedHeaderItem = 'BODY.PEEK[HEADER.FIELDS (FROM TO SUBJECT DATE MESSAGE-ID IN-REPLY-TO REFERENCES CONTENT-TYPE CONTENT-TRANSFER-ENCODING)]<0.32768>';
    const firstTextItem = `BODY.PEEK[TEXT]<0.${FIRST_TEXT_BYTES}>`;
    const fullFetchItems = `(UID FLAGS INTERNALDATE BODYSTRUCTURE ${boundedHeaderItem} ${firstTextItem})`;
    let targetUids: readonly number[] = config.uids ?? [];
    let fetchCmd: string;
    if (config.uids) {
      fetchCmd = `A3 UID FETCH ${targetUids.join(',')} ${fullFetchItems}`;
    } else if (useUidRange) {
      // Discover UIDs first using lightweight `(UID)` fetch; window large UID gaps when UIDNEXT is known
      // so massive offline backlogs never exceed the 2 MiB IMAP response cap.
      const discoveredUids = new Set<number>();
      // M-15: Reassemble multi-chunk `* <seq> FETCH` responses (preserving literal placeholders for BODY
      // and safely quoting non-BODY literals so literal payloads can never spoof UIDs) before calling
      // quote/literal/paren-aware `parseImapFetchItems`.
      const collectDiscoveredUids = (
        uidChunks: readonly ImapResponseChunk[],
        tag: string,
      ): string => {
        const tagRe = new RegExp(`^${tag}\\s+(?:OK|NO|BAD)\\b`, 'i');
        let uidStatusLine = '';
        let metaBuffer = '';
        let prevEndedWithNonBodyLiteral = false;
        const flushFetchMeta = (): void => {
          if (!metaBuffer) return;
          const parsed = parseImapFetchItems(metaBuffer);
          if (parsed.uid !== undefined && Number.isSafeInteger(parsed.uid) && parsed.uid > config.sinceUid!) {
            discoveredUids.add(parsed.uid);
          }
          metaBuffer = '';
          prevEndedWithNonBodyLiteral = false;
        };
        for (const ch of uidChunks) {
          const line = ch.line;
          if (tagRe.test(line)) {
            uidStatusLine = line;
            flushFetchMeta();
            break;
          }
          if (/^\*\s+\d+\s+FETCH\b/i.test(line)) {
            flushFetchMeta();
          } else if (/^\*\s+/.test(line)) {
            flushFetchMeta();
            continue;
          } else if (!metaBuffer) {
            continue;
          }
          const joinSep = metaBuffer.length === 0 || prevEndedWithNonBodyLiteral ? '' : ' ';
          if (ch.literal !== undefined) {
            if (/BODY(?:\.PEEK)?\[[^\]]*\]\s*(?:<\d+>)?\s*\{\d+\+?\}$/i.test(line)) {
              metaBuffer += `${joinSep}${line}`;
              prevEndedWithNonBodyLiteral = false;
            } else {
              const safeLit = quoteImapString(ch.literal.replace(/[\r\n\0]+/g, ' '), 'literal');
              const expanded = line.replace(/\{\d+\+?\}$/, () => safeLit);
              metaBuffer += `${joinSep}${expanded}`;
              prevEndedWithNonBodyLiteral = true;
            }
          } else {
            metaBuffer += `${joinSep}${line}`;
            prevEndedWithNonBodyLiteral = false;
          }
        }
        flushFetchMeta();
        return uidStatusLine;
      };
      const UID_WINDOW_SIZE = 5_000;
      const MAX_UID_WINDOWS = 16;
      const startUid = config.sinceUid! + 1;
      const upperUidKnown = selMeta.uidNext !== undefined && selMeta.uidNext > startUid
        ? selMeta.uidNext - 1
        : undefined;
      if (upperUidKnown !== undefined && (upperUidKnown - startUid) > UID_WINDOW_SIZE) {
        let winStart = startUid;
        for (let w = 0; w < MAX_UID_WINDOWS && winStart <= upperUidKnown && discoveredUids.size < maxFetch; w += 1) {
          const winEnd = w === MAX_UID_WINDOWS - 1 ? upperUidKnown : Math.min(upperUidKnown, winStart + UID_WINDOW_SIZE - 1);
          const tag = w === 0 ? 'A2U' : `A2U${w}`;
          io.sendLine(`${tag} UID FETCH ${winStart}:${winEnd} (UID)`);
          const uidChunks = await io.readImapChunksUntilTag(tag);
          const uidStatusLine = collectDiscoveredUids(uidChunks, tag);
          if (!new RegExp(`^${tag}\\s+OK\\b`, 'i').test(uidStatusLine)) {
            throw new Error(`IMAP FETCH failed: ${redactKnownValues(uidStatusLine || 'missing tagged response', [config.pass])}`);
          }
          winStart = winEnd + 1;
        }
      } else {
        io.sendLine(`A2U UID FETCH ${startUid}:* (UID)`);
        const uidChunks = await io.readImapChunksUntilTag('A2U');
        const uidStatusLine = collectDiscoveredUids(uidChunks, 'A2U');
        if (!/^A2U\s+OK\b/i.test(uidStatusLine)) {
          throw new Error(`IMAP FETCH failed: ${redactKnownValues(uidStatusLine || 'missing tagged response', [config.pass])}`);
        }
      }
      targetUids = [...discoveredUids].sort((a, b) => a - b).slice(0, maxFetch);
      if (targetUids.length === 0) {
        if (!io.isClosed()) {
          try { io.sendLine('A9 LOGOUT'); } catch { /* ignore */ }
        }
        return result([]);
      }
      fetchCmd = `A3 UID FETCH ${targetUids.join(',')} ${fullFetchItems}`;
    } else {
      fetchCmd = `A3 FETCH ${Math.max(1, selMeta.exists - maxFetch + 1)}:${selMeta.exists} ${fullFetchItems}`;
    }
    let chunks: ImapResponseChunk[];
    try {
      io.sendLine(fetchCmd);
      chunks = await io.readImapChunksUntilTag('A3');
    } catch (batchErr) {
      // H-15 / Cycle 7 #16: If a poison-pill message's >256 KiB BODYSTRUCTURE caused A3 to blow buffer caps,
      // fall back to fetching messages individually without BODYSTRUCTURE on a clean connection.
      // Works for both UID-range delta sync AND initial / post-UIDVALIDITY sequence-range sync.
      // Transient errors (LOGIN/SELECT/A3 NO/BAD/network/timeout/abort) stop immediately so last_uid never skips legitimate mail.
      if (!config.signal?.aborted && isImapBufferLimitError(batchErr)) {
        try { io.detach(); } catch { /* ignore */ }
        io = null;
        try { sock.destroy(); } catch { /* ignore */ }

        const targets: Array<{ readonly mode: 'uid' | 'seq'; readonly id: number }> =
          targetUids.length > 0
            ? targetUids.map((uid) => ({ mode: 'uid' as const, id: uid }))
            : Array.from(
                { length: Math.max(0, selMeta.exists - Math.max(1, selMeta.exists - maxFetch + 1) + 1) },
                (_, idx) => ({ mode: 'seq' as const, id: Math.max(1, selMeta.exists - maxFetch + 1) + idx }),
              );

        const recovered: ImapFetchedMessage[] = [];
        let realRecoveredCount = 0;
        let consecutiveSeqBufferFailures = 0;
        let transientErr: unknown = null;
        let fallbackSock: net.Socket | tls.TLSSocket | null = null;
        let fallbackIo: ReturnType<typeof createLineSocketReader> | null = null;
        const closeFallback = (): void => {
          try { fallbackIo?.detach(); } catch { /* ignore */ }
          fallbackIo = null;
          try { fallbackSock?.destroy(); } catch { /* ignore */ }
          fallbackSock = null;
        };

        try {
          for (const target of targets) {
            if (config.signal?.aborted) {
              transientErr = new Error('Mail operation aborted');
              break;
            }
            if (!fallbackSock || !fallbackIo) {
              try {
                fallbackSock = config.socketFactory
                  ? await config.socketFactory(host, port)
                  : await connectPinnedMailSocket({
                      host,
                      port,
                      addresses: resolved.addresses,
                      implicitTls: true,
                      label: 'IMAP',
                      signal: config.signal,
                    });
                fallbackIo = createLineSocketReader(fallbackSock, { signal: config.signal });
                fallbackIo.sendLine(`A1 LOGIN ${quoteImapString(config.user, 'user')} ${quoteImapString(config.pass, 'pass')}`);
                const l = await fallbackIo.readImapUntilTag('A1');
                if (!/^A1\s+OK\b/i.test(l[l.length - 1] ?? '')) {
                  throw new Error('IMAP LOGIN failed during fallback');
                }
                fallbackIo.sendLine('A2 SELECT INBOX');
                const s = await fallbackIo.readImapUntilTag('A2');
                const sStatus = s[s.length - 1] ?? '';
                if (!/^A2\s+OK\b/i.test(sStatus)) {
                  throw new Error(`IMAP SELECT INBOX failed during fallback: ${redactKnownValues(sStatus || 'missing tagged response', [config.pass])}`);
                }
                const fallbackSelMeta = parseImapSelectMetadata(s);
                if (
                  selMeta.uidValidity !== undefined
                  && fallbackSelMeta.uidValidity !== undefined
                  && fallbackSelMeta.uidValidity !== selMeta.uidValidity
                ) {
                  throw new Error(
                    `IMAP UIDVALIDITY rotated during fallback reconnect (${selMeta.uidValidity} -> ${fallbackSelMeta.uidValidity}); aborting stale UID fallback`,
                  );
                }
              } catch (connErr) {
                closeFallback();
                transientErr = connErr;
                break;
              }
            }

            try {
              const singleCmd = target.mode === 'uid'
                ? `A3 UID FETCH ${target.id} (UID FLAGS INTERNALDATE ${boundedHeaderItem} ${firstTextItem})`
                : `A3 FETCH ${target.id} (UID FLAGS INTERNALDATE ${boundedHeaderItem} ${firstTextItem})`;
              fallbackIo.sendLine(singleCmd);
              const sChunks = await fallbackIo.readImapChunksUntilTag('A3');
              let singleStatusLine = '';
              let sawFetch = false;
              let inFetch = false;
              let metaBuffer = '';
              let prevNonBodyLiteral = false;
              let hdrRaw: Buffer | string = '';
              let bodyRaw = '';
              let bodyBytes: Buffer | undefined;
              for (const c of sChunks) {
                if (/^A3\s+(?:OK|NO|BAD)\b/i.test(c.line)) {
                  singleStatusLine = c.line;
                  break;
                }
                if (/^\*\s+\d+\s+FETCH\b/i.test(c.line)) {
                  sawFetch = true;
                  inFetch = true;
                  metaBuffer = '';
                  prevNonBodyLiteral = false;
                } else if (!inFetch) {
                  // Ignore RFC 3501 unsolicited untagged responses (e.g. `* N EXISTS`, `* N EXPUNGE`, `* OK [ALERT]`)
                  // arriving before `* <seq> FETCH (...)`.
                  continue;
                } else if (
                  !prevNonBodyLiteral
                  && /^\*\s+(?:\d+\s+(?:EXISTS|RECENT|EXPUNGE)|OK|NO|BAD|BYE|FLAGS|CAPABILITY)\b/i.test(c.line)
                ) {
                  // Unsolicited untagged response after FETCH completed; do not append into FETCH metadata.
                  inFetch = false;
                  continue;
                }
                const sep = metaBuffer.length === 0 || prevNonBodyLiteral ? '' : ' ';
                if (c.literal !== undefined) {
                  if (/BODY\[HEADER[^\]]*\]\s*(?:<\d+>)?\s*\{\d+\}$/i.test(c.line)) {
                    hdrRaw = c.literalBytes ?? c.literal;
                    metaBuffer += `${sep}${c.line}`;
                    prevNonBodyLiteral = false;
                  } else if (/BODY\[TEXT\]\s*(?:<\d+>)?\s*\{\d+\}$/i.test(c.line)) {
                    bodyRaw = c.literal;
                    bodyBytes = c.literalBytes;
                    metaBuffer += `${sep}${c.line}`;
                    prevNonBodyLiteral = false;
                  } else {
                    const safeLit = quoteImapString(c.literal.replace(/[\r\n\0]+/g, ' '), 'literal');
                    metaBuffer += `${sep}${c.line.replace(/\{\d+\}$/, () => safeLit)}`;
                    prevNonBodyLiteral = true;
                  }
                } else {
                  metaBuffer += `${sep}${c.line}`;
                  prevNonBodyLiteral = false;
                }
              }
              if (!/^A3\s+OK\b/i.test(singleStatusLine)) {
                transientErr = new Error(
                  `IMAP FETCH failed during fallback: ${redactKnownValues(singleStatusLine || 'missing tagged response', [config.pass])}`,
                );
                break;
              }
              if (!sawFetch) {
                // RFC 3501: A3 OK with no untagged FETCH indicates the message was expunged; skip cleanly.
                notReached.delete(target.id);
                continue;
              }
              const parsedSingle = parseImapFetchItems(metaBuffer);
              const resolvedUid = parsedSingle.uid ?? (target.mode === 'uid' ? target.id : undefined);
              if (useUidRange && resolvedUid !== undefined && resolvedUid <= config.sinceUid!) {
                continue;
              }
              const hdrs = parseHeaderBlock(hdrRaw);
              const rawFrom = sanitizeInboundHeader(hdrs.get('from') ?? '');
              const fromAddr = formatDecodedAddressHeader(rawFrom) || 'unknown@imap';
              const toAddr = formatDecodedAddressHeader(hdrs.get('to') ?? config.user) || config.user;
              const subject = sanitizeInboundHeader(decodeRfc2047(hdrs.get('subject') ?? '(no subject)')) || '(no subject)';
              const messageId = hdrs.get('message-id') ? sanitizeInboundHeader(hdrs.get('message-id')!) : undefined;
              const inReplyTo = hdrs.get('in-reply-to') ? sanitizeInboundHeader(hdrs.get('in-reply-to')!) : undefined;
              const references = hdrs.get('references') ? sanitizeInboundHeader(hdrs.get('references')!) : undefined;
              const receivedAt = mailDate(hdrs.get('date'), parsedSingle.internalDate);
              const ct = hdrs.get('content-type') ?? 'text/plain';
              const cte = hdrs.get('content-transfer-encoding') ?? '7bit';
              const csMatch = /charset=["']?([^"';\s]+)/i.exec(ct);
              let missing: MissingText | undefined;
              if (bodyBytes && /^text\//i.test(ct)) {
                const whole = await fetchWholeText(fallbackIo, {
                  tag: 'A4T',
                  fetch: resolvedUid !== undefined ? `UID FETCH ${resolvedUid}` : `FETCH ${target.id}`,
                  section: 'TEXT',
                  start: bodyBytes,
                  asked: FIRST_TEXT_BYTES,
                  deadlineAt: textDeadlineAt,
                  signal: config.signal,
                });
                bodyBytes = whole.bytes;
                missing = whole.missing;
                if (fallbackIo.isClosed()) closeFallback();
              }
              // The next sync starts with this mail and gets it whole.
              if (missing && missing !== 'too-long' && recovered.length > 0) break;
              let body = decodeMimeBody(bodyBytes ?? bodyRaw, cte, csMatch?.[1]);
              if (/text\/html/i.test(ct)) body = stripHtmlToText(body);
              body = noteMissing(body, missing);
              recovered.push({
                ...(resolvedUid !== undefined ? { uid: resolvedUid } : {}),
                ...(selMeta.uidValidity !== undefined ? { uidValidity: selMeta.uidValidity } : {}),
                ...(parsedSingle.flags.length > 0 ? { flags: parsedSingle.flags } : {}),
                ...(messageId ? { messageId } : {}),
                ...(inReplyTo ? { inReplyTo } : {}),
                ...(references ? { references } : {}),
                fromAddr,
                ...(rawFrom ? { rawFromAddr: rawFrom } : {}),
                toAddr,
                subject,
                body: body.trim() || '[Truncated: message metadata exceeded IMAP sync buffer limit]',
                ...(receivedAt !== undefined ? { receivedAt } : {}),
                ...(parsedSingle.internalDate !== undefined ? { arrivedAt: parsedSingle.internalDate } : {}),
                ...incompleteness(/^text\//i.test(ct), missing),
              });
              notReached.delete(target.id);
              realRecoveredCount += 1;
              consecutiveSeqBufferFailures = 0;
            } catch (singleErr) {
              closeFallback();
              if (!config.signal?.aborted && isImapBufferLimitError(singleErr)) {
                if (target.mode === 'uid') {
                  // Explicit buffer-limit poison pill with known UID: quarantine-skip while preserving UID watermark progression
                  recovered.push({
                    uid: target.id,
                    ...(selMeta.uidValidity !== undefined ? { uidValidity: selMeta.uidValidity } : {}),
                    fromAddr: 'unknown@imap',
                    toAddr: config.user,
                    subject: '(oversized message skipped)',
                    body: '[Skipped: IMAP message exceeded sync buffer safety limit]',
                  });
                  notReached.delete(target.id);
                } else {
                  consecutiveSeqBufferFailures += 1;
                  if (realRecoveredCount === 0 && consecutiveSeqBufferFailures >= 2) {
                    break;
                  }
                }
              } else {
                // Transient error (timeout, network reset, abort): stop immediately so last_uid never skips legitimate mail
                transientErr = singleErr;
                break;
              }
            }
          }
        } finally {
          if (fallbackIo) {
            try { fallbackIo.sendLine('A9 LOGOUT'); } catch { /* ignore */ }
          }
          closeFallback();
        }
        if (recovered.length > 0 || (config.uids && !transientErr)) {
          recovered.sort((a, b) => (a.uid ?? Number.MAX_SAFE_INTEGER) - (b.uid ?? Number.MAX_SAFE_INTEGER));
          return result(recovered.slice(0, maxFetch));
        }
        throw transientErr ?? batchErr;
      }
      throw batchErr;
    }

    // Group literal-safe chunks per untagged `* N FETCH` record (never corrupted by `)` or `* N FETCH` inside literal bodies)
    interface RawImapRecord {
      seq?: number | undefined;
      uid?: number | undefined;
      flags?: readonly string[] | undefined;
      bodyStructure?: string | undefined;
      internalDate?: number | undefined;
      metaBuffer: string;
      prevEndedWithNonBodyLiteral: boolean;
      headerRaw: Buffer | string;
      bodyRaw: string;
      bodyRawBytes?: Buffer | undefined;
    }
    const rawRecords: RawImapRecord[] = [];
    let current: RawImapRecord | null = null;

    const mergeFetchMeta = (rec: RawImapRecord, meta: string): void => {
      // Strictly parse top-level FETCH item pairs (quote-, literal-, and paren-depth-aware)
      // so tokens inside quoted strings, IMAP literals, or BODYSTRUCTURE sublists can never spoof UID or FLAGS.
      const parsed = parseImapFetchItems(meta);
      if (parsed.uid !== undefined && rec.uid === undefined) rec.uid = parsed.uid;
      if (parsed.flags.length > 0 && (!rec.flags || rec.flags.length === 0)) rec.flags = parsed.flags;
      if (parsed.bodyStructure && !rec.bodyStructure) rec.bodyStructure = parsed.bodyStructure;
      if (parsed.internalDate !== undefined && rec.internalDate === undefined) rec.internalDate = parsed.internalDate;
    };

    const pushCurrent = (): void => {
      if (!current) return;
      if (current.metaBuffer) {
        mergeFetchMeta(current, current.metaBuffer);
      }
      rawRecords.push(current);
      current = null;
    };

    let fetchStatusLine = '';
    for (const chunk of chunks) {
      const line = chunk.line;
      if (/^A3\s+(?:OK|NO|BAD)\b/i.test(line)) {
        fetchStatusLine = line;
        pushCurrent();
        break;
      }
      const seqMatch = /^\*\s+(\d+)\s+FETCH\b/i.exec(line);
      if (seqMatch) {
        pushCurrent();
        current = {
          seq: Number.parseInt(seqMatch[1]!, 10),
          metaBuffer: '',
          prevEndedWithNonBodyLiteral: false,
          headerRaw: '',
          bodyRaw: '',
        };
      }
      if (!current) continue;
      const joinSep = current.metaBuffer.length === 0 || current.prevEndedWithNonBodyLiteral ? '' : ' ';
      if (chunk.literal !== undefined) {
        if (/BODY\[HEADER[^\]]*\]\s*(?:<\d+>)?\s*\{\d+\}$/i.test(line)) {
          current.headerRaw = chunk.literalBytes ?? chunk.literal;
          current.metaBuffer += `${joinSep}${line}`;
          current.prevEndedWithNonBodyLiteral = false;
        } else if (/BODY\[TEXT\]\s*(?:<\d+>)?\s*\{\d+\}$/i.test(line)) {
          current.bodyRaw = chunk.literal;
          current.bodyRawBytes = chunk.literalBytes;
          current.metaBuffer += `${joinSep}${line}`;
          current.prevEndedWithNonBodyLiteral = false;
        } else {
          // Non-BODY literal (e.g. inside BODYSTRUCTURE or ENVELOPE): inline as an IMAP quoted string so balanced parentheses reconstruct cleanly across chunks
          const safeLit = quoteImapString(chunk.literal.replace(/[\r\n\0]+/g, ' '), 'literal');
          const expanded = line.replace(/\{\d+\}$/, () => safeLit);
          current.metaBuffer += `${joinSep}${expanded}`;
          current.prevEndedWithNonBodyLiteral = true;
        }
      } else {
        current.metaBuffer += `${joinSep}${line}`;
        current.prevEndedWithNonBodyLiteral = false;
      }
    }
    pushCurrent();
    if (!/^A3\s+OK\b/i.test(fetchStatusLine)) {
      throw new Error(`IMAP FETCH failed: ${redactKnownValues(fetchStatusLine || 'missing tagged response', [config.pass])}`);
    }

    const answered = new Set(rawRecords.map((r) => r.uid));
    for (const uid of config.uids ?? []) if (!answered.has(uid)) notReached.delete(uid);
    const messages: ImapFetchedMessage[] = [];
    let sectionFetchIdx = 0;
    let sectionFetchDisabled = false;
    // Oldest first, so that a sync that stops early has everything up to where it stopped.
    rawRecords.sort((a, b) => (a.uid ?? Number.MAX_SAFE_INTEGER) - (b.uid ?? Number.MAX_SAFE_INTEGER));
    for (const rec of rawRecords) {
      // RFC 3501 §6.4.8: `UID FETCH (sinceUid+1):*` still returns the highest existing UID if it is <= sinceUid
      if (useUidRange && rec.uid !== undefined && rec.uid <= config.sinceUid!) {
        continue;
      }
      if (messages.length > 0 && Date.now() > textDeadlineAt) break;
      const fetchTarget = rec.uid !== undefined ? `UID FETCH ${rec.uid}` : `FETCH ${rec.seq!}`;
      let missing: MissingText | undefined;
      const hdrs = parseHeaderBlock(rec.headerRaw, rec.bodyStructure);
      // M-15 / Cycle 7 #1: Extract canonical address from raw pre-RFC-2047 From: header before decoding display names.
      const rawFrom = sanitizeInboundHeader(hdrs.get('from') ?? '');
      const fromAddr = formatDecodedAddressHeader(rawFrom);
      const toAddr = formatDecodedAddressHeader(hdrs.get('to') ?? config.user);
      const subject = sanitizeInboundHeader(decodeRfc2047(hdrs.get('subject') ?? '(no subject)')) || '(no subject)';
      const messageId = hdrs.get('message-id') ? sanitizeInboundHeader(hdrs.get('message-id')!) : undefined;
      const inReplyTo = hdrs.get('in-reply-to') ? sanitizeInboundHeader(hdrs.get('in-reply-to')!) : undefined;
      const references = hdrs.get('references') ? sanitizeInboundHeader(hdrs.get('references')!) : undefined;
      const contentType = hdrs.get('content-type') ?? 'text/plain';
      const transferEncoding = hdrs.get('content-transfer-encoding') ?? '7bit';
      const charsetMatch = /charset=["']?([^"';\s]+)/i.exec(contentType);
      let rawBodyInput: string | Uint8Array = rec.bodyRawBytes ?? rec.bodyRaw;
      const loadWholeBody = async (): Promise<MissingText | undefined> => {
        if (!rec.bodyRawBytes) return undefined;
        sectionFetchIdx += 1;
        const whole = await fetchWholeText(io!, {
          tag: `A4T${sectionFetchIdx}`,
          fetch: fetchTarget,
          section: 'TEXT',
          start: rec.bodyRawBytes,
          asked: FIRST_TEXT_BYTES,
          deadlineAt: textDeadlineAt,
          signal: config.signal,
        });
        rawBodyInput = whole.bytes;
        return whole.missing;
      };
      if (!rec.bodyStructure && /^text\//i.test(contentType)) missing = await loadWholeBody();
      let body = decodeMimeBody(rawBodyInput, transferEncoding, charsetMatch?.[1]);
      let attachments: readonly ReceivedAttachment[] = [];
      /** False while `body` is the raw beginning of a mail with several parts instead of its text. */
      let isTextRead = true;

      if (rec.bodyStructure) {
        let parts: ReturnType<typeof parseBodyStructure> = [];
        let selected: ReturnType<typeof selectBodyParts> = {};
        try {
          parts = parseBodyStructure(rec.bodyStructure);
          selected = selectBodyParts(parts);
          attachments = attachmentsInImapMail(parts);
        } catch { /* ignore malformed BODYSTRUCTURE */ }

        const targetPart = selected.plain ?? selected.html;
        const isMultipart = parts.length > 1 || /^multipart\//i.test(contentType) || Boolean(targetPart && targetPart.section.includes('.'));
        if (isMultipart && targetPart && (rec.uid !== undefined || rec.seq !== undefined)) {
          isTextRead = false;
          if (sectionFetchDisabled || io.isClosed()) {
            if (!selected.plain && selected.html) {
              body = stripHtmlToText(body);
            }
          } else {
            sectionFetchIdx += 1;
            const tag = `A4P${sectionFetchIdx}`;
            const sec = targetPart.section;
            const asked = targetPart.size > FIRST_TEXT_BYTES ? NEXT_TEXT_BYTES : FIRST_TEXT_BYTES;
            const secCmd = `${tag} ${fetchTarget} (BODY.PEEK[${sec}]<0.${asked}>)`;
            // H-15: Isolate per-message A4P section fetch failures (e.g. expunged message) so one failure
            // never aborts the whole batch or wedges last_uid progression.
            try {
              io.sendLine(secCmd);
              const secChunks = await io.readImapChunksUntilTag(tag);
              const secStatusLine = secChunks[secChunks.length - 1]?.line ?? '';
              if (new RegExp(`^${tag}\\s+OK\\b`, 'i').test(secStatusLine)) {
                const secPiece = readSectionPiece(secChunks, sec);
                if (secPiece !== undefined) {
                  const whole = await fetchWholeText(io, {
                    tag,
                    fetch: fetchTarget,
                    section: sec,
                    start: secPiece.bytes,
                    asked,
                    deadlineAt: textDeadlineAt,
                    signal: config.signal,
                  });
                  missing = whole.missing;
                  isTextRead = true;
                  const decodedPart = decodeMimeBody(whole.bytes, targetPart.encoding, targetPart.charset);
                  body = !selected.plain && selected.html ? stripHtmlToText(decodedPart) : decodedPart;
                } else if (!selected.plain && selected.html) {
                  body = stripHtmlToText(body);
                }
              } else if (!selected.plain && selected.html) {
                body = stripHtmlToText(body);
              }
            } catch (secErr) {
              const secMsg = secErr instanceof Error ? secErr.message : String(secErr);
              // Re-throw if the connection itself died unexpectedly, timed out, or was aborted
              if (config.signal?.aborted || /closed unexpectedly|timed out|aborted/i.test(secMsg)) {
                throw secErr;
              }
              // If the reader closed/destroyed the socket due to a buffer/size limit, stop further A4P enrichment
              // so subsequent records preserve their already-fetched A3 payloads instead of failing on a dead socket.
              if (
                io.isClosed()
                || /exceeded (?:size|max|buffer) limit|exceeds max buffer limit/i.test(secMsg)
              ) {
                sectionFetchDisabled = true;
              }
              if (!selected.plain && selected.html) {
                body = stripHtmlToText(body);
              }
            }
          }
        } else if (targetPart) {
          missing = await loadWholeBody();
          const decodedPart = decodeMimeBody(rawBodyInput, targetPart.encoding || transferEncoding, targetPart.charset ?? charsetMatch?.[1]);
          body = !selected.plain && selected.html ? stripHtmlToText(decodedPart) : decodedPart;
        } else if (!isMultipart && /^text\/(?!calendar\b)/i.test(contentType)) {
          missing = await loadWholeBody();
          body = decodeMimeBody(rawBodyInput, transferEncoding, charsetMatch?.[1]);
        } else if (attachments.length > 0) {
          // Nothing of this mail is a text; what was fetched is the raw beginning of its files.
          body = '';
        }
      } else if (/text\/html/i.test(contentType)) {
        body = stripHtmlToText(body);
      }

      // The next sync starts with this mail and gets it whole. Only as the very first is it kept as it is.
      if (missing && missing !== 'too-long' && messages.length > 0) break;
      body = noteMissing(body, missing);

      if (fromAddr || body || attachments.length > 0) {
        const receivedAt = mailDate(hdrs.get('date'), rec.internalDate);
        messages.push({
          ...(rec.uid !== undefined ? { uid: rec.uid } : {}),
          ...(selMeta.uidValidity !== undefined ? { uidValidity: selMeta.uidValidity } : {}),
          ...(rec.flags && rec.flags.length > 0 ? { flags: rec.flags } : {}),
          ...(messageId ? { messageId } : {}),
          ...(inReplyTo ? { inReplyTo } : {}),
          ...(references ? { references } : {}),
          fromAddr: fromAddr || 'unknown@imap',
          ...(rawFrom ? { rawFromAddr: rawFrom } : {}),
          toAddr: toAddr || config.user,
          subject,
          body: body.trim(),
          ...(receivedAt !== undefined ? { receivedAt } : {}),
          ...(rec.internalDate !== undefined ? { arrivedAt: rec.internalDate } : {}),
          ...(attachments.length > 0 ? { attachments } : {}),
          ...incompleteness(isTextRead, missing),
        });
      }
      if (rec.uid !== undefined) notReached.delete(rec.uid);
      if (missing === 'refused' && io.isClosed()) break;
    }
    if (!io.isClosed()) {
      try { io.sendLine('A9 LOGOUT'); } catch { /* ignore */ }
    }
    // Sort ascending by UID before slicing so out-of-order server responses never advance last_uid past unread lower UIDs
    messages.sort((a, b) => (a.uid ?? Number.MAX_SAFE_INTEGER) - (b.uid ?? Number.MAX_SAFE_INTEGER));
    return result(messages.slice(0, maxFetch));
  } finally {
    try { io?.detach(); } catch { /* ignore */ }
    try { sock.destroy(); } catch { /* ignore */ }
  }
}
