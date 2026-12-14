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
  type EmailAccountCredentials,
  type EmailAccountProvider,
  type EmailAccountRecord,
  type EmailSecretStorePort,
  type GmailMessagePart,
} from './accounts.ts';
import { emailStyleProfileBattery, imapRefusalReadingBattery } from './batteries.ts';
import {
  buildImapAppendHeader,
  parseImapBodyStructure,
  parseImapFlags,
  parseImapSelectMetadata,
  parseImapUidFetchLine,
  parseSpecialUseMailboxes,
  quoteImapString,
} from './imap-protocol.ts';
import { InboundMailSupervisor, type InboundTriageNotice } from './inbound-supervisor.ts';
import {
  composeRfc5322Message,
  decodeMimeBody,
  decodeRfc2047,
  listAttachments,
  parseBodyStructure,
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
}

const VALID_FOLDERS = new Set<EmailFolder>(['inbox', 'sent', 'drafts']);
const SINGLE_EMAIL_RE = /^[^\s@<>(),;:"\\]+@[^\s@<>(),;:"\\]+\.[^\s@<>(),;:"\\]+$/;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

function assertNoHeaderInjection(value: string, label: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw new Error(`Invalid control character in email ${label}`);
  }
  return value.trim();
}

function sanitizeInboundHeader(value: string): string {
  return value.replace(/[\r\n\0]+/g, ' ').trim();
}

function validateAttachmentSize(att: MimeAttachmentSpec, extraSecrets?: readonly string[]): {
  readonly filename: string;
  readonly contentType: string;
  readonly cleanB64: string;
  readonly sizeBytes: number;
} {
  const filename = redactLocalText(assertNoHeaderInjection(att.filename, 'attachment filename'), extraSecrets);
  const contentType = assertNoHeaderInjection(att.contentType || 'application/octet-stream', 'attachment content-type');
  const cleanB64 = att.contentBase64.replace(/\s+/g, '');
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

async function connectPinnedMailSocket(params: {
  readonly host: string;
  readonly port: number;
  readonly addresses: readonly string[];
  readonly implicitTls: boolean;
  readonly label: string;
}): Promise<net.Socket | tls.TLSSocket> {
  if (params.addresses.length === 0) {
    throw new Error(`No validated IP addresses available for ${params.label} host "${params.host}"`);
  }
  let lastErr: unknown;
  for (const addr of params.addresses) {
    const lookup = createPinnedMailLookup(addr) as unknown as net.TcpNetConnectOpts['lookup'];
    const isIpLiteral = IP_LITERAL_HOST_RE.test(params.host);
    const sock: net.Socket | tls.TLSSocket = params.implicitTls
      ? tls.connect({
          host: params.host,
          port: params.port,
          ...(isIpLiteral ? {} : { servername: params.host }),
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
        const timer = setTimeout(() => {
          sock.destroy();
          reject(new Error(`${params.label} connect timed out`));
        }, 12_000);
        sock.once(params.implicitTls ? 'secureConnect' : 'connect', () => {
          clearTimeout(timer);
          resolve();
        });
        sock.once('error', (err: Error) => {
          clearTimeout(timer);
          reject(err);
        });
      });
      return sock;
    } catch (err) {
      lastErr = err;
      try { sock.destroy(); } catch { /* ignore */ }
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
}

/** Read SMTP/IMAP protocol responses safely with bounded buffers, backpressure, timeouts, and clean listener detachment for STARTTLS. */
function createLineSocketReader(sock: net.Socket | tls.TLSSocket): {
  readSmtpResponse: () => Promise<{ code: number; lines: string[] }>;
  readImapUntilTag: (tag: string) => Promise<string[]>;
  readImapChunksUntilTag: (tag: string) => Promise<ImapResponseChunk[]>;
  readImapUntilContinuationOrTag: (tag: string) => Promise<{ readonly ready: boolean; readonly lines: string[] }>;
  sendLine: (line: string) => void;
  detach: () => void;
} {
  let buffer = Buffer.alloc(0);
  const waiters: Array<() => void> = [];
  let closed = false;
  let overflowed = false;
  let paused = false;

  const notify = (): void => {
    while (waiters.length > 0) waiters.shift()!();
  };
  const maybeResume = (): void => {
    if (paused && !closed && buffer.length < MAIL_RESUME_WATERMARK) {
      paused = false;
      sock.resume();
    }
  };
  const onData = (chunk: Buffer | string): void => {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    if (buffer.length + buf.length > MAX_MAIL_UNREAD_BUFFER) {
      overflowed = true;
      closed = true;
      sock.destroy();
      notify();
      return;
    }
    buffer = Buffer.concat([buffer, buf]);
    if (!paused && buffer.length >= MAX_MAIL_LINE_BUFFER) {
      paused = true;
      sock.pause();
    }
    notify();
  };
  const onClose = (): void => { closed = true; notify(); };
  const onError = (): void => { closed = true; notify(); };

  sock.on('data', onData);
  sock.on('close', onClose);
  sock.on('error', onError);

  const waitMore = async (): Promise<void> => {
    if (overflowed) throw new Error('Mail server response exceeded buffer limit');
    if (closed) throw new Error('Mail socket closed unexpectedly');
    if (paused) {
      paused = false;
      sock.resume();
    }
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Mail server timed out')), 15_000);
      waiters.push(() => { clearTimeout(timer); resolve(); });
    });
  };

  const nextLine = async (): Promise<string> => {
    while (true) {
      if (overflowed) throw new Error('Mail server response exceeded buffer limit');
      const lf = buffer.indexOf(0x0a);
      if (lf !== -1) {
        const lineEnd = lf > 0 && buffer[lf - 1] === 0x0d ? lf - 1 : lf;
        if (lineEnd > MAX_MAIL_LINE_BUFFER) {
          overflowed = true;
          closed = true;
          sock.destroy();
          throw new Error(`Mail server line exceeded max length (${MAX_MAIL_LINE_BUFFER} bytes)`);
        }
        const line = buffer.subarray(0, lineEnd).toString('utf8');
        buffer = buffer.subarray(lf + 1);
        maybeResume();
        return line;
      }
      if (buffer.length > MAX_MAIL_LINE_BUFFER) {
        overflowed = true;
        closed = true;
        sock.destroy();
        throw new Error(`Mail server line exceeded max length (${MAX_MAIL_LINE_BUFFER} bytes)`);
      }
      await waitMore();
    }
  };

  const readExactBytes = async (count: number): Promise<string> => {
    while (buffer.length < count) {
      if (overflowed) throw new Error('Mail server response exceeded buffer limit');
      await waitMore();
    }
    if (overflowed) throw new Error('Mail server response exceeded buffer limit');
    const out = buffer.subarray(0, count).toString('utf8');
    buffer = buffer.subarray(count);
    maybeResume();
    return out;
  };

  return {
    detach() {
      sock.off('data', onData);
      sock.off('close', onClose);
      sock.off('error', onError);
      if (paused && !closed) {
        paused = false;
        sock.resume();
      }
    },
    sendLine(line: string) {
      if (/[\r\n\0]/.test(line)) {
        throw new Error('Invalid control character in mail protocol command');
      }
      sock.write(`${line}\r\n`);
    },
    async readSmtpResponse() {
      const lines: string[] = [];
      let totalBytes = 0;
      let code = 0;
      while (true) {
        const line = await nextLine();
        totalBytes += Buffer.byteLength(line, 'utf8') + 2;
        if (lines.length >= MAX_SMTP_RESPONSE_LINES || totalBytes > MAX_SMTP_RESPONSE_BYTES) {
          closed = true;
          sock.destroy();
          throw new Error(
            `SMTP response exceeded limit (max ${MAX_SMTP_RESPONSE_LINES} lines / ${MAX_SMTP_RESPONSE_BYTES} bytes)`,
          );
        }
        lines.push(line);
        const m = /^(\d{3})([ -])/.exec(line);
        if (m) {
          code = Number.parseInt(m[1]!, 10);
          if (m[2] === ' ') return { code, lines };
        }
      }
    },
    async readImapChunksUntilTag(tag: string) {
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
        const line = await nextLine();
        trackBytes(Buffer.byteLength(line, 'utf8') + 2);
        const litMatch = /\{(\d+)\}$/.exec(line);
        if (litMatch) {
          const litBytes = Number.parseInt(litMatch[1]!, 10);
          if (litBytes > MAX_MAIL_LINE_BUFFER) {
            closed = true;
            sock.destroy();
            throw new Error(`IMAP literal size ${litBytes} exceeds max buffer limit (${MAX_MAIL_LINE_BUFFER} bytes)`);
          }
          trackBytes(litBytes);
          const literal = litBytes > 0 ? await readExactBytes(litBytes) : '';
          chunks.push({ line, literal });
          continue;
        }
        chunks.push({ line });
        if (line.startsWith(`${tag} `)) return chunks;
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
}): Promise<{ readonly messageId: string }> {
  const resolved = !config.socketFactory || config.dnsLookupFn
    ? await resolveSafeMailDestination(config.host, 'SMTP', config.dnsLookupFn)
    : { host: config.host.trim(), addresses: [] as readonly string[] };
  const host = resolved.host;
  const fromAddr = assertNoHeaderInjection(config.from, 'from');
  const toAddr = assertNoHeaderInjection(config.to, 'to');
  const subject = assertNoHeaderInjection(config.subject, 'subject');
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
    });
  }

  try {
    let io = createLineSocketReader(sock);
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
      const upgraded = tls.connect({
        socket: sock,
        ...(net.isIP(host.replace(/^\[|\]$/g, '')) === 0 ? { servername: host } : {}),
        rejectUnauthorized: true,
      });
      try {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => { upgraded.destroy(); reject(new Error('SMTP STARTTLS handshake timed out')); }, 12_000);
          upgraded.once('secureConnect', () => { clearTimeout(timer); resolve(); });
          upgraded.once('error', (err: Error) => { clearTimeout(timer); reject(err); });
        });
      } catch (err) {
        try { upgraded.destroy(); } catch { /* ignore */ }
        throw err;
      }
      sock = upgraded;
      io = createLineSocketReader(sock);
      io.sendLine('EHLO goodvibes.local');
      ehlo = await io.readSmtpResponse();
      if (ehlo.code !== 250) throw new Error(`SMTP post-TLS EHLO failed (${ehlo.code})`);
    }

    const authPlain = Buffer.from(`\u0000${config.user}\u0000${config.pass}`, 'utf8').toString('base64');
    io.sendLine(`AUTH PLAIN ${authPlain}`);
    const authRes = await io.readSmtpResponse();
    if (authRes.code !== 235) throw new Error(`SMTP AUTH failed (${authRes.code})`);

    const msgId = config.messageId ?? `<gv-${randomUUID()}@goodvibes.local>`;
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
    if (key && val) map.set(key, val);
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
}): Promise<{ readonly mailbox: string; readonly appended: boolean }> {
  const resolved = !config.socketFactory || config.dnsLookupFn
    ? await resolveSafeMailDestination(config.host, 'IMAP', config.dnsLookupFn)
    : { host: config.host.trim(), addresses: [] as readonly string[] };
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
    });
  }

  try {
    const io = createLineSocketReader(sock);
    io.sendLine(`A1 LOGIN ${quoteImapString(config.user, 'user')} ${quoteImapString(config.pass, 'pass')}`);
    const loginLines = await io.readImapUntilTag('A1');
    if (!/^A1 OK\b/i.test(loginLines[loginLines.length - 1] ?? '')) {
      throw new Error('IMAP LOGIN failed');
    }

    let mailbox = config.mailbox?.trim();
    if (!mailbox) {
      io.sendLine('A2 LIST "" "*"');
      const listLines = await io.readImapUntilTag('A2');
      const special = parseSpecialUseMailboxes(listLines);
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
    try { io.sendLine('A9 LOGOUT'); } catch { /* ignore */ }
    return { mailbox, appended: true };
  } finally {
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
}): Promise<ImapFetchedMessage[]> {
  const resolved = !config.socketFactory || config.dnsLookupFn
    ? await resolveSafeMailDestination(config.host, 'IMAP', config.dnsLookupFn)
    : { host: config.host.trim(), addresses: [] as readonly string[] };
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
    });
  }

  try {
    const io = createLineSocketReader(sock);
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
      io.sendLine('A9 LOGOUT');
      return [];
    }

    const uidValidityChanged =
      config.expectedUidValidity !== undefined
      && selMeta.uidValidity !== undefined
      && config.expectedUidValidity !== selMeta.uidValidity;

    const maxFetch = Math.max(1, Math.min(25, config.limit ?? 10));
    const useUidRange = typeof config.sinceUid === 'number' && config.sinceUid > 0 && !uidValidityChanged;
    const fetchCmd = useUidRange
      ? `A3 UID FETCH ${config.sinceUid! + 1}:* (UID FLAGS BODYSTRUCTURE BODY.PEEK[HEADER.FIELDS (FROM TO SUBJECT MESSAGE-ID IN-REPLY-TO REFERENCES CONTENT-TYPE CONTENT-TRANSFER-ENCODING)] BODY.PEEK[TEXT]<0.16384>)`
      : `A3 FETCH ${Math.max(1, selMeta.exists - maxFetch + 1)}:${selMeta.exists} (UID FLAGS BODYSTRUCTURE BODY.PEEK[HEADER.FIELDS (FROM TO SUBJECT MESSAGE-ID IN-REPLY-TO REFERENCES CONTENT-TYPE CONTENT-TRANSFER-ENCODING)] BODY.PEEK[TEXT]<0.16384>)`;
    io.sendLine(fetchCmd);
    const chunks = await io.readImapChunksUntilTag('A3');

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
    }
    const rawRecords: RawImapRecord[] = [];
    let current: RawImapRecord | null = null;

    const mergeFetchMeta = (rec: RawImapRecord, line: string): void => {
      const parsed = parseImapUidFetchLine(line);
      if (parsed) {
        if (rec.uid === undefined) rec.uid = parsed.uid;
        if (parsed.flags.length > 0 && (!rec.flags || rec.flags.length === 0)) rec.flags = parsed.flags;
        if (parsed.bodyStructure && !rec.bodyStructure) rec.bodyStructure = parsed.bodyStructure;
      } else {
        if (rec.uid === undefined) {
          const uidMatch = /\bUID\s+(\d+)\b/i.exec(line);
          if (uidMatch) rec.uid = Number.parseInt(uidMatch[1]!, 10);
        }
        if (!rec.flags || rec.flags.length === 0) {
          const flags = parseImapFlags(line);
          if (flags.length > 0) rec.flags = flags;
        }
        if (!rec.bodyStructure) {
          const bs = parseImapBodyStructure(line);
          if (bs) rec.bodyStructure = bs;
        }
      }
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
      mergeFetchMeta(current, line);
      const joinSep = current.metaBuffer.length === 0 || current.prevEndedWithNonBodyLiteral ? '' : ' ';
      if (chunk.literal !== undefined) {
        if (/BODY\[HEADER/i.test(line)) {
          current.headerRaw = chunk.literal;
          current.metaBuffer += `${joinSep}${line}`;
          current.prevEndedWithNonBodyLiteral = false;
        } else if (/BODY\[TEXT\]/i.test(line)) {
          current.bodyRaw = chunk.literal;
          current.metaBuffer += `${joinSep}${line}`;
          current.prevEndedWithNonBodyLiteral = false;
        } else {
          // Non-BODY literal (e.g. inside BODYSTRUCTURE or ENVELOPE): inline as an IMAP quoted string so balanced parentheses reconstruct cleanly across chunks
          const safeLit = quoteImapString(chunk.literal.replace(/[\r\n\0]+/g, ' '), 'literal');
          const expanded = line.replace(/\{\d+\}$/, safeLit);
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
    for (const rec of rawRecords) {
      // RFC 3501 §6.4.8: `UID FETCH (sinceUid+1):*` still returns the highest existing UID if it is <= sinceUid
      if (useUidRange && rec.uid !== undefined && rec.uid <= config.sinceUid!) {
        continue;
      }
      const hdrs = parseHeaderBlock(rec.headerRaw);
      const fromAddr = decodeRfc2047(hdrs.get('from') ?? '').trim();
      const toAddr = decodeRfc2047(hdrs.get('to') ?? config.user).trim();
      const subject = decodeRfc2047(hdrs.get('subject') ?? '(no subject)').trim() || '(no subject)';
      const contentType = hdrs.get('content-type') ?? 'text/plain; charset=utf-8';
      const transferEncoding = hdrs.get('content-transfer-encoding') ?? '7bit';
      const charsetMatch = /charset=["']?([^"';\s]+)/i.exec(contentType);
      let body = decodeMimeBody(rec.bodyRaw, transferEncoding, charsetMatch?.[1] ?? 'utf-8');
      let attachmentNames: string[] | undefined;

      if (rec.bodyStructure) {
        try {
          const parts = parseBodyStructure(rec.bodyStructure);
          const selected = selectBodyParts(parts);
          const atts = listAttachments(parts);
          const names = atts.map((a) => a.filename).filter((f): f is string => typeof f === 'string' && f.length > 0);
          if (names.length > 0) attachmentNames = names;

          const targetPart = selected.plain ?? selected.html;
          const isMultipart = parts.length > 1 || /^multipart\//i.test(contentType) || Boolean(targetPart && targetPart.section.includes('.'));
          if (isMultipart && targetPart && (rec.uid !== undefined || rec.seq !== undefined)) {
            sectionFetchIdx += 1;
            const tag = `A4P${sectionFetchIdx}`;
            const sec = targetPart.section;
            const secCmd = rec.uid !== undefined
              ? `${tag} UID FETCH ${rec.uid} (BODY.PEEK[${sec}]<0.16384>)`
              : `${tag} FETCH ${rec.seq!} (BODY.PEEK[${sec}]<0.16384>)`;
            io.sendLine(secCmd);
            const secChunks = await io.readImapChunksUntilTag(tag);
            const secLiteral = secChunks.find((c) => c.literal !== undefined && new RegExp(`BODY\\[${sec.replace(/\./g, '\\.')}\\]`, 'i').test(c.line))?.literal;
            if (secLiteral !== undefined) {
              const decodedPart = decodeMimeBody(secLiteral, targetPart.encoding, targetPart.charset ?? 'utf-8');
              body = !selected.plain && selected.html ? stripHtmlToText(decodedPart) : decodedPart;
            } else if (!selected.plain && selected.html) {
              body = stripHtmlToText(body);
            }
          } else if (targetPart) {
            const decodedPart = decodeMimeBody(rec.bodyRaw, targetPart.encoding || transferEncoding, targetPart.charset ?? charsetMatch?.[1] ?? 'utf-8');
            body = !selected.plain && selected.html ? stripHtmlToText(decodedPart) : decodedPart;
          } else if (!selected.plain && selected.html) {
            body = stripHtmlToText(body);
          }
        } catch { /* ignore malformed BODYSTRUCTURE */ }
      } else if (/text\/html/i.test(contentType)) {
        body = stripHtmlToText(body);
      }

      if (fromAddr || body) {
        messages.push({
          ...(rec.uid !== undefined ? { uid: rec.uid } : {}),
          ...(selMeta.uidValidity !== undefined ? { uidValidity: selMeta.uidValidity } : {}),
          ...(rec.flags && rec.flags.length > 0 ? { flags: rec.flags } : {}),
          ...(hdrs.get('message-id') ? { messageId: hdrs.get('message-id') } : {}),
          ...(hdrs.get('in-reply-to') ? { inReplyTo: hdrs.get('in-reply-to') } : {}),
          ...(hdrs.get('references') ? { references: hdrs.get('references') } : {}),
          fromAddr: fromAddr || 'unknown@imap',
          toAddr: toAddr || config.user,
          subject,
          body: body.trim(),
          ...(attachmentNames ? { attachmentNames } : {}),
        });
      }
    }
    io.sendLine('A9 LOGOUT');
    return messages.slice(0, maxFetch);
  } finally {
    try { sock.destroy(); } catch { /* ignore */ }
  }
}

export class EmailService {
  readonly accounts: EmailAccountRegistry;
  readonly supervisor: InboundMailSupervisor;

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
    this.accounts = new EmailAccountRegistry(
      this.db,
      this.transport?.secretStore,
      this.transport?.fetchImpl ?? fetch,
      this.transport?.dnsLookupFn,
      this.transport?.getExtraSecrets,
    );
    this.supervisor = new InboundMailSupervisor(
      this.db,
      this.transport?.onTriageNotice,
      this.transport?.getExtraSecrets,
    );
    if (typeof this.transport?.pollIntervalMs === 'number' && this.transport.pollIntervalMs > 0) {
      this.startAutoSync(this.transport.pollIntervalMs);
    }
  }

  /** Start background inbound polling across all registered email accounts via InboundMailSupervisor. */
  startAutoSync(intervalMs = 60_000): void {
    this.supervisor.startPolling(intervalMs, async () => {
      for (const acc of this.accounts.listAccounts()) {
        await this.syncAccount(acc.id, 20).catch(() => {});
      }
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
    this.supervisor.stop();
  }

  private lookupVault(key: string): string | undefined {
    return this.transport?.secretResolver?.(key)?.trim()
      || this.transport?.secretStore?.get(key)?.trim()
      || undefined;
  }

  private lookupEnv(key: string): string | undefined {
    const env = this.transport?.env ?? process.env;
    return env[key]?.trim() || undefined;
  }

  private lookup(key: string): string | undefined {
    return this.lookupVault(key) ?? this.lookupEnv(key);
  }

  private resolveDefaultImapConfig(): { readonly host: string; readonly port: number; readonly user: string; readonly pass: string } | null {
    const vaultPass = this.lookupVault('IMAP_PASSWORD');
    if (vaultPass) {
      const vaultHost = this.lookupVault('IMAP_HOST');
      if (!vaultHost) {
        if (this.lookupEnv('IMAP_HOST')) {
          throw new Error(
            'Refused default IMAP connection: vault IMAP_PASSWORD requires vault IMAP_HOST (will not send vault password to process.env IMAP_HOST)',
          );
        }
        return null;
      }
      const user = this.lookupVault('IMAP_USER') ?? this.lookupEnv('IMAP_USER');
      if (!user) return null;
      const port = Number.parseInt(this.lookupVault('IMAP_PORT') ?? '993', 10) || 993;
      return { host: vaultHost, port, user, pass: vaultPass };
    }
    const envHost = this.lookupEnv('IMAP_HOST');
    const envUser = this.lookupEnv('IMAP_USER');
    const envPass = this.lookupEnv('IMAP_PASSWORD');
    if (!envHost || !envUser || !envPass) return null;
    const port = Number.parseInt(this.lookupEnv('IMAP_PORT') ?? '993', 10) || 993;
    return { host: envHost, port, user: envUser, pass: envPass };
  }

  private resolveDefaultSmtpConfig(): { readonly host: string; readonly port: number; readonly user: string; readonly pass: string } | null {
    const vaultPass = this.lookupVault('SMTP_PASSWORD');
    if (vaultPass) {
      const vaultHost = this.lookupVault('SMTP_HOST');
      if (!vaultHost) {
        if (this.lookupEnv('SMTP_HOST')) {
          throw new Error(
            'Refused default SMTP connection: vault SMTP_PASSWORD requires vault SMTP_HOST (will not send vault password to process.env SMTP_HOST)',
          );
        }
        return null;
      }
      const user = this.lookupVault('SMTP_USER') ?? this.lookupEnv('SMTP_USER');
      if (!user) return null;
      const port = Number.parseInt(this.lookupVault('SMTP_PORT') ?? '587', 10) || 587;
      return { host: vaultHost, port, user, pass: vaultPass };
    }
    const envHost = this.lookupEnv('SMTP_HOST');
    const envUser = this.lookupEnv('SMTP_USER');
    const envPass = this.lookupEnv('SMTP_PASSWORD');
    if (!envHost || !envUser || !envPass) return null;
    const port = Number.parseInt(this.lookupEnv('SMTP_PORT') ?? '587', 10) || 587;
    return { host: envHost, port, user: envUser, pass: envPass };
  }

  private extraSecrets(): readonly string[] | undefined {
    return this.transport?.getExtraSecrets?.();
  }

  ingestInbound(input: {
    readonly fromAddr: string;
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
    const fromAddr = redactLocalText(sanitizeInboundHeader(decodeRfc2047(input.fromAddr)), extra);
    const toAddr = redactLocalText(sanitizeInboundHeader(decodeRfc2047(input.toAddr)), extra);
    const subject = redactLocalText(sanitizeInboundHeader(decodeRfc2047(input.subject)), extra);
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
      for (const att of input.attachments) {
        validateAttachmentSize(att, extra);
      }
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
          ?? this.db.query<{ thread_id: string | null }, [string]>('SELECT thread_id FROM mod_emails WHERE message_id = ? LIMIT 1').get(inReplyTo)?.thread_id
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
    if (sessionId && attachments.length > 0) {
      const parent = this.db.query<{ folder: string; from_addr: string }, [string]>(
        'SELECT folder, from_addr FROM mod_emails WHERE id = ?',
      ).get(emailId);
      if (!parent || parent.folder === 'inbox') {
        const source = parent?.from_addr || `email:${emailId}`;
        const filenames = attachments.map((a) => a.filename).join('\n');
        this.exposure?.record(sessionId, 'email', source);
        this.transport?.taintLedger?.recordRead(sessionId, 'email', source, filenames);
      }
    }
    return attachments;
  }

  getAttachment(attachmentId: string, sessionId?: string): StoredEmailAttachment {
    const r = this.db.query<
      { id: string; email_id: string; filename: string; content_type: string; size_bytes: number; content_base64: string; created_at: number },
      [string]
    >('SELECT * FROM mod_email_attachments WHERE id = ?').get(attachmentId);
    if (!r) throw new Error(`Email attachment not found: ${attachmentId}`);
    if (sessionId) {
      this.exposure?.record(sessionId, 'email', `attachment:${r.filename}`);
      let taintText = r.filename;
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
      if (isTextual && r.content_base64) {
        try {
          const maxBytes = 32 * 1024;
          const boundedB64 = r.content_base64.slice(0, Math.ceil(maxBytes / 3) * 4);
          const decoded = Buffer.from(boundedB64, 'base64').subarray(0, maxBytes).toString('utf8').replace(/\0/g, '').trim();
          if (decoded) {
            taintText = `${r.filename}\n${decoded}`;
          }
        } catch { /* fallback to filename only */ }
      }
      this.transport?.taintLedger?.recordRead(sessionId, 'email', `attachment:${r.filename}`, taintText);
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
    const rows = this.db.query<
      {
        id: string; folder: string; from_addr: string; to_addr: string; subject: string; body: string; received_at: number;
        account_id: string | null; thread_id: string | null; message_id: string | null; in_reply_to: string | null;
        references_hdr: string | null; uid: number | null; flags_json: string | null; triage_status: string | null;
      },
      [string]
    >('SELECT * FROM mod_emails WHERE thread_id = ? ORDER BY received_at ASC').all(threadId);
    return rows.map((r) => {
      if (sessionId && r.folder === 'inbox') {
        this.exposure?.record(sessionId, 'email', r.from_addr);
        this.transport?.taintLedger?.recordRead(sessionId, 'email', r.from_addr, `${r.from_addr}\n${r.subject}\n${r.body}`);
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
      const creds = this.accounts.readCredentials(targetAccountId);
      if (!account.imapHost || !creds?.username || !creds.password) {
        throw new Error(`IMAP credentials incomplete for account "${targetAccountId}"`);
      }
      host = account.imapHost;
      port = account.imapPort ?? 993;
      user = creds.username;
      pass = creds.password;
      resolvedAccountId = targetAccountId;
    } else {
      const defaultImap = this.resolveDefaultImapConfig();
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
    if (input.syncRemote !== false && input.accountId && input.accountId !== 'default') {
      const account = this.accounts.getAccount(input.accountId);
      const creds = account ? this.accounts.readCredentials(input.accountId) : null;
      if (account?.provider === 'imap-smtp' && account.imapHost && creds?.username && creds.password) {
        const synced = await this.syncDraftToImap(draft.id, input.accountId);
        return { ...draft, syncedMailbox: synced.mailbox };
      }
    }
    return draft;
  }

  deleteDraft(id: string): boolean {
    return this.db.query("DELETE FROM mod_emails WHERE id = ? AND folder = 'drafts'").run(id).changes > 0;
  }

  async syncAccount(accountId: string, limit = 20): Promise<{ readonly synced: number; readonly provider: EmailAccountProvider }> {
    const account = this.accounts.getAccount(accountId);
    if (!account) throw new Error(`Unknown email account: ${accountId}`);
    let synced = 0;
    if (account.provider === 'gmail-oauth') {
      const cursor = this.supervisor.getCursor(accountId, 'INBOX');
      const delta = await this.accounts.syncGmailDelta(accountId, cursor?.historyId, limit);
      for (const m of delta.messages) {
        const extKey = `ext_${createHash('sha256').update(m.externalId).digest('base64url').slice(0, 32)}`;
        const before = this.db.query<{ c: number }, [string]>('SELECT COUNT(*) AS c FROM mod_emails WHERE id = ?').get(extKey)?.c ?? 0;
        this.ingestInbound({ ...m, accountId });
        if (before === 0) synced += 1;
      }
      if (delta.nextHistoryId) {
        this.supervisor.saveCursor({ accountId, mailbox: 'INBOX', historyId: delta.nextHistoryId });
      } else if (delta.historyReset) {
        this.supervisor.saveCursor({ accountId, mailbox: 'INBOX', historyId: null });
      }
      return { synced, provider: 'gmail-oauth' };
    }
    if (account.provider === 'msgraph-oauth') {
      const msgs = await this.accounts.syncMicrosoftGraph(accountId, limit);
      for (const m of msgs) {
        const extKey = `ext_${createHash('sha256').update(m.externalId).digest('base64url').slice(0, 32)}`;
        const before = this.db.query<{ c: number }, [string]>('SELECT COUNT(*) AS c FROM mod_emails WHERE id = ?').get(extKey)?.c ?? 0;
        this.ingestInbound({ ...m, accountId });
        if (before === 0) synced += 1;
      }
      return { synced, provider: 'msgraph-oauth' };
    }
    const creds = this.accounts.readCredentials(accountId);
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
    });
    let maxUid = cursor?.lastUid ?? 0;
    let uidValidity = cursor?.uidValidity;
    let uidValidityReset = false;
    for (const m of fetched) {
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
    if (port && samples.trim()) {
      try {
        const run = await emailStyleProfileBattery.run(port, { samples: redactLocalText(samples, this.extraSecrets()) }, { site: 'mod-email.style-profile' });
        if (run.readings.register.outcome === 'act') {
          return {
            register: run.readings.register.choice,
            evaluatedBy: 'system-one',
            sampleCount: sent.length,
          };
        }
      } catch { /* fall through to heuristic */ }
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
    if (port) {
      const run = await imapRefusalReadingBattery.run(
        port,
        { response: redactLocalText(responseLine, this.extraSecrets()).slice(0, 1000) },
        { site: 'mod-email.imap-refusal' },
      );
      if (run.readings.cause.outcome === 'act') {
        return { cause: run.readings.cause.choice, evaluatedBy: 'system-one' };
      }
    }
    return { cause: 'unknown', evaluatedBy: 'deterministic' };
  }

  /** Sync inbound mail from configured IMAP or Gmail REST API into the local inbox store. */
  async syncInbound(limit = 10): Promise<{ readonly synced: number; readonly provider: 'imap' | 'gmail' | 'none' }> {
    const gmailToken = this.lookup('GMAIL_ACCESS_TOKEN');
    const fetchImpl = this.transport?.fetchImpl ?? fetch;
    if (gmailToken) {
      const listResp = await pinnedEmailHttpsFetch(
        `https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=${Math.min(25, Math.max(1, limit))}`,
        fetchImpl,
        this.transport?.dnsLookupFn,
        {
          headers: { authorization: `Bearer ${gmailToken}` },
          signal: AbortSignal.timeout(15_000),
        },
      );
      if (!listResp.ok) throw new Error(`Gmail list failed: HTTP ${listResp.status}`);
      const listData = (await readBoundedJsonStrict(listResp, 256 * 1024, 'Gmail list')) as { messages?: Array<{ id?: string }> };
      let synced = 0;
      for (const item of listData.messages ?? []) {
        if (!item.id) continue;
        const msgResp = await pinnedEmailHttpsFetch(
          `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(item.id)}?format=full`,
          fetchImpl,
          this.transport?.dnsLookupFn,
          {
            headers: { authorization: `Bearer ${gmailToken}` },
            signal: AbortSignal.timeout(15_000),
          },
        );
        if (!msgResp.ok) continue;
        const msg = (await readBoundedJsonStrict(msgResp, 512 * 1024, 'Gmail message')) as {
          snippet?: string;
          payload?: GmailMessagePart & { headers?: Array<{ name?: string; value?: string }> };
        };
        const headers = msg.payload?.headers ?? [];
        const hdr = (n: string): string => headers.find((h) => h.name?.toLowerCase() === n)?.value ?? '';
        const fullBody = extractGmailBody(msg.payload, msg.snippet);
        const externalId = `gmail_${item.id}`;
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

    const defaultImap = this.resolveDefaultImapConfig();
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
      });
      let maxUid = cursor?.lastUid ?? 0;
      let uidValidity = cursor?.uidValidity;
      let uidValidityReset = false;
      let synced = 0;
      for (const m of fetched) {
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
      if (sessionId && r.folder === 'inbox') {
        this.exposure?.record(sessionId, 'email', r.from_addr);
        this.transport?.taintLedger?.recordRead(sessionId, 'email', r.from_addr, `${r.from_addr}\n${r.subject}\n${r.body}`);
      }
      return this.mapEmailRow(r);
    });
  }

  /** Reading an inbound email marks the reading session as externally exposed (prompt-injection defense). */
  read(id: string, sessionId?: string): EmailMessageRecord {
    const r = this.db.query<
      {
        id: string; folder: string; from_addr: string; to_addr: string; subject: string; body: string; received_at: number;
        account_id: string | null; thread_id: string | null; message_id: string | null; in_reply_to: string | null;
        references_hdr: string | null; uid: number | null; flags_json: string | null; triage_status: string | null;
      },
      [string]
    >('SELECT * FROM mod_emails WHERE id = ?').get(id);
    if (!r) throw new Error(`Email not found: ${id}`);
    if (sessionId && r.folder === 'inbox') {
      this.exposure?.record(sessionId, 'email', r.from_addr);
      this.transport?.taintLedger?.recordRead(sessionId, 'email', r.from_addr, `${r.from_addr}\n${r.subject}\n${r.body}`);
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
    const configuredFrom = targetAccount?.emailAddress ?? this.lookup('SMTP_FROM') ?? this.lookup('SMTP_USER');
    const rawFrom = input.fromAddr !== undefined ? assertNoHeaderInjection(input.fromAddr, 'fromAddr') : (configuredFrom || 'operator@local.invalid');
    if (input.fromAddr !== undefined && !SINGLE_EMAIL_RE.test(rawFrom)) {
      throw new Error(`Invalid sender email: "${redactLocalText(rawFrom, extra)}"`);
    }
    const rawSubject = assertNoHeaderInjection(input.subject, 'subject');
    if (!rawSubject) throw new Error('Email subject cannot be empty');
    const safeAttachments: MimeAttachmentSpec[] | undefined = input.attachments?.map((att) => {
      const v = validateAttachmentSize(att, extra);
      return {
        filename: v.filename,
        contentType: v.contentType,
        contentBase64: v.cleanB64,
      };
    });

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
        const accessToken = await this.accounts.resolveFreshAccessToken(targetAccount.id);
        const raw = Buffer.from(composed.raw, 'utf8').toString('base64url');
        const resp = await pinnedEmailHttpsFetch(
          'https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
          fetchImpl,
          this.transport?.dnsLookupFn,
          {
            method: 'POST',
            headers: { authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
            signal: AbortSignal.timeout(15_000),
            body: JSON.stringify({ raw }),
          },
        );
        if (!resp.ok) throw new Error(`Gmail send failed: HTTP ${resp.status}`);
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
        });
      } else {
        const creds = this.accounts.readCredentials(targetAccount.id);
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
        });
      }
    } else {
      const gmailToken = this.lookup('GMAIL_ACCESS_TOKEN');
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
            signal: AbortSignal.timeout(15_000),
            body: JSON.stringify({ raw }),
          },
        );
        if (!resp.ok) throw new Error(`Gmail send failed: HTTP ${resp.status}`);
        const sentData = (await readBoundedJsonStrict(resp, 64 * 1024, 'Gmail send')) as { id?: string };
        result = { messageId: sentData.id ?? composed.messageId };
      } else {
        const defaultSmtp = this.resolveDefaultSmtpConfig();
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
    const threadId = safeInReplyTo
      ? (this.db.query<{ thread_id: string | null }, [string, string]>('SELECT thread_id FROM mod_emails WHERE message_id = ? AND account_id = ? LIMIT 1').get(safeInReplyTo, acctScope)?.thread_id
        ?? this.db.query<{ thread_id: string | null }, [string]>('SELECT thread_id FROM mod_emails WHERE message_id = ? LIMIT 1').get(safeInReplyTo)?.thread_id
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
  const getService = (): EmailService => {
    if (!service) service = new EmailService(db, exposure, sender, transport);
    return service;
  };
  return defineModule({
    manifest: {
      id: 'mod-email',
      name: 'Email (IMAP/SMTP/Gmail)',
      version: '4.0.0-alpha.1',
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
      getService();
      const assertOwnerSession = (method: string, sessionId?: string): void => {
        if (sessionId !== undefined && transport?.isNonOwnerSession?.(sessionId)) {
          throw new Error(
            `Refused ${method}: non-owner / peer-exposed session "${sessionId}" cannot access private owner email.`,
          );
        }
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
        handler: async (p) => getService().ingestInbound(p),
      });
      ctx.registerRpc({
        method: 'email.sync',
        riskClass: 'admin',
        description: 'Sync recent inbox messages via configured IMAP or Gmail REST API',
        inputSchema: z.object({ limit: z.number().int().min(1).max(25).optional() }).optional(),
        handler: async (p) => getService().syncInbound(p?.limit ?? 10),
      });
      ctx.registerRpc({
        method: 'email.list',
        riskClass: 'admin',
        description: 'List email messages by folder (taints session on inbox exposure)',
        inputSchema: z.object({
          folder: z.enum(['inbox', 'sent', 'drafts']).optional(),
          limit: z.number().int().positive().max(200).optional(),
          sessionId: z.string().optional(),
        }).optional(),
        handler: async (p) => {
          assertOwnerSession('email.list', p?.sessionId);
          return { messages: getService().list(p?.folder, p?.limit ?? 50, p?.sessionId) };
        },
      });
      ctx.registerRpc({
        method: 'email.read',
        riskClass: 'admin',
        description: 'Read a single email (taints reading session on inbound mail)',
        inputSchema: z.object({ id: z.string().min(1), sessionId: z.string().optional() }),
        handler: async (p) => {
          assertOwnerSession('email.read', p.sessionId);
          return getService().read(p.id, p.sessionId);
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
            filename: z.string().min(1),
            contentType: z.string().min(1),
            contentBase64: z.string().min(1),
          })).optional(),
        }),
        handler: async (p) => getService().send(p),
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
          if (transport?.isNonOwnerSession?.(toolCtx?.sessionId ?? '')) {
            return {
              output: 'Refused email_list: non-owner / peer-exposed session cannot read private owner data.',
              isError: true,
            };
          }
          const p = input as { folder?: EmailFolder; limit?: number };
          const msgs = getService().list(p.folder, p.limit ?? 20, toolCtx.sessionId);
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
        activityLabel: (input) => `Reading email ${(input as { id?: string }).id ?? ''}`,
        execute: async (input, toolCtx) => {
          if (transport?.isNonOwnerSession?.(toolCtx?.sessionId ?? '')) {
            return {
              output: 'Refused email_read: non-owner / peer-exposed session cannot read private owner data.',
              isError: true,
            };
          }
          const p = input as { id: string };
          const m = getService().read(p.id, toolCtx.sessionId);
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
          if (transport?.isNonOwnerSession?.(toolCtx?.sessionId ?? '')) {
            return {
              output: 'Refused email_send: non-owner / peer-exposed session cannot send email on behalf of the owner.',
              isError: true,
            };
          }
          const p = input as { to: string; subject: string; body: string };
          const sent = await getService().send(p);
          return { output: `Sent email ${sent.id} to ${sent.toAddr} (subject: ${sent.subject})`, detail: sent.toAddr };
        },
      });
      ctx.registerRpc({
        method: 'email.thread.get',
        riskClass: 'admin',
        description: 'Read all messages in an email thread ordered chronologically',
        inputSchema: z.object({ threadId: z.string().min(1), sessionId: z.string().optional() }),
        handler: async (p) => {
          assertOwnerSession('email.thread.get', p.sessionId);
          return { messages: getService().getThread(p.threadId, p.sessionId) };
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
        handler: async (p) => getService().saveDraftAndSync(p),
      });
      ctx.registerRpc({
        method: 'email.drafts.sync',
        riskClass: 'admin',
        description: 'Sync a local email draft to the remote IMAP \\Drafts folder via APPEND',
        inputSchema: z.object({
          draftId: z.string().min(1),
          accountId: z.string().min(1).optional(),
        }),
        handler: async (p) => getService().syncDraftToImap(p.draftId, p.accountId),
      });
      ctx.registerRpc({
        method: 'email.drafts.delete',
        riskClass: 'admin',
        description: 'Delete a local email draft',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ deleted: getService().deleteDraft(p.id) }),
      });
      ctx.registerRpc({
        method: 'email.attachments.list',
        riskClass: 'admin',
        description: 'List attachments associated with an email (records untrusted exposure for inbound emails)',
        inputSchema: z.object({ emailId: z.string().min(1), sessionId: z.string().min(1).optional() }),
        handler: async (p) => {
          assertOwnerSession('email.attachments.list', p.sessionId);
          return { attachments: getService().listEmailAttachments(p.emailId, p.sessionId) };
        },
      });
      ctx.registerRpc({
        method: 'email.attachments.get',
        riskClass: 'admin',
        description: 'Download a stored email attachment (records untrusted exposure)',
        inputSchema: z.object({ attachmentId: z.string().min(1), sessionId: z.string().optional() }),
        handler: async (p) => {
          assertOwnerSession('email.attachments.get', p.sessionId);
          return getService().getAttachment(p.attachmentId, p.sessionId);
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
        handler: async (p): Promise<EmailAccountRecord> => getService().accounts.registerAccount({
          ...p,
          provider: p.provider as EmailAccountProvider,
          ...(p.credentials ? { credentials: p.credentials as EmailAccountCredentials } : {}),
        }),
      });
      ctx.registerRpc({
        method: 'email.accounts.list',
        riskClass: 'admin',
        description: 'List configured email accounts (metadata only; never returns credentials)',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ accounts: getService().accounts.listAccounts() }),
      });
      ctx.registerRpc({
        method: 'email.accounts.remove',
        riskClass: 'admin',
        description: 'Remove an email account and its encrypted credentials',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ removed: getService().accounts.removeAccount(p.id) }),
      });
      ctx.registerRpc({
        method: 'email.accounts.sync',
        riskClass: 'admin',
        description: 'Sync inbox delta for a registered multi-account email provider (Gmail historyId / MS Graph / IMAP)',
        inputSchema: z.object({ accountId: z.string().min(1), limit: z.number().int().min(1).max(50).optional() }),
        handler: async (p) => getService().syncAccount(p.accountId, p.limit ?? 20),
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
        handler: async (p) => getService().supervisor.addExpectation(p),
      });
      ctx.registerRpc({
        method: 'email.expectations.list',
        riskClass: 'admin',
        description: 'List inbound email triage expectations',
        inputSchema: z.object({ includeMatched: z.boolean().optional() }).optional(),
        handler: async (p) => ({ expectations: getService().supervisor.listExpectations(p?.includeMatched ?? false) }),
      });
      ctx.registerRpc({
        method: 'email.diagnoseRefusal',
        riskClass: 'admin',
        description: 'Diagnose an IMAP/SMTP server refusal line',
        inputSchema: z.object({ responseLine: z.string().min(1) }),
        handler: async (p) => getService().diagnoseImapRefusal(p.responseLine),
      });
      ctx.registerRpc({
        method: 'email.styleProfile',
        riskClass: 'admin',
        description: 'Classify the owner preferred email reply register from recent sent messages',
        inputSchema: z.object({ sampleLimit: z.number().int().min(1).max(20).optional() }).optional(),
        handler: async (p) => getService().classifyStyleProfile(p?.sampleLimit ?? 5),
      });
    },
    dispose() {
      service?.dispose();
      service = null;
    },
  });
}
