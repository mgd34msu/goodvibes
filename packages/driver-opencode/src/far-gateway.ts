/** The MCP servers of GoodVibes at an address on the computer of an OpenCode that cannot reach this one. */
import * as crypto from 'node:crypto';
import { firstChars, unrefTimer } from '@goodvibes/contracts';
import { doneOrAborted, type DriverMcpServerSpec } from '@goodvibes/driver-core';
import { readBoundedJsonStrict } from '@goodvibes/sandbox';
import { FAR_COMMAND, FRAME, openTalk, PIECE_BYTES, type Talk } from './far-program.ts';
import { discardBody, encodeSafePathSegment, OPENCODE_REQUEST_TIMEOUT_MS, refusalOf, requestOpenCode } from './session-controls.ts';
import type { ServerList } from './session-servers.ts';

const FIRST_WAIT_MS = 500;
const LONGEST_WAIT_MS = 10_000;
const MAX_ANSWER_BYTES = 256 * 1024;
const MAX_SAID_CHARS = 300;
/** What a request and its answer say about themselves that MCP goes by. */
const PASSED_HEADERS = /^(?:content-type|accept|last-event-id|mcp-.+)$/;

type Headers = readonly (readonly [string, string])[];

interface Call {
  readonly path: string;
  readonly method: string;
  readonly headers: Headers;
  readonly body: Buffer[];
  readonly stopped: AbortController;
}

const reasonOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const passed = (headers: Iterable<readonly [string, string]>): Headers => [...headers].filter(([name]) => PASSED_HEADERS.test(name));

const terminals = (list: ServerList, below = ''): string => (list.generation === 'v2'
  ? `/api/pty${below}?${new URLSearchParams({ 'location[directory]': list.directory }).toString()}`
  : `/pty${below}`);

/** Ends a terminal and takes it out of OpenCode's list. */
export async function removeTerminal(list: ServerList, id: string): Promise<void> {
  const response = await requestOpenCode(list.server, 'DELETE', terminals(list, `/${encodeSafePathSegment(id, 'terminal')}`), {
    signal: AbortSignal.timeout(OPENCODE_REQUEST_TIMEOUT_MS),
  });
  if (!response.ok && response.status !== 404) throw new Error(await refusalOf(response));
  await discardBody(response);
}

/** Which terminals GoodVibes has there, for the case that it ends without taking them away. */
export interface TerminalRecord {
  readonly note: (list: ServerList, id: string) => void;
  readonly remove: (list: ServerList, id: string) => Promise<void>;
}

/** One for all conversations with an OpenCode, for as long as any of them needs it. */
export class FarGateway {
  private static readonly all = new Map<string, FarGateway>();
  private users = 0;
  private readonly servers = new Map<string, DriverMcpServerSpec>();
  private readonly secret = crypto.randomBytes(32).toString('base64url');
  private readonly calls = new Map<number, Call>();
  private readonly closing = new AbortController();
  /** Where it listens over there. */
  port = 0;
  private terminal: string | undefined;
  private socket: WebSocket | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private wait = FIRST_WAIT_MS;
  /** Resolves when it can be reached over there, or with why it cannot. */
  private opening: Promise<string | undefined> | undefined;

  private constructor(private readonly key: string, private readonly list: ServerList, private readonly record: TerminalRecord) {}

  /** The one for this OpenCode, until it is let go again with `release`. */
  static hold(list: ServerList, record: TerminalRecord): FarGateway {
    const key = JSON.stringify([list.server.baseClean, list.generation, list.server.headers['authorization']]);
    const gateway = FarGateway.all.get(key) ?? new FarGateway(key, list, record);
    FarGateway.all.set(key, gateway);
    gateway.users += 1;
    return gateway;
  }

  async release(): Promise<void> {
    this.users -= 1;
    if (this.users > 0) return;
    if (FarGateway.all.get(this.key) === this) FarGateway.all.delete(this.key);
    clearTimeout(this.timer);
    this.closing.abort();
    this.drop();
    const end = async (): Promise<void> => {
      await this.opening;
      await this.endTerminal().catch(() => {});
    };
    // The end of a conversation does not wait for an OpenCode that does not answer.
    await doneOrAborted(end(), AbortSignal.timeout(OPENCODE_REQUEST_TIMEOUT_MS));
  }

  /** Why it cannot be reached over there; nothing when it can. */
  open(): Promise<string | undefined> {
    if (!this.opening) {
      clearTimeout(this.timer);
      this.opening = this.start().then(() => undefined, async (err: unknown) => {
        this.drop();
        await this.endTerminal().catch(() => {});
        this.opening = undefined;
        return reasonOf(err);
      });
    }
    return this.opening;
  }

  /** Takes a server. The path it has there. */
  add(spec: DriverMcpServerSpec): string {
    const path = `/${crypto.randomUUID()}`;
    this.servers.set(path, spec);
    return path;
  }

  remove(path: string): void {
    this.servers.delete(path);
  }

  /** A server as OpenCode finds it, as long as the program there has the same port. */
  at(path: string): Pick<DriverMcpServerSpec, 'url' | 'headers'> {
    return { url: `http://127.0.0.1:${this.port}${path}`, headers: { authorization: this.secret } };
  }

  /** As long as it cannot be removed, its program lives on over there, and with it the calls it has not answered. */
  private async endTerminal(): Promise<void> {
    if (this.terminal === undefined) return;
    await this.record.remove(this.list, this.terminal);
    this.terminal = undefined;
  }

  private drop(): void {
    const { socket } = this;
    this.socket = undefined;
    socket?.close(1000);
    for (const { stopped } of this.calls.values()) stopped.abort();
    this.calls.clear();
  }

  private async start(): Promise<void> {
    const { list } = this;
    const { signal } = this.closing;
    await this.endTerminal();
    signal.throwIfAborted();
    const answer = await requestOpenCode(list.server, 'POST', terminals(list), { body: { ...FAR_COMMAND, title: 'GoodVibes' } });
    if (!answer.ok) throw new Error(`OpenCode did not start a terminal: ${await refusalOf(answer)}`);
    const made = await readBoundedJsonStrict(answer, MAX_ANSWER_BYTES, 'OpenCode terminal') as { readonly id?: unknown; readonly data?: { readonly id?: unknown } } | null;
    const id = made?.id ?? made?.data?.id;
    if (typeof id !== 'string') throw new Error('OpenCode did not start a terminal');
    this.terminal = id;
    this.record.note(list, id);
    signal.throwIfAborted();
    this.port = await this.connect(id);
    this.wait = FIRST_WAIT_MS;
  }

  /** Opens the terminal and agrees on the key. Gives the port the program has. */
  private connect(terminal: string): Promise<number> {
    const { list } = this;
    const url = new URL(`${list.server.baseClean}${terminals(list, `/${encodeSafePathSegment(terminal, 'terminal')}/connect`)}`);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    if (list.generation === 'v1') url.searchParams.set('directory', list.directory);
    const { authorization } = list.server.headers;
    const { promise, resolve, reject } = Promise.withResolvers<number>();
    // Bun's sockets take headers. The type is that of a browser's, which do not.
    const socket: WebSocket = Reflect.construct(WebSocket, [url, authorization ? { headers: { authorization } } : {}]);
    this.socket = socket;
    let said = '';
    let isOpen = false;
    let isReady = false;
    const over = (reason: string): void => {
      talk.close();
      reject(new Error(reason));
      if (this.socket !== socket) return;
      this.drop();
      // One that never came to be is not tried again by itself.
      if (!isReady) return;
      this.opening = undefined;
      this.reopen();
    };
    const talk = openTalk({
      crypto,
      isFar: false,
      write: (line) => { if (socket.readyState === WebSocket.OPEN) socket.send(line); },
      onBegun: () => {
        talk.greet();
        void talk.send(FRAME.setup, 0, JSON.stringify({ secret: this.secret, port: this.port }));
      },
      onFrame: (type, id, payload) => {
        if (type === FRAME.setup) {
          isReady = true;
          resolve((JSON.parse(payload.toString()) as { readonly port: number }).port);
        } else {
          this.takeFrame(talk, type, id, payload);
        }
      },
      onSilent: () => { over('nothing has come from the terminal for a minute'); },
    });
    socket.onopen = () => { isOpen = true; };
    socket.onmessage = ({ data }: MessageEvent<unknown>) => {
      // In bytes OpenCode says how far the output has come.
      if (typeof data !== 'string') return;
      if (said.length < MAX_SAID_CHARS) said += data;
      try {
        talk.read(data);
      } catch (err) {
        over(`some of what came from the terminal is missing (${reasonOf(err)})`);
      }
    };
    socket.onclose = ({ code, reason }) => {
      const words = said.startsWith('goodvibes:') ? '' : firstChars(said.trim(), MAX_SAID_CHARS);
      over(isOpen ? words || `the terminal was closed (${reason || code})` : 'the WebSocket to its terminal could not be opened');
    };
    return promise;
  }

  /** OpenCode was started again, or the connection to it broke off. */
  private reopen(): void {
    this.timer = setTimeout(() => {
      void this.open().then((problem) => {
        if (problem === undefined || this.opening || this.closing.signal.aborted) return;
        this.wait = Math.min(this.wait * 2, LONGEST_WAIT_MS);
        this.reopen();
      });
    }, this.wait);
    unrefTimer(this.timer);
  }

  private takeFrame(talk: Talk, type: number, id: number, payload: Buffer): void {
    if (type === FRAME.head) {
      const { path, method, headers } = JSON.parse(payload.toString()) as Pick<Call, 'path' | 'method' | 'headers'>;
      this.calls.set(id, { path, method, headers, body: [], stopped: new AbortController() });
      return;
    }
    const call = this.calls.get(id);
    if (type === FRAME.data) call?.body.push(payload);
    if (type === FRAME.end && call) void this.answer(talk, id, call);
    if (type === FRAME.stop) {
      this.calls.delete(id);
      call?.stopped.abort();
    }
  }

  /** Hands a request to the server it is for, and what that says back over the terminal. */
  private async answer(talk: Talk, id: number, { path, method, headers, body, stopped }: Call): Promise<void> {
    const { signal } = stopped;
    const say = (type: number, payload?: string | Uint8Array): Promise<void> => doneOrAborted(talk.send(type, id, payload), signal);
    let hasBegun = false;
    const begin = (status: number, said: Headers = []): Promise<void> => {
      hasBegun = true;
      return say(FRAME.head, JSON.stringify({ status, headers: said }));
    };
    try {
      const spec = this.servers.get(path);
      if (!spec?.url) {
        await begin(404);
        await say(FRAME.end);
        return;
      }
      const request: RequestInit & { readonly timeout: false } = {
        method,
        timeout: false,
        headers: { ...Object.fromEntries(passed(headers)), ...spec.headers },
        signal,
        ...(body.length > 0 ? { body: new Uint8Array(Buffer.concat(body)) } : {}),
      };
      const response = await this.list.server.fetchImpl(spec.url, request);
      await begin(response.status, passed(response.headers));
      const reader = response.body?.getReader();
      for (let next = await reader?.read(); next && !next.done; next = await reader?.read()) {
        for (let at = 0; at < next.value.length && !signal.aborted; at += PIECE_BYTES) await say(FRAME.data, next.value.subarray(at, at + PIECE_BYTES));
      }
      await say(FRAME.end);
    } catch (err) {
      if (signal.aborted) return;
      console.warn(`[goodvibes] The OpenCode at ${this.list.server.baseClean} got no whole answer of an MCP server: ${reasonOf(err)}`);
      if (hasBegun) {
        await say(FRAME.stop);
      } else {
        await begin(502);
        await say(FRAME.end);
      }
    } finally {
      this.calls.delete(id);
    }
  }
}
