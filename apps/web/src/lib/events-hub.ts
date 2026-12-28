/**
 * Holds one connection to each GoodVibes and gives every tab its own event stream from it. It works in a shared worker, or
 * in one of the tabs where the browser has none. See `shared-events.ts` in the service for what comes over the connection.
 */

/** As long as the service waits for one that takes nothing at all. */
const ASLEEP_AFTER_MS = 120_000;
/** What was under way when a tab left still comes for a moment. */
const SAID_AGAIN_AFTER_MS = 5_000;
const LINE_BREAK = 10;

/** What a tab asks for its stream with. */
export interface EventsAsk {
  readonly base: string;
  readonly headers: Readonly<Record<string, string>>;
  /** The connection that the service doesn't know any more. */
  readonly notOver?: string | undefined;
}

export interface Refusal {
  readonly status: number;
  readonly body: string;
}

/** Why there is no connection: the service can't share one, can't be reached, or refuses it. */
export type NoConnection = 'unknown' | 'not reached' | Refusal;

export type FromHub =
  | 'taken'
  /** The service is to be asked for the stream with these. */
  | { readonly over: string; readonly as: number }
  | { readonly piece: Uint8Array<ArrayBuffer> }
  | NoConnection
  | 'ended';

export type ToHub = 'took' | 'left';

/** A `MessagePort` or a `BroadcastChannel`. */
export interface Port<Sent, Heard> {
  postMessage(message: Sent): void;
  onmessage: ((event: MessageEvent<Heard>) => void) | null;
  close(): void;
}

/** One that nobody can guess. */
export const newName = (): string => Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');

class Line {
  isOver = false;
  onLeft: (() => void) | undefined;
  private untaken = 0;
  private lastTakenAt = 0;

  constructor(private readonly port: Port<FromHub, ToHub>) {
    port.onmessage = ({ data }) => {
      if (data === 'took') {
        this.untaken -= 1;
        this.lastTakenAt = Date.now();
      } else if (!this.isOver) {
        this.isOver = true;
        port.close();
        this.onLeft?.();
      }
    };
    port.postMessage('taken');
  }

  /** Its tab takes nothing, such as one that the browser has put to sleep or that has crashed. */
  isAsleep(): boolean {
    return this.untaken > 0 && Date.now() - this.lastTakenAt > ASLEEP_AFTER_MS;
  }

  give(piece: Uint8Array<ArrayBuffer>): void {
    if (this.untaken === 0) this.lastTakenAt = Date.now();
    this.untaken += 1;
    this.port.postMessage({ piece });
  }

  opens(over: string, as: number): void {
    this.port.postMessage({ over, as });
  }

  end(why: NoConnection | 'ended'): void {
    if (this.isOver) return;
    this.isOver = true;
    this.port.postMessage(why);
    this.port.close();
  }
}

class Connection {
  readonly name = newName();
  readonly opened: Promise<'open' | NoConnection>;
  private readonly lines = new Map<number, Line>();
  private readonly saidLeftAt = new Map<number, number>();
  private lastNumber = 0;
  private readonly stop = new AbortController();

  constructor(private readonly ask: EventsAsk, private readonly onEnd: (ended: Connection) => void) {
    this.opened = this.open();
  }

  /** Whether this tab has opened it, with its own sign-in. */
  isBy(ask: EventsAsk): boolean {
    return this.ask === ask;
  }

  add(line: Line): number {
    this.lastNumber += 1;
    const as = this.lastNumber;
    this.lines.set(as, line);
    line.onLeft = () => this.leave(as);
    return as;
  }

  end(): void {
    if (this.stop.signal.aborted) return;
    this.stop.abort();
    this.onEnd(this);
    for (const line of this.lines.values()) line.end('ended');
    this.lines.clear();
  }

  private request(more: string, signal?: AbortSignal): Promise<Response> {
    const { base, headers } = this.ask;
    return fetch(`${base}/api/events/shared?name=${this.name}${more}`, { headers, credentials: 'include', cache: 'no-store', ...(signal ? { signal } : {}) });
  }

  private async open(): Promise<'open' | NoConnection> {
    const why = await this.request('', this.stop.signal).then(async (answer): Promise<'open' | NoConnection> => {
      const { ok, status, body } = answer;
      if (ok && body && answer.headers.get('content-type')?.startsWith('text/event-stream')) {
        void this.read(body.getReader()).catch(() => {}).finally(() => this.end());
        return 'open';
      }
      const text = await answer.text();
      // An older GoodVibes, or something in front of it. A connection of the tab's own shows which.
      return ok || status === 404 ? 'unknown' : { status, body: text };
    }).catch((): NoConnection => 'not reached');
    if (why !== 'open') {
      // Each line is told by the one that waits for this
      this.lines.clear();
      this.end();
    }
    return why;
  }

  private async read(reader: ReadableStreamDefaultReader<Uint8Array<ArrayBuffer>>): Promise<void> {
    const decoder = new TextDecoder();
    let head = '';
    let [as, left] = [0, 0];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      for (let at = 0; at < value.length;) {
        if (left > 0) {
          const piece = value.slice(at, at + left);
          at += piece.length;
          left -= piece.length;
          this.give(as, piece);
          continue;
        }
        const end = value.indexOf(LINE_BREAK, at);
        head += decoder.decode(value.subarray(at, end === -1 ? value.length : end));
        if (end === -1) break;
        at = end + 1;
        [as = 0, left = 0] = head.split(' ').map(Number);
        head = '';
        if (left === 0) this.wasEnded(as);
      }
    }
  }

  private give(as: number, piece: Uint8Array<ArrayBuffer>): void {
    const line = this.lines.get(as);
    if (line && !line.isAsleep()) {
      line.give(piece);
      return;
    }
    line?.end('ended');
    this.lines.delete(as);
    // The service may have got the request for a stream only after its tab had left
    if (this.lines.size === 0) this.end();
    else this.sayLeft(as);
  }

  private wasEnded(as: number): void {
    this.lines.get(as)?.end('ended');
    if (this.lines.delete(as) && this.lines.size === 0) this.end();
  }

  private leave(as: number): void {
    if (!this.lines.delete(as)) return;
    if (this.lines.size === 0) this.end();
    else this.sayLeft(as);
  }

  private sayLeft(as: number): void {
    const now = Date.now();
    if (now - (this.saidLeftAt.get(as) ?? 0) < SAID_AGAIN_AFTER_MS) return;
    this.saidLeftAt.set(as, now);
    this.request(`&left=${as}`).then((answer) => answer.text()).catch(() => {});
  }
}

export class EventsHub {
  private readonly connections = new Map<string, Connection>();

  /** Gives the tab at the other end of `port` a stream, until one of both ends it. */
  async take(port: Port<FromHub, ToHub>, ask: EventsAsk): Promise<void> {
    const line = new Line(port);
    while (!line.isOver) {
      const there = this.connections.get(ask.base);
      if (there?.name === ask.notOver) there?.end();
      const connection = this.connections.get(ask.base) ?? this.connect(ask);
      const as = connection.add(line);
      const opened = await connection.opened;
      if (opened === 'open') {
        if (!line.isOver) line.opens(connection.name, as);
        return;
      }
      // The other tab whose sign-in was refused may have another one than this
      if (typeof opened === 'string' || connection.isBy(ask)) line.end(opened);
    }
  }

  end(): void {
    for (const connection of [...this.connections.values()]) connection.end();
  }

  private connect(ask: EventsAsk): Connection {
    const connection = new Connection(ask, (ended) => {
      if (this.connections.get(ask.base) === ended) this.connections.delete(ask.base);
    });
    this.connections.set(ask.base, connection);
    return connection;
  }
}
