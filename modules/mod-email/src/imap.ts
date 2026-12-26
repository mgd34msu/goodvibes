import { isUtf8 } from 'node:buffer';
import type * as net from 'node:net';
import type * as tls from 'node:tls';
import { readCharacters } from '@goodvibes/contracts';
import { redactKnownValues } from '@goodvibes/redaction';
import type { DnsLookupFn } from '@goodvibes/sandbox';
import {
  formatDecodedAddressHeader,
  replyAddresses,
  sanitizeInboundHeader,
  UNRESOLVED_MAIL_SECRET_REF_RE,
} from './headers-and-attachments.ts';
import {
  buildImapAppendHeader,
  inlineImapListChunks,
  parseSpecialUseMailboxes,
  quoteImapString,
} from './imap-protocol.ts';
import { MAX_TEXT_BYTES, type MissingText } from './mail-text.ts';
import { decodeRfc2047, type ComposedMail } from './mime.ts';
import {
  connectPinnedMailSocket,
  createLineSocketReader,
  resolveSafeMailDestination,
  setNamedIn,
  type ImapResponseChunk,
} from './pinned-transport.ts';
import type { ReceivedAttachment } from './received-attachments.ts';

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
  readonly replyTo?: string | undefined;
  readonly subject: string;
  readonly body: string;
  /** The date of the mail, in milliseconds; missing only when neither the mail nor the server gives one. */
  readonly receivedAt?: number | undefined;
  /** When the server took the mail in, in milliseconds. */
  readonly arrivedAt?: number | undefined;
  readonly attachments?: readonly ReceivedAttachment[] | undefined;
  /** Whether the text did not come whole, for a reason that may be gone with another try. */
  readonly isIncomplete: boolean;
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
export function mailDate(dateHeader: string | undefined, internalDate: number | undefined): number | undefined {
  const written = dateHeader ? Date.parse(dateHeader.replace(/\([^()]*\)/g, ' ').trim()) : Number.NaN;
  const latest = (internalDate ?? Date.now()) + 24 * 3600_000;
  return written > 0 && written <= latest ? written : internalDate;
}

export function parseHeaderBlock(raw: Buffer | string, structure = ''): Map<string, string> {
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

/** Sender, receivers and subject as they are shown, empty where the mail does not say, and where its answers go. */
export function shownHeaders(headers: ReadonlyMap<string, string>): {
  readonly from: string;
  readonly to: string;
  readonly subject: string;
  readonly replyTo?: string | undefined;
} {
  const from = headers.get('from') ?? '';
  const replyTo = replyAddresses(headers.get('reply-to'), from);
  return {
    from: formatDecodedAddressHeader(from),
    to: formatDecodedAddressHeader(headers.get('to') ?? ''),
    subject: sanitizeInboundHeader(decodeRfc2047(headers.get('subject') ?? '')),
    ...(replyTo ? { replyTo } : {}),
  };
}

export const NO_SIGN_IN = 'does not accept the sign-in';

/** `status` is what the server answered, without the tag of the command and without the password. */
export const refusedByServer = (what: string, status: string): string => `The mail server ${what}${status ? `: ${status}` : ''}`;

/** Append an RFC 5322 draft message to the server's `\Drafts` mailbox via RFC 3501 `APPEND`. */
export async function appendDraftViaImap(config: {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly pass: string;
  readonly mail: ComposedMail;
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

  const refusal = (what: string, lines: readonly string[]): Error => (
    new Error(refusedByServer(what, redactKnownValues(lines.at(-1) ?? '', [config.pass]).replace(/^A\d\s+/, '')))
  );
  let io: ReturnType<typeof createLineSocketReader> | null = null;
  try {
    io = createLineSocketReader(sock, { signal: config.signal });
    io.sendLine(`A1 LOGIN ${quoteImapString(config.user, 'user')} ${quoteImapString(config.pass, 'pass')}`);
    const loginLines = await io.readImapUntilTag('A1');
    if (!/^A1 OK\b/i.test(loginLines.at(-1) ?? '')) throw refusal(NO_SIGN_IN, loginLines);

    let mailbox = config.mailbox?.trim();
    if (!mailbox) {
      io.sendLine('A2 LIST "" "*"');
      const listChunks = await io.readImapChunksUntilTag('A2');
      const special = parseSpecialUseMailboxes(inlineImapListChunks(listChunks));
      mailbox = special.drafts ?? 'Drafts';
    }

    io.sendLine(buildImapAppendHeader('A3', mailbox, config.mail.sizeBytes));
    const cont = await io.readImapUntilContinuationOrTag('A3');
    if (!cont.ready) throw refusal('did not take the draft', cont.lines);
    await io.sendAll(config.mail.pieces());
    await io.sendAll(['\r\n']);
    const appendLines = await io.readImapUntilTag('A3');
    if (!/^A3 OK\b/i.test(appendLines.at(-1) ?? '')) throw refusal('did not take the draft', appendLines);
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
export const FIRST_TEXT_BYTES = 16_384;
/** Further pieces of a longer text; the reader takes at most 256 KiB at once. */
export const NEXT_TEXT_BYTES = 200 * 1024;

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
export async function fetchWholeText(
  io: ReturnType<typeof createLineSocketReader>,
  input: {
    readonly tag: string;
    /** `UID FETCH <uid>` or `FETCH <seq>`. */
    readonly fetch: string;
    readonly section: string;
    readonly start: Buffer;
    readonly asked: number;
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
