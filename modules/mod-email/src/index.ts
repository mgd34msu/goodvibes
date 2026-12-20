import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import type { LookupAddress } from 'node:dns';
import * as net from 'node:net';
import * as tls from 'node:tls';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import type { JudgmentPort } from '@goodvibes/judgment';
import type { ExposureTracker, UntrustedContentLedger } from '@goodvibes/policy';
import { redactLocalText } from '@goodvibes/redaction';
import {
  assertSafePublicHttpsUrl,
  pinnedHttpRequestAnyAddress,
  readBoundedJsonStrict,
  resolveSafePublicDestination,
  resolveSafeServiceDestination,
  type DnsLookupFn,
} from '@goodvibes/sandbox';
import {
  EmailAccountRegistry,
  extractGmailBody,
  runSingleFlight,
  type EmailAccountCredentials,
  type EmailAccountProvider,
  type EmailAccountRecord,
  type EmailSecretStorePort,
  type GmailMessagePart,
  type SingleFlightEntry,
} from './accounts.ts';
import { emailStyleProfileBattery, imapRefusalReadingBattery } from './batteries.ts';
import {
  buildImapAppendHeader,
  inlineImapListChunks,
  parseImapFetchItems,
  parseImapSelectMetadata,
  parseSpecialUseMailboxes,
  quoteImapString,
} from './imap-protocol.ts';
import {
  extractCanonicalEmailAddress,
  InboundMailSupervisor,
  type InboundTriageNotice,
} from './inbound-supervisor.ts';
import {
  composeRfc5322Message,
  decodeMimeBody,
  decodeRfc2047,
  listAttachments,
  parseBodyStructure,
  sanitizeMimeContentType,
  sanitizeMimeFilename,
  selectBodyParts,
  stripHtmlToText,
  type MimeAttachmentSpec,
} from './mime.ts';

export * from './accounts.ts';
export * from './batteries.ts';
export * from './imap-protocol.ts';
export * from './inbound-supervisor.ts';
export * from './mime.ts';

export type EmailFolder = 'inbox' | 'sent' | 'drafts';

export interface EmailMessageRecord {
  readonly id: string;
  readonly folder: EmailFolder;
  readonly fromAddr: string;
  readonly toAddr: string;
  readonly subject: string;
  readonly body: string;
  readonly receivedAt: number;
  readonly relayMessageId?: string | undefined;
  readonly accountId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly messageId?: string | undefined;
  readonly inReplyTo?: string | undefined;
  readonly references?: string | undefined;
  readonly uid?: number | undefined;
  readonly flags?: readonly string[] | undefined;
  readonly triageStatus?: string | undefined;
}

export interface StoredEmailAttachment {
  readonly id: string;
  readonly emailId: string;
  readonly filename: string;
  readonly contentType: string;
  readonly sizeBytes: number;
  readonly contentBase64: string;
  readonly createdAt: number;
}

export type EmailSenderFn = (msg: {
  readonly to: string;
  readonly subject: string;
  readonly body: string;
  readonly inReplyTo?: string | undefined;
  readonly references?: readonly string[] | undefined;
  readonly attachments?: readonly MimeAttachmentSpec[] | undefined;
}) => Promise<{ readonly messageId: string }>;

export interface EmailTransportOptions {
  readonly secretResolver?: ((key: string) => string | undefined) | undefined;
  readonly secretResolverAsync?: ((key: string) => Promise<string | undefined>) | undefined;
  readonly vaultSecretResolverAsync?: ((key: string) => Promise<string | undefined>) | undefined;
  readonly warmSecrets?: (() => Promise<void>) | undefined;
  readonly secretStore?: EmailSecretStorePort | undefined;
  readonly getExtraSecrets?: (() => readonly string[]) | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly taintLedger?: UntrustedContentLedger | undefined;
  readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined;
  readonly onTriageNotice?: ((notice: InboundTriageNotice) => void) | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly imapSocketFactory?: ((host: string, port: number) => Promise<net.Socket | tls.TLSSocket>) | undefined;
  readonly smtpSocketFactory?: ((host: string, port: number, implicitTls: boolean) => Promise<net.Socket | tls.TLSSocket>) | undefined;
  readonly isNonOwnerSession?: ((sessionId: string) => boolean) | undefined;
  readonly isSessionExposed?: ((sessionId: string) => boolean) | undefined;
  readonly isKnownSession?: ((sessionId: string) => boolean) | undefined;
  readonly resolveCallerSessionId?: (() => string | undefined) | undefined;
}

const VALID_FOLDERS = new Set<EmailFolder>(['inbox', 'sent', 'drafts']);
const SINGLE_EMAIL_RE = /^[^\s@<>(),;:"\\]+@[^\s@<>(),;:"\\]+\.[^\s@<>(),;:"\\]+$/;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const MAX_ATTACHMENTS_PER_EMAIL = 10;
const MAX_TOTAL_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const UNRESOLVED_MAIL_SECRET_REF_RE = /(?:^|[\s=,;:'"])(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;
const DISALLOWED_INTERNAL_MAIL_SECRET_REF_RE = /(?:^|[\s=,;:'"])(?:(?:secret|goodvibes):\/\/|(?:env|file):)/i;
const ALLOWED_OP_MAIL_SECRET_REF_RE = /^op:\/\//i;

function assertNoHeaderInjection(value: string, label: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw new Error(`Invalid control character in email ${label}`);
  }
  return value.trim();
}

function sanitizeInboundHeader(value: string): string {
  return value.replace(/[\r\n\0]+/g, ' ').trim();
}

const RFC5322_DISPLAY_SPECIALS_RE = /[<>()@,;:\\"\[\]]/;

function findTopLevelAngleOpen(raw: string): number {
  let inQuote = false;
  let commentDepth = 0;
  let found = -1;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (inQuote) {
      if (ch === '\\' && i + 1 < raw.length) {
        i += 1;
      } else if (ch === '"') {
        inQuote = false;
      }
      continue;
    }
    if (commentDepth > 0) {
      if (ch === '\\' && i + 1 < raw.length) {
        i += 1;
      } else if (ch === '(') {
        commentDepth += 1;
      } else if (ch === ')') {
        commentDepth -= 1;
      }
      continue;
    }
    if (ch === '"') {
      inQuote = true;
      continue;
    }
    if (ch === '(') {
      commentDepth = 1;
      continue;
    }
    if (ch === '<') {
      if (found !== -1) return -1;
      found = i;
    }
  }
  return inQuote || commentDepth > 0 ? -1 : found;
}

function unquoteDisplayPrefix(rawPrefix: string): string {
  const trimmed = rawPrefix.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\(.)/g, '$1');
  }
  return trimmed;
}

/**
 * RFC 2047 §5/§6.2-safe address header formatter:
 * extracts canonical addr-spec from the RAW header BEFORE RFC 2047 decoding,
 * decodes ONLY the display name, and quotes decoded display names containing RFC 5322 specials
 * so decoded text can never spoof `<addr>` or `(...)` comments even if re-parsed downstream.
 */
function formatDecodedAddressHeader(rawHeader: string): string {
  const cleanRaw = sanitizeInboundHeader(rawHeader);
  if (!cleanRaw) return '';
  if (!cleanRaw.includes('=?')) {
    return cleanRaw;
  }
  const canonical = extractCanonicalEmailAddress(cleanRaw);
  if (canonical) {
    const ltIdx = findTopLevelAngleOpen(cleanRaw);
    if (ltIdx !== -1) {
      const rawDisplay = cleanRaw.slice(0, ltIdx).trim();
      if (!rawDisplay) return `<${canonical}>`;
      const decodedDisplay = sanitizeInboundHeader(decodeRfc2047(unquoteDisplayPrefix(rawDisplay)));
      if (!decodedDisplay) return `<${canonical}>`;
      if (RFC5322_DISPLAY_SPECIALS_RE.test(decodedDisplay)) {
        const escaped = decodedDisplay.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
        return `"${escaped}" <${canonical}>`;
      }
      return `${decodedDisplay} <${canonical}>`;
    }
    return canonical;
  }
  const decoded = sanitizeInboundHeader(decodeRfc2047(cleanRaw));
  if (!decoded) return '';
  if (RFC5322_DISPLAY_SPECIALS_RE.test(decoded)) {
    const escaped = decoded.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return `"${escaped}"`;
  }
  return decoded;
}

function isImapBufferLimitError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /exceeded (?:max length|size limit|buffer limit)/i.test(msg);
}

function isBoundedJsonOversizeOrParseError(err: unknown): boolean {
  if (err instanceof SyntaxError) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /exceeded \d+ byte limit/i.test(msg);
}

function validateAttachmentSize(att: MimeAttachmentSpec, extraSecrets?: readonly string[]): {
  readonly filename: string;
  readonly contentType: string;
  readonly cleanB64: string;
  readonly sizeBytes: number;
} {
  const filename = sanitizeMimeFilename(redactLocalText(assertNoHeaderInjection(att.filename, 'attachment filename'), extraSecrets));
  const contentType = sanitizeMimeContentType(assertNoHeaderInjection(att.contentType || 'application/octet-stream', 'attachment content-type'));
  if (/\0/.test(att.contentBase64)) {
    throw new Error(`Email attachment "${filename}" contains invalid control characters in base64 content`);
  }
  const cleanB64 = att.contentBase64.replace(/\s+/g, '');
  if (cleanB64.length > 0 && (cleanB64.length % 4 !== 0 || !STRICT_BASE64_RE.test(cleanB64))) {
    throw new Error(`Email attachment "${filename}" contains invalid base64 content`);
  }
  // Reject oversized attachments BEFORE allocating decoded buffer, transmitting, or writing to SQLite
  const maxBase64Chars = Math.ceil((MAX_ATTACHMENT_BYTES * 4) / 3) + 4;
  if (cleanB64.length > maxBase64Chars) {
    throw new Error(`Email attachment "${filename}" exceeds maximum allowed size (${MAX_ATTACHMENT_BYTES} bytes)`);
  }
  const sizeBytes = Buffer.from(cleanB64, 'base64').byteLength;
  if (sizeBytes > MAX_ATTACHMENT_BYTES) {
    throw new Error(`Email attachment "${filename}" exceeds maximum allowed size (${MAX_ATTACHMENT_BYTES} bytes)`);
  }
  return { filename, contentType, cleanB64, sizeBytes };
}

function validateAttachmentsBatch(
  attachments: readonly MimeAttachmentSpec[],
  extraSecrets?: readonly string[],
): Array<{
  readonly filename: string;
  readonly contentType: string;
  readonly cleanB64: string;
  readonly sizeBytes: number;
}> {
  if (attachments.length > MAX_ATTACHMENTS_PER_EMAIL) {
    throw new Error(`Too many email attachments (${attachments.length}; maximum allowed is ${MAX_ATTACHMENTS_PER_EMAIL})`);
  }
  const validated: Array<{
    readonly filename: string;
    readonly contentType: string;
    readonly cleanB64: string;
    readonly sizeBytes: number;
  }> = [];
  let totalBytes = 0;
  for (const att of attachments) {
    const v = validateAttachmentSize(att, extraSecrets);
    totalBytes += v.sizeBytes;
    if (totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
      throw new Error(
        `Aggregate email attachments exceed maximum allowed total size (${MAX_TOTAL_ATTACHMENT_BYTES} bytes)`,
      );
    }
    validated.push(v);
  }
  return validated;
}

const IP_LITERAL_HOST_RE = /^(?:\d{1,3}(?:\.\d{1,3}){3}|\[?[0-9a-f]*:[0-9a-f:]+\]?)$/i;

async function resolveSafeMailDestination(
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

export function createPinnedMailLookup(
  pinnedAddress: string,
): (
  hostname: string,
  options: unknown,
  callback: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void,
) => void {
  const family = pinnedAddress.includes(':') ? 6 : 4;
  return (_hostname, opts, cb) => {
    const allRequested = typeof opts === 'object' && opts !== null && (opts as { all?: boolean }).all === true;
    if (allRequested) {
      cb(null, [{ address: pinnedAddress, family }]);
    } else {
      cb(null, pinnedAddress, family);
    }
  };
}

function combineEmailSignals(timeoutMs: number, ...signals: Array<AbortSignal | undefined>): AbortSignal {
  const active: AbortSignal[] = [AbortSignal.timeout(timeoutMs)];
  for (const s of signals) {
    if (s) active.push(s);
  }
  return active.length === 1 ? active[0]! : AbortSignal.any(active);
}

async function connectPinnedMailSocket(params: {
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
    const lookup = createPinnedMailLookup(addr) as unknown as net.TcpNetConnectOpts['lookup'];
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
        (timer as unknown as { unref?: () => void }).unref?.();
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

async function pinnedEmailHttpsFetch(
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

interface ImapResponseChunk {
  readonly line: string;
  readonly literal?: string | undefined;
  readonly literalBytes?: Buffer | undefined;
}

function normalizeEmailSessionId(sessionId?: string): string | undefined {
  if (sessionId === undefined) return undefined;
  const trimmed = sessionId.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

const MAIL_IDLE_TIMEOUT_MS = 15_000;
const MAIL_COMMAND_DEADLINE_MS = 30_000;
const MAIL_SESSION_DEADLINE_MS = 60_000;

/** Read SMTP/IMAP protocol responses safely with O(N) chunked buffering, backpressure, overall deadlines, abort propagation, and clean listener detachment for STARTTLS. */
function createLineSocketReader(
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
      (timer as unknown as { unref?: () => void }).unref?.();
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
        return rawLine.subarray(0, lineEnd).toString('utf8');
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
          const literalBytes = litBytes > 0 ? await readExactBytes(litBytes, commandDeadlineAt) : Buffer.alloc(0);
          const literal = literalBytes.toString('utf8');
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

/** Real RFC 5321 SMTP client supporting implicit TLS (port 465) and mandatory STARTTLS (port 587). */
export async function sendViaSmtp(config: {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly pass: string;
  readonly from: string;
  readonly to: string;
  readonly subject: string;
  readonly body: string;
  readonly rawRfc5322?: string | undefined;
  readonly messageId?: string | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly socketFactory?: ((host: string, port: number, implicitTls: boolean) => Promise<net.Socket | tls.TLSSocket>) | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<{ readonly messageId: string }> {
  const resolved = !config.socketFactory || config.dnsLookupFn
    ? await resolveSafeMailDestination(config.host, 'SMTP', config.dnsLookupFn)
    : { host: config.host.trim(), addresses: [] as readonly string[] };
  const host = resolved.host;
  const fromAddr = assertNoHeaderInjection(config.from, 'from');
  const toAddr = assertNoHeaderInjection(config.to, 'to');
  const subject = assertNoHeaderInjection(config.subject, 'subject');
  const msgId = config.messageId !== undefined
    ? assertNoHeaderInjection(config.messageId, 'messageId')
    : `<gv-${randomUUID()}@goodvibes.local>`;
  if (/[\r\n\0]/.test(config.user) || /[\r\n\0]/.test(config.pass)) {
    throw new Error('Invalid control character in SMTP credentials');
  }
  if (UNRESOLVED_MAIL_SECRET_REF_RE.test(config.user.trim()) || UNRESOLVED_MAIL_SECRET_REF_RE.test(config.pass.trim())) {
    throw new Error('Refused SMTP send: credentials contain an unresolved secret reference');
  }
  if (!SINGLE_EMAIL_RE.test(fromAddr)) throw new Error('Invalid SMTP sender address');
  if (!SINGLE_EMAIL_RE.test(toAddr)) throw new Error('Invalid SMTP recipient address');
  const port = Math.max(1, Math.min(65535, Math.floor(config.port)));
  const useImplicitTls = port === 465;

  let sock: net.Socket | tls.TLSSocket;
  if (config.socketFactory) {
    sock = await config.socketFactory(host, port, useImplicitTls);
  } else {
    sock = await connectPinnedMailSocket({
      host,
      port,
      addresses: resolved.addresses,
      implicitTls: useImplicitTls,
      label: 'SMTP',
      signal: config.signal,
    });
  }

  let io: ReturnType<typeof createLineSocketReader> | null = null;
  try {
    io = createLineSocketReader(sock, { signal: config.signal });
    const greet = await io.readSmtpResponse();
    if (greet.code !== 220) throw new Error(`SMTP greeting failed (${greet.code})`);

    io.sendLine('EHLO goodvibes.local');
    let ehlo = await io.readSmtpResponse();
    if (ehlo.code !== 250) throw new Error(`SMTP EHLO failed (${ehlo.code})`);

    if (!useImplicitTls && !config.socketFactory) {
      if (!ehlo.lines.some((l) => /STARTTLS/i.test(l))) {
        throw new Error('SMTP server does not advertise STARTTLS; refusing cleartext authentication');
      }
      io.sendLine('STARTTLS');
      const st = await io.readSmtpResponse();
      if (st.code !== 220) throw new Error(`SMTP STARTTLS failed (${st.code})`);
      // Detach raw socket listeners BEFORE TLS handshake so TLS records are never stolen
      io.detach();
      const bareHost = host.replace(/^\[|\]$/g, '');
      const isIpLiteral = net.isIP(bareHost) !== 0;
      // H-14: Always pass explicit servername/host (for hostnames) OR checkServerIdentity(bareHost, cert)
      // (for IP literals) so TLSSocket never falls back to verifying peer certificates against "localhost".
      const upgraded = tls.connect({
        socket: sock,
        ...(isIpLiteral
          ? {
              checkServerIdentity: (_hostname: string, cert: tls.PeerCertificate) =>
                tls.checkServerIdentity(bareHost, cert),
            }
          : { servername: host, host }),
        rejectUnauthorized: true,
      });
      try {
        await new Promise<void>((resolve, reject) => {
          const cleanup = (): void => {
            clearTimeout(timer);
            config.signal?.removeEventListener('abort', onAbort);
          };
          const onAbort = (): void => {
            cleanup();
            upgraded.destroy();
            reject(new Error('SMTP STARTTLS handshake aborted'));
          };
          const timer = setTimeout(() => { cleanup(); upgraded.destroy(); reject(new Error('SMTP STARTTLS handshake timed out')); }, 12_000);
          (timer as unknown as { unref?: () => void }).unref?.();
          if (config.signal) {
            if (config.signal.aborted) { onAbort(); return; }
            config.signal.addEventListener('abort', onAbort, { once: true });
          }
          upgraded.once('secureConnect', () => { cleanup(); resolve(); });
          upgraded.once('error', (err: Error) => { cleanup(); reject(err); });
        });
      } catch (err) {
        try { upgraded.destroy(); } catch { /* ignore */ }
        throw err;
      }
      sock = upgraded;
      io = createLineSocketReader(sock, { signal: config.signal });
      io.sendLine('EHLO goodvibes.local');
      ehlo = await io.readSmtpResponse();
      if (ehlo.code !== 250) throw new Error(`SMTP post-TLS EHLO failed (${ehlo.code})`);
    }

    const authPlain = Buffer.from(`\u0000${config.user}\u0000${config.pass}`, 'utf8').toString('base64');
    io.sendLine(`AUTH PLAIN ${authPlain}`);
    const authRes = await io.readSmtpResponse();
    if (authRes.code !== 235) throw new Error(`SMTP AUTH failed (${authRes.code})`);

    io.sendLine(`MAIL FROM:<${fromAddr}>`);
    const mailRes = await io.readSmtpResponse();
    if (mailRes.code !== 250) throw new Error(`SMTP MAIL FROM failed (${mailRes.code})`);

    io.sendLine(`RCPT TO:<${toAddr}>`);
    const rcptRes = await io.readSmtpResponse();
    if (rcptRes.code !== 250 && rcptRes.code !== 251) throw new Error(`SMTP RCPT TO failed (${rcptRes.code})`);

    io.sendLine('DATA');
    const dataRes = await io.readSmtpResponse();
    if (dataRes.code !== 354) throw new Error(`SMTP DATA failed (${dataRes.code})`);

    // RFC 5321 dot-stuffing (use full composed RFC 5322 message when provided so threading + attachments travel intact)
    const rawMsg = config.rawRfc5322
      ? config.rawRfc5322.replace(/\r\n|\r|\n/g, '\r\n').replace(/^\./gm, '..')
      : [
          `Message-ID: ${msgId}`,
          `Date: ${new Date().toUTCString()}`,
          `From: ${fromAddr}`,
          `To: ${toAddr}`,
          `Subject: ${subject}`,
          'MIME-Version: 1.0',
          'Content-Type: text/plain; charset=utf-8',
          '',
          config.body.replace(/\r\n|\r|\n/g, '\r\n').replace(/^\./gm, '..'),
        ].join('\r\n');
    sock.write(`${rawMsg}\r\n.\r\n`);
    const doneRes = await io.readSmtpResponse();
    if (doneRes.code !== 250) throw new Error(`SMTP message rejected (${doneRes.code})`);
    io.sendLine('QUIT');
    return { messageId: msgId };
  } finally {
    try { io?.detach(); } catch { /* ignore */ }
    try { sock.destroy(); } catch { /* ignore */ }
  }
}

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
  readonly attachmentNames?: readonly string[] | undefined;
}

function parseHeaderBlock(rawHeaders: string): Map<string, string> {
  const map = new Map<string, string>();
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
      throw new Error(`IMAP APPEND rejected: ${redactLocalText(cont.lines[cont.lines.length - 1] ?? 'no continuation', [config.pass])}`);
    }
    sock.write(`${normalizedRaw}\r\n`);
    const appendLines = await io.readImapUntilTag('A3');
    if (!/^A3 OK\b/i.test(appendLines[appendLines.length - 1] ?? '')) {
      throw new Error(`IMAP APPEND failed: ${redactLocalText(appendLines[appendLines.length - 1] ?? 'unknown error', [config.pass])}`);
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

/** Real RFC 3501 IMAP-over-TLS reader with UIDVALIDITY/UID cursoring, literal-safe parsing, and MIME decoding. */
export async function fetchRecentViaImap(config: {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly pass: string;
  readonly limit?: number | undefined;
  readonly sinceUid?: number | undefined;
  readonly expectedUidValidity?: number | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly socketFactory?: ((host: string, port: number) => Promise<net.Socket | tls.TLSSocket>) | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<ImapFetchedMessage[]> {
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
      throw new Error(`IMAP SELECT INBOX failed: ${redactLocalText(selStatusLine || 'missing tagged response', [config.pass])}`);
    }
    const selMeta = parseImapSelectMetadata(selLines);
    if (selMeta.exists === 0) {
      if (!io.isClosed()) {
        try { io.sendLine('A9 LOGOUT'); } catch { /* ignore */ }
      }
      return [];
    }

    const uidValidityChanged =
      config.expectedUidValidity !== undefined
      && selMeta.uidValidity !== undefined
      && config.expectedUidValidity !== selMeta.uidValidity;

    const maxFetch = Math.max(1, Math.min(25, config.limit ?? 10));
    const useUidRange = typeof config.sinceUid === 'number' && config.sinceUid > 0 && !uidValidityChanged;
    const boundedHeaderItem = 'BODY.PEEK[HEADER.FIELDS (FROM TO SUBJECT MESSAGE-ID IN-REPLY-TO REFERENCES CONTENT-TYPE CONTENT-TRANSFER-ENCODING)]<0.32768>';
    const fullFetchItems = `(UID FLAGS BODYSTRUCTURE ${boundedHeaderItem} BODY.PEEK[TEXT]<0.16384>)`;
    let targetUids: number[] = [];
    let fetchCmd: string;
    if (useUidRange) {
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
            throw new Error(`IMAP FETCH failed: ${redactLocalText(uidStatusLine || 'missing tagged response', [config.pass])}`);
          }
          winStart = winEnd + 1;
        }
      } else {
        io.sendLine(`A2U UID FETCH ${startUid}:* (UID)`);
        const uidChunks = await io.readImapChunksUntilTag('A2U');
        const uidStatusLine = collectDiscoveredUids(uidChunks, 'A2U');
        if (!/^A2U\s+OK\b/i.test(uidStatusLine)) {
          throw new Error(`IMAP FETCH failed: ${redactLocalText(uidStatusLine || 'missing tagged response', [config.pass])}`);
        }
      }
      targetUids = [...discoveredUids].sort((a, b) => a - b).slice(0, maxFetch);
      if (targetUids.length === 0) {
        if (!io.isClosed()) {
          try { io.sendLine('A9 LOGOUT'); } catch { /* ignore */ }
        }
        return [];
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
          useUidRange && targetUids.length > 0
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
                  throw new Error(`IMAP SELECT INBOX failed during fallback: ${redactLocalText(sStatus || 'missing tagged response', [config.pass])}`);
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
                ? `A3 UID FETCH ${target.id} (UID FLAGS ${boundedHeaderItem} BODY.PEEK[TEXT]<0.16384>)`
                : `A3 FETCH ${target.id} (UID FLAGS ${boundedHeaderItem} BODY.PEEK[TEXT]<0.16384>)`;
              fallbackIo.sendLine(singleCmd);
              const sChunks = await fallbackIo.readImapChunksUntilTag('A3');
              let singleStatusLine = '';
              let sawFetch = false;
              let inFetch = false;
              let metaBuffer = '';
              let prevNonBodyLiteral = false;
              let hdrRaw = '';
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
                    hdrRaw = c.literal;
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
                  `IMAP FETCH failed during fallback: ${redactLocalText(singleStatusLine || 'missing tagged response', [config.pass])}`,
                );
                break;
              }
              if (!sawFetch) {
                // RFC 3501: A3 OK with no untagged FETCH indicates the message was expunged; skip cleanly.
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
              const ct = hdrs.get('content-type') ?? 'text/plain; charset=utf-8';
              const cte = hdrs.get('content-transfer-encoding') ?? '7bit';
              const csMatch = /charset=["']?([^"';\s]+)/i.exec(ct);
              let body = decodeMimeBody(bodyBytes ?? bodyRaw, cte, csMatch?.[1] ?? 'utf-8');
              if (/text\/html/i.test(ct)) body = stripHtmlToText(body);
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
              });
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
        if (recovered.length > 0) {
          recovered.sort((a, b) => (a.uid ?? Number.MAX_SAFE_INTEGER) - (b.uid ?? Number.MAX_SAFE_INTEGER));
          return recovered.slice(0, maxFetch);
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
      metaBuffer: string;
      prevEndedWithNonBodyLiteral: boolean;
      headerRaw: string;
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
          current.headerRaw = chunk.literal;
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
      throw new Error(`IMAP FETCH failed: ${redactLocalText(fetchStatusLine || 'missing tagged response', [config.pass])}`);
    }

    const messages: ImapFetchedMessage[] = [];
    let sectionFetchIdx = 0;
    let sectionFetchDisabled = false;
    for (const rec of rawRecords) {
      // RFC 3501 §6.4.8: `UID FETCH (sinceUid+1):*` still returns the highest existing UID if it is <= sinceUid
      if (useUidRange && rec.uid !== undefined && rec.uid <= config.sinceUid!) {
        continue;
      }
      const hdrs = parseHeaderBlock(rec.headerRaw);
      // M-15 / Cycle 7 #1: Extract canonical address from raw pre-RFC-2047 From: header before decoding display names.
      const rawFrom = sanitizeInboundHeader(hdrs.get('from') ?? '');
      const fromAddr = formatDecodedAddressHeader(rawFrom);
      const toAddr = formatDecodedAddressHeader(hdrs.get('to') ?? config.user);
      const subject = sanitizeInboundHeader(decodeRfc2047(hdrs.get('subject') ?? '(no subject)')) || '(no subject)';
      const messageId = hdrs.get('message-id') ? sanitizeInboundHeader(hdrs.get('message-id')!) : undefined;
      const inReplyTo = hdrs.get('in-reply-to') ? sanitizeInboundHeader(hdrs.get('in-reply-to')!) : undefined;
      const references = hdrs.get('references') ? sanitizeInboundHeader(hdrs.get('references')!) : undefined;
      const contentType = hdrs.get('content-type') ?? 'text/plain; charset=utf-8';
      const transferEncoding = hdrs.get('content-transfer-encoding') ?? '7bit';
      const charsetMatch = /charset=["']?([^"';\s]+)/i.exec(contentType);
      const rawBodyInput: string | Uint8Array = rec.bodyRawBytes ?? rec.bodyRaw;
      let body = decodeMimeBody(rawBodyInput, transferEncoding, charsetMatch?.[1] ?? 'utf-8');
      let attachmentNames: string[] | undefined;

      if (rec.bodyStructure) {
        let parts: ReturnType<typeof parseBodyStructure> = [];
        let selected: ReturnType<typeof selectBodyParts> = {};
        try {
          parts = parseBodyStructure(rec.bodyStructure);
          selected = selectBodyParts(parts);
          const atts = listAttachments(parts);
          const names = atts
            .map((a) => a.filename ? sanitizeMimeFilename(a.filename) : undefined)
            .filter((f): f is string => typeof f === 'string' && f.length > 0);
          if (names.length > 0) attachmentNames = names;
        } catch { /* ignore malformed BODYSTRUCTURE */ }

        const targetPart = selected.plain ?? selected.html;
        const isMultipart = parts.length > 1 || /^multipart\//i.test(contentType) || Boolean(targetPart && targetPart.section.includes('.'));
        if (isMultipart && targetPart && (rec.uid !== undefined || rec.seq !== undefined)) {
          if (sectionFetchDisabled || io.isClosed()) {
            if (!selected.plain && selected.html) {
              body = stripHtmlToText(body);
            }
          } else {
            sectionFetchIdx += 1;
            const tag = `A4P${sectionFetchIdx}`;
            const sec = targetPart.section;
            const secCmd = rec.uid !== undefined
              ? `${tag} UID FETCH ${rec.uid} (BODY.PEEK[${sec}]<0.16384>)`
              : `${tag} FETCH ${rec.seq!} (BODY.PEEK[${sec}]<0.16384>)`;
            // H-15: Isolate per-message A4P section fetch failures (e.g. expunged message) so one failure
            // never aborts the whole batch or wedges last_uid progression.
            try {
              io.sendLine(secCmd);
              const secChunks = await io.readImapChunksUntilTag(tag);
              const secStatusLine = secChunks[secChunks.length - 1]?.line ?? '';
              if (new RegExp(`^${tag}\\s+OK\\b`, 'i').test(secStatusLine)) {
                const secChunk = secChunks.find((c) => c.literal !== undefined && new RegExp(`BODY\\[${sec.replace(/\./g, '\\.')}\\]\\s*(?:<\\d+>)?\\s*\\{\\d+\\}$`, 'i').test(c.line));
                const secPayload: string | Uint8Array | undefined = secChunk?.literalBytes ?? secChunk?.literal;
                if (secPayload !== undefined) {
                  const decodedPart = decodeMimeBody(secPayload, targetPart.encoding, targetPart.charset ?? 'utf-8');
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
          const decodedPart = decodeMimeBody(rawBodyInput, targetPart.encoding || transferEncoding, targetPart.charset ?? charsetMatch?.[1] ?? 'utf-8');
          body = !selected.plain && selected.html ? stripHtmlToText(decodedPart) : decodedPart;
        } else if (!selected.plain && selected.html) {
          body = stripHtmlToText(body);
        }
      } else if (/text\/html/i.test(contentType)) {
        body = stripHtmlToText(body);
      }

      if (fromAddr || body) {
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
          ...(attachmentNames ? { attachmentNames } : {}),
        });
      }
    }
    if (!io.isClosed()) {
      try { io.sendLine('A9 LOGOUT'); } catch { /* ignore */ }
    }
    // Sort ascending by UID before slicing so out-of-order server responses never advance last_uid past unread lower UIDs
    messages.sort((a, b) => (a.uid ?? Number.MAX_SAFE_INTEGER) - (b.uid ?? Number.MAX_SAFE_INTEGER));
    return messages.slice(0, maxFetch);
  } finally {
    try { io?.detach(); } catch { /* ignore */ }
    try { sock.destroy(); } catch { /* ignore */ }
  }
}

export class EmailService {
  readonly accounts: EmailAccountRegistry;
  readonly supervisor: InboundMailSupervisor;
  private readonly disposeController = new AbortController();
  private readonly inFlightAccountSyncs = new Map<string, SingleFlightEntry<{ readonly synced: number; readonly provider: EmailAccountProvider }>>();
  private readonly accountPollBackoff = new Map<string, { consecutiveFailures: number; nextEligibleAt: number }>();
  private autoSyncCursor = 0;
  private disposed = false;

  private hasSessionsTable(): boolean {
    try {
      const row = this.db.query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'sessions' LIMIT 1",
      ).get();
      return row !== null;
    } catch {
      return false;
    }
  }

  hasSessionVerifier(): boolean {
    return this.transport?.isKnownSession !== undefined || this.hasSessionsTable();
  }

  isVerifiedSession(sessionId: string): boolean {
    if (this.transport?.isKnownSession) {
      return Boolean(this.transport.isKnownSession(sessionId));
    }
    if (this.hasSessionsTable()) {
      try {
        const row = this.db.query<{ status: string }, [string]>(
          'SELECT status FROM sessions WHERE id = ?',
        ).get(sessionId);
        return row !== null && row.status !== 'closed';
      } catch {
        return false;
      }
    }
    return true;
  }

  constructor(
    private readonly db: Database,
    private readonly exposure?: ExposureTracker,
    private readonly sender?: EmailSenderFn,
    private readonly transport?: EmailTransportOptions,
  ) {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS mod_emails (
        id TEXT PRIMARY KEY,
        folder TEXT NOT NULL,
        from_addr TEXT NOT NULL,
        to_addr TEXT NOT NULL,
        subject TEXT NOT NULL,
        body TEXT NOT NULL,
        received_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS mod_email_attachments (
        id TEXT PRIMARY KEY,
        email_id TEXT NOT NULL,
        filename TEXT NOT NULL,
        content_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        content_base64 TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_email_attachments_email ON mod_email_attachments(email_id);
    `);
    this.ensureAdditiveColumns();
    const refResolverAsync = this.transport?.secretResolverAsync ?? this.transport?.vaultSecretResolverAsync;
    this.accounts = new EmailAccountRegistry(
      this.db,
      this.transport?.secretStore,
      this.transport?.fetchImpl ?? fetch,
      this.transport?.dnsLookupFn,
      this.transport?.getExtraSecrets,
      refResolverAsync,
      this.disposeController.signal,
    );
    this.supervisor = new InboundMailSupervisor(
      this.db,
      this.transport?.onTriageNotice,
      this.transport?.getExtraSecrets,
      {
        secretResolverAsync: refResolverAsync,
        warmSecrets: this.transport?.warmSecrets,
      },
    );
    if (typeof this.transport?.pollIntervalMs === 'number' && this.transport.pollIntervalMs > 0) {
      this.startAutoSync(this.transport.pollIntervalMs);
    }
  }

  /** Start background inbound polling across all registered email accounts via InboundMailSupervisor. */
  startAutoSync(intervalMs = 60_000): void {
    if (this.disposed) return;
    const clampedInterval = Math.max(15_000, Number.isFinite(intervalMs) ? Math.floor(intervalMs) : 60_000);
    const perAccountTimeoutMs = MAIL_SESSION_DEADLINE_MS + 5_000;
    const MAX_CONCURRENT_ACCOUNT_SYNCS = 3;
    this.supervisor.startPolling(clampedInterval, async (tickSignal) => {
      const allAccounts = this.accounts.listAccounts();
      if (allAccounts.length === 0) return;
      // Clean backoff entries for removed accounts
      const liveIds = new Set(allAccounts.map((a) => a.id));
      for (const staleId of this.accountPollBackoff.keys()) {
        if (!liveIds.has(staleId)) this.accountPollBackoff.delete(staleId);
      }
      // Rotate starting offset every tick so hanging accounts can never starve later accounts
      const startOffset = this.autoSyncCursor % allAccounts.length;
      this.autoSyncCursor = (startOffset + 1) % allAccounts.length;
      const rotated = [
        ...allAccounts.slice(startOffset),
        ...allAccounts.slice(0, startOffset),
      ];
      const now = Date.now();
      // Prioritize healthy/due accounts before backed-off failing accounts
      const eligible = rotated.filter((acc) => {
        const st = this.accountPollBackoff.get(acc.id);
        return !st || now >= st.nextEligibleAt;
      });
      const queue = eligible.length > 0 ? eligible : rotated;
      let nextIdx = 0;
      const workerCount = Math.min(MAX_CONCURRENT_ACCOUNT_SYNCS, queue.length);
      const runWorker = async (): Promise<void> => {
        while (!this.disposed && !tickSignal.aborted) {
          const idx = nextIdx;
          nextIdx += 1;
          if (idx >= queue.length) break;
          const acc = queue[idx]!;
          const accAc = new AbortController();
          const onTickAbort = (): void => {
            try { accAc.abort(tickSignal.reason ?? new Error('Inbound mail tick aborted')); } catch { /* ignore */ }
          };
          if (tickSignal.aborted) break;
          tickSignal.addEventListener('abort', onTickAbort, { once: true });
          const timer = setTimeout(() => {
            try { accAc.abort(new Error(`Account "${acc.id}" sync exceeded overall deadline (${perAccountTimeoutMs}ms)`)); } catch { /* ignore */ }
          }, perAccountTimeoutMs);
          (timer as unknown as { unref?: () => void }).unref?.();
          try {
            await this.syncAccount(acc.id, 20, accAc.signal);
            this.accountPollBackoff.delete(acc.id);
          } catch {
            // Isolate per-account timeouts/errors and back off repeatedly failing accounts so healthy accounts never starve
            const prev = this.accountPollBackoff.get(acc.id);
            const failures = (prev?.consecutiveFailures ?? 0) + 1;
            const backoffMs = Math.min(15 * 60_000, clampedInterval * (2 ** Math.min(failures - 1, 4)));
            this.accountPollBackoff.set(acc.id, {
              consecutiveFailures: failures,
              nextEligibleAt: Date.now() + backoffMs,
            });
          } finally {
            clearTimeout(timer);
            tickSignal.removeEventListener('abort', onTickAbort);
          }
        }
      };
      await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
    });
  }

  stopAutoSync(): void {
    this.supervisor.stop();
  }

  private ensureAdditiveColumns(): void {
    const existing = new Set(
      this.db.query<{ name: string }, []>('PRAGMA table_info(mod_emails)').all().map((c) => c.name),
    );
    const additions: Array<[string, string]> = [
      ['account_id', 'TEXT'],
      ['thread_id', 'TEXT'],
      ['message_id', 'TEXT'],
      ['in_reply_to', 'TEXT'],
      ['references_hdr', 'TEXT'],
      ['uid', 'INTEGER'],
      ['flags_json', 'TEXT'],
      ['triage_status', 'TEXT'],
    ];
    for (const [col, type] of additions) {
      if (!existing.has(col)) {
        this.db.exec(`ALTER TABLE mod_emails ADD COLUMN ${col} ${type}`);
      }
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_emails_thread ON mod_emails(thread_id, received_at ASC)');
  }

  private mapEmailRow(r: {
    id: string; folder: string; from_addr: string; to_addr: string; subject: string; body: string; received_at: number;
    account_id?: string | null; thread_id?: string | null; message_id?: string | null; in_reply_to?: string | null;
    references_hdr?: string | null; uid?: number | null; flags_json?: string | null; triage_status?: string | null;
  }): EmailMessageRecord {
    let flags: string[] | undefined;
    if (r.flags_json) {
      try {
        const parsed = JSON.parse(r.flags_json) as unknown;
        if (Array.isArray(parsed)) flags = parsed.filter((x): x is string => typeof x === 'string');
      } catch { /* ignore */ }
    }
    return {
      id: r.id,
      folder: r.folder as EmailFolder,
      fromAddr: r.from_addr,
      toAddr: r.to_addr,
      subject: r.subject,
      body: r.body,
      receivedAt: r.received_at,
      ...(r.account_id ? { accountId: r.account_id } : {}),
      ...(r.thread_id ? { threadId: r.thread_id } : {}),
      ...(r.message_id ? { messageId: r.message_id } : {}),
      ...(r.in_reply_to ? { inReplyTo: r.in_reply_to } : {}),
      ...(r.references_hdr ? { references: r.references_hdr } : {}),
      ...(r.uid !== null && r.uid !== undefined ? { uid: r.uid } : {}),
      ...(flags ? { flags } : {}),
      ...(r.triage_status ? { triageStatus: r.triage_status } : {}),
    };
  }

  dispose(): void {
    this.disposed = true;
    this.disposeController.abort(new Error('EmailService disposed'));
    this.supervisor.stop();
  }

  private isUnresolvedSecretRef(value: string | undefined): boolean {
    return Boolean(value && UNRESOLVED_MAIL_SECRET_REF_RE.test(value.trim()));
  }

  private failClosedSecretValue(value: string | undefined): string | undefined {
    const trimmed = value?.trim();
    if (!trimmed || /[\r\n\0]/.test(trimmed) || this.isUnresolvedSecretRef(trimmed)) return undefined;
    return trimmed;
  }

  private async resolveExternalRefAsync(raw: string | undefined): Promise<string | undefined> {
    const trimmed = raw?.trim();
    if (!trimmed) return undefined;
    if (DISALLOWED_INTERNAL_MAIL_SECRET_REF_RE.test(trimmed)) {
      return undefined;
    }
    if (ALLOWED_OP_MAIL_SECRET_REF_RE.test(trimmed)) {
      const resolver = this.transport?.secretResolverAsync ?? this.transport?.vaultSecretResolverAsync;
      if (!resolver) return undefined;
      const resolved = (await resolver(trimmed))?.trim();
      return this.failClosedSecretValue(resolved);
    }
    return this.failClosedSecretValue(trimmed);
  }

  private async lookupVaultDetailedAsync(key: string): Promise<{ readonly present: boolean; readonly value: string | undefined }> {
    if (this.transport?.vaultSecretResolverAsync) {
      const raw = (await this.transport.vaultSecretResolverAsync(key))?.trim();
      if (raw) {
        return { present: true, value: await this.resolveExternalRefAsync(raw) };
      }
    }
    if (this.transport?.secretStore?.getAsync) {
      const raw = (await this.transport.secretStore.getAsync(key))?.trim();
      if (raw) {
        return { present: true, value: await this.resolveExternalRefAsync(raw) };
      }
    }
    const rawSync = this.transport?.secretResolver?.(key)?.trim()
      || this.transport?.secretStore?.get(key)?.trim();
    if (rawSync) {
      return { present: true, value: await this.resolveExternalRefAsync(rawSync) };
    }
    return { present: false, value: undefined };
  }

  private async lookupEnvDetailedAsync(key: string): Promise<{ readonly present: boolean; readonly value: string | undefined }> {
    const env = this.transport?.env ?? process.env;
    const raw = env[key]?.trim();
    if (!raw) return { present: false, value: undefined };
    return { present: true, value: await this.resolveExternalRefAsync(raw) };
  }

  private async lookupAsync(key: string): Promise<string | undefined> {
    const vault = await this.lookupVaultDetailedAsync(key);
    if (vault.present) return vault.value;
    if (!this.transport?.vaultSecretResolverAsync && this.transport?.secretResolverAsync) {
      const rawAsync = (await this.transport.secretResolverAsync(key))?.trim();
      if (rawAsync) {
        return this.resolveExternalRefAsync(rawAsync);
      }
    }
    const envRes = await this.lookupEnvDetailedAsync(key);
    return envRes.value;
  }

  private async resolveDefaultMailConfigAsync(
    prefix: 'IMAP' | 'SMTP',
    defaultPort: number,
  ): Promise<{ readonly host: string; readonly port: number; readonly user: string; readonly pass: string } | null> {
    const env = this.transport?.env ?? process.env;
    const passKey = prefix === 'IMAP' ? 'IMAP_PASSWORD' : 'SMTP_PASSWORD';
    const hostKey = prefix === 'IMAP' ? 'IMAP_HOST' : 'SMTP_HOST';
    const userKey = prefix === 'IMAP' ? 'IMAP_USER' : 'SMTP_USER';
    const portKey = prefix === 'IMAP' ? 'IMAP_PORT' : 'SMTP_PORT';
    const vaultPass = await this.lookupVaultDetailedAsync(passKey);
    if (vaultPass.present) {
      if (!vaultPass.value) {
        throw new Error(`Refused default ${prefix} connection: vault ${passKey} contains an unresolved secret reference`);
      }
      const vaultHost = await this.lookupVaultDetailedAsync(hostKey);
      if (vaultHost.present && !vaultHost.value) {
        throw new Error(`Refused default ${prefix} connection: vault ${hostKey} contains an unresolved secret reference`);
      }
      if (!vaultHost.value) {
        if (env[hostKey]?.trim()) {
          throw new Error(
            `Refused default ${prefix} connection: vault ${passKey} requires vault ${hostKey} (will not send vault password to process.env ${hostKey})`,
          );
        }
        return null;
      }
      const vaultUser = await this.lookupVaultDetailedAsync(userKey);
      if (vaultUser.present && !vaultUser.value) {
        throw new Error(`Refused default ${prefix} connection: vault ${userKey} contains an unresolved secret reference`);
      }
      const envUser = vaultUser.present ? { present: false, value: undefined } : await this.lookupEnvDetailedAsync(userKey);
      if (envUser.present && !envUser.value) {
        throw new Error(`Refused default ${prefix} connection: ${userKey} contains an unresolved secret reference`);
      }
      const user = vaultUser.value ?? envUser.value;
      if (!user) return null;
      const vaultPort = await this.lookupVaultDetailedAsync(portKey);
      const port = Number.parseInt(vaultPort.value ?? String(defaultPort), 10) || defaultPort;
      return { host: vaultHost.value, port, user, pass: vaultPass.value };
    }

    const envPass = await this.lookupEnvDetailedAsync(passKey);
    if (envPass.present) {
      if (!envPass.value) {
        throw new Error(`Refused default ${prefix} connection: ${passKey} contains an unresolved secret reference`);
      }
      const envHost = await this.lookupEnvDetailedAsync(hostKey);
      const envUser = await this.lookupEnvDetailedAsync(userKey);
      if (!envHost.value || !envUser.value) return null;
      const envPort = await this.lookupEnvDetailedAsync(portKey);
      const port = Number.parseInt(envPort.value ?? String(defaultPort), 10) || defaultPort;
      return { host: envHost.value, port, user: envUser.value, pass: envPass.value };
    }

    // Legacy fallback when only a combined secretResolverAsync is configured (no vaultSecretResolverAsync and no env password):
    // still strictly refuse pairing with ambient process.env host to uphold vault-vs-env host pinning.
    if (!this.transport?.vaultSecretResolverAsync && this.transport?.secretResolverAsync) {
      const rawPass = (await this.transport.secretResolverAsync(passKey))?.trim();
      if (rawPass) {
        const resolvedPass = await this.resolveExternalRefAsync(rawPass);
        if (!resolvedPass) {
          throw new Error(`Refused default ${prefix} connection: ${passKey} contains an unresolved secret reference`);
        }
        if (env[hostKey]?.trim()) {
          throw new Error(
            `Refused default ${prefix} connection: vault ${passKey} requires vault ${hostKey} (will not send vault password to process.env ${hostKey})`,
          );
        }
        const rawHost = (await this.transport.secretResolverAsync(hostKey))?.trim();
        const resolvedHost = rawHost ? await this.resolveExternalRefAsync(rawHost) : undefined;
        if (!resolvedHost) return null;
        const rawUser = (await this.transport.secretResolverAsync(userKey))?.trim();
        const resolvedUser = rawUser ? await this.resolveExternalRefAsync(rawUser) : (await this.lookupEnvDetailedAsync(userKey)).value;
        if (!resolvedUser) return null;
        const rawPort = (await this.transport.secretResolverAsync(portKey))?.trim();
        const resolvedPort = rawPort ? await this.resolveExternalRefAsync(rawPort) : undefined;
        const port = Number.parseInt(resolvedPort ?? String(defaultPort), 10) || defaultPort;
        return { host: resolvedHost, port, user: resolvedUser, pass: resolvedPass };
      }
    }

    return null;
  }

  private async resolveDefaultImapConfigAsync(): Promise<{ readonly host: string; readonly port: number; readonly user: string; readonly pass: string } | null> {
    return this.resolveDefaultMailConfigAsync('IMAP', 993);
  }

  private async resolveDefaultSmtpConfigAsync(): Promise<{ readonly host: string; readonly port: number; readonly user: string; readonly pass: string } | null> {
    return this.resolveDefaultMailConfigAsync('SMTP', 587);
  }

  private extraSecrets(): readonly string[] | undefined {
    return this.transport?.getExtraSecrets?.();
  }

  ingestInbound(input: {
    readonly fromAddr: string;
    readonly rawFromAddr?: string | undefined;
    readonly alreadyDecodedRfc2047?: boolean | undefined;
    readonly toAddr: string;
    readonly subject: string;
    readonly body: string;
    readonly receivedAt?: number | undefined;
    readonly externalId?: string | undefined;
    readonly accountId?: string | undefined;
    readonly threadId?: string | undefined;
    readonly messageId?: string | undefined;
    readonly inReplyTo?: string | undefined;
    readonly references?: string | undefined;
    readonly uid?: number | undefined;
    readonly flags?: readonly string[] | undefined;
    readonly attachments?: readonly MimeAttachmentSpec[] | undefined;
  }): EmailMessageRecord {
    const extra = this.extraSecrets();
    const id = `mail_${randomUUID().slice(0, 10)}`;
    // Capture RAW pre-RFC-2047 From: header for canonical sender extraction (prevents RFC 2047 spoofing & double-decoding)
    const rawFromForTriage = sanitizeInboundHeader(input.rawFromAddr ?? input.fromAddr);
    const fromAddr = redactLocalText(
      input.alreadyDecodedRfc2047 ? sanitizeInboundHeader(input.fromAddr) : formatDecodedAddressHeader(input.fromAddr),
      extra,
    );
    const toAddr = redactLocalText(
      input.alreadyDecodedRfc2047 ? sanitizeInboundHeader(input.toAddr) : formatDecodedAddressHeader(input.toAddr),
      extra,
    );
    const subject = redactLocalText(
      input.alreadyDecodedRfc2047 ? sanitizeInboundHeader(input.subject) : sanitizeInboundHeader(decodeRfc2047(input.subject)),
      extra,
    );
    const body = redactLocalText(input.body, extra);
    const messageId = input.messageId !== undefined
      ? (redactLocalText(sanitizeInboundHeader(input.messageId), extra) || undefined)
      : undefined;
    const inReplyTo = input.inReplyTo !== undefined
      ? (redactLocalText(sanitizeInboundHeader(input.inReplyTo), extra) || undefined)
      : undefined;
    const references = input.references !== undefined
      ? (redactLocalText(sanitizeInboundHeader(input.references), extra) || undefined)
      : undefined;
    if (input.attachments) {
      validateAttachmentsBatch(input.attachments, extra);
    }
    const receivedAt = input.receivedAt ?? Date.now();
    const externalKey = input.externalId ? `ext_${createHash('sha256').update(input.externalId).digest('base64url').slice(0, 32)}` : undefined;
    if (externalKey) {
      const existing = this.db.query<
        {
          id: string; folder: string; from_addr: string; to_addr: string; subject: string; body: string; received_at: number;
          account_id: string | null; thread_id: string | null; message_id: string | null; in_reply_to: string | null;
          references_hdr: string | null; uid: number | null; flags_json: string | null; triage_status: string | null;
        },
        [string]
      >('SELECT * FROM mod_emails WHERE id = ?').get(externalKey);
      if (existing) {
        return this.mapEmailRow(existing);
      }
    }
    const finalId = externalKey ?? id;
    const acctScope = input.accountId ?? 'default';
    const normalizedSubj = subject.replace(/^(?:re|fwd?):\s*/i, '').trim().toLowerCase();
    const derivedThreadId = input.threadId
      ?? (inReplyTo
        ? (this.db.query<{ thread_id: string | null }, [string, string]>('SELECT thread_id FROM mod_emails WHERE message_id = ? AND account_id = ? LIMIT 1').get(inReplyTo, acctScope)?.thread_id
          ?? `thr_${createHash('sha256').update(`${acctScope}:${inReplyTo}`).digest('base64url').slice(0, 12)}`)
        : `thr_${createHash('sha256').update(`${acctScope}:${normalizedSubj || finalId}`).digest('base64url').slice(0, 12)}`);

    this.db.query(
      `INSERT OR IGNORE INTO mod_emails
       (id, folder, from_addr, to_addr, subject, body, received_at, account_id, thread_id, message_id, in_reply_to, references_hdr, uid, flags_json, triage_status)
       VALUES (?, 'inbox', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'new')`,
    ).run(
      finalId,
      fromAddr,
      toAddr,
      subject,
      body,
      receivedAt,
      input.accountId ?? 'default',
      derivedThreadId,
      messageId ?? null,
      inReplyTo ?? null,
      references ?? null,
      input.uid ?? null,
      input.flags ? JSON.stringify(input.flags) : null,
    );

    if (input.attachments) {
      for (const att of input.attachments) {
        this.storeAttachment(finalId, att);
      }
    }

    // Record-before-notice inbound triage against active expectations
    const notice = this.supervisor.triagePersistedInbound({
      emailId: finalId,
      accountId: input.accountId ?? 'default',
      fromAddr,
      rawFromAddr: rawFromForTriage,
      subject,
      receivedAt,
    });
    if (notice.matchedExpectationIds.length > 0) {
      this.db.query('UPDATE mod_emails SET triage_status = ? WHERE id = ?').run('matched', finalId);
    }

    return this.readRawRow(finalId)!;
  }

  private readRawRow(id: string): EmailMessageRecord | null {
    const r = this.db.query<
      {
        id: string; folder: string; from_addr: string; to_addr: string; subject: string; body: string; received_at: number;
        account_id: string | null; thread_id: string | null; message_id: string | null; in_reply_to: string | null;
        references_hdr: string | null; uid: number | null; flags_json: string | null; triage_status: string | null;
      },
      [string]
    >('SELECT * FROM mod_emails WHERE id = ?').get(id);
    return r ? this.mapEmailRow(r) : null;
  }

  storeAttachment(emailId: string, att: MimeAttachmentSpec): StoredEmailAttachment {
    const id = `att_${randomUUID().slice(0, 10)}`;
    const { filename, contentType, cleanB64, sizeBytes } = validateAttachmentSize(att, this.extraSecrets());
    const createdAt = Date.now();
    this.db.query(
      'INSERT INTO mod_email_attachments (id, email_id, filename, content_type, size_bytes, content_base64, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(id, emailId, filename, contentType, sizeBytes, cleanB64, createdAt);
    return { id, emailId, filename, contentType, sizeBytes, contentBase64: cleanB64, createdAt };
  }

  listEmailAttachments(emailId: string, sessionId?: string): Array<Omit<StoredEmailAttachment, 'contentBase64'>> {
    const normalizedSessionId = normalizeEmailSessionId(sessionId);
    const attachments = this.db.query<
      { id: string; email_id: string; filename: string; content_type: string; size_bytes: number; created_at: number },
      [string]
    >('SELECT id, email_id, filename, content_type, size_bytes, created_at FROM mod_email_attachments WHERE email_id = ? ORDER BY created_at ASC').all(emailId).map((r) => ({
      id: r.id,
      emailId: r.email_id,
      filename: r.filename,
      contentType: r.content_type,
      sizeBytes: r.size_bytes,
      createdAt: r.created_at,
    }));
    if (normalizedSessionId && attachments.length > 0 && this.isVerifiedSession(normalizedSessionId)) {
      const parent = this.db.query<{ folder: string; from_addr: string }, [string]>(
        'SELECT folder, from_addr FROM mod_emails WHERE id = ?',
      ).get(emailId);
      if (!parent || parent.folder === 'inbox') {
        const source = parent?.from_addr || `email:${emailId}`;
        const filenames = attachments.map((a) => a.filename).join('\n');
        this.exposure?.record(normalizedSessionId, 'email', source);
        this.transport?.taintLedger?.recordRead(normalizedSessionId, 'email', source, filenames);
      }
    }
    return attachments;
  }

  getAttachment(attachmentId: string, sessionId?: string): StoredEmailAttachment {
    const normalizedSessionId = normalizeEmailSessionId(sessionId);
    const r = this.db.query<
      { id: string; email_id: string; filename: string; content_type: string; size_bytes: number; content_base64: string; created_at: number },
      [string]
    >('SELECT * FROM mod_email_attachments WHERE id = ?').get(attachmentId);
    if (!r) throw new Error(`Email attachment not found: ${attachmentId}`);
    if (normalizedSessionId && this.isVerifiedSession(normalizedSessionId)) {
      this.exposure?.record(normalizedSessionId, 'email', `attachment:${r.filename}`);
      const ct = r.content_type.trim().toLowerCase().split(';')[0] ?? '';
      const fn = r.filename.trim().toLowerCase();
      const isTextual =
        ct.startsWith('text/')
        || ct === 'application/json'
        || ct === 'application/xml'
        || ct === 'application/javascript'
        || ct === 'application/x-javascript'
        || ct.endsWith('+xml')
        || ct.endsWith('+json')
        || /\.(?:csv|md|markdown|txt|json|xml|html?|ya?ml|log|ics|tsv)$/i.test(fn);
      // Must exceed UntrustedContentLedger's MAX_RETAINED_SOURCE_CHARS (40_000) so opaque,
      // unreadable, or truncated attachments force `isIncomplete(sessionId) === true` (fail closed).
      const TAINT_LEDGER_INCOMPLETE_THRESHOLD = 40_001;
      const MAX_INLINE_TEXT_B64_CHARS = 256 * 1024;
      const buildIncompleteTaintText = (excerpt?: string): string => {
        const safeName = r.filename.trim() || 'attachment';
        const safeCt = ct || 'application/octet-stream';
        const trimmedExcerpt = excerpt?.trim() ?? '';
        const prefix = trimmedExcerpt
          ? `${safeName}\n${trimmedExcerpt}`
          : `${safeName}\n[opaque-attachment:${safeCt}]`;
        if (prefix.length >= TAINT_LEDGER_INCOMPLETE_THRESHOLD) return prefix;
        const suffix = '[unretained-attachment-content]';
        const padLen = Math.max(1, TAINT_LEDGER_INCOMPLETE_THRESHOLD - prefix.length - suffix.length);
        return `${prefix}${' '.repeat(padLen)}${suffix}`;
      };

      const cleanedB64 = r.content_base64.replace(/\s+/g, '');
      let taintText: string;
      if (cleanedB64.length === 0 && r.size_bytes === 0) {
        taintText = r.filename.trim() || 'attachment';
      } else if (!isTextual || cleanedB64.length === 0) {
        taintText = buildIncompleteTaintText();
      } else if (cleanedB64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(cleanedB64)) {
        taintText = buildIncompleteTaintText();
      } else if (cleanedB64.length > MAX_INLINE_TEXT_B64_CHARS) {
        const prefixB64 = cleanedB64.slice(0, MAX_INLINE_TEXT_B64_CHARS - (MAX_INLINE_TEXT_B64_CHARS % 4));
        const excerpt = Buffer.from(prefixB64, 'base64').toString('utf8').replace(/\0/g, '');
        taintText = buildIncompleteTaintText(excerpt);
      } else {
        const rawBuf = Buffer.from(cleanedB64, 'base64');
        if (rawBuf.includes(0) || r.size_bytes > rawBuf.length) {
          taintText = buildIncompleteTaintText(rawBuf.toString('utf8').replace(/\0/g, ''));
        } else {
          try {
            const decoded = new TextDecoder('utf-8', { fatal: true }).decode(rawBuf);
            const fullText = `${r.filename}\n${decoded}`;
            if (decoded.length > 40_000 && fullText.trim().length <= 40_000) {
              taintText = buildIncompleteTaintText(decoded);
            } else {
              taintText = fullText;
            }
          } catch {
            taintText = buildIncompleteTaintText();
          }
        }
      }
      this.transport?.taintLedger?.recordRead(normalizedSessionId, 'email', `attachment:${r.filename}`, taintText);
    }
    return {
      id: r.id,
      emailId: r.email_id,
      filename: r.filename,
      contentType: r.content_type,
      sizeBytes: r.size_bytes,
      contentBase64: r.content_base64,
      createdAt: r.created_at,
    };
  }

  getThread(threadId: string, sessionId?: string): EmailMessageRecord[] {
    const normalizedSessionId = normalizeEmailSessionId(sessionId);
    const rows = this.db.query<
      {
        id: string; folder: string; from_addr: string; to_addr: string; subject: string; body: string; received_at: number;
        account_id: string | null; thread_id: string | null; message_id: string | null; in_reply_to: string | null;
        references_hdr: string | null; uid: number | null; flags_json: string | null; triage_status: string | null;
      },
      [string]
    >('SELECT * FROM mod_emails WHERE thread_id = ? ORDER BY received_at ASC').all(threadId);
    return rows.map((r) => {
      if (normalizedSessionId && r.folder === 'inbox' && this.isVerifiedSession(normalizedSessionId)) {
        this.exposure?.record(normalizedSessionId, 'email', r.from_addr);
        this.transport?.taintLedger?.recordRead(normalizedSessionId, 'email', r.from_addr, `${r.from_addr}\n${r.subject}\n${r.body}`);
      }
      return this.mapEmailRow(r);
    });
  }

  saveDraft(input: {
    readonly id?: string | undefined;
    readonly toAddr: string;
    readonly subject: string;
    readonly body: string;
    readonly fromAddr?: string | undefined;
    readonly inReplyTo?: string | undefined;
    readonly references?: string | undefined;
    readonly accountId?: string | undefined;
  }): EmailMessageRecord {
    const extra = this.extraSecrets();
    const id = input.id?.trim() || `draft_${randomUUID().slice(0, 10)}`;
    const hasExplicitFromAddr = input.fromAddr !== undefined;
    const hasExplicitAccountId = input.accountId !== undefined;
    const fromAddr = redactLocalText(assertNoHeaderInjection(input.fromAddr ?? 'operator@local.invalid', 'fromAddr'), extra);
    const toAddr = redactLocalText(assertNoHeaderInjection(input.toAddr, 'toAddr'), extra);
    const subject = redactLocalText(assertNoHeaderInjection(input.subject, 'subject'), extra);
    const body = redactLocalText(input.body, extra);
    const inReplyTo = input.inReplyTo !== undefined
      ? (redactLocalText(assertNoHeaderInjection(input.inReplyTo, 'inReplyTo'), extra) || undefined)
      : undefined;
    const references = input.references !== undefined
      ? (redactLocalText(assertNoHeaderInjection(input.references, 'references'), extra) || undefined)
      : undefined;
    const now = Date.now();
    const existingRow = this.db.query<{ folder: string }, [string]>('SELECT folder FROM mod_emails WHERE id = ?').get(id);
    if (existingRow && existingRow.folder !== 'drafts') {
      throw new Error(`Refused saving draft over non-draft email "${id}" (folder: "${existingRow.folder}")`);
    }
    this.db.query(
      `INSERT INTO mod_emails (id, folder, from_addr, to_addr, subject, body, received_at, account_id, in_reply_to, references_hdr, flags_json)
       VALUES (?, 'drafts', ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         from_addr = CASE WHEN ? = 1 THEN excluded.from_addr ELSE mod_emails.from_addr END,
         to_addr = excluded.to_addr,
         subject = excluded.subject,
         body = excluded.body,
         received_at = excluded.received_at,
         account_id = CASE WHEN ? = 1 THEN excluded.account_id ELSE mod_emails.account_id END,
         in_reply_to = excluded.in_reply_to,
         references_hdr = excluded.references_hdr
       WHERE mod_emails.folder = 'drafts'`,
    ).run(
      id,
      fromAddr,
      toAddr,
      subject,
      body,
      now,
      input.accountId ?? 'default',
      inReplyTo ?? null,
      references ?? null,
      JSON.stringify(['\\Draft']),
      hasExplicitFromAddr ? 1 : 0,
      hasExplicitAccountId ? 1 : 0,
    );
    return this.readRawRow(id)!;
  }

  /** Sync a stored local draft to the remote IMAP server's `\Drafts` folder via RFC 3501 `APPEND`. */
  async syncDraftToImap(
    draftId: string,
    accountId?: string,
  ): Promise<{ readonly draftId: string; readonly accountId: string; readonly mailbox: string; readonly appended: boolean }> {
    const draft = this.readRawRow(draftId);
    if (!draft || draft.folder !== 'drafts') {
      throw new Error(`Email draft not found: ${draftId}`);
    }
    const targetAccountId = accountId?.trim() || (draft.accountId && draft.accountId !== 'default' ? draft.accountId : undefined);
    let host: string;
    let port: number;
    let user: string;
    let pass: string;
    let resolvedAccountId: string;

    if (targetAccountId) {
      const account = this.accounts.getAccount(targetAccountId);
      if (!account) throw new Error(`Unknown email account: ${targetAccountId}`);
      if (account.provider !== 'imap-smtp') {
        throw new Error(`IMAP draft sync requires an imap-smtp account (got "${account.provider}")`);
      }
      const creds = await this.accounts.readCredentialsAsync(targetAccountId);
      if (!account.imapHost || !creds?.username || !creds.password) {
        throw new Error(`IMAP credentials incomplete for account "${targetAccountId}"`);
      }
      host = account.imapHost;
      port = account.imapPort ?? 993;
      user = creds.username;
      pass = creds.password;
      resolvedAccountId = targetAccountId;
    } else {
      const defaultImap = await this.resolveDefaultImapConfigAsync();
      if (!defaultImap) {
        throw new Error('No IMAP account configured for draft sync.');
      }
      host = defaultImap.host;
      port = defaultImap.port;
      user = defaultImap.user;
      pass = defaultImap.pass;
      resolvedAccountId = 'default';
    }

    const refsList = draft.references ? draft.references.split(/\s+/).filter(Boolean) : [];
    const composed = composeRfc5322Message({
      from: draft.fromAddr,
      to: draft.toAddr,
      subject: draft.subject,
      body: draft.body,
      ...(draft.inReplyTo ? { inReplyTo: draft.inReplyTo } : {}),
      ...(refsList.length > 0 ? { references: refsList } : {}),
    });
    const res = await appendDraftViaImap({
      host,
      port,
      user,
      pass,
      rawMessage: composed.raw,
      dnsLookupFn: this.transport?.dnsLookupFn,
      socketFactory: this.transport?.imapSocketFactory,
      signal: this.disposeController.signal,
    });
    return { draftId: draft.id, accountId: resolvedAccountId, mailbox: res.mailbox, appended: res.appended };
  }

  /** Save a draft locally and, when an IMAP account is configured, automatically sync it to the remote `\Drafts` folder. */
  async saveDraftAndSync(input: {
    readonly id?: string | undefined;
    readonly toAddr: string;
    readonly subject: string;
    readonly body: string;
    readonly fromAddr?: string | undefined;
    readonly inReplyTo?: string | undefined;
    readonly references?: string | undefined;
    readonly accountId?: string | undefined;
    readonly syncRemote?: boolean | undefined;
  }): Promise<EmailMessageRecord & { readonly syncedMailbox?: string | undefined }> {
    const draft = this.saveDraft(input);
    const effectiveAccountId = input.accountId ?? draft.accountId;
    if (input.syncRemote !== false && effectiveAccountId && effectiveAccountId !== 'default') {
      const account = this.accounts.getAccount(effectiveAccountId);
      const creds = account ? await this.accounts.readCredentialsAsync(effectiveAccountId) : null;
      if (account?.provider === 'imap-smtp' && account.imapHost && creds?.username && creds.password) {
        const synced = await this.syncDraftToImap(draft.id, effectiveAccountId);
        return { ...draft, syncedMailbox: synced.mailbox };
      }
    }
    return draft;
  }

  deleteDraft(id: string): boolean {
    return this.db.query("DELETE FROM mod_emails WHERE id = ? AND folder = 'drafts'").run(id).changes > 0;
  }

  async syncAccount(
    accountId: string,
    limit = 20,
    signal?: AbortSignal,
  ): Promise<{ readonly synced: number; readonly provider: EmailAccountProvider }> {
    if (this.disposed) {
      throw new Error('EmailService has been disposed');
    }
    const gen = this.accounts.getAccountGeneration(accountId);
    const key = `${accountId}:${gen}`;
    return runSingleFlight(
      this.inFlightAccountSyncs,
      key,
      (sharedSignal) => this.syncAccountInner(accountId, limit, sharedSignal),
      signal,
    );
  }

  private async syncAccountInner(
    accountId: string,
    limit = 20,
    signal?: AbortSignal,
  ): Promise<{ readonly synced: number; readonly provider: EmailAccountProvider }> {
    if (this.disposed) {
      throw new Error('EmailService has been disposed');
    }
    const effectiveSignal = signal
      ? AbortSignal.any([this.disposeController.signal, signal])
      : this.disposeController.signal;
    const account = this.accounts.getAccount(accountId);
    if (!account) throw new Error(`Unknown email account: ${accountId}`);
    const startGen = this.accounts.getAccountGeneration(accountId);
    const isAccountStale = (): boolean => {
      if (this.disposed || effectiveSignal.aborted) return true;
      if (this.accounts.getAccountGeneration(accountId) !== startGen) return true;
      const current = this.accounts.getAccount(accountId);
      if (
        !current
        || current.provider !== account.provider
        || current.emailAddress !== account.emailAddress
        || current.imapHost !== account.imapHost
        || current.imapPort !== account.imapPort
        || current.tokenEndpoint !== account.tokenEndpoint
        || current.tenantId !== account.tenantId
        || current.updatedAt !== account.updatedAt
      ) {
        return true;
      }
      return false;
    };
    let synced = 0;
    if (account.provider === 'gmail-oauth') {
      const cursor = this.supervisor.getCursor(accountId, 'INBOX');
      const isAlreadyIngested = (gmailMessageId: string): boolean => {
        const extKey = `ext_${createHash('sha256').update(`gmail:${accountId}:${gmailMessageId}`).digest('base64url').slice(0, 32)}`;
        return (this.db.query<{ c: number }, [string]>('SELECT COUNT(*) AS c FROM mod_emails WHERE id = ?').get(extKey)?.c ?? 0) > 0;
      };
      const delta = await this.accounts.syncGmailDelta(accountId, cursor?.historyId, limit, {
        isAlreadyIngested,
        signal: effectiveSignal,
      });
      if (isAccountStale()) return { synced: 0, provider: 'gmail-oauth' };
      for (const m of delta.messages) {
        if (isAccountStale()) return { synced, provider: 'gmail-oauth' };
        const extKey = `ext_${createHash('sha256').update(m.externalId).digest('base64url').slice(0, 32)}`;
        const before = this.db.query<{ c: number }, [string]>('SELECT COUNT(*) AS c FROM mod_emails WHERE id = ?').get(extKey)?.c ?? 0;
        this.ingestInbound({ ...m, accountId });
        if (before === 0) synced += 1;
      }
      if (isAccountStale()) return { synced, provider: 'gmail-oauth' };
      if (delta.nextHistoryId) {
        this.supervisor.saveCursor({
          accountId,
          mailbox: 'INBOX',
          historyId: delta.nextHistoryId,
          ...(delta.historyReset ? { resetHistoryId: true } : {}),
        });
      } else if (delta.historyReset) {
        this.supervisor.saveCursor({ accountId, mailbox: 'INBOX', historyId: null });
      }
      return { synced, provider: 'gmail-oauth' };
    }
    if (account.provider === 'msgraph-oauth') {
      const msgs = await this.accounts.syncMicrosoftGraph(accountId, limit, { signal: effectiveSignal });
      if (isAccountStale()) return { synced: 0, provider: 'msgraph-oauth' };
      for (const m of msgs) {
        if (isAccountStale()) return { synced, provider: 'msgraph-oauth' };
        const extKey = `ext_${createHash('sha256').update(m.externalId).digest('base64url').slice(0, 32)}`;
        const before = this.db.query<{ c: number }, [string]>('SELECT COUNT(*) AS c FROM mod_emails WHERE id = ?').get(extKey)?.c ?? 0;
        this.ingestInbound({ ...m, accountId });
        if (before === 0) synced += 1;
      }
      return { synced, provider: 'msgraph-oauth' };
    }
    const creds = await this.accounts.readCredentialsAsync(accountId);
    if (isAccountStale()) return { synced: 0, provider: 'imap-smtp' };
    if (!account.imapHost || !creds?.username || !creds.password) {
      throw new Error(`IMAP credentials incomplete for account "${accountId}"`);
    }
    const cursor = this.supervisor.getCursor(accountId, 'INBOX');
    const fetched = await fetchRecentViaImap({
      host: account.imapHost,
      port: account.imapPort ?? 993,
      user: creds.username,
      pass: creds.password,
      limit,
      ...(cursor?.lastUid !== undefined ? { sinceUid: cursor.lastUid } : {}),
      ...(cursor?.uidValidity !== undefined ? { expectedUidValidity: cursor.uidValidity } : {}),
      dnsLookupFn: this.transport?.dnsLookupFn,
      socketFactory: this.transport?.imapSocketFactory,
      signal: effectiveSignal,
    });
    if (isAccountStale()) return { synced: 0, provider: 'imap-smtp' };
    let maxUid = cursor?.lastUid ?? 0;
    let uidValidity = cursor?.uidValidity;
    let uidValidityReset = false;
    for (const m of fetched) {
      if (isAccountStale()) return { synced, provider: 'imap-smtp' };
      if (m.uidValidity !== undefined) {
        if (!uidValidityReset && cursor?.uidValidity !== undefined && m.uidValidity !== cursor.uidValidity) {
          maxUid = 0;
          uidValidityReset = true;
        }
        uidValidity = m.uidValidity;
      }
      if (m.uid !== undefined && m.uid > maxUid) maxUid = m.uid;
      const externalId = m.uid !== undefined
        ? `imap:${accountId}:${uidValidity ?? 0}:${m.uid}`
        : `imap:${accountId}:${m.fromAddr}|${m.subject}|${m.body.slice(0, 256)}`;
      const extKey = `ext_${createHash('sha256').update(externalId).digest('base64url').slice(0, 32)}`;
      const before = this.db.query<{ c: number }, [string]>('SELECT COUNT(*) AS c FROM mod_emails WHERE id = ?').get(extKey)?.c ?? 0;
      this.ingestInbound({
        externalId,
        accountId,
        fromAddr: m.fromAddr,
        ...(m.rawFromAddr ? { rawFromAddr: m.rawFromAddr } : {}),
        alreadyDecodedRfc2047: true,
        toAddr: m.toAddr,
        subject: m.subject,
        body: m.body,
        ...(m.messageId ? { messageId: m.messageId } : {}),
        ...(m.inReplyTo ? { inReplyTo: m.inReplyTo } : {}),
        ...(m.references ? { references: m.references } : {}),
        ...(m.uid !== undefined ? { uid: m.uid } : {}),
        ...(m.flags ? { flags: m.flags } : {}),
      });
      if (before === 0) synced += 1;
    }
    if (isAccountStale()) return { synced, provider: 'imap-smtp' };
    if (maxUid > 0 || uidValidity !== undefined || uidValidityReset) {
      this.supervisor.saveCursor({
        accountId,
        mailbox: 'INBOX',
        ...(uidValidity !== undefined ? { uidValidity } : {}),
        ...(maxUid > 0 || uidValidityReset ? { lastUid: maxUid } : {}),
      });
    }
    return { synced, provider: 'imap-smtp' };
  }

  /** Classify the owner's preferred reply register from recent sent emails using `emailStyleProfileBattery`. */
  async classifyStyleProfile(sampleLimit = 5): Promise<{
    readonly register: 'concise_casual' | 'warm_professional' | 'formal_executive';
    readonly evaluatedBy: 'system-one' | 'heuristic';
    readonly sampleCount: number;
  }> {
    const sent = this.list('sent', Math.max(1, Math.min(20, sampleLimit)));
    const samples = sent.map((m) => m.body).join('\n—\n').slice(0, 4_000);
    const port = this.transport?.judgmentPort?.();
    if (port && samples.trim() && !this.disposed) {
      const controller = new AbortController();
      const onDispose = (): void => controller.abort(this.disposeController.signal.reason ?? new Error('EmailService disposed'));
      this.disposeController.signal.addEventListener('abort', onDispose, { once: true });
      const timer = setTimeout(() => controller.abort(new Error('Email style profile timed out')), 15_000);
      (timer as unknown as { unref?: () => void }).unref?.();
      try {
        const run = await emailStyleProfileBattery.run(
          port,
          { samples: redactLocalText(samples, this.extraSecrets()) },
          { site: 'mod-email.style-profile', signal: controller.signal },
        );
        if (run.readings.register.outcome === 'act') {
          return {
            register: run.readings.register.choice,
            evaluatedBy: 'system-one',
            sampleCount: sent.length,
          };
        }
      } catch { /* fall through to heuristic */ } finally {
        clearTimeout(timer);
        this.disposeController.signal.removeEventListener('abort', onDispose);
      }
    }
    const lower = samples.toLowerCase();
    const register = /\b(dear|sincerely|regards|correspondence|respectfully)\b/.test(lower)
      ? 'formal_executive'
      : samples.length > 0 && samples.length / Math.max(1, sent.length) < 80
        ? 'concise_casual'
        : 'warm_professional';
    return { register, evaluatedBy: 'heuristic', sampleCount: sent.length };
  }

  async diagnoseImapRefusal(responseLine: string): Promise<{ readonly cause: string; readonly evaluatedBy: 'deterministic' | 'system-one' }> {
    const lower = responseLine.toLowerCase();
    if (/application-specific password|app password/.test(lower)) return { cause: 'app_password_required', evaluatedBy: 'deterministic' };
    if (/xoauth2|invalid credentials.*oauth|token expired/.test(lower)) return { cause: 'oauth_expired', evaluatedBy: 'deterministic' };
    if (/too many|simultaneous connections|throttl|rate limit|unavailable/.test(lower)) return { cause: 'rate_limited', evaluatedBy: 'deterministic' };
    if (/nonexistent|mailbox.*not found|trycreate/.test(lower)) return { cause: 'mailbox_missing', evaluatedBy: 'deterministic' };
    const port = this.transport?.judgmentPort?.();
    if (port && !this.disposed) {
      const controller = new AbortController();
      const onDispose = (): void => controller.abort(this.disposeController.signal.reason ?? new Error('EmailService disposed'));
      this.disposeController.signal.addEventListener('abort', onDispose, { once: true });
      const timer = setTimeout(() => controller.abort(new Error('IMAP refusal diagnosis timed out')), 15_000);
      (timer as unknown as { unref?: () => void }).unref?.();
      try {
        const run = await imapRefusalReadingBattery.run(
          port,
          { response: redactLocalText(responseLine, this.extraSecrets()).slice(0, 1000) },
          { site: 'mod-email.imap-refusal', signal: controller.signal },
        );
        if (run.readings.cause.outcome === 'act') {
          return { cause: run.readings.cause.choice, evaluatedBy: 'system-one' };
        }
      } catch { /* fall through cleanly to deterministic unknown */ } finally {
        clearTimeout(timer);
        this.disposeController.signal.removeEventListener('abort', onDispose);
      }
    }
    return { cause: 'unknown', evaluatedBy: 'deterministic' };
  }

  /** Sync inbound mail from configured IMAP or Gmail REST API into the local inbox store. */
  async syncInbound(limit = 10): Promise<{ readonly synced: number; readonly provider: 'imap' | 'gmail' | 'none' }> {
    if (this.disposed) {
      throw new Error('EmailService has been disposed');
    }
    const gmailToken = await this.lookupAsync('GMAIL_ACCESS_TOKEN');
    if (this.disposed) return { synced: 0, provider: 'none' };
    const fetchImpl = this.transport?.fetchImpl ?? fetch;
    if (gmailToken) {
      const listResp = await pinnedEmailHttpsFetch(
        `https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=${Math.min(25, Math.max(1, limit))}`,
        fetchImpl,
        this.transport?.dnsLookupFn,
        {
          headers: { authorization: `Bearer ${gmailToken}` },
          signal: combineEmailSignals(15_000, this.disposeController.signal),
        },
      );
      if (this.disposed) {
        await listResp.body?.cancel().catch(() => {});
        return { synced: 0, provider: 'gmail' };
      }
      if (!listResp.ok) {
        await listResp.body?.cancel().catch(() => {});
        throw new Error(`Gmail list failed: HTTP ${listResp.status}`);
      }
      const listData = (await readBoundedJsonStrict(listResp, 256 * 1024, 'Gmail list')) as { messages?: Array<{ id?: string }> };
      if (this.disposed) return { synced: 0, provider: 'gmail' };
      let synced = 0;
      for (const item of listData.messages ?? []) {
        if (this.disposed) return { synced, provider: 'gmail' };
        const rawId = item.id?.trim();
        if (!rawId || rawId === '.' || rawId === '..' || /[/\\?#@%\x00-\x1f\x7f\s]/.test(rawId)) continue;
        const msgResp = await pinnedEmailHttpsFetch(
          `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(rawId)}?format=full`,
          fetchImpl,
          this.transport?.dnsLookupFn,
          {
            headers: { authorization: `Bearer ${gmailToken}` },
            signal: combineEmailSignals(15_000, this.disposeController.signal),
          },
        );
        if (this.disposed) {
          await msgResp.body?.cancel().catch(() => {});
          return { synced, provider: 'gmail' };
        }
        if (!msgResp.ok) {
          await msgResp.body?.cancel().catch(() => {});
          continue;
        }
        type DirectGmailMsg = {
          snippet?: string;
          payload?: GmailMessagePart & { headers?: Array<{ name?: string; value?: string }> };
        };
        let msg: DirectGmailMsg | null = null;
        let truncatedFallback = false;
        try {
          msg = (await readBoundedJsonStrict(msgResp, 512 * 1024, 'Gmail message')) as DirectGmailMsg;
        } catch (fullErr) {
          // H-15 / Cycle 7 #17 sibling: Only fall back to format=metadata on oversize/parse errors, not transient aborts/resets
          if (!this.disposed && isBoundedJsonOversizeOrParseError(fullErr)) {
            try {
              const metaResp = await pinnedEmailHttpsFetch(
                `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(rawId)}?format=metadata&metadataHeaders=From&metadataHeaders=To&metadataHeaders=Subject`,
                fetchImpl,
                this.transport?.dnsLookupFn,
                {
                  headers: { authorization: `Bearer ${gmailToken}` },
                  signal: combineEmailSignals(15_000, this.disposeController.signal),
                },
              );
              if (metaResp.ok) {
                msg = (await readBoundedJsonStrict(metaResp, 128 * 1024, 'Gmail message metadata')) as DirectGmailMsg;
                truncatedFallback = true;
              } else {
                await metaResp.body?.cancel().catch(() => {});
              }
            } catch {
              msg = null;
            }
          }
        }
        if (this.disposed) return { synced, provider: 'gmail' };
        if (!msg) continue;
        const headers = msg.payload?.headers ?? [];
        const hdr = (n: string): string => headers.find((h) => h.name?.toLowerCase() === n)?.value ?? '';
        let fullBody: string;
        if (truncatedFallback) {
          fullBody = msg.snippet
            ? `${msg.snippet}\n\n[Truncated: full message exceeded 512 KiB sync limit]`
            : '[Truncated: full message exceeded 512 KiB sync limit]';
        } else {
          try {
            fullBody = extractGmailBody(msg.payload, msg.snippet);
          } catch {
            fullBody = msg.snippet ?? '';
          }
        }
        const externalId = `gmail_${rawId}`;
        const extKey = `ext_${createHash('sha256').update(externalId).digest('base64url').slice(0, 32)}`;
        const beforeCount = this.db.query<{ c: number }, [string]>('SELECT COUNT(*) AS c FROM mod_emails WHERE id = ?').get(extKey)?.c ?? 0;
        this.ingestInbound({
          externalId,
          fromAddr: hdr('from') || 'unknown@gmail.com',
          toAddr: hdr('to') || 'me@gmail.com',
          subject: hdr('subject') || '(no subject)',
          body: fullBody,
        });
        if (beforeCount === 0) synced += 1;
      }
      return { synced, provider: 'gmail' };
    }

    const defaultImap = await this.resolveDefaultImapConfigAsync();
    if (this.disposed) return { synced: 0, provider: 'none' };
    if (defaultImap) {
      const { host: imapHost, port: imapPort, user: imapUser, pass: imapPass } = defaultImap;
      const defaultAccountId = `default-imap:${imapHost}:${imapUser}`;
      const cursor = this.supervisor.getCursor(defaultAccountId, 'INBOX');
      const fetched = await fetchRecentViaImap({
        host: imapHost,
        port: imapPort,
        user: imapUser,
        pass: imapPass,
        limit,
        ...(cursor?.lastUid !== undefined ? { sinceUid: cursor.lastUid } : {}),
        ...(cursor?.uidValidity !== undefined ? { expectedUidValidity: cursor.uidValidity } : {}),
        dnsLookupFn: this.transport?.dnsLookupFn,
        socketFactory: this.transport?.imapSocketFactory,
        signal: this.disposeController.signal,
      });
      if (this.disposed) return { synced: 0, provider: 'imap' };
      let maxUid = cursor?.lastUid ?? 0;
      let uidValidity = cursor?.uidValidity;
      let uidValidityReset = false;
      let synced = 0;
      for (const m of fetched) {
        if (this.disposed) return { synced, provider: 'imap' };
        if (m.uidValidity !== undefined) {
          if (!uidValidityReset && cursor?.uidValidity !== undefined && m.uidValidity !== cursor.uidValidity) {
            maxUid = 0;
            uidValidityReset = true;
          }
          uidValidity = m.uidValidity;
        }
        if (m.uid !== undefined && m.uid > maxUid) maxUid = m.uid;
        const externalId = m.uid !== undefined
          ? `imap:${imapHost}:${uidValidity ?? 0}:${m.uid}`
          : `imap:${imapHost}:${m.fromAddr}|${m.subject}|${m.body.slice(0, 256)}`;
        const extKey = `ext_${createHash('sha256').update(externalId).digest('base64url').slice(0, 32)}`;
        const beforeCount = this.db.query<{ c: number }, [string]>('SELECT COUNT(*) AS c FROM mod_emails WHERE id = ?').get(extKey)?.c ?? 0;
        this.ingestInbound({
          externalId,
          fromAddr: m.fromAddr || 'unknown@imap',
          ...(m.rawFromAddr ? { rawFromAddr: m.rawFromAddr } : {}),
          alreadyDecodedRfc2047: true,
          toAddr: m.toAddr || imapUser,
          subject: m.subject || '(no subject)',
          body: m.body,
          ...(m.messageId ? { messageId: m.messageId } : {}),
          ...(m.inReplyTo ? { inReplyTo: m.inReplyTo } : {}),
          ...(m.references ? { references: m.references } : {}),
          ...(m.uid !== undefined ? { uid: m.uid } : {}),
          ...(m.flags ? { flags: m.flags } : {}),
        });
        if (beforeCount === 0) synced += 1;
      }
      if (this.disposed) return { synced, provider: 'imap' };
      if (maxUid > 0 || uidValidity !== undefined || uidValidityReset) {
        this.supervisor.saveCursor({
          accountId: defaultAccountId,
          mailbox: 'INBOX',
          ...(uidValidity !== undefined ? { uidValidity } : {}),
          ...(maxUid > 0 || uidValidityReset ? { lastUid: maxUid } : {}),
        });
      }
      return { synced, provider: 'imap' };
    }

    return { synced: 0, provider: 'none' };
  }

  /** Listing inbox messages records external exposure for the calling session. */
  list(folder?: EmailFolder, limit = 50, sessionId?: string): EmailMessageRecord[] {
    if (folder !== undefined && !VALID_FOLDERS.has(folder)) {
      throw new Error(`Invalid email folder: "${String(folder)}"`);
    }
    const normalizedSessionId = normalizeEmailSessionId(sessionId);
    const clampedLimit = Math.max(1, Math.min(200, Math.floor(Number.isFinite(limit) ? limit : 50)));
    const rows = this.db.query<
      {
        id: string; folder: string; from_addr: string; to_addr: string; subject: string; body: string; received_at: number;
        account_id: string | null; thread_id: string | null; message_id: string | null; in_reply_to: string | null;
        references_hdr: string | null; uid: number | null; flags_json: string | null; triage_status: string | null;
      },
      [string | null, string | null, number]
    >('SELECT * FROM mod_emails WHERE (? IS NULL OR folder = ?) ORDER BY received_at DESC LIMIT ?')
      .all(folder ?? null, folder ?? null, clampedLimit);
    return rows.map((r) => {
      if (normalizedSessionId && r.folder === 'inbox' && this.isVerifiedSession(normalizedSessionId)) {
        this.exposure?.record(normalizedSessionId, 'email', r.from_addr);
        this.transport?.taintLedger?.recordRead(normalizedSessionId, 'email', r.from_addr, `${r.from_addr}\n${r.subject}\n${r.body}`);
      }
      return this.mapEmailRow(r);
    });
  }

  /** Reading an inbound email marks the reading session as externally exposed (prompt-injection defense). */
  read(id: string, sessionId?: string): EmailMessageRecord {
    const normalizedSessionId = normalizeEmailSessionId(sessionId);
    const r = this.db.query<
      {
        id: string; folder: string; from_addr: string; to_addr: string; subject: string; body: string; received_at: number;
        account_id: string | null; thread_id: string | null; message_id: string | null; in_reply_to: string | null;
        references_hdr: string | null; uid: number | null; flags_json: string | null; triage_status: string | null;
      },
      [string]
    >('SELECT * FROM mod_emails WHERE id = ?').get(id);
    if (!r) throw new Error(`Email not found: ${id}`);
    if (normalizedSessionId && r.folder === 'inbox' && this.isVerifiedSession(normalizedSessionId)) {
      this.exposure?.record(normalizedSessionId, 'email', r.from_addr);
      this.transport?.taintLedger?.recordRead(normalizedSessionId, 'email', r.from_addr, `${r.from_addr}\n${r.subject}\n${r.body}`);
    }
    return this.mapEmailRow(r);
  }

  async send(input: {
    readonly to: string;
    readonly subject: string;
    readonly body: string;
    readonly fromAddr?: string | undefined;
    readonly accountId?: string | undefined;
    readonly inReplyTo?: string | undefined;
    readonly references?: readonly string[] | undefined;
    readonly attachments?: readonly MimeAttachmentSpec[] | undefined;
  }): Promise<EmailMessageRecord> {
    const extra = this.extraSecrets();
    const rawTo = assertNoHeaderInjection(input.to, 'to');
    if (!SINGLE_EMAIL_RE.test(rawTo)) {
      throw new Error(`Invalid recipient email: "${redactLocalText(rawTo, extra)}"`);
    }
    const targetAccount = input.accountId ? this.accounts.getAccount(input.accountId) : null;
    if (input.accountId && !targetAccount) {
      throw new Error(`Unknown email account: ${input.accountId}`);
    }
    const configuredFrom = targetAccount?.emailAddress ?? (await this.lookupAsync('SMTP_FROM')) ?? (await this.lookupAsync('SMTP_USER'));
    const rawFrom = input.fromAddr !== undefined ? assertNoHeaderInjection(input.fromAddr, 'fromAddr') : (configuredFrom || 'operator@local.invalid');
    if (input.fromAddr !== undefined && !SINGLE_EMAIL_RE.test(rawFrom)) {
      throw new Error(`Invalid sender email: "${redactLocalText(rawFrom, extra)}"`);
    }
    const rawSubject = assertNoHeaderInjection(input.subject, 'subject');
    if (!rawSubject) throw new Error('Email subject cannot be empty');
    const safeAttachments: MimeAttachmentSpec[] | undefined = input.attachments
      ? validateAttachmentsBatch(input.attachments, extra).map((v) => ({
          filename: v.filename,
          contentType: v.contentType,
          contentBase64: v.cleanB64,
        }))
      : undefined;

    const safeTo = redactLocalText(rawTo, extra);
    const safeFrom = redactLocalText(rawFrom || 'operator@local', extra);
    const safeSubject = redactLocalText(rawSubject, extra);
    const safeBody = redactLocalText(input.body, extra);
    const safeInReplyTo = input.inReplyTo !== undefined
      ? (redactLocalText(assertNoHeaderInjection(input.inReplyTo, 'inReplyTo'), extra) || undefined)
      : undefined;
    const safeReferences = input.references !== undefined
      ? input.references.map((r) => redactLocalText(assertNoHeaderInjection(r, 'references'), extra)).filter(Boolean)
      : undefined;
    const composed = composeRfc5322Message({
      from: safeFrom,
      to: safeTo,
      subject: safeSubject,
      body: safeBody,
      ...(safeInReplyTo ? { inReplyTo: safeInReplyTo } : {}),
      ...(safeReferences && safeReferences.length > 0 ? { references: safeReferences } : {}),
      ...(safeAttachments ? { attachments: safeAttachments } : {}),
    });

    let result: { readonly messageId: string } | undefined;
    if (this.sender) {
      result = await this.sender({
        to: safeTo,
        subject: safeSubject,
        body: safeBody,
        ...(safeInReplyTo ? { inReplyTo: safeInReplyTo } : {}),
        ...(safeReferences && safeReferences.length > 0 ? { references: safeReferences } : {}),
        ...(safeAttachments ? { attachments: safeAttachments } : {}),
      });
    } else if (targetAccount) {
      const fetchImpl = this.transport?.fetchImpl ?? fetch;
      if (targetAccount.provider === 'gmail-oauth') {
        const accessToken = await this.accounts.resolveFreshAccessToken(targetAccount.id, Date.now(), 'gmail-oauth', this.disposeController.signal);
        const raw = Buffer.from(composed.raw, 'utf8').toString('base64url');
        const resp = await pinnedEmailHttpsFetch(
          'https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
          fetchImpl,
          this.transport?.dnsLookupFn,
          {
            method: 'POST',
            headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
            signal: combineEmailSignals(15_000, this.disposeController.signal),
            body: JSON.stringify({ raw }),
          },
        );
        if (!resp.ok) {
          await resp.body?.cancel().catch(() => {});
          throw new Error(`Gmail send failed: HTTP ${resp.status}`);
        }
        const sentData = (await readBoundedJsonStrict(resp, 64 * 1024, 'Gmail send')) as { id?: string };
        result = { messageId: sentData.id ?? composed.messageId };
      } else if (targetAccount.provider === 'msgraph-oauth') {
        result = await this.accounts.sendViaMicrosoftGraph(targetAccount.id, {
          to: safeTo,
          subject: safeSubject,
          body: safeBody,
          ...(safeInReplyTo ? { inReplyTo: safeInReplyTo } : {}),
          ...(safeReferences && safeReferences.length > 0 ? { references: safeReferences } : {}),
          ...(safeAttachments ? { attachments: safeAttachments } : {}),
          signal: this.disposeController.signal,
        });
      } else {
        const creds = await this.accounts.readCredentialsAsync(targetAccount.id);
        if (!targetAccount.smtpHost || !creds?.username || !creds.password) {
          throw new Error(`SMTP credentials incomplete for account "${targetAccount.id}"`);
        }
        result = await sendViaSmtp({
          host: targetAccount.smtpHost,
          port: targetAccount.smtpPort ?? 587,
          user: creds.username,
          pass: creds.password,
          from: safeFrom,
          to: safeTo,
          subject: safeSubject,
          body: safeBody,
          rawRfc5322: composed.raw,
          messageId: composed.messageId,
          dnsLookupFn: this.transport?.dnsLookupFn,
          socketFactory: this.transport?.smtpSocketFactory,
          signal: this.disposeController.signal,
        });
      }
    } else {
      const gmailToken = await this.lookupAsync('GMAIL_ACCESS_TOKEN');
      if (gmailToken) {
        const fetchImpl = this.transport?.fetchImpl ?? fetch;
        const raw = Buffer.from(composed.raw, 'utf8').toString('base64url');
        const resp = await pinnedEmailHttpsFetch(
          'https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
          fetchImpl,
          this.transport?.dnsLookupFn,
          {
            method: 'POST',
            headers: { authorization: `Bearer ${gmailToken}`, 'content-type': 'application/json' },
            signal: combineEmailSignals(15_000, this.disposeController.signal),
            body: JSON.stringify({ raw }),
          },
        );
        if (!resp.ok) {
          await resp.body?.cancel().catch(() => {});
          throw new Error(`Gmail send failed: HTTP ${resp.status}`);
        }
        const sentData = (await readBoundedJsonStrict(resp, 64 * 1024, 'Gmail send')) as { id?: string };
        result = { messageId: sentData.id ?? composed.messageId };
      } else {
        const defaultSmtp = await this.resolveDefaultSmtpConfigAsync();
        if (defaultSmtp) {
          result = await sendViaSmtp({
            host: defaultSmtp.host,
            port: defaultSmtp.port,
            user: defaultSmtp.user,
            pass: defaultSmtp.pass,
            from: safeFrom,
            to: safeTo,
            subject: safeSubject,
            body: safeBody,
            rawRfc5322: composed.raw,
            messageId: composed.messageId,
            dnsLookupFn: this.transport?.dnsLookupFn,
            socketFactory: this.transport?.smtpSocketFactory,
            signal: this.disposeController.signal,
          });
        } else {
          throw new Error('No outbound email transport configured (pass accountId for a registered email account, or configure GMAIL_ACCESS_TOKEN / SMTP_HOST + SMTP_USER + SMTP_PASSWORD).');
        }
      }
    }

    const rowId = `sent_${randomUUID().slice(0, 10)}`;
    const receivedAt = Date.now();
    const refsStr = safeReferences && safeReferences.length > 0 ? safeReferences.join(' ') : null;
    const acctScope = targetAccount?.id ?? 'default';
    // M-15: Scope Message-ID thread merging strictly per accountId (never merge across different accounts)
    const threadId = safeInReplyTo
      ? (this.db.query<{ thread_id: string | null }, [string, string]>('SELECT thread_id FROM mod_emails WHERE message_id = ? AND account_id = ? LIMIT 1').get(safeInReplyTo, acctScope)?.thread_id
        ?? `thr_${createHash('sha256').update(`${acctScope}:${safeInReplyTo}`).digest('base64url').slice(0, 12)}`)
      : `thr_${createHash('sha256').update(`${acctScope}:${safeSubject.replace(/^(?:re|fwd?):\s*/i, '').trim().toLowerCase() || rowId}`).digest('base64url').slice(0, 12)}`;
    this.db.query(
      `INSERT INTO mod_emails (id, folder, from_addr, to_addr, subject, body, received_at, account_id, thread_id, message_id, in_reply_to, references_hdr)
       VALUES (?, 'sent', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(rowId, safeFrom, safeTo, safeSubject, safeBody, receivedAt, targetAccount?.id ?? 'default', threadId, composed.messageId, safeInReplyTo ?? null, refsStr);
    if (safeAttachments) {
      for (const att of safeAttachments) this.storeAttachment(rowId, att);
    }
    return {
      id: rowId,
      folder: 'sent',
      fromAddr: safeFrom,
      toAddr: safeTo,
      subject: safeSubject,
      body: safeBody,
      receivedAt,
      threadId,
      messageId: composed.messageId,
      ...(safeInReplyTo ? { inReplyTo: safeInReplyTo } : {}),
      ...(refsStr ? { references: refsStr } : {}),
      ...(result?.messageId ? { relayMessageId: redactLocalText(result.messageId, extra) } : {}),
    };
  }
}

export function createEmailModule(
  db: Database,
  exposure?: ExposureTracker,
  sender?: EmailSenderFn,
  transport?: EmailTransportOptions,
): GoodVibesModule {
  let service: EmailService | null = null;
  let disposed = true;
  const getService = (): EmailService => {
    if (disposed) throw new Error('mod-email module has been disposed');
    if (!service) service = new EmailService(db, exposure, sender, transport);
    return service;
  };
  return defineModule({
    manifest: {
      id: 'mod-email',
      name: 'Email (IMAP/SMTP/Gmail)',
      version: '4.0.0',
      kind: 'channel',
      description: 'Read, sync (IMAP/Gmail), and send (SMTP TLS/STARTTLS/Gmail) email with inbound exposure tainting and redaction',
      capabilities: [
        'email.ingest', 'email.sync', 'email.list', 'email.read', 'email.send',
        'email.thread.get', 'email.drafts.save', 'email.drafts.sync', 'email.drafts.delete',
        'email.attachments.list', 'email.attachments.get',
        'email.accounts.register', 'email.accounts.list', 'email.accounts.remove', 'email.accounts.sync',
        'email.expectations.add', 'email.expectations.list', 'email.diagnoseRefusal', 'email.styleProfile',
      ],
    },
    setup(ctx) {
      disposed = false;
      getService();
      const assertOwnerSession = (method: string, sessionId?: string): string | undefined => {
        if (sessionId !== undefined && sessionId.trim().length === 0) {
          throw new Error(`Refused ${method}: sessionId cannot be empty or whitespace-only.`);
        }
        const normalized = normalizeEmailSessionId(sessionId);
        const callerSessionId = normalizeEmailSessionId(transport?.resolveCallerSessionId?.());
        if (callerSessionId !== undefined && normalized !== undefined && normalized !== callerSessionId) {
          throw new Error(
            `Refused ${method}: sessionId "${normalized}" does not match caller session "${callerSessionId}".`,
          );
        }
        const effectiveSessionId = normalized ?? callerSessionId;
        // Fail closed: ALWAYS invoke isNonOwnerSession even when sessionId is omitted.
        if (transport?.isNonOwnerSession?.(effectiveSessionId ?? '')) {
          throw new Error(
            `Refused ${method}: non-owner / peer-exposed session${effectiveSessionId ? ` "${effectiveSessionId}"` : ''} cannot access private owner email.`,
          );
        }
        if (effectiveSessionId && getService().hasSessionVerifier() && !getService().isVerifiedSession(effectiveSessionId)) {
          throw new Error(`Refused ${method}: unknown or closed sessionId "${effectiveSessionId}".`);
        }
        return effectiveSessionId;
      };
      ctx.registerRpc({
        method: 'email.ingest',
        riskClass: 'admin',
        description: 'Ingest an inbound email message into the inbox',
        inputSchema: z.object({
          fromAddr: z.string().trim().min(1),
          toAddr: z.string().trim().min(1),
          subject: z.string().trim().min(1),
          body: z.string(),
        }),
        handler: async (p) => {
          assertOwnerSession('email.ingest');
          return getService().ingestInbound(p);
        },
      });
      ctx.registerRpc({
        method: 'email.sync',
        riskClass: 'admin',
        description: 'Sync recent inbox messages via configured IMAP or Gmail REST API',
        inputSchema: z.object({ limit: z.number().int().min(1).max(25).optional() }).optional(),
        handler: async (p) => {
          assertOwnerSession('email.sync');
          return getService().syncInbound(p?.limit ?? 10);
        },
      });
      ctx.registerRpc({
        method: 'email.list',
        riskClass: 'admin',
        description: 'List email messages by folder (taints session on inbox exposure)',
        inputSchema: z.object({
          folder: z.enum(['inbox', 'sent', 'drafts']).optional(),
          limit: z.number().int().positive().max(200).optional(),
          sessionId: z.string().trim().min(1).optional(),
        }).optional(),
        handler: async (p) => {
          const sessionId = assertOwnerSession('email.list', p?.sessionId);
          return { messages: getService().list(p?.folder, p?.limit ?? 50, sessionId) };
        },
      });
      ctx.registerRpc({
        method: 'email.read',
        riskClass: 'admin',
        description: 'Read a single email (taints reading session on inbound mail)',
        inputSchema: z.object({ id: z.string().min(1), sessionId: z.string().trim().min(1).optional() }),
        handler: async (p) => {
          const sessionId = assertOwnerSession('email.read', p.sessionId);
          return getService().read(p.id, sessionId);
        },
      });
      ctx.registerRpc({
        method: 'email.send',
        riskClass: 'admin',
        description: 'Send an outbound email via SMTP/Gmail/relay (supports threading & attachments) and store in Sent folder',
        inputSchema: z.object({
          to: z.string().trim().min(1),
          subject: z.string().trim().min(1),
          body: z.string(),
          fromAddr: z.string().trim().optional(),
          accountId: z.string().trim().min(1).optional(),
          inReplyTo: z.string().trim().optional(),
          references: z.array(z.string()).optional(),
          attachments: z.array(z.object({
            filename: z.string().trim().min(1).max(255),
            contentType: z.string().trim().min(1).max(128),
            contentBase64: z.string().min(1),
          })).max(MAX_ATTACHMENTS_PER_EMAIL).optional(),
        }),
        handler: async (p) => {
          assertOwnerSession('email.send');
          return getService().send(p);
        },
      });
      ctx.registerTool?.({
        name: 'email_list',
        description: 'List recent emails in inbox, sent, or drafts (reading inbox marks session externally exposed).',
        riskClass: 'read',
        inputSchema: z.object({
          folder: z.enum(['inbox', 'sent', 'drafts']).optional(),
          limit: z.number().int().min(1).max(50).optional(),
        }),
        activityLabel: (input) => `Listing ${(input as { folder?: string }).folder ?? 'all'} emails`,
        execute: async (input, toolCtx) => {
          const svc = getService();
          const toolSessionId = normalizeEmailSessionId(toolCtx?.sessionId);
          const callerSessionId = normalizeEmailSessionId(transport?.resolveCallerSessionId?.());
          if (callerSessionId !== undefined && toolSessionId !== undefined && toolSessionId !== callerSessionId) {
            return {
              output: `Refused email_list: sessionId "${toolSessionId}" does not match caller session "${callerSessionId}".`,
              isError: true,
            };
          }
          const effectiveSessionId = toolSessionId ?? callerSessionId;
          if (transport?.isNonOwnerSession?.(effectiveSessionId ?? '')) {
            return {
              output: 'Refused email_list: non-owner / peer-exposed session cannot read private owner data.',
              isError: true,
            };
          }
          if (effectiveSessionId && svc.hasSessionVerifier() && !svc.isVerifiedSession(effectiveSessionId)) {
            return {
              output: `Refused email_list: unknown or closed sessionId "${effectiveSessionId}".`,
              isError: true,
            };
          }
          const p = input as { folder?: EmailFolder; limit?: number };
          const msgs = svc.list(p.folder, p.limit ?? 20, effectiveSessionId);
          return {
            output: msgs.map((m) => `[${m.id}] (${m.folder}) From: ${m.fromAddr} | Subject: ${m.subject}`).join('\n') || '(no messages)',
            detail: `${msgs.length} emails`,
          };
        },
      });
      ctx.registerTool?.({
        name: 'email_read',
        description: 'Read the full body of an email by ID (marks session exposed for inbound mail).',
        riskClass: 'read',
        inputSchema: z.object({ id: z.string().min(1) }),
        activityLabel: (input) => redactLocalText(`Reading email ${(input as { id?: string }).id ?? ''}`, transport?.getExtraSecrets?.()),
        execute: async (input, toolCtx) => {
          const svc = getService();
          const toolSessionId = normalizeEmailSessionId(toolCtx?.sessionId);
          const callerSessionId = normalizeEmailSessionId(transport?.resolveCallerSessionId?.());
          if (callerSessionId !== undefined && toolSessionId !== undefined && toolSessionId !== callerSessionId) {
            return {
              output: `Refused email_read: sessionId "${toolSessionId}" does not match caller session "${callerSessionId}".`,
              isError: true,
            };
          }
          const effectiveSessionId = toolSessionId ?? callerSessionId;
          if (transport?.isNonOwnerSession?.(effectiveSessionId ?? '')) {
            return {
              output: 'Refused email_read: non-owner / peer-exposed session cannot read private owner data.',
              isError: true,
            };
          }
          if (effectiveSessionId && svc.hasSessionVerifier() && !svc.isVerifiedSession(effectiveSessionId)) {
            return {
              output: `Refused email_read: unknown or closed sessionId "${effectiveSessionId}".`,
              isError: true,
            };
          }
          const p = input as { id: string };
          const m = svc.read(p.id, effectiveSessionId);
          return { output: `From: ${m.fromAddr}\nTo: ${m.toAddr}\nSubject: ${m.subject}\n\n${m.body}`, detail: m.subject };
        },
      });
      ctx.registerTool?.({
        name: 'email_send',
        description: 'Send an outbound email message via configured SMTP/Gmail.',
        riskClass: 'network',
        inputSchema: z.object({ to: z.string().min(1), subject: z.string().min(1), body: z.string() }),
        activityLabel: (input) => `Sending email to ${redactLocalText((input as { to?: string }).to ?? '', transport?.getExtraSecrets?.())}`,
        execute: async (input, toolCtx) => {
          const svc = getService();
          const toolSessionId = normalizeEmailSessionId(toolCtx?.sessionId);
          const callerSessionId = normalizeEmailSessionId(transport?.resolveCallerSessionId?.());
          if (callerSessionId !== undefined && toolSessionId !== undefined && toolSessionId !== callerSessionId) {
            return {
              output: `Refused email_send: sessionId "${toolSessionId}" does not match caller session "${callerSessionId}".`,
              isError: true,
            };
          }
          const effectiveSessionId = toolSessionId ?? callerSessionId;
          const sid = effectiveSessionId ?? '';
          if (transport?.isNonOwnerSession?.(sid)) {
            return {
              output: 'Refused email_send: non-owner / peer-exposed session cannot send email on behalf of the owner.',
              isError: true,
            };
          }
          if (sid && svc.hasSessionVerifier() && !svc.isVerifiedSession(sid)) {
            return {
              output: `Refused email_send: unknown or closed sessionId "${sid}".`,
              isError: true,
            };
          }
          const exposed = Boolean(
            transport?.isSessionExposed?.(sid)
            || (sid ? exposure?.isExposed(sid) : exposure?.hasAnyExposed()),
          );
          if (exposed) {
            return {
              output: 'Refused email_send: session has been exposed to untrusted external content and cannot send email on behalf of the owner.',
              isError: true,
            };
          }
          const p = input as { to: string; subject: string; body: string };
          const sent = await svc.send(p);
          return { output: `Sent email ${sent.id} to ${sent.toAddr} (subject: ${sent.subject})`, detail: sent.toAddr };
        },
      });
      ctx.registerRpc({
        method: 'email.thread.get',
        riskClass: 'admin',
        description: 'Read all messages in an email thread ordered chronologically',
        inputSchema: z.object({ threadId: z.string().min(1), sessionId: z.string().trim().min(1).optional() }),
        handler: async (p) => {
          const sessionId = assertOwnerSession('email.thread.get', p.sessionId);
          return { messages: getService().getThread(p.threadId, sessionId) };
        },
      });
      ctx.registerRpc({
        method: 'email.drafts.save',
        riskClass: 'admin',
        description: 'Create or update a local email draft (and sync to IMAP \\Drafts when an IMAP accountId is configured)',
        inputSchema: z.object({
          id: z.string().optional(),
          toAddr: z.string().min(1),
          subject: z.string().min(1),
          body: z.string(),
          fromAddr: z.string().optional(),
          inReplyTo: z.string().optional(),
          references: z.string().optional(),
          accountId: z.string().optional(),
          syncRemote: z.boolean().optional(),
        }),
        handler: async (p) => {
          assertOwnerSession('email.drafts.save');
          return getService().saveDraftAndSync(p);
        },
      });
      ctx.registerRpc({
        method: 'email.drafts.sync',
        riskClass: 'admin',
        description: 'Sync a local email draft to the remote IMAP \\Drafts folder via APPEND',
        inputSchema: z.object({
          draftId: z.string().min(1),
          accountId: z.string().min(1).optional(),
        }),
        handler: async (p) => {
          assertOwnerSession('email.drafts.sync');
          return getService().syncDraftToImap(p.draftId, p.accountId);
        },
      });
      ctx.registerRpc({
        method: 'email.drafts.delete',
        riskClass: 'admin',
        description: 'Delete a local email draft',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => {
          assertOwnerSession('email.drafts.delete');
          return { deleted: getService().deleteDraft(p.id) };
        },
      });
      ctx.registerRpc({
        method: 'email.attachments.list',
        riskClass: 'admin',
        description: 'List attachments associated with an email (records untrusted exposure for inbound emails)',
        inputSchema: z.object({ emailId: z.string().min(1), sessionId: z.string().trim().min(1).optional() }),
        handler: async (p) => {
          const sessionId = assertOwnerSession('email.attachments.list', p.sessionId);
          return { attachments: getService().listEmailAttachments(p.emailId, sessionId) };
        },
      });
      ctx.registerRpc({
        method: 'email.attachments.get',
        riskClass: 'admin',
        description: 'Download a stored email attachment (records untrusted exposure)',
        inputSchema: z.object({ attachmentId: z.string().min(1), sessionId: z.string().trim().min(1).optional() }),
        handler: async (p) => {
          const sessionId = assertOwnerSession('email.attachments.get', p.sessionId);
          return getService().getAttachment(p.attachmentId, sessionId);
        },
      });
      ctx.registerRpc({
        method: 'email.accounts.register',
        riskClass: 'admin',
        description: 'Register an IMAP/SMTP, Gmail OAuth, or Microsoft Graph OAuth email account',
        inputSchema: z.object({
          id: z.string().optional(),
          label: z.string().min(1),
          provider: z.enum(['imap-smtp', 'gmail-oauth', 'msgraph-oauth']),
          emailAddress: z.string().min(1),
          imapHost: z.string().optional(),
          imapPort: z.number().int().min(1).max(65535).optional(),
          smtpHost: z.string().optional(),
          smtpPort: z.number().int().min(1).max(65535).optional(),
          tokenEndpoint: z.string().optional(),
          tenantId: z.string().optional(),
          credentials: z.object({
            username: z.string().optional(),
            password: z.string().optional(),
            accessToken: z.string().optional(),
            refreshToken: z.string().optional(),
            clientId: z.string().optional(),
            clientSecret: z.string().optional(),
            expiresAt: z.number().optional(),
          }).optional(),
        }),
        handler: async (p): Promise<EmailAccountRecord> => {
          assertOwnerSession('email.accounts.register');
          return getService().accounts.registerAccount({
            ...p,
            provider: p.provider as EmailAccountProvider,
            ...(p.credentials ? { credentials: p.credentials as EmailAccountCredentials } : {}),
          });
        },
      });
      ctx.registerRpc({
        method: 'email.accounts.list',
        riskClass: 'admin',
        description: 'List configured email accounts (metadata only; never returns credentials)',
        inputSchema: z.object({}).optional(),
        handler: async () => {
          assertOwnerSession('email.accounts.list');
          return { accounts: getService().accounts.listAccounts() };
        },
      });
      ctx.registerRpc({
        method: 'email.accounts.remove',
        riskClass: 'admin',
        description: 'Remove an email account and its encrypted credentials',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => {
          assertOwnerSession('email.accounts.remove');
          return { removed: getService().accounts.removeAccount(p.id) };
        },
      });
      ctx.registerRpc({
        method: 'email.accounts.sync',
        riskClass: 'admin',
        description: 'Sync inbox delta for a registered multi-account email provider (Gmail historyId / MS Graph / IMAP)',
        inputSchema: z.object({ accountId: z.string().min(1), limit: z.number().int().min(1).max(50).optional() }),
        handler: async (p) => {
          assertOwnerSession('email.accounts.sync');
          return getService().syncAccount(p.accountId, p.limit ?? 20);
        },
      });
      ctx.registerRpc({
        method: 'email.expectations.add',
        riskClass: 'admin',
        description: 'Register an inbound email triage expectation (record-before-notice)',
        inputSchema: z.object({
          label: z.string().min(1),
          fromPattern: z.string().optional(),
          subjectPattern: z.string().optional(),
          ttlMs: z.number().int().positive().optional(),
        }),
        handler: async (p) => {
          assertOwnerSession('email.expectations.add');
          return getService().supervisor.addExpectation(p);
        },
      });
      ctx.registerRpc({
        method: 'email.expectations.list',
        riskClass: 'admin',
        description: 'List inbound email triage expectations',
        inputSchema: z.object({ includeMatched: z.boolean().optional() }).optional(),
        handler: async (p) => {
          assertOwnerSession('email.expectations.list');
          return { expectations: getService().supervisor.listExpectations(p?.includeMatched ?? false) };
        },
      });
      ctx.registerRpc({
        method: 'email.diagnoseRefusal',
        riskClass: 'admin',
        description: 'Diagnose an IMAP/SMTP server refusal line',
        inputSchema: z.object({ responseLine: z.string().min(1) }),
        handler: async (p) => {
          assertOwnerSession('email.diagnoseRefusal');
          return getService().diagnoseImapRefusal(p.responseLine);
        },
      });
      ctx.registerRpc({
        method: 'email.styleProfile',
        riskClass: 'admin',
        description: 'Classify the owner preferred email reply register from recent sent messages',
        inputSchema: z.object({ sampleLimit: z.number().int().min(1).max(20).optional() }).optional(),
        handler: async (p) => {
          assertOwnerSession('email.styleProfile');
          return getService().classifyStyleProfile(p?.sampleLimit ?? 5);
        },
      });
    },
    dispose() {
      disposed = true;
      service?.dispose();
      service = null;
    },
  });
}
