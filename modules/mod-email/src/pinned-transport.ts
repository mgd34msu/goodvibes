import { isUtf8 } from 'node:buffer';
import * as net from 'node:net';
import * as tls from 'node:tls';
import { readCharacters, unrefTimer } from '@goodvibes/contracts';
import {
  assertSafePublicHttpsUrl,
  pinnedHttpRequestAnyAddress,
  resolveSafePublicDestination,
  resolveSafeServiceDestination,
  type DnsLookupFn,
} from '@goodvibes/sandbox';

const IP_LITERAL_HOST_RE = /^(?:\d{1,3}(?:\.\d{1,3}){3}|\[?[0-9a-f]*:[0-9a-f:]+\]?)$/i;

export async function resolveSafeMailDestination(
  host: string,
  label: string,
  dnsLookupFn?: DnsLookupFn,
): Promise<{ readonly host: string; readonly addresses: readonly string[] }> {
  const clean = host.trim();
  if (!clean || /[\s/\\@:?#]/.test(clean)) {
    throw new Error(`Invalid or blocked ${label} host: "${clean}"`);
  }
  const dest = await resolveSafeServiceDestination(`https://${clean}`, `${label} host`, {
    ...(dnsLookupFn ? { dnsLookupFn } : {}),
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

export function combineEmailSignals(timeoutMs: number, ...signals: Array<AbortSignal | undefined>): AbortSignal {
  const active: AbortSignal[] = [AbortSignal.timeout(timeoutMs)];
  for (const s of signals) {
    if (s) active.push(s);
  }
  return active.length === 1 ? active[0]! : AbortSignal.any(active);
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
  for (const addr of params.addresses) {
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
        const timer = setTimeout(() => {
          cleanup();
          sock.destroy();
          reject(new Error(`${params.label} connect timed out`));
        }, 12_000);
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
  throw lastErr instanceof Error ? lastErr : new Error(`${params.label} connect failed for "${params.host}"`);
}

export async function pinnedEmailHttpsFetch(
  rawUrl: string,
  fetchImpl: typeof fetch,
  dnsLookupFn: DnsLookupFn | undefined,
  init: {
    readonly method?: string | undefined;
    readonly headers?: Record<string, string> | undefined;
    readonly body?: string | undefined;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<Response> {
  const parsed = assertSafePublicHttpsUrl(rawUrl);
  const shouldResolve = fetchImpl === fetch || dnsLookupFn !== undefined;
  const dest = shouldResolve
    ? await resolveSafePublicDestination(parsed.toString(), dnsLookupFn, { requireHttps: true })
    : { url: parsed, addresses: [] as readonly string[] };
  if (fetchImpl === fetch && dest.addresses.length > 0) {
    const resp = await pinnedHttpRequestAnyAddress(dest.url, dest.addresses, init);
    if (resp.status >= 300 && resp.status < 400) {
      await resp.body?.cancel().catch(() => {});
      throw new Error(`Unexpected redirect rejected (HTTP ${resp.status})`);
    }
    return resp;
  }
  return fetchImpl(dest.url.toString(), {
    ...(init.method ? { method: init.method } : {}),
    redirect: 'error',
    ...(init.headers ? { headers: init.headers } : {}),
    ...(init.body !== undefined ? { body: init.body } : {}),
    ...(init.signal ? { signal: init.signal } : {}),
  });
}

const MAX_MAIL_LINE_BUFFER = 256 * 1024;
const MAX_MAIL_UNREAD_BUFFER = 2 * 1024 * 1024;
const MAX_SMTP_RESPONSE_BYTES = 256 * 1024;
const MAX_SMTP_RESPONSE_LINES = 500;
const MAX_IMAP_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_IMAP_CONTINUATION_LINES = 2000;
const MAIL_RESUME_WATERMARK = Math.floor(MAX_MAIL_LINE_BUFFER / 2);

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

const MAIL_IDLE_TIMEOUT_MS = 15_000;
const MAIL_COMMAND_DEADLINE_MS = 30_000;
export const MAIL_SESSION_DEADLINE_MS = 60_000;

/** Read SMTP/IMAP protocol responses safely with O(N) chunked buffering, backpressure, overall deadlines, abort propagation, and clean listener detachment for STARTTLS. */
export function createLineSocketReader(
  sock: net.Socket | tls.TLSSocket,
  options?: {
    readonly idleTimeoutMs?: number | undefined;
    readonly commandDeadlineMs?: number | undefined;
    readonly sessionDeadlineMs?: number | undefined;
    readonly signal?: AbortSignal | undefined;
  },
): {
  readSmtpResponse: () => Promise<{ code: number; lines: string[] }>;
  readImapUntilTag: (tag: string) => Promise<string[]>;
  readImapChunksUntilTag: (tag: string) => Promise<ImapResponseChunk[]>;
  readImapUntilContinuationOrTag: (tag: string) => Promise<{ readonly ready: boolean; readonly lines: string[] }>;
  sendLine: (line: string) => void;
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
  const idleTimeoutMs = Math.max(100, options?.idleTimeoutMs ?? MAIL_IDLE_TIMEOUT_MS);
  const commandDeadlineMs = Math.max(idleTimeoutMs, options?.commandDeadlineMs ?? MAIL_COMMAND_DEADLINE_MS);
  const sessionDeadlineAt = Date.now() + Math.max(commandDeadlineMs, options?.sessionDeadlineMs ?? MAIL_SESSION_DEADLINE_MS);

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
  sock.on('close', onClose);
  sock.on('error', onError);
  if (options?.signal) {
    if (options.signal.aborted) {
      onAbort();
    } else {
      options.signal.addEventListener('abort', onAbort, { once: true });
    }
  }

  const waitMore = async (commandDeadlineAt: number): Promise<void> => {
    if (aborted) throw new Error('Mail operation aborted');
    if (overflowed) throw new Error('Mail server response exceeded buffer limit');
    if (closed) throw new Error('Mail socket closed unexpectedly');
    const now = Date.now();
    const effectiveDeadline = Math.min(commandDeadlineAt, sessionDeadlineAt);
    const remainingMs = Math.min(idleTimeoutMs, effectiveDeadline - now);
    if (remainingMs <= 0) {
      closed = true;
      try { sock.destroy(); } catch { /* ignore */ }
      throw new Error('Mail server timed out (overall deadline exceeded)');
    }
    if (paused) {
      paused = false;
      sock.resume();
    }
    await new Promise<void>((resolve, reject) => {
      const waiter = (): void => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(waiter);
        if (idx !== -1) waiters.splice(idx, 1);
        closed = true;
        try { sock.destroy(); } catch { /* ignore */ }
        reject(new Error('Mail server timed out'));
      }, remainingMs);
      unrefTimer(timer);
      waiters.push(waiter);
    });
  };

  const nextLine = async (commandDeadlineAt: number): Promise<string> => {
    while (true) {
      if (aborted) throw new Error('Mail operation aborted');
      if (overflowed) throw new Error('Mail server response exceeded buffer limit');
      const lfOffset = findNewlineOffset();
      if (lfOffset !== -1) {
        if (lfOffset > MAX_MAIL_LINE_BUFFER) {
          overflowed = true;
          closed = true;
          sock.destroy();
          throw new Error(`Mail server line exceeded max length (${MAX_MAIL_LINE_BUFFER} bytes)`);
        }
        const rawLine = consumeBytes(lfOffset + 1);
        const lineEnd = rawLine.length >= 2 && rawLine[rawLine.length - 2] === 0x0d
          ? rawLine.length - 2
          : rawLine.length - 1;
        maybeResume();
        const line = rawLine.subarray(0, lineEnd);
        return isUtf8(line) ? line.toString('utf8') : readCharacters(line, setNamedIn(line.toString('latin1')));
      }
      if (queuedBytes > MAX_MAIL_LINE_BUFFER) {
        overflowed = true;
        closed = true;
        sock.destroy();
        throw new Error(`Mail server line exceeded max length (${MAX_MAIL_LINE_BUFFER} bytes)`);
      }
      await waitMore(commandDeadlineAt);
    }
  };

  const readExactBytes = async (count: number, commandDeadlineAt: number): Promise<Buffer> => {
    while (queuedBytes < count) {
      if (aborted) throw new Error('Mail operation aborted');
      if (overflowed) throw new Error('Mail server response exceeded buffer limit');
      await waitMore(commandDeadlineAt);
    }
    if (aborted) throw new Error('Mail operation aborted');
    if (overflowed) throw new Error('Mail server response exceeded buffer limit');
    const out = consumeBytes(count);
    maybeResume();
    return out;
  };

  return {
    isClosed() {
      return closed;
    },
    detach() {
      sock.off('data', onData);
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
    async readSmtpResponse() {
      const commandDeadlineAt = Date.now() + commandDeadlineMs;
      const lines: string[] = [];
      let totalBytes = 0;
      let code = 0;
      while (true) {
        const line = await nextLine(commandDeadlineAt);
        totalBytes += Buffer.byteLength(line, 'utf8') + 2;
        if (lines.length >= MAX_SMTP_RESPONSE_LINES || totalBytes > MAX_SMTP_RESPONSE_BYTES) {
          closed = true;
          sock.destroy();
          throw new Error(
            `SMTP response exceeded limit (max ${MAX_SMTP_RESPONSE_LINES} lines / ${MAX_SMTP_RESPONSE_BYTES} bytes)`,
          );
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
      const commandDeadlineAt = Date.now() + commandDeadlineMs;
      const chunks: ImapResponseChunk[] = [];
      let charset: string | undefined;
      let totalBytes = 0;
      const trackBytes = (bytes: number): void => {
        totalBytes += bytes;
        if (totalBytes > MAX_IMAP_RESPONSE_BYTES) {
          closed = true;
          sock.destroy();
          throw new Error(`IMAP response exceeded size limit (${MAX_IMAP_RESPONSE_BYTES} bytes)`);
        }
      };
      while (true) {
        const line = await nextLine(commandDeadlineAt);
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
            throw new Error(`IMAP literal size ${litBytes} exceeds max buffer limit (${MAX_MAIL_LINE_BUFFER} bytes)`);
          }
          trackBytes(litBytes);
          charset = setNamedIn(line) ?? (line.startsWith('* ') ? undefined : charset);
          const literalBytes = litBytes > 0 ? await readExactBytes(litBytes, commandDeadlineAt) : Buffer.alloc(0);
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
      const commandDeadlineAt = Date.now() + commandDeadlineMs;
      const lines: string[] = [];
      let totalBytes = 0;
      while (true) {
        const line = await nextLine(commandDeadlineAt);
        totalBytes += Buffer.byteLength(line, 'utf8') + 2;
        if (lines.length >= MAX_IMAP_CONTINUATION_LINES || totalBytes > MAX_IMAP_RESPONSE_BYTES) {
          closed = true;
          sock.destroy();
          throw new Error(
            `IMAP continuation response exceeded limit (max ${MAX_IMAP_CONTINUATION_LINES} lines / ${MAX_IMAP_RESPONSE_BYTES} bytes)`,
          );
        }
        lines.push(line);
        if (line.startsWith('+')) return { ready: true, lines };
        if (line.startsWith(`${tag} `)) return { ready: false, lines };
      }
    },
  };
}
