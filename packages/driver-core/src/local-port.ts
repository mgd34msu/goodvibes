import { connect } from 'node:net';

const MAX_ANSWER_BYTES = 1024 * 1024;

export interface LocalRequest {
  readonly method: 'GET' | 'POST';
  /** The path with its query, as it stands in an address. */
  readonly path: string;
  /** Another address of this computer than 127.0.0.1. */
  readonly host?: string | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly body?: string | undefined;
}

/**
 * Ask a port a program has opened on this machine, once and following nothing. `fetch` would hand the
 * request to the user's proxy, which cannot reach the port and has no business knowing what is asked.
 */
export function askLocalPort(port: number, request: LocalRequest, signal: AbortSignal): Promise<{ readonly status: number; readonly body: string }> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const socket = connect({ host: request.host ?? '127.0.0.1', port });
    const chunks: Buffer[] = [];
    let size = 0;
    const fail = (err: unknown): void => {
      signal.removeEventListener('abort', cancel);
      socket.destroy();
      reject(err);
    };
    const cancel = (): void => fail(signal.reason);
    signal.addEventListener('abort', cancel, { once: true });
    socket.on('error', fail);
    socket.on('close', () => fail(new Error('The connection was closed without an answer')));
    socket.on('connect', () => {
      const body = request.body ?? '';
      const headers = { Host: `127.0.0.1:${port}`, 'Content-Length': String(Buffer.byteLength(body)), ...request.headers };
      // Version 1.0 has the answer end with the connection.
      socket.write(`${request.method} ${request.path} HTTP/1.0\r\n${Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`).join('')}\r\n${body}`);
    });
    socket.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_ANSWER_BYTES) fail(new Error('The answer is too long'));
      else chunks.push(chunk);
    });
    socket.on('end', () => {
      signal.removeEventListener('abort', cancel);
      socket.destroy();
      const answer = Buffer.concat(chunks);
      const headEnd = answer.indexOf('\r\n\r\n');
      const head = answer.toString('latin1', 0, Math.max(headEnd, 0));
      const status = /^HTTP\/1\.[01] (\d{3})\b/.exec(head)?.[1];
      const body = answer.subarray(headEnd + 4);
      const promised = /^content-length: *(\d+)/im.exec(head)?.[1];
      if (!status || (promised !== undefined && body.length < Number(promised))) reject(new Error('The answer is not whole'));
      else resolve({ status: Number(status), body: body.toString('utf8') });
    });
  });
}
