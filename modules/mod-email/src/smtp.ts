import * as net from 'node:net';
import * as tls from 'node:tls';
import { firstChars, unrefTimer } from '@goodvibes/contracts';
import { SILENCE_MS, type DnsLookupFn } from '@goodvibes/sandbox';
import {
  assertNoHeaderInjection,
  parseRecipients,
  SINGLE_EMAIL_RE,
  UNRESOLVED_MAIL_SECRET_REF_RE,
} from './headers-and-attachments.ts';
import { assertFits, MailEndUnknownError } from './mail-handover.ts';
import { composeRfc5322Message, type ComposedMail } from './mime.ts';
import {
  connectPinnedMailSocket,
  createLineSocketReader,
  resolveSafeMailDestination,
} from './pinned-transport.ts';

/** Some servers let a sender wait before they answer. This is how long they may (RFC 5321, 4.5.3.2). */
const SMTP_ANSWER_MS = 5 * 60_000;

/** The server refused the mail itself, for the reason it gives. */
function notTaken({ code, lines }: { readonly code: number; readonly lines: readonly string[] }): Error {
  const reason = firstChars(lines.map((line) => line.slice(4).trim()).filter(Boolean).join(' '), 400);
  return new Error(`The mail server did not take the mail: ${reason ? `${reason} (${code})` : code}`);
}

/** A line with nothing but a dot would end the mail (RFC 5321, 4.5.2). */
function* withDoubledDots(pieces: Iterable<string>): Generator<string> {
  for (const piece of pieces) yield piece.replace(/^\./gm, '..');
}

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
  /** The whole mail, with its files and what it answers. Without it one is made of the rest. */
  readonly mail?: ComposedMail | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly socketFactory?: ((host: string, port: number, implicitTls: boolean) => Promise<net.Socket | tls.TLSSocket>) | undefined;
  readonly signal?: AbortSignal | undefined;
  /** Comes before the server gets the end of the mail, with which it takes it. */
  readonly onLastStep?: (() => void | Promise<void>) | undefined;
}): Promise<{ readonly messageId: string }> {
  const resolved = !config.socketFactory || config.dnsLookupFn
    ? await resolveSafeMailDestination(config.host, 'SMTP', config.dnsLookupFn)
    : { host: config.host.trim(), addresses: [] as readonly string[] };
  const host = resolved.host;
  const fromAddr = assertNoHeaderInjection(config.from, 'from');
  const { mailboxes, header: to } = parseRecipients(assertNoHeaderInjection(config.to, 'to'));
  const subject = assertNoHeaderInjection(config.subject, 'subject');
  const mail = config.mail ?? composeRfc5322Message({ from: fromAddr, to, subject, body: config.body });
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

    // RFC 1870. Without a number, or with 0, the server sets no limit.
    const size = ehlo.lines.map((line) => /^250[ -]SIZE\b *(\d*)/i.exec(line)).find((found) => found !== null);
    if (Number(size?.[1])) assertFits('The mail server', mail, Number(size?.[1]));

    const authPlain = Buffer.from(`\u0000${config.user}\u0000${config.pass}`, 'utf8').toString('base64');
    io.sendLine(`AUTH PLAIN ${authPlain}`);
    const authRes = await io.readSmtpResponse();
    if (authRes.code !== 235) throw new Error(`SMTP AUTH failed (${authRes.code})`);

    // Also told how large the mail is, the server can refuse it before it is sent.
    io.sendLine(`MAIL FROM:<${fromAddr}>${size ? ` SIZE=${mail.sizeBytes}` : ''}`);
    const mailRes = await io.readSmtpResponse();
    if (mailRes.code !== 250) throw notTaken(mailRes);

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
    if (dataRes.code !== 354) throw notTaken(dataRes);

    await io.sendAll(withDoubledDots(mail.pieces()));
    await config.onLastStep?.();
    let doneRes: { readonly code: number; readonly lines: readonly string[] };
    try {
      await io.sendAll(['\r\n.\r\n']);
      doneRes = await io.readSmtpResponse();
    } catch (err) {
      throw new MailEndUnknownError(err instanceof Error ? err.message : String(err), 'See whether it arrived before you send it again.');
    }
    if (doneRes.code !== 250) throw notTaken(doneRes);
    io.sendLine('QUIT');
    return { messageId: mail.messageId };
  } finally {
    try { io?.detach(); } catch { /* ignore */ }
    try { sock.destroy(); } catch { /* ignore */ }
  }
}
