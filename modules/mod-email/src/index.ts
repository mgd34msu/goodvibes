import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import * as net from 'node:net';
import * as tls from 'node:tls';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import type { JudgmentPort } from '@goodvibes/judgment';
import type { ExposureTracker, UntrustedContentLedger } from '@goodvibes/policy';
import { redactLocalText } from '@goodvibes/redaction';
import { assertSafeServiceBaseUrlResolved, readBoundedJsonStrict } from '@goodvibes/sandbox';
import {
  EmailAccountRegistry,
  type EmailAccountCredentials,
  type EmailAccountProvider,
  type EmailAccountRecord,
  type EmailSecretStorePort,
} from './accounts.ts';
import { imapRefusalReadingBattery } from './batteries.ts';
import { InboundMailSupervisor, type InboundTriageNotice } from './inbound-supervisor.ts';
import { composeRfc5322Message, decodeRfc2047, type MimeAttachmentSpec } from './mime.ts';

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
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly taintLedger?: UntrustedContentLedger | undefined;
  readonly judgmentPort?: (() => JudgmentPort | undefined) | undefined;
  readonly onTriageNotice?: ((notice: InboundTriageNotice) => void) | undefined;
}

const VALID_FOLDERS = new Set<EmailFolder>(['inbox', 'sent', 'drafts']);
const SINGLE_EMAIL_RE = /^[^\s@<>(),;:"\\]+@[^\s@<>(),;:"\\]+\.[^\s@<>(),;:"\\]+$/;

function assertNoHeaderInjection(value: string, label: string): string {
  if (/[\r\n\0]/.test(value)) {
    throw new Error(`Invalid control character in email ${label}`);
  }
  return value.trim();
}

async function assertSafeMailHostResolved(host: string, label: string): Promise<string> {
  const clean = host.trim();
  if (!clean || /[\s/\\@:]/.test(clean)) {
    throw new Error(`Invalid or blocked ${label} host: "${clean}"`);
  }
  await assertSafeServiceBaseUrlResolved(`https://${clean}`, `${label} host`);
  return clean;
}

const MAX_MAIL_LINE_BUFFER = 256 * 1024;

/** Read SMTP/IMAP protocol responses safely with bounded buffers, timeouts, and clean listener detachment for STARTTLS. */
function createLineSocketReader(sock: net.Socket | tls.TLSSocket): {
  readSmtpResponse: () => Promise<{ code: number; lines: string[] }>;
  readImapUntilTag: (tag: string) => Promise<string[]>;
  sendLine: (line: string) => void;
  detach: () => void;
} {
  let buffer = Buffer.alloc(0);
  const waiters: Array<() => void> = [];
  let closed = false;
  let overflowed = false;

  const notify = (): void => {
    while (waiters.length > 0) waiters.shift()!();
  };
  const onData = (chunk: Buffer | string): void => {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    if (buffer.length + buf.length > MAX_MAIL_LINE_BUFFER) {
      overflowed = true;
      closed = true;
      sock.destroy();
      notify();
      return;
    }
    buffer = Buffer.concat([buffer, buf]);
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
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Mail server timed out')), 15_000);
      waiters.push(() => { clearTimeout(timer); resolve(); });
    });
  };

  const nextLine = async (): Promise<string> => {
    while (true) {
      const crlf = buffer.indexOf('\r\n');
      if (crlf !== -1) {
        const line = buffer.subarray(0, crlf).toString('utf8');
        buffer = buffer.subarray(crlf + 2);
        return line;
      }
      const lf = buffer.indexOf(0x0a);
      if (lf !== -1) {
        const line = buffer.subarray(0, lf).toString('utf8');
        buffer = buffer.subarray(lf + 1);
        return line;
      }
      await waitMore();
    }
  };

  const readExactBytes = async (count: number): Promise<string> => {
    while (buffer.length < count) {
      await waitMore();
    }
    const out = buffer.subarray(0, count).toString('utf8');
    buffer = buffer.subarray(count);
    return out;
  };

  return {
    detach() {
      sock.off('data', onData);
      sock.off('close', onClose);
      sock.off('error', onError);
    },
    sendLine(line: string) {
      if (/[\r\n\0]/.test(line)) {
        throw new Error('Invalid control character in mail protocol command');
      }
      sock.write(`${line}\r\n`);
    },
    async readSmtpResponse() {
      const lines: string[] = [];
      let code = 0;
      while (true) {
        const line = await nextLine();
        lines.push(line);
        const m = /^(\d{3})([ -])/.exec(line);
        if (m) {
          code = Number.parseInt(m[1]!, 10);
          if (m[2] === ' ') return { code, lines };
        }
      }
    },
    async readImapUntilTag(tag: string) {
      const lines: string[] = [];
      while (true) {
        const line = await nextLine();
        lines.push(line);
        // Handle RFC 3501 `{N}` synchronized literals; refuse oversized literals instead of desyncing byte stream
        const litMatch = /\{(\d+)\}$/.exec(line);
        if (litMatch) {
          const litBytes = Number.parseInt(litMatch[1]!, 10);
          if (litBytes > MAX_MAIL_LINE_BUFFER) {
            throw new Error(`IMAP literal size ${litBytes} exceeds max buffer limit (${MAX_MAIL_LINE_BUFFER} bytes)`);
          }
          if (litBytes > 0) {
            const literal = await readExactBytes(litBytes);
            for (const sub of literal.replace(/\r\n/g, '\n').split('\n')) {
              lines.push(sub);
            }
          }
          continue;
        }
        if (line.startsWith(`${tag} `)) return lines;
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
}): Promise<{ readonly messageId: string }> {
  const host = await assertSafeMailHostResolved(config.host, 'SMTP');
  const fromAddr = assertNoHeaderInjection(config.from, 'from');
  const toAddr = assertNoHeaderInjection(config.to, 'to');
  const subject = assertNoHeaderInjection(config.subject, 'subject');
  if (!SINGLE_EMAIL_RE.test(fromAddr)) throw new Error('Invalid SMTP sender address');
  if (!SINGLE_EMAIL_RE.test(toAddr)) throw new Error('Invalid SMTP recipient address');
  const port = Math.max(1, Math.min(65535, Math.floor(config.port)));
  const useImplicitTls = port === 465;

  let sock: net.Socket | tls.TLSSocket = useImplicitTls
    ? tls.connect({ host, port, servername: host, rejectUnauthorized: true })
    : net.connect({ host, port });

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { sock.destroy(); reject(new Error('SMTP connect timed out')); }, 12_000);
    sock.once(useImplicitTls ? 'secureConnect' : 'connect', () => { clearTimeout(timer); resolve(); });
    sock.once('error', (err: Error) => { clearTimeout(timer); reject(err); });
  });

  try {
    let io = createLineSocketReader(sock);
    const greet = await io.readSmtpResponse();
    if (greet.code !== 220) throw new Error(`SMTP greeting failed (${greet.code})`);

    io.sendLine('EHLO goodvibes.local');
    let ehlo = await io.readSmtpResponse();
    if (ehlo.code !== 250) throw new Error(`SMTP EHLO failed (${ehlo.code})`);

    if (!useImplicitTls) {
      if (!ehlo.lines.some((l) => /STARTTLS/i.test(l))) {
        throw new Error('SMTP server does not advertise STARTTLS; refusing cleartext authentication');
      }
      io.sendLine('STARTTLS');
      const st = await io.readSmtpResponse();
      if (st.code !== 220) throw new Error(`SMTP STARTTLS failed (${st.code})`);
      // Detach raw socket listeners BEFORE TLS handshake so TLS records are never stolen
      io.detach();
      const upgraded = tls.connect({ socket: sock, servername: host, rejectUnauthorized: true });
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

/** Real RFC 3501 IMAP-over-TLS reader fetching recent inbox messages. */
export async function fetchRecentViaImap(config: {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly pass: string;
  readonly limit?: number | undefined;
}): Promise<Array<{ readonly fromAddr: string; readonly toAddr: string; readonly subject: string; readonly body: string }>> {
  const host = await assertSafeMailHostResolved(config.host, 'IMAP');
  const port = Math.max(1, Math.min(65535, Math.floor(config.port || 993)));
  const sock = tls.connect({ host, port, servername: host, rejectUnauthorized: true });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { sock.destroy(); reject(new Error('IMAP connect timed out')); }, 12_000);
    sock.once('secureConnect', () => { clearTimeout(timer); resolve(); });
    sock.once('error', (err: Error) => { clearTimeout(timer); reject(err); });
  });

  try {
    const io = createLineSocketReader(sock);
    const quoteImap = (s: string, label: string): string => {
      if (/[\r\n\0]/.test(s)) throw new Error(`Invalid control character in IMAP ${label}`);
      return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
    };
    io.sendLine(`A1 LOGIN ${quoteImap(config.user, 'user')} ${quoteImap(config.pass, 'pass')}`);
    const loginLines = await io.readImapUntilTag('A1');
    if (!/^A1 OK\b/i.test(loginLines[loginLines.length - 1] ?? '')) throw new Error('IMAP LOGIN failed');

    io.sendLine('A2 SELECT INBOX');
    const selLines = await io.readImapUntilTag('A2');
    let existsCount = 0;
    for (const l of selLines) {
      const m = /^\*\s+(\d+)\s+EXISTS\b/i.exec(l);
      if (m) existsCount = Number.parseInt(m[1]!, 10);
    }
    if (existsCount === 0) {
      io.sendLine('A9 LOGOUT');
      return [];
    }
    const maxFetch = Math.max(1, Math.min(25, config.limit ?? 10));
    const startSeq = Math.max(1, existsCount - maxFetch + 1);
    io.sendLine(`A3 FETCH ${startSeq}:${existsCount} (BODY.PEEK[HEADER.FIELDS (FROM TO SUBJECT)] BODY.PEEK[TEXT]<0.4096>)`);
    const fetchLines = await io.readImapUntilTag('A3');
    io.sendLine('A9 LOGOUT');

    const messages: Array<{ fromAddr: string; toAddr: string; subject: string; body: string }> = [];
    let current = { fromAddr: '', toAddr: config.user, subject: '(no subject)', body: '' };
    let inBody = false;
    for (const line of fetchLines) {
      if (/^\*\s+\d+\s+FETCH\b/i.test(line)) {
        if (current.fromAddr || current.body) messages.push(current);
        current = { fromAddr: '', toAddr: config.user, subject: '(no subject)', body: '' };
        inBody = false;
        continue;
      }
      if (!inBody) {
        if (/^From:\s*/i.test(line)) current.fromAddr = line.replace(/^From:\s*/i, '').trim();
        else if (/^To:\s*/i.test(line)) current.toAddr = line.replace(/^To:\s*/i, '').trim();
        else if (/^Subject:\s*/i.test(line)) current.subject = line.replace(/^Subject:\s*/i, '').trim();
        else if (/BODY\[TEXT\]/i.test(line)) inBody = true;
      } else if (!/^A3\s+(?:OK|NO|BAD)\b/i.test(line) && line !== ')') {
        current.body += (current.body ? '\n' : '') + line;
      }
    }
    if (current.fromAddr || current.body) messages.push(current);
    return messages.filter((m) => Boolean(m.fromAddr || m.body));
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
    this.accounts = new EmailAccountRegistry(this.db, this.transport?.secretStore, this.transport?.fetchImpl ?? fetch);
    this.supervisor = new InboundMailSupervisor(this.db, this.transport?.onTriageNotice);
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

  private lookup(key: string): string | undefined {
    const env = this.transport?.env ?? process.env;
    return this.transport?.secretResolver?.(key)?.trim() || env[key]?.trim() || undefined;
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
    const id = `mail_${randomUUID().slice(0, 10)}`;
    const fromAddr = redactLocalText(assertNoHeaderInjection(decodeRfc2047(input.fromAddr), 'fromAddr'));
    const toAddr = redactLocalText(assertNoHeaderInjection(decodeRfc2047(input.toAddr), 'toAddr'));
    const subject = redactLocalText(assertNoHeaderInjection(decodeRfc2047(input.subject), 'subject'));
    const body = redactLocalText(input.body);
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
    const normalizedSubj = subject.replace(/^(?:re|fwd?):\s*/i, '').trim().toLowerCase();
    const derivedThreadId = input.threadId
      ?? (input.inReplyTo
        ? (this.db.query<{ thread_id: string | null }, [string]>('SELECT thread_id FROM mod_emails WHERE message_id = ? LIMIT 1').get(input.inReplyTo)?.thread_id
          ?? `thr_${createHash('sha256').update(input.inReplyTo).digest('base64url').slice(0, 12)}`)
        : `thr_${createHash('sha256').update(normalizedSubj || finalId).digest('base64url').slice(0, 12)}`);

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
      input.messageId ?? null,
      input.inReplyTo ?? null,
      input.references ?? null,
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
    const filename = redactLocalText(assertNoHeaderInjection(att.filename, 'attachment filename'));
    const contentType = assertNoHeaderInjection(att.contentType || 'application/octet-stream', 'attachment content-type');
    const cleanB64 = att.contentBase64.replace(/\s+/g, '');
    const sizeBytes = Buffer.from(cleanB64, 'base64').byteLength;
    const createdAt = Date.now();
    this.db.query(
      'INSERT INTO mod_email_attachments (id, email_id, filename, content_type, size_bytes, content_base64, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(id, emailId, filename, contentType, sizeBytes, cleanB64, createdAt);
    return { id, emailId, filename, contentType, sizeBytes, contentBase64: cleanB64, createdAt };
  }

  listEmailAttachments(emailId: string): Array<Omit<StoredEmailAttachment, 'contentBase64'>> {
    return this.db.query<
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
  }

  getAttachment(attachmentId: string, sessionId?: string): StoredEmailAttachment {
    const r = this.db.query<
      { id: string; email_id: string; filename: string; content_type: string; size_bytes: number; content_base64: string; created_at: number },
      [string]
    >('SELECT * FROM mod_email_attachments WHERE id = ?').get(attachmentId);
    if (!r) throw new Error(`Email attachment not found: ${attachmentId}`);
    if (sessionId) {
      this.exposure?.record(sessionId, 'email', `attachment:${r.filename}`);
      this.transport?.taintLedger?.recordRead(sessionId, 'email', `attachment:${r.filename}`, r.filename);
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
        this.transport?.taintLedger?.recordRead(sessionId, 'email', r.from_addr, `${r.subject}\n${r.body}`);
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
    const id = input.id?.trim() || `draft_${randomUUID().slice(0, 10)}`;
    const fromAddr = redactLocalText(assertNoHeaderInjection(input.fromAddr ?? 'operator@local.invalid', 'fromAddr'));
    const toAddr = redactLocalText(assertNoHeaderInjection(input.toAddr, 'toAddr'));
    const subject = redactLocalText(assertNoHeaderInjection(input.subject, 'subject'));
    const body = redactLocalText(input.body);
    const now = Date.now();
    const existingRow = this.db.query<{ folder: string }, [string]>('SELECT folder FROM mod_emails WHERE id = ?').get(id);
    if (existingRow && existingRow.folder !== 'drafts') {
      throw new Error(`Refused saving draft over non-draft email "${id}" (folder: "${existingRow.folder}")`);
    }
    this.db.query(
      `INSERT INTO mod_emails (id, folder, from_addr, to_addr, subject, body, received_at, account_id, in_reply_to, references_hdr, flags_json)
       VALUES (?, 'drafts', ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         to_addr = excluded.to_addr,
         subject = excluded.subject,
         body = excluded.body,
         received_at = excluded.received_at,
         in_reply_to = excluded.in_reply_to,
         references_hdr = excluded.references_hdr
       WHERE mod_emails.folder = 'drafts'`,
    ).run(id, fromAddr, toAddr, subject, body, now, input.accountId ?? 'default', input.inReplyTo ?? null, input.references ?? null, JSON.stringify(['\\Draft']));
    return this.readRawRow(id)!;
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
    const fetched = await fetchRecentViaImap({
      host: account.imapHost,
      port: account.imapPort ?? 993,
      user: creds.username,
      pass: creds.password,
      limit,
    });
    for (const m of fetched) {
      const externalId = `imap:${accountId}:${m.fromAddr}|${m.subject}|${m.body.slice(0, 256)}`;
      const extKey = `ext_${createHash('sha256').update(externalId).digest('base64url').slice(0, 32)}`;
      const before = this.db.query<{ c: number }, [string]>('SELECT COUNT(*) AS c FROM mod_emails WHERE id = ?').get(extKey)?.c ?? 0;
      this.ingestInbound({ externalId, accountId, ...m });
      if (before === 0) synced += 1;
    }
    return { synced, provider: 'imap-smtp' };
  }

  async diagnoseImapRefusal(responseLine: string): Promise<{ readonly cause: string; readonly evaluatedBy: 'deterministic' | 'system-one' }> {
    const lower = responseLine.toLowerCase();
    if (/application-specific password|app password/.test(lower)) return { cause: 'app_password_required', evaluatedBy: 'deterministic' };
    if (/xoauth2|invalid credentials.*oauth|token expired/.test(lower)) return { cause: 'oauth_expired', evaluatedBy: 'deterministic' };
    if (/too many|simultaneous connections|throttl|rate limit|unavailable/.test(lower)) return { cause: 'rate_limited', evaluatedBy: 'deterministic' };
    if (/nonexistent|mailbox.*not found|trycreate/.test(lower)) return { cause: 'mailbox_missing', evaluatedBy: 'deterministic' };
    const port = this.transport?.judgmentPort?.();
    if (port) {
      const run = await imapRefusalReadingBattery.run(port, { response: responseLine.slice(0, 1000) }, { site: 'mod-email.imap-refusal' });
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
      const listResp = await fetchImpl(`https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=${Math.min(25, Math.max(1, limit))}`, {
        headers: { authorization: `Bearer ${gmailToken}` },
        signal: AbortSignal.timeout(15_000),
      });
      if (!listResp.ok) throw new Error(`Gmail list failed: HTTP ${listResp.status}`);
      const listData = (await readBoundedJsonStrict(listResp, 256 * 1024, 'Gmail list')) as { messages?: Array<{ id?: string }> };
      let synced = 0;
      for (const item of listData.messages ?? []) {
        if (!item.id) continue;
        const msgResp = await fetchImpl(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(item.id)}?format=metadata`, {
          headers: { authorization: `Bearer ${gmailToken}` },
          signal: AbortSignal.timeout(15_000),
        });
        if (!msgResp.ok) continue;
        const msg = (await readBoundedJsonStrict(msgResp, 256 * 1024, 'Gmail message')) as {
          snippet?: string;
          payload?: { headers?: Array<{ name?: string; value?: string }> };
        };
        const headers = msg.payload?.headers ?? [];
        const hdr = (n: string): string => headers.find((h) => h.name?.toLowerCase() === n)?.value ?? '';
        const externalId = `gmail_${item.id}`;
        const extKey = `ext_${createHash('sha256').update(externalId).digest('base64url').slice(0, 32)}`;
        const beforeCount = this.db.query<{ c: number }, [string]>('SELECT COUNT(*) AS c FROM mod_emails WHERE id = ?').get(extKey)?.c ?? 0;
        this.ingestInbound({
          externalId,
          fromAddr: hdr('from') || 'unknown@gmail.com',
          toAddr: hdr('to') || 'me@gmail.com',
          subject: hdr('subject') || '(no subject)',
          body: msg.snippet ?? '',
        });
        if (beforeCount === 0) synced += 1;
      }
      return { synced, provider: 'gmail' };
    }

    const imapHost = this.lookup('IMAP_HOST');
    const imapUser = this.lookup('IMAP_USER');
    const imapPass = this.lookup('IMAP_PASSWORD');
    if (imapHost && imapUser && imapPass) {
      const imapPort = Number.parseInt(this.lookup('IMAP_PORT') ?? '993', 10) || 993;
      const fetched = await fetchRecentViaImap({ host: imapHost, port: imapPort, user: imapUser, pass: imapPass, limit });
      let synced = 0;
      for (const m of fetched) {
        const externalId = `imap:${imapHost}:${m.fromAddr}|${m.subject}|${m.body.slice(0, 256)}`;
        const extKey = `ext_${createHash('sha256').update(externalId).digest('base64url').slice(0, 32)}`;
        const beforeCount = this.db.query<{ c: number }, [string]>('SELECT COUNT(*) AS c FROM mod_emails WHERE id = ?').get(extKey)?.c ?? 0;
        this.ingestInbound({
          externalId,
          fromAddr: m.fromAddr || 'unknown@imap',
          toAddr: m.toAddr || imapUser,
          subject: m.subject || '(no subject)',
          body: m.body,
        });
        if (beforeCount === 0) synced += 1;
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
        this.transport?.taintLedger?.recordRead(sessionId, 'email', r.from_addr, `${r.subject}\n${r.body}`);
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
      this.transport?.taintLedger?.recordRead(sessionId, 'email', r.from_addr, `${r.subject}\n${r.body}`);
    }
    return this.mapEmailRow(r);
  }

  async send(input: {
    readonly to: string;
    readonly subject: string;
    readonly body: string;
    readonly fromAddr?: string | undefined;
    readonly inReplyTo?: string | undefined;
    readonly references?: readonly string[] | undefined;
    readonly attachments?: readonly MimeAttachmentSpec[] | undefined;
  }): Promise<EmailMessageRecord> {
    const rawTo = assertNoHeaderInjection(input.to, 'to');
    if (!SINGLE_EMAIL_RE.test(rawTo)) {
      throw new Error(`Invalid recipient email: "${redactLocalText(rawTo)}"`);
    }
    const configuredFrom = this.lookup('SMTP_FROM') ?? this.lookup('SMTP_USER');
    const rawFrom = input.fromAddr !== undefined ? assertNoHeaderInjection(input.fromAddr, 'fromAddr') : (configuredFrom || 'operator@local.invalid');
    if (input.fromAddr !== undefined && !SINGLE_EMAIL_RE.test(rawFrom)) {
      throw new Error(`Invalid sender email: "${redactLocalText(rawFrom)}"`);
    }
    const rawSubject = assertNoHeaderInjection(input.subject, 'subject');
    if (!rawSubject) throw new Error('Email subject cannot be empty');

    const safeTo = redactLocalText(rawTo);
    const safeFrom = redactLocalText(rawFrom || 'operator@local');
    const safeSubject = redactLocalText(rawSubject);
    const safeBody = redactLocalText(input.body);
    const composed = composeRfc5322Message({
      from: safeFrom,
      to: safeTo,
      subject: safeSubject,
      body: safeBody,
      ...(input.inReplyTo ? { inReplyTo: input.inReplyTo } : {}),
      ...(input.references ? { references: input.references } : {}),
      ...(input.attachments ? { attachments: input.attachments } : {}),
    });

    let result: { readonly messageId: string } | undefined;
    if (this.sender) {
      result = await this.sender({
        to: safeTo,
        subject: safeSubject,
        body: safeBody,
        ...(input.inReplyTo ? { inReplyTo: input.inReplyTo } : {}),
        ...(input.references ? { references: input.references } : {}),
        ...(input.attachments ? { attachments: input.attachments } : {}),
      });
    } else {
      const gmailToken = this.lookup('GMAIL_ACCESS_TOKEN');
      const smtpHost = this.lookup('SMTP_HOST');
      const smtpUser = this.lookup('SMTP_USER');
      const smtpPass = this.lookup('SMTP_PASSWORD');
      if (gmailToken) {
        const fetchImpl = this.transport?.fetchImpl ?? fetch;
        const raw = Buffer.from(composed.raw, 'utf8').toString('base64url');
        const resp = await fetchImpl('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
          method: 'POST',
          headers: { authorization: `Bearer ${gmailToken}`, 'content-type': 'application/json' },
          signal: AbortSignal.timeout(15_000),
          body: JSON.stringify({ raw }),
        });
        if (!resp.ok) throw new Error(`Gmail send failed: HTTP ${resp.status}`);
        const sentData = (await readBoundedJsonStrict(resp, 64 * 1024, 'Gmail send')) as { id?: string };
        result = { messageId: sentData.id ?? composed.messageId };
      } else if (smtpHost && smtpUser && smtpPass) {
        const smtpPort = Number.parseInt(this.lookup('SMTP_PORT') ?? '587', 10) || 587;
        result = await sendViaSmtp({
          host: smtpHost,
          port: smtpPort,
          user: smtpUser,
          pass: smtpPass,
          from: safeFrom,
          to: safeTo,
          subject: safeSubject,
          body: safeBody,
          rawRfc5322: composed.raw,
          messageId: composed.messageId,
        });
      }
    }

    const rowId = `sent_${randomUUID().slice(0, 10)}`;
    const receivedAt = Date.now();
    const refsStr = input.references?.join(' ') ?? null;
    const threadId = input.inReplyTo
      ? (this.db.query<{ thread_id: string | null }, [string]>('SELECT thread_id FROM mod_emails WHERE message_id = ? LIMIT 1').get(input.inReplyTo)?.thread_id
        ?? `thr_${createHash('sha256').update(input.inReplyTo).digest('base64url').slice(0, 12)}`)
      : `thr_${createHash('sha256').update(safeSubject.replace(/^(?:re|fwd?):\s*/i, '').trim().toLowerCase() || rowId).digest('base64url').slice(0, 12)}`;
    this.db.query(
      `INSERT INTO mod_emails (id, folder, from_addr, to_addr, subject, body, received_at, thread_id, message_id, in_reply_to, references_hdr)
       VALUES (?, 'sent', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(rowId, safeFrom, safeTo, safeSubject, safeBody, receivedAt, threadId, composed.messageId, input.inReplyTo ?? null, refsStr);
    if (input.attachments) {
      for (const att of input.attachments) this.storeAttachment(rowId, att);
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
      ...(input.inReplyTo ? { inReplyTo: input.inReplyTo } : {}),
      ...(refsStr ? { references: refsStr } : {}),
      ...(result?.messageId ? { relayMessageId: redactLocalText(result.messageId) } : {}),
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
        'email.thread.get', 'email.drafts.save', 'email.drafts.delete',
        'email.attachments.list', 'email.attachments.get',
        'email.accounts.register', 'email.accounts.list', 'email.accounts.remove', 'email.accounts.sync',
        'email.expectations.add', 'email.expectations.list', 'email.diagnoseRefusal',
      ],
    },
    setup(ctx) {
      getService();
      ctx.registerRpc({
        method: 'email.ingest',
        riskClass: 'write',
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
        riskClass: 'network',
        description: 'Sync recent inbox messages via configured IMAP or Gmail REST API',
        inputSchema: z.object({ limit: z.number().int().min(1).max(25).optional() }).optional(),
        handler: async (p) => getService().syncInbound(p?.limit ?? 10),
      });
      ctx.registerRpc({
        method: 'email.list',
        riskClass: 'read',
        description: 'List email messages by folder (taints session on inbox exposure)',
        inputSchema: z.object({
          folder: z.enum(['inbox', 'sent', 'drafts']).optional(),
          limit: z.number().int().positive().max(200).optional(),
          sessionId: z.string().optional(),
        }).optional(),
        handler: async (p) => ({ messages: getService().list(p?.folder, p?.limit ?? 50, p?.sessionId) }),
      });
      ctx.registerRpc({
        method: 'email.read',
        riskClass: 'read',
        description: 'Read a single email (taints reading session on inbound mail)',
        inputSchema: z.object({ id: z.string().min(1), sessionId: z.string().optional() }),
        handler: async (p) => getService().read(p.id, p.sessionId),
      });
      ctx.registerRpc({
        method: 'email.send',
        riskClass: 'network',
        description: 'Send an outbound email via SMTP/Gmail/relay (supports threading & attachments) and store in Sent folder',
        inputSchema: z.object({
          to: z.string().trim().min(1),
          subject: z.string().trim().min(1),
          body: z.string(),
          fromAddr: z.string().trim().optional(),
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
        activityLabel: (input) => `Sending email to ${(input as { to?: string }).to ?? ''}`,
        execute: async (input) => {
          const p = input as { to: string; subject: string; body: string };
          const sent = await getService().send(p);
          return { output: `Sent email ${sent.id} to ${sent.toAddr} (subject: ${sent.subject})`, detail: sent.toAddr };
        },
      });
      ctx.registerRpc({
        method: 'email.thread.get',
        riskClass: 'read',
        description: 'Read all messages in an email thread ordered chronologically',
        inputSchema: z.object({ threadId: z.string().min(1), sessionId: z.string().optional() }),
        handler: async (p) => ({ messages: getService().getThread(p.threadId, p.sessionId) }),
      });
      ctx.registerRpc({
        method: 'email.drafts.save',
        riskClass: 'write',
        description: 'Create or update a local email draft',
        inputSchema: z.object({
          id: z.string().optional(),
          toAddr: z.string().min(1),
          subject: z.string().min(1),
          body: z.string(),
          fromAddr: z.string().optional(),
          inReplyTo: z.string().optional(),
          references: z.string().optional(),
          accountId: z.string().optional(),
        }),
        handler: async (p) => getService().saveDraft(p),
      });
      ctx.registerRpc({
        method: 'email.drafts.delete',
        riskClass: 'write',
        description: 'Delete a local email draft',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ deleted: getService().deleteDraft(p.id) }),
      });
      ctx.registerRpc({
        method: 'email.attachments.list',
        riskClass: 'read',
        description: 'List attachments associated with an email',
        inputSchema: z.object({ emailId: z.string().min(1) }),
        handler: async (p) => ({ attachments: getService().listEmailAttachments(p.emailId) }),
      });
      ctx.registerRpc({
        method: 'email.attachments.get',
        riskClass: 'read',
        description: 'Download a stored email attachment (records untrusted exposure)',
        inputSchema: z.object({ attachmentId: z.string().min(1), sessionId: z.string().optional() }),
        handler: async (p) => getService().getAttachment(p.attachmentId, p.sessionId),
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
          imapPort: z.number().int().optional(),
          smtpHost: z.string().optional(),
          smtpPort: z.number().int().optional(),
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
        riskClass: 'read',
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
        riskClass: 'network',
        description: 'Sync inbox delta for a registered multi-account email provider (Gmail historyId / MS Graph / IMAP)',
        inputSchema: z.object({ accountId: z.string().min(1), limit: z.number().int().min(1).max(50).optional() }),
        handler: async (p) => getService().syncAccount(p.accountId, p.limit ?? 20),
      });
      ctx.registerRpc({
        method: 'email.expectations.add',
        riskClass: 'write',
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
        riskClass: 'read',
        description: 'List inbound email triage expectations',
        inputSchema: z.object({ includeMatched: z.boolean().optional() }).optional(),
        handler: async (p) => ({ expectations: getService().supervisor.listExpectations(p?.includeMatched ?? false) }),
      });
      ctx.registerRpc({
        method: 'email.diagnoseRefusal',
        riskClass: 'read',
        description: 'Diagnose an IMAP/SMTP server refusal line',
        inputSchema: z.object({ responseLine: z.string().min(1) }),
        handler: async (p) => getService().diagnoseImapRefusal(p.responseLine),
      });
    },
    dispose() {
      service?.dispose();
      service = null;
    },
  });
}
