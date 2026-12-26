import { isUtf8 } from 'node:buffer';
import * as net from 'node:net';
import * as tls from 'node:tls';
import { firstChars, readCharacters, unrefTimer } from '@goodvibes/contracts';
import { whyNoAnswer } from '@goodvibes/contracts/no-answer';
import {
  assertSafePublicHttpsUrl,
  Pace,
  pinnedHttpRequestAnyAddress,
  requestUntilSilent,
  resolveSafePublicDestination,
  resolveSafeServiceDestination,
  SILENCE_MS,
  wasNeverSent,
  type DnsLookupFn,
} from '@goodvibes/sandbox';

const IP_LITERAL_HOST_RE = /^(?:\d{1,3}(?:\.\d{1,3}){3}|\[?[0-9a-f]*:[0-9a-f:]+\]?)$/i;

/** What was entered as the mail server can't be one. */
export const notAMailServer = (typed: string, kind: string): Error => (
  new Error(`"${firstChars(typed, 120)}" can't be the ${kind} server. Write it like ${kind.toLowerCase()}.example.com.`)
);

/** The mail server sent more than is taken in one line or one answer. */
export class TooLongAnswerError extends Error {
  constructor() {
    super('The mail server sent a longer answer than can be read');
  }
}

export async function resolveSafeMailDestination(
  host: string,
  label: string,
  dnsLookupFn?: DnsLookupFn,
  signal?: AbortSignal,
): Promise<{ readonly host: string; readonly addresses: readonly string[] }> {
  const clean = host.trim();
  if (!clean || /[\s/\\@:?#]/.test(clean)) throw notAMailServer(clean, label);
  const dest = await resolveSafeServiceDestination(`https://${clean}`, `${label} host`, {
    ...(dnsLookupFn ? { dnsLookupFn } : {}),
    signal,
  });
  return { host: dest.url.hostname, addresses: dest.addresses };
}

export function createPinnedMailLookup(pinnedAddress: string): net.LookupFunction {
  const family = pinnedAddress.includes(':') ? 6 : 4;
  return (_hostname, opts, cb) => {
    const allRequested = typeof opts === 'object' && opts !== null && opts.all === true;
    if (allRequested) {
      cb(null, [{ address: pinnedAddress, family }]);
    } else {
      cb(null, pinnedAddress, family);
    }
  };
}

/** Whether an id given by a mail service can stand in a URL without leading somewhere else. */
export function isSafeRemotePathSegment(raw: string): boolean {
  const trimmed = raw.trim();
  if (
    !trimmed
    || trimmed === '.'
    || trimmed === '..'
    || trimmed.length > 512
    || /[/\\?#@%\x00-\x1f\x7f\s]/.test(trimmed)
  ) {
    return false;
  }
  return true;
}

export function buildContainedUrl(baseOriginAndPrefix: string, rawSegment: string, suffix: string, label: string): string {
  if (!isSafeRemotePathSegment(rawSegment)) {
    throw new Error(`Invalid ${label}: disallowed path-traversal or control characters`);
  }
  const encoded = encodeURIComponent(rawSegment.trim());
  const full = `${baseOriginAndPrefix}${encoded}${suffix}`;
  const parsed = new URL(full);
  const expectedPrefix = new URL(baseOriginAndPrefix).pathname;
  if (!parsed.pathname.startsWith(expectedPrefix) || parsed.pathname === expectedPrefix) {
    throw new Error(`Invalid ${label}: resolved URL escaped expected API prefix`);
  }
  return parsed.toString();
}

/** Why no connection to a mail server came about, in words. An error without a code of its own stays as it is. */
export function noConnection(err: unknown, host: string, port: number): unknown {
  const code = err instanceof Error && 'code' in err ? err.code : undefined;
  if (typeof code !== 'string') return err;
  // Where nobody speaks TLS, Bun finds fault with an empty certificate.
  const hasNone = err instanceof Error && 'cert' in err && typeof err.cert === 'object' && err.cert !== null && Object.keys(err.cert).length === 0;
  const origin = `${host}:${port}`;
  return new Error(hasNone || code.startsWith('ERR_SSL_')
    ? `${origin} offers no encrypted connection. Encrypted, IMAP mostly uses port 993 and SMTP port 465 or 587.`
    : whyNoAnswer(code, { origin, hostname: host, protocol: '' }, false), { cause: err });
}

/** The mail server ended the connection, or nothing comes over it any more. */
export class ConnectionOverError extends Error {}

/** The mail server sent nothing and took nothing for so long. */
export function mailServerSilent(ms: number): Error {
  const minutes = ms / 60_000;
  return new ConnectionOverError(`The mail server did not answer for ${minutes === 1 ? 'a minute' : `${minutes} minutes`}`);
}

export async function connectPinnedMailSocket(params: {
  readonly host: string;
  readonly port: number;
  readonly addresses: readonly string[];
  readonly implicitTls: boolean;
  readonly label: string;
  readonly signal?: AbortSignal | undefined;
}): Promise<net.Socket | tls.TLSSocket> {
  if (params.signal?.aborted) {
    throw new Error(`${params.label} connect aborted`);
  }
  if (params.addresses.length === 0) {
    throw new Error(`No validated IP addresses available for ${params.label} host "${params.host}"`);
  }
  const bareHost = params.host.replace(/^\[|\]$/g, '');
  const isIpLiteral = net.isIP(bareHost) !== 0 || IP_LITERAL_HOST_RE.test(params.host);
  let lastErr: unknown;
  for (const [index, addr] of params.addresses.entries()) {
    if (params.signal?.aborted) {
      throw new Error(`${params.label} connect aborted`);
    }
    const lookup = createPinnedMailLookup(addr);
    const sock: net.Socket | tls.TLSSocket = params.implicitTls
      ? tls.connect({
          host: params.host,
          port: params.port,
          ...(isIpLiteral
            ? {
                checkServerIdentity: (_hostname: string, cert: tls.PeerCertificate) =>
                  tls.checkServerIdentity(bareHost, cert),
              }
            : { servername: params.host }),
          rejectUnauthorized: true,
          lookup,
        })
      : net.connect({
          host: params.host,
          port: params.port,
          lookup,
        });
    try {
      await new Promise<void>((resolve, reject) => {
        const cleanup = (): void => {
          clearTimeout(timer);
          params.signal?.removeEventListener('abort', onAbort);
        };
        const onAbort = (): void => {
          cleanup();
          sock.destroy();
          reject(new Error(`${params.label} connect aborted`));
        };
        // Another address gets its turn sooner than the last one is given up.
        const timer = setTimeout(() => {
          cleanup();
          sock.destroy();
          reject(mailServerSilent(SILENCE_MS));
        }, index < params.addresses.length - 1 ? 12_000 : SILENCE_MS);
        unrefTimer(timer);
        if (params.signal) {
          if (params.signal.aborted) {
            onAbort();
            return;
          }
          params.signal.addEventListener('abort', onAbort, { once: true });
        }
        sock.once(params.implicitTls ? 'secureConnect' : 'connect', () => {
          cleanup();
          resolve();
        });
        sock.once('error', (err: Error) => {
          cleanup();
          reject(err);
        });
      });
      return sock;
    } catch (err) {
      lastErr = err;
      try { sock.destroy(); } catch { /* ignore */ }
      if (params.signal?.aborted) break;
    }
  }
  throw noConnection(lastErr, params.host, params.port);
}

export interface MailRequestInit {
  readonly method?: string | undefined;
  readonly headers?: Record<string, string> | undefined;
  readonly body?: string | Uint8Array | undefined;
  readonly signal?: AbortSignal | undefined;
}

const SERVICES: Readonly<Record<string, string>> = {
  'gmail.googleapis.com': 'Gmail',
  'graph.microsoft.com': 'Outlook',
  'outlook.office.com': 'Outlook',
};

/** A request with more in it than this can be on its way for a while, and only the connection itself shows that it still is. */
const LARGE_BODY_BYTES = 64 * 1024;

/**
 * Asks a mail service. The answer may take as long as it needs; when nothing at all comes for a minute, it fails. A
 * large request may take as long as the connection stands.
 */
export function pinnedEmailHttpsFetch(
  rawUrl: string,
  fetchImpl: typeof fetch,
  dnsLookupFn: DnsLookupFn | undefined,
  init: MailRequestInit,
): Promise<Response> {
  if ((init.body?.length ?? 0) > LARGE_BODY_BYTES) return ask(rawUrl, fetchImpl, dnsLookupFn, init, true);
  const host = URL.parse(rawUrl)?.hostname ?? rawUrl;
  return requestUntilSilent(
    SERVICES[host] ?? host,
    (signal) => ask(rawUrl, fetchImpl, dnsLookupFn, { ...init, signal }),
    init.signal,
  );
}

/** A request is on its way or has arrived, and its answer got lost. What it asks for can have been done. */
export class AnswerLostError extends Error {}

/** Tells a request whose answer got lost from one that never left. */
export async function orLost(request: Promise<Response>): Promise<Response> {
  try {
    return await request;
  } catch (err) {
    if (wasNeverSent(err)) throw err;
    throw new AnswerLostError(err instanceof Error ? err.message : String(err), { cause: err });
  }
}

async function ask(
  rawUrl: string,
  fetchImpl: typeof fetch,
  dnsLookupFn: DnsLookupFn | undefined,
  init: MailRequestInit,
  isOpenEnded = false,
): Promise<Response> {
  const parsed = assertSafePublicHttpsUrl(rawUrl);
  const shouldResolve = fetchImpl === fetch || dnsLookupFn !== undefined;
  const dest = shouldResolve
    ? await resolveSafePublicDestination(parsed.toString(), dnsLookupFn, { requireHttps: true, signal: init.signal })
    : { url: parsed, addresses: [] as readonly string[] };
  if (fetchImpl === fetch && dest.addresses.length > 0) {
    const resp = await pinnedHttpRequestAnyAddress(dest.url, dest.addresses, { ...init, isPacked: true, isOpenEnded });
    // Gmail says with 308 how much it has of a mail that comes in pieces, which leads nowhere else.
    if (resp.status >= 300 && resp.status < 400 && resp.headers.has('location')) {
      await resp.body?.cancel().catch(() => {});
      throw new Error(`${SERVICES[parsed.hostname] ?? parsed.hostname} sends to another address (HTTP ${resp.status}). It is not followed, for the sign-in would go there too.`);
    }
    return resp;
  }
  return fetchImpl(dest.url.toString(), {
    ...(init.method ? { method: init.method } : {}),
    redirect: 'error',
    ...(init.headers ? { headers: init.headers } : {}),
    ...(init.body !== undefined ? { body: typeof init.body === 'string' ? init.body : new Uint8Array(init.body) } : {}),
    ...(init.signal ? { signal: init.signal } : {}),
  });
}

/** So much of what a mail server says is shown. */
export const MAX_REASON_CHARS = 400;

const MAX_MAIL_LINE_BUFFER = 256 * 1024;
const MAX_MAIL_UNREAD_BUFFER = 2 * 1024 * 1024;
const MAX_SMTP_RESPONSE_BYTES = 256 * 1024;
const MAX_SMTP_RESPONSE_LINES = 500;
const MAX_IMAP_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_IMAP_CONTINUATION_LINES = 2000;
const MAIL_RESUME_WATERMARK = Math.floor(MAX_MAIL_LINE_BUFFER / 2);
/** A mail is sent in pieces of this size, each of which shows that the server still takes something. */
const SEND_BYTES = 64 * 1024;
/** How long a server may take over a mail it has got before it says that it took it (RFC 5321, 4.5.3.2.6). */
const MAIL_TAKEN_MS = 10 * 60_000;

export interface ImapResponseChunk {
  readonly line: string;
  readonly literal?: string | undefined;
  readonly literalBytes?: Buffer | undefined;
}

/**
 * The character set of a text in the structure of a mail. Older programs write names and subjects as they are, in that
 * same set.
 */
export function setNamedIn(answer: string): string | undefined {
  return /"charset"\s+"([^"]+)"/i.exec(answer)?.[1];
}

/**
 * Read SMTP/IMAP protocol responses safely with O(N) chunked buffering, backpressure, abort propagation, and clean
 * listener detachment for STARTTLS. An answer may take as long as it needs, and so may a mail on its way to the server;
 * one that sends nothing and takes nothing for `silenceMs` counts as gone.
 */
export function createLineSocketReader(
  sock: net.Socket | tls.TLSSocket,
  options?: {
    readonly silenceMs?: number | undefined;
    readonly signal?: AbortSignal | undefined;
  },
): {
  readSmtpResponse: () => Promise<{ code: number; lines: string[] }>;
  readImapUntilTag: (tag: string) => Promise<string[]>;
  readImapChunksUntilTag: (tag: string) => Promise<ImapResponseChunk[]>;
  readImapUntilContinuationOrTag: (tag: string) => Promise<{ readonly ready: boolean; readonly lines: string[] }>;
  sendLine: (line: string) => void;
  /**
   * Sends a whole mail, as fast as the server takes it. It stops when the server ends the connection or answers already,
   * which looks like `answer`; then not everything went to it, and this says false. What it answered is still to be read.
   */
  sendAll: (pieces: Iterable<string>, answer: RegExp) => Promise<boolean>;
  /** Whether the server ended the connection or said something that looks like `answer`. */
  breaksOff: (answer: RegExp) => boolean;
  isClosed: () => boolean;
  detach: () => void;
} {
  // Amortized O(1) chunk queue (eliminates quadratic O(N^2) Buffer.concat on trickled TCP/TLS chunks).
  const queue: Buffer[] = [];
  let headIdx = 0;
  let headOffset = 0;
  let queuedBytes = 0;
  const waiters: Array<() => void> = [];
  let closed = false;
  let aborted = Boolean(options?.signal?.aborted);
  let overflowed = false;
  let paused = false;
  let silenceMs = options?.silenceMs ?? SILENCE_MS;
  /** Why an IMAP server says that it ends the connection. */
  let farewell: string | undefined;

  const notify = (): void => {
    while (waiters.length > 0) waiters.shift()!();
  };
  const compactQueue = (): void => {
    if (headIdx >= queue.length) {
      queue.length = 0;
      headIdx = 0;
      headOffset = 0;
    } else if (headIdx > 64 && headIdx * 2 >= queue.length) {
      queue.splice(0, headIdx);
      headIdx = 0;
    }
  };
  const consumeBytes = (count: number): Buffer => {
    if (count <= 0) return Buffer.alloc(0);
    const head = queue[headIdx]!;
    const headAvail = head.length - headOffset;
    if (count <= headAvail) {
      const out = Buffer.from(head.subarray(headOffset, headOffset + count));
      headOffset += count;
      queuedBytes -= count;
      if (headOffset >= head.length) {
        headIdx += 1;
        headOffset = 0;
        compactQueue();
      }
      return out;
    }
    const out = Buffer.allocUnsafe(count);
    let written = 0;
    while (written < count && headIdx < queue.length) {
      const chunk = queue[headIdx]!;
      const avail = chunk.length - headOffset;
      const take = Math.min(avail, count - written);
      chunk.copy(out, written, headOffset, headOffset + take);
      written += take;
      headOffset += take;
      queuedBytes -= take;
      if (headOffset >= chunk.length) {
        headIdx += 1;
        headOffset = 0;
      }
    }
    compactQueue();
    return out;
  };
  const findNewlineOffset = (): number => {
    let seen = 0;
    for (let i = headIdx; i < queue.length; i += 1) {
      const chunk = queue[i]!;
      const start = i === headIdx ? headOffset : 0;
      const idx = chunk.indexOf(0x0a, start);
      if (idx !== -1) {
        return seen + (idx - start);
      }
      seen += chunk.length - start;
    }
    return -1;
  };
  const maybeResume = (): void => {
    if (paused && !closed && queuedBytes < MAIL_RESUME_WATERMARK) {
      paused = false;
      sock.resume();
    }
  };
  const onData = (chunk: Buffer | string): void => {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    if (buf.length === 0) return;
    if (queuedBytes + buf.length > MAX_MAIL_UNREAD_BUFFER) {
      overflowed = true;
      closed = true;
      sock.destroy();
      notify();
      return;
    }
    queue.push(buf);
    queuedBytes += buf.length;
    if (!paused && queuedBytes >= MAX_MAIL_LINE_BUFFER) {
      paused = true;
      sock.pause();
    }
    notify();
  };
  const detachSignal = (): void => {
    options?.signal?.removeEventListener('abort', onAbort);
  };
  const onClose = (): void => { closed = true; detachSignal(); notify(); };
  const onError = (): void => { closed = true; detachSignal(); notify(); };
  const onAbort = (): void => {
    aborted = true;
    closed = true;
    detachSignal();
    try { sock.destroy(); } catch { /* ignore */ }
    notify();
  };

  sock.on('data', onData);
  // While something is still to be sent, the end that the server sets shows itself in nothing else.
  sock.on('end', onClose);
  sock.on('close', onClose);
  sock.on('error', onError);
  if (options?.signal) {
    if (options.signal.aborted) {
      onAbort();
    } else {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }
  }

  /** Goes on when the server sends something or takes what was sent, or the connection ends. */
  const heard = (): Promise<void> => new Promise<void>((resolve, reject) => {
    const waiter = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      const idx = waiters.indexOf(waiter);
      if (idx !== -1) waiters.splice(idx, 1);
      closed = true;
      try { sock.destroy(); } catch { /* ignore */ }
      reject(mailServerSilent(silenceMs));
    }, silenceMs);
    unrefTimer(timer);
    waiters.push(waiter);
  });

  const waitMore = async (): Promise<void> => {
    if (aborted) throw new Error('Mail operation aborted');
    if (overflowed) throw new TooLongAnswerError();
    if (closed || farewell !== undefined) throw new ConnectionOverError(`The mail server ended the connection${farewell ? `: ${firstChars(farewell, MAX_REASON_CHARS)}` : ''}`);
    if (paused) {
      paused = false;
      sock.resume();
    }
    await heard();
  };

  const nextLine = async (): Promise<string> => {
    while (true) {
      if (aborted) throw new Error('Mail operation aborted');
      if (overflowed) throw new TooLongAnswerError();
      const lfOffset = findNewlineOffset();
      if (lfOffset !== -1) {
        if (lfOffset > MAX_MAIL_LINE_BUFFER) {
          overflowed = true;
          closed = true;
          sock.destroy();
          throw new TooLongAnswerError();
        }
        const rawLine = consumeBytes(lfOffset + 1);
        const lineEnd = rawLine.length >= 2 && rawLine[rawLine.length - 2] === 0x0d
          ? rawLine.length - 2
          : rawLine.length - 1;
        maybeResume();
        const bytes = rawLine.subarray(0, lineEnd);
        const line = isUtf8(bytes) ? bytes.toString('utf8') : readCharacters(bytes, setNamedIn(bytes.toString('latin1')));
        farewell = /^\* BYE\b(.*)/i.exec(line)?.[1]?.trim() ?? farewell;
        return line;
      }
      if (queuedBytes > MAX_MAIL_LINE_BUFFER) {
        overflowed = true;
        closed = true;
        sock.destroy();
        throw new TooLongAnswerError();
      }
      await waitMore();
    }
  };

  const readExactBytes = async (count: number): Promise<Buffer> => {
    while (queuedBytes < count) {
      if (aborted) throw new Error('Mail operation aborted');
      if (overflowed) throw new TooLongAnswerError();
      await waitMore();
    }
    if (aborted) throw new Error('Mail operation aborted');
    if (overflowed) throw new TooLongAnswerError();
    const out = consumeBytes(count);
    maybeResume();
    return out;
  };

  const breaksOff = (answer: RegExp): boolean => (
    closed || (queuedBytes > 0 && answer.test(Buffer.concat(queue.slice(headIdx)).toString('latin1', headOffset)))
  );

  return {
    breaksOff,
    isClosed() {
      return closed;
    },
    detach() {
      sock.off('data', onData);
      sock.off('end', onClose);
      sock.off('close', onClose);
      sock.off('error', onError);
      detachSignal();
      if (paused && !closed) {
        paused = false;
        sock.resume();
      }
    },
    sendLine(line: string) {
      if (aborted) {
        throw new Error('Mail operation aborted');
      }
      if (/[\r\n\0]/.test(line)) {
        throw new Error('Invalid control character in mail protocol command');
      }
      sock.write(`${line}\r\n`);
    },
    async sendAll(pieces: Iterable<string>, answer: RegExp) {
      const onDrain = (): void => notify();
      sock.on('drain', onDrain);
      const pace = new Pace();
      try {
        for (const piece of pieces) {
          if (pace.isDue()) await pace.rest();
          const bytes = Buffer.from(piece);
          for (let at = 0; at < bytes.length; at += SEND_BYTES) {
            if (aborted) throw new Error('Mail operation aborted');
            if (breaksOff(answer)) return false;
            sock.write(bytes.subarray(at, at + SEND_BYTES));
            while (sock.writableNeedDrain) {
              await heard();
              if (breaksOff(answer)) return false;
            }
          }
        }
        silenceMs = MAIL_TAKEN_MS;
        return true;
      } finally {
        sock.off('drain', onDrain);
      }
    },
    async readSmtpResponse() {
      const lines: string[] = [];
      let totalBytes = 0;
      let code = 0;
      while (true) {
        const line = await nextLine().catch((err: unknown) => {
          // What a refusal says so far is enough when the connection ends in the middle of it.
          if (code >= 400 && err instanceof ConnectionOverError) return undefined;
          throw err;
        });
        if (line === undefined) return { code, lines };
        totalBytes += Buffer.byteLength(line, 'utf8') + 2;
        if (lines.length >= MAX_SMTP_RESPONSE_LINES || totalBytes > MAX_SMTP_RESPONSE_BYTES) {
          closed = true;
          sock.destroy();
          throw new TooLongAnswerError();
        }
        lines.push(line);
        // RFC 5321 §4.2 allows final reply lines with empty text (`250\r\n` with no trailing space).
        const m = /^(\d{3})(?:([ -])|$)/.exec(line);
        if (m) {
          code = Number.parseInt(m[1]!, 10);
          if (m[2] !== '-') return { code, lines };
        }
      }
    },
    async readImapChunksUntilTag(tag: string) {
      const chunks: ImapResponseChunk[] = [];
      let charset: string | undefined;
      let totalBytes = 0;
      const trackBytes = (bytes: number): void => {
        totalBytes += bytes;
        if (totalBytes > MAX_IMAP_RESPONSE_BYTES) {
          closed = true;
          sock.destroy();
          throw new TooLongAnswerError();
        }
      };
      while (true) {
        const line = await nextLine();
        trackBytes(Buffer.byteLength(line, 'utf8') + 2);
        if (line.startsWith(`${tag} `)) {
          chunks.push({ line });
          return chunks;
        }
        const litMatch = /\{(\d+)\}$/.exec(line);
        if (litMatch) {
          const litBytes = Number.parseInt(litMatch[1]!, 10);
          if (litBytes > MAX_MAIL_LINE_BUFFER) {
            closed = true;
            sock.destroy();
            throw new TooLongAnswerError();
          }
          trackBytes(litBytes);
          charset = setNamedIn(line) ?? (line.startsWith('* ') ? undefined : charset);
          const literalBytes = litBytes > 0 ? await readExactBytes(litBytes) : Buffer.alloc(0);
          const literal = isUtf8(literalBytes) ? literalBytes.toString('utf8') : readCharacters(literalBytes, charset);
          chunks.push({ line, literal, literalBytes });
          continue;
        }
        chunks.push({ line });
      }
    },
    async readImapUntilTag(tag: string) {
      const chunks = await this.readImapChunksUntilTag(tag);
      const lines: string[] = [];
      for (const c of chunks) {
        lines.push(c.line);
        if (c.literal !== undefined && c.literal.length > 0) {
          for (const sub of c.literal.replace(/\r\n/g, '\n').split('\n')) {
            lines.push(sub);
          }
        }
      }
      return lines;
    },
    async readImapUntilContinuationOrTag(tag: string) {
      const lines: string[] = [];
      let totalBytes = 0;
      while (true) {
        const line = await nextLine();
        totalBytes += Buffer.byteLength(line, 'utf8') + 2;
        if (lines.length >= MAX_IMAP_CONTINUATION_LINES || totalBytes > MAX_IMAP_RESPONSE_BYTES) {
          closed = true;
          sock.destroy();
          throw new TooLongAnswerError();
        }
        lines.push(line);
        if (line.startsWith('+')) return { ready: true, lines };
        if (line.startsWith(`${tag} `)) return { ready: false, lines };
      }
    },
  };
}
