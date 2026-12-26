/**
 * MCP servers for an OpenCode 2 that cannot reach them itself, on another computer or in a container: GoodVibes
 * opens the connection and answers over it. OpenCode has them as long as the connection lasts.
 */
import { unrefTimer } from '@goodvibes/contracts';
import { doneOrAborted, type DriverMcpServerSpec } from '@goodvibes/driver-core';
import { readData } from './event-stream.ts';
import { discardBody } from './session-controls.ts';
import { untilOffered, type ServerList } from './session-servers.ts';

/** OpenCode says the first word at once, and gives a server up itself. A proxy can keep a connection that goes nowhere. */
const FIRST_WORD_LIMIT_MS = 60_000;
const FIRST_WAIT_MS = 500;
const LONGEST_WAIT_MS = 10_000;
/** OpenCode ends a call over such a connection after 10 minutes, whatever the server says. */
const CALL_LIMIT_MS = 10 * 60_000 - 5_000;
const STILL_RUNS = 'This call still runs. OpenCode does not wait longer than 10 minutes at a time for it. '
  + 'To go on waiting for the result, make the same call again with exactly the same arguments. That does not start it a second time.';

interface Message {
  readonly jsonrpc?: '2.0';
  readonly id?: unknown;
  readonly method?: unknown;
  readonly params?: Readonly<Record<string, unknown>>;
  readonly result?: unknown;
}

/** A call that the server works on. */
interface RunningCall {
  /** Of the request it came with. */
  readonly id: unknown;
  readonly name: unknown;
  readonly args: unknown;
  readonly answer: Promise<Message>;
  readonly cancel: () => void;
}

const asMessage = (text: string): Message => {
  const parsed: unknown = JSON.parse(text);
  return typeof parsed === 'object' && parsed !== null ? parsed : {};
};

const reasonOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** OpenCode takes a name of letters, digits, `_` and `-`. */
export const attachableName = (name: string): string => name.replace(/[^a-zA-Z0-9_-]/g, '_');

class AttachedServer {
  private socket: WebSocket | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private wait = FIRST_WAIT_MS;
  private isClosed = false;
  isTaken = false;
  /** Resolves when OpenCode has the list of tools, or why it does not. */
  private settling = Promise.withResolvers<string | undefined>();
  /** The requests OpenCode waits for, each with the id its call came with first. */
  private readonly waiting = new Map<unknown, unknown>();
  /** The calls OpenCode does not wait for any longer, until the agent asks for their results or its reply is over. */
  private unanswered: readonly RunningCall[] = [];

  constructor(private readonly list: ServerList, readonly spec: DriverMcpServerSpec) {}

  /** Why OpenCode did not take it; nothing when it did. */
  attach(): Promise<string | undefined> {
    if (this.isTaken || this.isClosed) return Promise.resolve(undefined);
    if (!this.socket) {
      clearTimeout(this.timer);
      this.connect();
    }
    return this.settling.promise;
  }

  /** The reply is over, so nobody asks for these results again. */
  stopCalls(): void {
    for (const { cancel } of this.unanswered) cancel();
    this.unanswered = [];
  }

  close(): void {
    this.isClosed = true;
    clearTimeout(this.timer);
    this.socket?.close(1000);
  }

  private connect(): void {
    const { server, directory } = this.list;
    const url = new URL(`${server.baseClean}/api/experimental/client-mcp`);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.searchParams.set('location[directory]', directory);
    url.searchParams.set('name', this.spec.id);
    const { authorization } = server.headers;
    this.settling = Promise.withResolvers();
    const over = new AbortController();
    // Bun's sockets take headers. The type is that of a browser's, which do not.
    const socket: WebSocket = Reflect.construct(WebSocket, [url, authorization ? { headers: { authorization } } : {}]);
    this.socket = socket;
    const end = (reason: string): void => {
      clearTimeout(firstWord);
      over.abort();
      if (this.socket !== socket) return;
      this.socket = undefined;
      this.unanswered = [];
      const wasTaken = this.isTaken;
      this.isTaken = false;
      this.settling.resolve(reason);
      // One that OpenCode never took, such as an OpenCode before 2.1.4, is not tried again by itself.
      if (this.isClosed || !wasTaken) return;
      this.reconnect();
    };
    const firstWord = setTimeout(() => {
      end('nothing came over the connection');
      socket.close();
    }, FIRST_WORD_LIMIT_MS);
    unrefTimer(firstWord);
    socket.onmessage = ({ data }: MessageEvent<unknown>) => {
      clearTimeout(firstWord);
      if (typeof data === 'string') void this.answer(socket, data, over.signal);
    };
    socket.onclose = ({ code, reason }) => { end(reason || `the connection was closed (${code})`); };
  }

  /** OpenCode was started again, or the connection to it broke off. */
  private reconnect(): void {
    this.timer = setTimeout(() => {
      void this.attach().then((problem) => {
        if (problem === undefined || this.isClosed || this.socket) return;
        this.wait = Math.min(this.wait * 2, LONGEST_WAIT_MS);
        this.reconnect();
      });
    }, this.wait);
    unrefTimer(this.timer);
  }

  /** Hands a message of OpenCode to the server, and what the server says to it back. */
  private async answer(socket: WebSocket, text: string, signal: AbortSignal): Promise<void> {
    let id: unknown;
    const send = (said: string): void => {
      if (said.trim() && socket.readyState === WebSocket.OPEN) socket.send(said);
    };
    try {
      const message = asMessage(text);
      const { method } = message;
      id = message.id;
      if (method === 'tools/call') {
        send(JSON.stringify({ ...await this.call(message, send, signal), id }));
        return;
      }
      await this.hand(method === 'notifications/cancelled' ? this.underFirstId(message) : message, send, signal);
      if (method === 'tools/list' && socket === this.socket) {
        this.isTaken = true;
        this.wait = FIRST_WAIT_MS;
        this.settling.resolve(undefined);
      }
    } catch (err) {
      if (id === undefined || signal.aborted) return;
      send(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: reasonOf(err) } }));
      // Without its tools it is of no use. The next message tries again.
      if (!this.isTaken) socket.close(1000);
    }
  }

  private async hand(message: Message, onSaid: (said: string) => void, signal: AbortSignal): Promise<void> {
    const request: RequestInit & { readonly timeout: false } = {
      method: 'POST',
      timeout: false,
      headers: { ...this.spec.headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify(message),
      signal,
    };
    const response = await this.list.server.fetchImpl(this.spec.url!, request);
    if (!response.ok) {
      await discardBody(response);
      throw new Error(`HTTP ${response.status}`);
    }
    if (response.body && response.headers.get('content-type')?.includes('text/event-stream')) await readData(response.body, onSaid);
    else onSaid(await response.text());
  }

  /** The answer to a call, or word that it goes on. */
  private async call(message: Message, send: (said: string) => void, signal: AbortSignal): Promise<Message> {
    const { name, arguments: args } = message.params ?? {};
    const call = this.unanswered.find((one) => one.name === name && Bun.deepEquals(one.args, args)) ?? this.begin(message, send, signal);
    this.unanswered = this.unanswered.filter((one) => one !== call);
    this.waiting.set(message.id, call.id);
    const limit = Promise.withResolvers<undefined>();
    const timer = setTimeout(limit.resolve, CALL_LIMIT_MS, undefined);
    unrefTimer(timer);
    try {
      const answer = await Promise.race([call.answer, limit.promise]);
      if (answer) return answer;
      this.unanswered = [...this.unanswered, call];
      return { jsonrpc: '2.0', result: { content: [{ type: 'text', text: STILL_RUNS }] } };
    } finally {
      clearTimeout(timer);
      this.waiting.delete(message.id);
    }
  }

  private begin(message: Message, send: (said: string) => void, signal: AbortSignal): RunningCall {
    const { id } = message;
    const { name, arguments: args } = message.params ?? {};
    const answer = new Promise<Message>((resolve, reject) => {
      this.hand(message, (said) => {
        if (!said.trim()) return;
        const part = asMessage(said);
        if (part.method === undefined) resolve(part);
        // What it reports meanwhile is for the request it came with.
        else if (this.waiting.has(id)) send(said);
      }, signal).then(() => { reject(new Error('The server did not answer.')); }, reject);
    });
    answer.catch(() => {});
    const cancel = (): void => {
      this.hand({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id } }, () => {}, signal).catch(() => {});
    };
    return { id, name, args, answer, cancel };
  }

  /** A call that OpenCode has asked for once more is known to the server by its first request. */
  private underFirstId(message: Message): Message {
    const requestId = this.waiting.get(message.params?.['requestId']);
    return requestId === undefined ? message : { ...message, params: { ...message.params, requestId } };
  }
}

export class AttachedServers {
  private readonly servers: AttachedServer[] = [];

  constructor(private readonly list: ServerList) {}

  /** The names of those OpenCode took. Their names have to be ones it takes. */
  async open(specs: readonly DriverMcpServerSpec[], signal: AbortSignal): Promise<readonly string[]> {
    const tried = specs.filter(({ url }) => url !== undefined).map((spec) => this.of(spec));
    await doneOrAborted(Promise.all(tried.map((server) => server.attach())), signal);
    const taken = tried.filter(({ isTaken }) => isTaken).map(({ spec }) => spec.id);
    await untilOffered(this.list, taken, signal);
    return taken;
  }

  /** Before each message, those that were taken are there again. */
  async ensure(names: readonly string[], signal: AbortSignal): Promise<void> {
    const gone = this.servers.filter(({ isTaken, spec }) => !isTaken && names.includes(spec.id));
    if (gone.length === 0) return;
    await doneOrAborted(Promise.all(gone.map((server) => server.attach())), signal);
    await untilOffered(this.list, gone.filter(({ isTaken }) => isTaken).map(({ spec }) => spec.id), signal);
  }

  stopCalls(): void {
    for (const server of this.servers) server.stopCalls();
  }

  close(): void {
    for (const server of this.servers) server.close();
  }

  /** One that OpenCode did not take before is tried again. */
  private of(spec: DriverMcpServerSpec): AttachedServer {
    const known = this.servers.find((server) => server.spec.id === spec.id);
    if (known) return known;
    const server = new AttachedServer(this.list, spec);
    this.servers.push(server);
    return server;
  }
}
