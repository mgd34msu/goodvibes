import { Database } from 'bun:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import * as net from 'node:net';
import * as tls from 'node:tls';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import type { ExposureTracker, UntrustedContentLedger } from '@goodvibes/policy';
import { redactLocalText } from '@goodvibes/redaction';
import { assertSafeServiceBaseUrlResolved, readBoundedJsonStrict } from '@goodvibes/sandbox';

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
}

export type EmailSenderFn = (msg: { readonly to: string; readonly subject: string; readonly body: string }) => Promise<{ readonly messageId: string }>;

export interface EmailTransportOptions {
  readonly secretResolver?: ((key: string) => string | undefined) | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly taintLedger?: UntrustedContentLedger | undefined;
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
        // Handle RFC 3501 `{N}` synchronized literals so body lines starting with the tag never truncate parsing
        const litMatch = /\{(\d+)\}$/.exec(line);
        if (litMatch) {
          const litBytes = Math.min(MAX_MAIL_LINE_BUFFER, Number.parseInt(litMatch[1]!, 10));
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

    const msgId = `<gv-${randomUUID()}@goodvibes.local>`;
    io.sendLine(`MAIL FROM:<${fromAddr}>`);
    const mailRes = await io.readSmtpResponse();
    if (mailRes.code !== 250) throw new Error(`SMTP MAIL FROM failed (${mailRes.code})`);

    io.sendLine(`RCPT TO:<${toAddr}>`);
    const rcptRes = await io.readSmtpResponse();
    if (rcptRes.code !== 250 && rcptRes.code !== 251) throw new Error(`SMTP RCPT TO failed (${rcptRes.code})`);

    io.sendLine('DATA');
    const dataRes = await io.readSmtpResponse();
    if (dataRes.code !== 354) throw new Error(`SMTP DATA failed (${dataRes.code})`);

    // RFC 5321 dot-stuffing (normalize CRLF, bare CR, and bare LF)
    const stuffedBody = config.body.replace(/\r\n|\r|\n/g, '\r\n').replace(/^\./gm, '..');
    const rfc5322 = [
      `Message-ID: ${msgId}`,
      `Date: ${new Date().toUTCString()}`,
      `From: ${fromAddr}`,
      `To: ${toAddr}`,
      `Subject: ${subject}`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      '',
      stuffedBody,
      '.',
    ].join('\r\n');
    sock.write(`${rfc5322}\r\n`);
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
    `);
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
  }): EmailMessageRecord {
    const id = `mail_${randomUUID().slice(0, 10)}`;
    const fromAddr = redactLocalText(assertNoHeaderInjection(input.fromAddr, 'fromAddr'));
    const toAddr = redactLocalText(assertNoHeaderInjection(input.toAddr, 'toAddr'));
    const subject = redactLocalText(assertNoHeaderInjection(input.subject, 'subject'));
    const body = redactLocalText(input.body);
    const receivedAt = input.receivedAt ?? Date.now();
    const externalKey = input.externalId ? `ext_${createHash('sha256').update(input.externalId).digest('base64url').slice(0, 32)}` : undefined;
    if (externalKey) {
      const existing = this.db.query<
        { id: string; folder: string; from_addr: string; to_addr: string; subject: string; body: string; received_at: number },
        [string]
      >('SELECT * FROM mod_emails WHERE id = ?').get(externalKey);
      if (existing) {
        return {
          id: existing.id,
          folder: existing.folder as EmailFolder,
          fromAddr: existing.from_addr,
          toAddr: existing.to_addr,
          subject: existing.subject,
          body: existing.body,
          receivedAt: existing.received_at,
        };
      }
    }
    const finalId = externalKey ?? id;
    this.db.query(
      'INSERT OR IGNORE INTO mod_emails (id, folder, from_addr, to_addr, subject, body, received_at) VALUES (?, \'inbox\', ?, ?, ?, ?, ?)',
    ).run(finalId, fromAddr, toAddr, subject, body, receivedAt);
    return { id: finalId, folder: 'inbox', fromAddr, toAddr, subject, body, receivedAt };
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
      { id: string; folder: string; from_addr: string; to_addr: string; subject: string; body: string; received_at: number },
      [string | null, string | null, number]
    >('SELECT * FROM mod_emails WHERE (? IS NULL OR folder = ?) ORDER BY received_at DESC LIMIT ?')
      .all(folder ?? null, folder ?? null, clampedLimit);
    return rows.map((r) => {
      if (sessionId && r.folder === 'inbox') {
        this.exposure?.record(sessionId, 'email', r.from_addr);
        this.transport?.taintLedger?.recordRead(sessionId, 'email', r.from_addr, `${r.subject}\n${r.body}`);
      }
      return {
        id: r.id,
        folder: r.folder as EmailFolder,
        fromAddr: r.from_addr,
        toAddr: r.to_addr,
        subject: r.subject,
        body: r.body,
        receivedAt: r.received_at,
      };
    });
  }

  /** Reading an inbound email marks the reading session as externally exposed (prompt-injection defense). */
  read(id: string, sessionId?: string): EmailMessageRecord {
    const r = this.db.query<
      { id: string; folder: string; from_addr: string; to_addr: string; subject: string; body: string; received_at: number },
      [string]
    >('SELECT * FROM mod_emails WHERE id = ?').get(id);
    if (!r) throw new Error(`Email not found: ${id}`);
    if (sessionId && r.folder === 'inbox') {
      this.exposure?.record(sessionId, 'email', r.from_addr);
      this.transport?.taintLedger?.recordRead(sessionId, 'email', r.from_addr, `${r.subject}\n${r.body}`);
    }
    return {
      id: r.id,
      folder: r.folder as EmailFolder,
      fromAddr: r.from_addr,
      toAddr: r.to_addr,
      subject: r.subject,
      body: r.body,
      receivedAt: r.received_at,
    };
  }

  async send(input: { readonly to: string; readonly subject: string; readonly body: string; readonly fromAddr?: string | undefined }): Promise<EmailMessageRecord> {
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

    let result: { readonly messageId: string } | undefined;
    if (this.sender) {
      result = await this.sender({ to: safeTo, subject: safeSubject, body: safeBody });
    } else {
      const gmailToken = this.lookup('GMAIL_ACCESS_TOKEN');
      const smtpHost = this.lookup('SMTP_HOST');
      const smtpUser = this.lookup('SMTP_USER');
      const smtpPass = this.lookup('SMTP_PASSWORD');
      if (gmailToken) {
        const fetchImpl = this.transport?.fetchImpl ?? fetch;
        const mime = `To: ${safeTo}\r\nSubject: ${safeSubject}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${safeBody}`;
        const raw = Buffer.from(mime, 'utf8').toString('base64url');
        const resp = await fetchImpl('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
          method: 'POST',
          headers: { authorization: `Bearer ${gmailToken}`, 'content-type': 'application/json' },
          signal: AbortSignal.timeout(15_000),
          body: JSON.stringify({ raw }),
        });
        if (!resp.ok) throw new Error(`Gmail send failed: HTTP ${resp.status}`);
        const sentData = (await readBoundedJsonStrict(resp, 64 * 1024, 'Gmail send')) as { id?: string };
        result = { messageId: sentData.id ?? `gmail_${randomUUID().slice(0, 8)}` };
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
        });
      }
    }

    const rowId = `sent_${randomUUID().slice(0, 10)}`;
    const receivedAt = Date.now();
    this.db.query(
      'INSERT INTO mod_emails (id, folder, from_addr, to_addr, subject, body, received_at) VALUES (?, \'sent\', ?, ?, ?, ?, ?)',
    ).run(rowId, safeFrom, safeTo, safeSubject, safeBody, receivedAt);
    return {
      id: rowId,
      folder: 'sent',
      fromAddr: safeFrom,
      toAddr: safeTo,
      subject: safeSubject,
      body: safeBody,
      receivedAt,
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
      capabilities: ['email.ingest', 'email.sync', 'email.list', 'email.read', 'email.send'],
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
        description: 'Send an outbound email via SMTP/Gmail/relay and store in Sent folder',
        inputSchema: z.object({
          to: z.string().trim().min(1),
          subject: z.string().trim().min(1),
          body: z.string(),
          fromAddr: z.string().trim().optional(),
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
    },
  });
}
