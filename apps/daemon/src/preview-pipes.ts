/**
 * Connections for previews that an app carries here itself, because the browser can't come here by its own: over a relay, or
 * from a port that the desktop app has opened on its computer. Each window of an app has one line for all of them, see
 * `PIPES_PATH`. They lead only to dev servers that `preview.open` was called for, which has asked for the passkey, and
 * there only a browser with a key gets in.
 */
import { randomBytes } from 'node:crypto';
import { Duplex } from 'node:stream';
import { MAX_PIPES_REQUEST_BYTES, Pipes, PIPES_SILENT_MS, RequestsInOrder, stillHere, type Pipe } from '@goodvibes/contracts/preview-pipes';
import { toPrincipalKey, type CallLogin, type DaemonAuthManager, type PreviewSocket } from './auth-principals.ts';
import { BodyTooLargeError, readBoundedRequestBytes } from './http/shared.ts';
import { whenSignedOut, type PreviewGates } from './preview-gates.ts';

/** How long the name for a socket is good. */
const NAME_LASTS_MS = 60_000;
/** WebKitGTK may hold back all but the beginning of a piece until the next one arrives. When none follows, a small one is sent. */
const PUSH_AFTER_MS = 10;

/** One connection, as the rest of the service knows them. */
class Carried extends Duplex {
  /** Given to whoever reads here, who had enough for now. */
  private untold = 0;

  constructor(private readonly carrier: Pipe) {
    super({ allowHalfOpen: false });
    carrier.events = {
      onData: (bytes) => {
        if (this.push(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength))) carrier.took(bytes.byteLength);
        else this.untold += bytes.byteLength;
      },
      onEnd: () => { this.push(null); },
      onBroken: () => { this.destroy(); },
    };
  }

  override _read(): void {
    const { untold } = this;
    this.untold = 0;
    this.carrier.took(untold);
  }

  override _write(part: Buffer, _encoding: BufferEncoding, done: (err?: Error) => void): void {
    this.carrier.write(part).then(() => done(), done);
  }

  override _final(done: () => void): void {
    this.carrier.end();
    done();
  }

  override _destroy(err: Error | null, done: (err: Error | null) => void): void {
    this.carrier.break();
    done(err);
  }
}

interface Line {
  readonly take: (bytes: Uint8Array) => void;
  readonly end: () => void;
}

interface NamedLine extends Line {
  readonly requests: RequestsInOrder;
  readonly owner: string;
}

const gone = (): Response => Response.json({ ok: false, code: 'LINE_GONE', message: 'This line is no longer open.' }, { status: 404 });

export class PreviewPipes {
  private readonly lines = new Set<Line>();
  /** Those of answers, by the name the app has given them. */
  private readonly byName = new Map<string, NamedLine>();
  /** Who may open a socket, by a name that is good for one. */
  private readonly names = new Map<string, CallLogin>();

  constructor(private readonly auth: DaemonAuthManager, private readonly gates: PreviewGates) {}

  /** The one direction. The answer ends with the line. */
  begin(id: string, login: CallLogin, signal: AbortSignal): Response {
    if (!/^[\w-]{20,64}$/.test(id) || this.byName.has(id)) return Response.json({ ok: false, code: 'INVALID_PARAMS', message: 'A line needs a name of its own.' }, { status: 400 });
    let line: Line | undefined;
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        let push: ReturnType<typeof setTimeout> | undefined;
        const opened = this.open(login, (part) => {
          controller.enqueue(part);
          clearTimeout(push);
          if (!login.isRelayed) push = setTimeout(() => controller.enqueue(stillHere()), PUSH_AFTER_MS);
        }, () => {
          clearTimeout(push);
          this.byName.delete(id);
          signal.removeEventListener('abort', opened.end);
          try { controller.close(); } catch { /* The app has gone first. */ }
        });
        line = opened;
        this.byName.set(id, { ...opened, requests: new RequestsInOrder(opened.take), owner: toPrincipalKey(login.principal) });
        signal.addEventListener('abort', opened.end, { once: true });
        if (signal.aborted) opened.end();
      },
      cancel: () => line?.end(),
    });
    return new Response(body, { headers: { 'content-type': 'application/octet-stream', 'cache-control': 'no-store, no-transform', 'x-accel-buffering': 'no' } });
  }

  /** The other one, a piece in each request. */
  async hear(id: string, login: CallLogin, req: Request): Promise<Response> {
    const line = this.byName.get(id);
    if (line?.owner !== toPrincipalKey(login.principal)) return gone();
    try {
      const bytes = await readBoundedRequestBytes(req, MAX_PIPES_REQUEST_BYTES);
      if (!this.byName.has(id)) return gone();
      line.requests.arrived(bytes);
      return new Response(null, { status: 204 });
    } catch (err) {
      line.end();
      return Response.json({ ok: false, code: 'INVALID_BODY', message: 'This request could not be read.' }, { status: err instanceof BodyTooLargeError ? 413 : 400 });
    }
  }

  /** With this name one socket may be opened: a browser says with none who it comes from. */
  nameFor(login: CallLogin): string {
    const name = randomBytes(32).toString('base64url');
    this.names.set(name, login);
    setTimeout(() => this.names.delete(name), NAME_LASTS_MS).unref();
    return name;
  }

  /** Both directions. */
  socketOf(name: string): PreviewSocket | undefined {
    const login = this.names.get(name);
    this.names.delete(name);
    if (!login) return undefined;
    let line: Line | undefined;
    let isFull = false;
    /** Each connection sends only as much as the app has room for, so it is never much. */
    const waiting: Uint8Array[] = [];
    let send = (_part: Uint8Array): number => 0;
    const goOn = (): void => {
      isFull = false;
      while (!isFull && waiting.length > 0) isFull = send(waiting.shift()!) < 0;
    };
    return {
      opened: (socket) => {
        send = (part) => socket.send(part);
        line = this.open(login, (part) => {
          waiting.push(part);
          if (!isFull) goOn();
        }, () => socket.close());
      },
      said: (message) => {
        try {
          line?.take(typeof message === 'string' ? Buffer.from(message) : message);
        } catch {
          line?.end();
        }
      },
      hasRoom: goOn,
      closed: () => line?.end(),
    };
  }

  close(): void {
    for (const { end } of [...this.lines]) end();
  }

  private open(login: CallLogin, send: (part: Uint8Array) => void, ended: () => void): Line {
    const pipes = new Pipes(send, (pipe, to) => this.gates.take(to, new Carried(pipe)));
    const say = setInterval(() => send(stillHere()), PIPES_SILENT_MS);
    const line: Line = {
      take: (bytes) => pipes.take(bytes),
      end: () => {
        if (!this.lines.delete(line)) return;
        clearInterval(say);
        forget();
        pipes.lose();
        ended();
      },
    };
    const forget = whenSignedOut(this.auth, login, line.end);
    this.lines.add(line);
    // The app goes on once it has heard something.
    send(stillHere());
    return line;
  }
}
