import * as net from 'node:net';
import * as tls from 'node:tls';
import { firstChars, unrefTimer } from '@goodvibes/contracts';
import { redactKnownValues } from '@goodvibes/redaction';
import { SILENCE_MS, type DnsLookupFn } from '@goodvibes/sandbox';
import {
  assertNoHeaderInjection,
  assertSignInIsRead,
  parseRecipients,
  SINGLE_EMAIL_RE,
} from './headers-and-attachments.ts';
import { NO_SIGN_IN, refusedByServer } from './imap.ts';
import { addressOnTheWay, isAscii } from './mail-address.ts';
import { assertFits, MailEndUnknownError } from './mail-handover.ts';
import { composeRfc5322Message, type ComposedMail } from './mime.ts';
import {
  ConnectionOverError,
  connectPinnedMailSocket,
  createLineSocketReader,
  mailServerSilent,
  MAX_REASON_CHARS,
  noConnection,
  resolveSafeMailDestination,
} from './pinned-transport.ts';

/** Some servers let a sender wait before they answer. This is how long they may (RFC 5321, 4.5.3.2). */
const SMTP_ANSWER_MS = 5 * 60_000;

/** While a mail is on its way, whatever the server says is its refusal. */
const A_LINE = /\n/;

interface SmtpAnswer {
  readonly code: number;
  readonly lines: readonly string[];
}

/** What the server refused, for the reason it gives. */
function refusal(what: string, { code, lines }: SmtpAnswer, secrets: readonly string[] = []): Error {
  const reason = redactKnownValues(lines.map((line) => line.slice(4).trim()).filter(Boolean).join(' '), secrets);
  return new Error(refusedByServer(what, reason ? `${firstChars(reason, MAX_REASON_CHARS)} (${code})` : String(code)));
}

const NO_CONNECTION = 'did not take the connection';
const NOT_TAKEN = 'did not take the mail';

const inBase64 = (text: string): string => Buffer.from(text, 'utf8').toString('base64');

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
    ? await resolveSafeMailDestination(config.host, 'SMTP', config.dnsLookupFn, config.signal)
    : { host: config.host.trim(), addresses: [] as readonly string[] };
  const host = resolved.host;
  const fromAddr = assertNoHeaderInjection(config.from, 'from');
  const { mailboxes, header: to } = parseRecipients(assertNoHeaderInjection(config.to, 'to'));
  const subject = assertNoHeaderInjection(config.subject, 'subject');
  const mail = config.mail ?? await composeRfc5322Message({ from: fromAddr, to, subject, body: config.body }, config.signal);
  assertSignInIsRead(config.user, config.pass);
  const sentFrom = SINGLE_EMAIL_RE.test(fromAddr) ? addressOnTheWay(fromAddr) : undefined;
  if (sentFrom === undefined) throw new Error('Invalid SMTP sender address');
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
  let isAllSent = false;
  try {
    io = createLineSocketReader(sock, { silenceMs: SMTP_ANSWER_MS, signal: config.signal });
    const greet = await io.readSmtpResponse();
    if (greet.code !== 220) throw refusal(NO_CONNECTION, greet);

    io.sendLine('EHLO goodvibes.local');
    let ehlo = await io.readSmtpResponse();
    if (ehlo.code !== 250) throw refusal(NO_CONNECTION, ehlo);

    if (!useImplicitTls && !config.socketFactory) {
      if (!ehlo.lines.some((l) => /STARTTLS/i.test(l))) {
        throw new Error(`The mail server offers no encryption on port ${port}, so the password was not sent to it. Try port 465.`);
      }
      io.sendLine('STARTTLS');
      const st = await io.readSmtpResponse();
      if (st.code !== 220) throw refusal('did not begin the encryption', st);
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
          const timer = setTimeout(() => { cleanup(); upgraded.destroy(); reject(mailServerSilent(SILENCE_MS)); }, SILENCE_MS);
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
        throw noConnection(err, host, port);
      }
      sock = upgraded;
      io = createLineSocketReader(sock, { silenceMs: SMTP_ANSWER_MS, signal: config.signal });
      io.sendLine('EHLO goodvibes.local');
      ehlo = await io.readSmtpResponse();
      if (ehlo.code !== 250) throw refusal(NO_CONNECTION, ehlo);
    }

    // RFC 1870. Without a number, or with 0, the server sets no limit.
    const size = ehlo.lines.map((line) => /^250[ -]SIZE\b *(\d*)/i.exec(line)).find((found) => found !== null);
    if (Number(size?.[1])) assertFits('The mail server', mail, Number(size?.[1]));

    // RFC 6531. A server that does not offer it would refuse such an address, or make another one of it.
    const inOtherLetters = [{ address: fromAddr, sentTo: sentFrom }, ...mailboxes].filter(({ sentTo }) => !isAscii(sentTo)).map(({ address }) => address);
    if (inOtherLetters.length > 0 && !ehlo.lines.some((line) => /^250[ -]SMTPUTF8\b/i.test(line))) {
      throw new Error(`The mail server takes no address with other letters than a to z before the @, as in ${inOtherLetters.join(', ')}. The mail did not go out.`);
    }

    // Some servers want the name and the password only one after the other.
    const waysIn = ehlo.lines.flatMap((line) => /^250[ -]AUTH[ =](.*)$/i.exec(line)?.[1]?.trim().toUpperCase().split(/ +/) ?? []);
    if (waysIn.length > 0 && !waysIn.includes('PLAIN') && !waysIn.includes('LOGIN')) {
      throw new Error(`The mail server takes no password, only a sign-in with ${[...new Set(waysIn)].join(' or ')}. The mail did not go out. A mailbox at Gmail or Outlook sends without SMTP when it is connected as one of those.`);
    }
    const password = inBase64(config.pass);
    const both = inBase64(`\u0000${config.user}\u0000${config.pass}`);
    const words = waysIn.includes('LOGIN') && !waysIn.includes('PLAIN')
      ? ['AUTH LOGIN', inBase64(config.user), password]
      : [`AUTH PLAIN ${both}`];
    let signIn: SmtpAnswer = { code: 334, lines: [] };
    for (const word of words) {
      if (signIn.code !== 334) break;
      io.sendLine(word);
      signIn = await io.readSmtpResponse();
    }
    if (signIn.code !== 235) throw refusal(NO_SIGN_IN, signIn, [config.pass, password, both]);

    // Also told how large the mail is, the server can refuse it before it is sent.
    io.sendLine(`MAIL FROM:<${sentFrom}>${size ? ` SIZE=${mail.sizeBytes}` : ''}${inOtherLetters.length > 0 ? ' BODY=8BITMIME SMTPUTF8' : ''}`);
    const mailRes = await io.readSmtpResponse();
    if (mailRes.code !== 250) throw refusal(NOT_TAKEN, mailRes);

    // Nothing is sent when one of them is refused, so that a second try reaches nobody twice.
    for (const { address, sentTo } of mailboxes) {
      io.sendLine(`RCPT TO:<${sentTo}>`);
      const rcptRes = await io.readSmtpResponse();
      if (rcptRes.code !== 250 && rcptRes.code !== 251) {
        throw refusal(`did not take the mail for ${address}, so it was sent to nobody`, rcptRes);
      }
    }

    io.sendLine('DATA');
    const dataRes = await io.readSmtpResponse();
    if (dataRes.code !== 354) throw refusal(NOT_TAKEN, dataRes);

    // Without its end the server sends nothing of the mail.
    if (!await io.sendAll(withDoubledDots(mail.pieces()), A_LINE)) throw refusal(NOT_TAKEN, await io.readSmtpResponse());
    await config.onLastStep?.();
    if (io.breaksOff(A_LINE)) throw refusal(NOT_TAKEN, await io.readSmtpResponse());
    isAllSent = true;
    let doneRes: SmtpAnswer;
    try {
      await io.sendAll(['\r\n.\r\n'], A_LINE);
      doneRes = await io.readSmtpResponse();
    } catch (err) {
      throw new MailEndUnknownError(err instanceof Error ? err.message : String(err), 'See whether it arrived before you send it again.');
    }
    if (doneRes.code !== 250) throw refusal(NOT_TAKEN, doneRes);
    try { io.sendLine('QUIT'); } catch { /* the mail is out */ }
    return { messageId: mail.messageId };
  } catch (err) {
    if (err instanceof ConnectionOverError && !isAllSent) throw new Error(`${err.message.replace(/\.$/, '')}. The mail did not go out.`, { cause: err });
    throw err;
  } finally {
    try { io?.detach(); } catch { /* ignore */ }
    try { sock.destroy(); } catch { /* ignore */ }
  }
}
