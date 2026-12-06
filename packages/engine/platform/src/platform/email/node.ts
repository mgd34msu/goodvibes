/**
 * The machine half of the email service.
 *
 * Everything else in this module is protocol and policy over an injected
 * socket, so the IMAP client, the SMTP client and the whole service run in a
 * test against an in-process fake server with no TLS and no real host. That
 * property is only worth anything if the connecting code lives somewhere
 * separate, and this is that somewhere: three socket factories, each the ONLY
 * place a real connection is opened.
 *
 *   - `createImapTlsSocket`      IMAP over implicit TLS (port 993)
 *   - `createImapPlainSocket`    IMAP unencrypted (port 143), for a localhost or
 *                                test server, `surfaces.email.imap.secure: false`
 *   - `createSmtpTlsSocket`      SMTP submission over implicit TLS (port 465)
 *   - `createSmtpStartTlsSocket` SMTP submission, plain then STARTTLS (port 587)
 *
 * `nodeEmailTransport` bundles them into the `EmailTransportPort` the service
 * asks for.
 *
 * This entry is deliberately NOT re-exported from the module index: importing
 * the email service must never drag `node:tls` in behind it. A consumer asks
 * for these by name, from here.
 */

import { connect as netConnect } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import type { Socket } from 'node:net';
import { IMAP_DEFAULT_TIMEOUT_MS } from './imap-client.js';
import { markSmtpGreeted, SMTP_DEFAULT_TIMEOUT_MS } from './smtp-client.js';
import type { EmailTransportPort } from './email-service.js';

const CRLF = '\r\n';

/**
 * TCP keep-alive probe delay for IMAP connections. An IDLE is silent for up to
 * the re-issue interval, so a path that a router or carrier dropped without a
 * reset would otherwise look like a quiet mailbox until then (27 minutes);
 * with probes the socket fails once the kernel's probes go unanswered (about
 * 12 minutes on Linux defaults, less where the probe interval is shorter) and
 * the watcher reconnects and drains what arrived.
 * The probes are kernel packets: no IMAP traffic and no cost per message.
 */
const IMAP_KEEPALIVE_DELAY_MS = 60_000;

// ---------------------------------------------------------------------------
// Socket factories (production)
// ---------------------------------------------------------------------------

/**
 * Creates a TLS socket connected to an IMAP server on port 993 (or custom).
 * Returns a connected Socket ready to pass to ImapClient.
 */
export function createImapTlsSocket(
  host: string,
  port: number,
  timeoutMs: number = IMAP_DEFAULT_TIMEOUT_MS,
): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`IMAP TLS connect timeout to ${host}:${port}`));
    }, timeoutMs);

    // An explicit TLS account must authenticate the server before LOGIN even
    // when the host process weakens its global TLS defaults. Keep normal CA
    // trust (including NODE_EXTRA_CA_CERTS) and hostname verification intact.
    const sock = tlsConnect({ host, port, servername: host, rejectUnauthorized: true }, () => {
      clearTimeout(timer);
      resolve(sock as unknown as Socket);
    });
    sock.setKeepAlive(true, IMAP_KEEPALIVE_DELAY_MS);

    sock.once('error', (err: Error) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

/**
 * Creates a PLAIN socket connected to an IMAP server (port 143 by convention).
 *
 * Reached only when `surfaces.email.imap.secure` is false. Nothing here is
 * encrypted, which is the point: an IMAP server on localhost, or a fake in an
 * acceptance run, offers no TLS to negotiate, and every hosted provider is
 * served by `createImapTlsSocket` above.
 */
export function createImapPlainSocket(
  host: string,
  port: number,
  timeoutMs: number = IMAP_DEFAULT_TIMEOUT_MS,
): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`IMAP connect timeout to ${host}:${port}`));
    }, timeoutMs);

    const sock = netConnect({ host, port }, () => {
      clearTimeout(timer);
      resolve(sock);
    });
    sock.setKeepAlive(true, IMAP_KEEPALIVE_DELAY_MS);

    sock.once('error', (err: Error) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

/** Connect TLS-direct (implicit TLS, port 465). */
export function createSmtpTlsSocket(
  host: string,
  port: number,
  timeoutMs: number = SMTP_DEFAULT_TIMEOUT_MS,
): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`SMTP TLS connect timeout to ${host}:${port}`));
    }, timeoutMs);

    // The mailbox password follows over AUTH, so the server is authenticated
    // even when the host process weakens its global TLS defaults.
    const sock = tlsConnect({ host, port, servername: host, rejectUnauthorized: true }, () => {
      clearTimeout(timer);
      resolve(sock as unknown as Socket);
    });

    sock.once('error', (err: Error) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

const MAX_SMTP_RESPONSE_BYTES = 64 * 1024;
const MAX_SMTP_RESPONSE_LINES = 256;

function isValidEhloHostname(hostname: string): boolean {
  if (hostname.length === 0) return false;
  for (let i = 0; i < hostname.length; i += 1) {
    const code = hostname.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  return !/\s/.test(hostname);
}

/** Connect plain then upgrade via STARTTLS (port 587). */
export function createSmtpStartTlsSocket(
  host: string,
  port: number,
  timeoutMs: number = SMTP_DEFAULT_TIMEOUT_MS,
): Promise<Socket> {
  if (!isValidEhloHostname(host)) {
    return Promise.reject(
      new Error('Invalid SMTP EHLO hostname: must be non-empty and contain no whitespace or control characters.'),
    );
  }
  return new Promise<Socket>((resolve, reject) => {
    let settled = false;
    let plainBuffer: Buffer = Buffer.alloc(0);
    let activeDataListener: ((chunk: Buffer | string) => void) | null = null;
    let upgradedSocket: Socket | null = null;

    const cleanupPlainListeners = (): void => {
      if (activeDataListener) {
        plain.off('data', activeDataListener);
        activeDataListener = null;
      }
      plain.off('error', onPlainError);
      plain.off('close', onPlainClose);
    };

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupPlainListeners();
      plainBuffer = Buffer.alloc(0);
      try {
        upgradedSocket?.destroy();
      } catch {
        // ignore
      }
      try {
        plain.destroy();
      } catch {
        // ignore
      }
      reject(err);
    };

    const timer = setTimeout(() => {
      fail(new Error(`SMTP STARTTLS connect timeout to ${host}:${port}`));
    }, timeoutMs);

    const onPlainError = (err: Error): void => {
      fail(err);
    };

    const onPlainClose = (): void => {
      fail(new Error(`SMTP STARTTLS connection closed unexpectedly to ${host}:${port}`));
    };

    const readStageResponse = (): Promise<{ readonly code: number; readonly lines: readonly string[] }> =>
      new Promise<{ readonly code: number; readonly lines: readonly string[] }>((resolveStage, rejectStage) => {
        const lines: string[] = [];
        let responseBytes = 0;

        const failStage = (err: Error): void => {
          if (activeDataListener === onData) {
            plain.off('data', onData);
            activeDataListener = null;
          }
          rejectStage(err);
        };

        const tryFlush = (): void => {
          let pos: number;
          while ((pos = plainBuffer.indexOf(0x0a)) !== -1) {
            const rawLine = plainBuffer.subarray(0, pos + 1);
            responseBytes += rawLine.byteLength;
            plainBuffer = plainBuffer.subarray(pos + 1);
            if (responseBytes > MAX_SMTP_RESPONSE_BYTES) {
              failStage(new Error(`SMTP STARTTLS response exceeded ${MAX_SMTP_RESPONSE_BYTES} bytes`));
              return;
            }
            const line = rawLine.toString('utf8').replace(/\r?\n$/, '');
            lines.push(line);
            if (lines.length > MAX_SMTP_RESPONSE_LINES) {
              failStage(new Error(`SMTP STARTTLS response exceeded ${MAX_SMTP_RESPONSE_LINES} lines`));
              return;
            }
            // RFC 5321: XYZ-text (continuation) vs XYZ text or bare XYZ (final)
            const match = /^(\d{3})(?:([- ])|$)/.exec(line);
            if (match && match[2] !== '-') {
              if (activeDataListener === onData) {
                plain.off('data', onData);
                activeDataListener = null;
              }
              resolveStage({ code: parseInt(match[1] ?? '0', 10), lines });
              return;
            }
          }
          if (responseBytes + plainBuffer.byteLength > MAX_SMTP_RESPONSE_BYTES) {
            failStage(new Error(`SMTP STARTTLS response exceeded ${MAX_SMTP_RESPONSE_BYTES} bytes`));
          }
        };

        const onData = (chunk: Buffer | string): void => {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
          if (responseBytes + plainBuffer.byteLength + bytes.byteLength > MAX_SMTP_RESPONSE_BYTES) {
            // Still check whether a complete final line fits inside the limit before failing on trailing bytes.
            const combined = Buffer.concat([plainBuffer, bytes]);
            plainBuffer = combined;
            tryFlush();
            return;
          }
          plainBuffer = Buffer.concat([plainBuffer, bytes]);
          tryFlush();
        };

        activeDataListener = onData;
        plain.on('data', onData);
        if (plainBuffer.byteLength > 0) {
          tryFlush();
        }
      });

    const writeLine = (line: string): Promise<void> =>
      new Promise<void>((resolveWrite, rejectWrite) => {
        plain.write(`${line}${CRLF}`, 'utf8', (err) => {
          if (err) rejectWrite(err);
          else resolveWrite();
        });
      });

    const plain = netConnect({ host, port }, () => {
      void (async () => {
        const greeting = await readStageResponse();
        if (greeting.code !== 220) {
          throw new Error(`SMTP greeting rejected (${greeting.code}): ${greeting.lines.join(' | ')}`);
        }

        await writeLine(`EHLO ${host}`);
        const ehlo = await readStageResponse();
        if (ehlo.code !== 250) {
          throw new Error(`SMTP EHLO rejected (${ehlo.code}): ${ehlo.lines.join(' | ')}`);
        }

        await writeLine('STARTTLS');
        const st = await readStageResponse();
        if (st.code !== 220) {
          throw new Error(`STARTTLS rejected: ${st.lines.join(' | ')}`);
        }

        // STARTTLS guard: assert no pipelined data arrived after the final 220 reply.
        // Any bytes beyond the \n of the 220 line indicate a hostile server
        // injecting data before TLS negotiation begins.
        if (plainBuffer.byteLength > 0) {
          throw new Error(
            'STARTTLS aborted: server sent data after the 220 response before TLS upgrade. ' +
            'This may indicate a STARTTLS injection attack.',
          );
        }

        cleanupPlainListeners();
        if (settled) return;

        const upgraded = tlsConnect({
          socket: plain,
          host,
          servername: host,
          rejectUnauthorized: true,
        }, () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          // Greeted before the upgrade: the SMTP sequence sends EHLO next, without waiting for a 220.
          resolve(markSmtpGreeted(upgraded as unknown as Socket));
        });
        upgradedSocket = upgraded as unknown as Socket;
        upgraded.once('error', (err: Error) => {
          fail(err);
        });
        upgraded.once('close', () => {
          fail(new Error(`SMTP STARTTLS TLS handshake closed unexpectedly to ${host}:${port}`));
        });
      })().catch((err: unknown) => {
        fail(err instanceof Error ? err : new Error(String(err)));
      });
    });

    plain.once('error', onPlainError);
    plain.once('close', onPlainClose);
  });
}

// ---------------------------------------------------------------------------
// The transport port
// ---------------------------------------------------------------------------

/**
 * The real transports, as the `EmailTransportPort` the service asks for.
 *
 * Hand this to `new EmailService({ transport: nodeEmailTransport, ... })` in
 * production. A test hands over one whose members throw, which is how a test
 * proves it never reached for a real host.
 */
export const nodeEmailTransport: EmailTransportPort = {
  connectImapTls: (host, port) => createImapTlsSocket(host, port),
  connectImapPlain: (host, port) => createImapPlainSocket(host, port),
  connectSmtpTls: (host, port) => createSmtpTlsSocket(host, port),
  connectSmtpStartTls: (host, port) => createSmtpStartTlsSocket(host, port),
};
