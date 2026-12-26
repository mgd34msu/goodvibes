import { randomUUID } from 'node:crypto';
import * as net from 'node:net';
import * as tls from 'node:tls';
import { unrefTimer } from '@goodvibes/contracts';
import { SILENCE_MS, type DnsLookupFn } from '@goodvibes/sandbox';
import {
  assertNoHeaderInjection,
  parseRecipients,
  SINGLE_EMAIL_RE,
  UNRESOLVED_MAIL_SECRET_REF_RE,
} from './headers-and-attachments.ts';
import { composeRfc5322Message } from './mime.ts';
import {
  connectPinnedMailSocket,
  createLineSocketReader,
  resolveSafeMailDestination,
} from './pinned-transport.ts';

/** Some servers let a sender wait before they answer. This is how long they may (RFC 5321, 4.5.3.2). */
const SMTP_ANSWER_MS = 5 * 60_000;

/** Real RFC 5321 SMTP client supporting implicit TLS (port 465) and mandatory STARTTLS (port 587). */
export async function sendViaSmtp(config: {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly pass: string;
  readonly from: string;
  /** One or several addresses, with or without names. */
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
  const { mailboxes, header: to } = parseRecipients(assertNoHeaderInjection(config.to, 'to'));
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
    io = createLineSocketReader(sock, { silenceMs: SMTP_ANSWER_MS, signal: config.signal });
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
          const timer = setTimeout(() => { cleanup(); upgraded.destroy(); reject(new Error('SMTP STARTTLS handshake timed out')); }, SILENCE_MS);
          unrefTimer(timer);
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
      io = createLineSocketReader(sock, { silenceMs: SMTP_ANSWER_MS, signal: config.signal });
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

    // Nothing is sent when one of them is refused, so that a second try reaches nobody twice.
    for (const { address } of mailboxes) {
      io.sendLine(`RCPT TO:<${address}>`);
      const rcptRes = await io.readSmtpResponse();
      if (rcptRes.code !== 250 && rcptRes.code !== 251) {
        throw new Error(`The mail was not sent: the mail server does not take the address ${address} (${rcptRes.code})`);
      }
    }

    io.sendLine('DATA');
    const dataRes = await io.readSmtpResponse();
    if (dataRes.code !== 354) throw new Error(`SMTP DATA failed (${dataRes.code})`);

    // RFC 5321 dot-stuffing (use full composed RFC 5322 message when provided so threading + attachments travel intact)
    const rawMsg = (config.rawRfc5322
      ?? composeRfc5322Message({ messageId: msgId, from: fromAddr, to, subject, body: config.body }).raw)
      .replace(/\r\n|\r|\n/g, '\r\n')
      .replace(/^\./gm, '..');
    await io.sendAll(Buffer.from(`${rawMsg}\r\n.\r\n`));
    const doneRes = await io.readSmtpResponse();
    if (doneRes.code !== 250) throw new Error(`SMTP message rejected (${doneRes.code})`);
    io.sendLine('QUIT');
    return { messageId: msgId };
  } finally {
    try { io?.detach(); } catch { /* ignore */ }
    try { sock.destroy(); } catch { /* ignore */ }
  }
}
