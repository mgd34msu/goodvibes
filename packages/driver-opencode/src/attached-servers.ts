/**
 * MCP servers for an OpenCode 2 that cannot reach them itself, on another computer or in a container: GoodVibes
 * opens the connection and answers over it. OpenCode has them as long as the connection lasts.
 */
import { unrefTimer } from '@goodvibes/contracts';
import { doneOrAborted, type DriverMcpServerSpec } from '@goodvibes/driver-core';
import { readData } from './event-stream.ts';
import { discardBody } from './session-controls.ts';
import { withinConnectLimit, type ServerList } from './session-servers.ts';

const FIRST_WAIT_MS = 500;
const LONGEST_WAIT_MS = 10_000;

interface Message {
  readonly id?: unknown;
  readonly method?: unknown;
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
    socket.onmessage = ({ data }: MessageEvent<unknown>) => {
      if (typeof data === 'string') void this.answer(socket, data, over.signal);
    };
    socket.onclose = ({ code, reason }) => {
      over.abort();
      this.socket = undefined;
      const wasTaken = this.isTaken;
      this.isTaken = false;
      this.settling.resolve(reason || `the connection was closed (${code})`);
      // One that OpenCode never took, such as an OpenCode before 2.2, is not tried again by itself.
      if (this.isClosed || !wasTaken) return;
      this.reconnect();
    };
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
      const { id: asked, method } = asMessage(text);
      id = asked;
      const request: RequestInit & { readonly timeout: false } = {
        method: 'POST',
        timeout: false,
        headers: { ...this.spec.headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: text,
        signal,
      };
      const response = await this.list.server.fetchImpl(this.spec.url!, request);
      if (!response.ok) {
        await discardBody(response);
        throw new Error(`HTTP ${response.status}`);
      }
      if (response.body && response.headers.get('content-type')?.includes('text/event-stream')) await readData(response.body, send);
      else send(await response.text());
      if (method === 'tools/list' && socket === this.socket) {
        this.isTaken = true;
        this.wait = FIRST_WAIT_MS;
        this.settling.resolve(undefined);
      }
    } catch (err) {
      if (id === undefined || signal.aborted) return;
      send(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32000, message: reasonOf(err) } }));
    }
  }
}

export class AttachedServers {
  private readonly servers: AttachedServer[] = [];

  constructor(private readonly list: ServerList) {}

  /** The names of those OpenCode took. Their names have to be ones it takes. */
  async open(specs: readonly DriverMcpServerSpec[], signal?: AbortSignal): Promise<readonly string[]> {
    const added = specs.filter(({ url }) => url !== undefined).map((spec) => new AttachedServer(this.list, spec));
    this.servers.push(...added);
    const all = Promise.all(added.map(async (server) => {
      const problem = await server.attach();
      if (problem !== undefined) console.warn(`[goodvibes] OpenCode did not take the MCP server "${server.spec.id}": ${problem}`);
    }));
    await doneOrAborted(all, withinConnectLimit(signal));
    return added.filter(({ isTaken }) => isTaken).map(({ spec }) => spec.id);
  }

  /** Before each message, those that were taken are there again. */
  async ensure(names: readonly string[]): Promise<void> {
    const all = Promise.all(this.servers.map((server) => (names.includes(server.spec.id) ? server.attach() : undefined)));
    await doneOrAborted(all, withinConnectLimit());
  }

  has(name: string): boolean {
    return this.servers.some(({ spec }) => spec.id === name);
  }

  close(): void {
    for (const server of this.servers) server.close();
  }
}
