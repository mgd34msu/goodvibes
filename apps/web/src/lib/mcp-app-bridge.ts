/** Speaks with the page of an MCP server in its frame: JSON-RPC in messages, as the MCP Apps extension has it. */
import { errMsg } from './rpc-helpers.ts';

type Fields = Readonly<Record<string, unknown>>;

export const isFields = (value: unknown): value is Fields => value !== null && typeof value === 'object' && !Array.isArray(value);

/** A page that is still there answers well within this after its frame has loaded something once more. */
const STILL_THERE_WITHIN_MS = 5_000;

/** Told to the page as it is. */
export class PageRequestError extends Error {
  constructor(readonly code: number, message: string) {
    super(message);
  }
}

export interface PageListener {
  readonly request: (method: string, params: Fields) => Promise<Fields>;
  readonly notice: (method: string, params: Fields) => void;
  /** Something else is in the frame now. */
  readonly left: () => void;
}

/** 64 characters nobody can guess. */
export function newPageToken(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * The first script in the page is GoodVibes' own. It hands over a port together with the token only it and this side
 * know, and says when the page is left. Whatever comes later into the same frame has no such port, so before anything
 * is done for a page, and before it is told anything, the port is asked whether that page is still there.
 */
export class PageBridge {
  private port: MessagePort | undefined;
  private isClosed = false;
  private loads = 0;
  private lastId = 0;
  private readonly pings = new Map<string, (isThere: boolean) => void>();
  private readonly asked = new Map<number, () => void>();

  constructor(
    private readonly frame: () => Window | null | undefined,
    private readonly token: string,
    private readonly listener: PageListener,
  ) {}

  /** GoodVibes' own script, which is in every page and in nothing else, has not run. */
  get isWithoutPage(): boolean {
    return !this.isClosed && this.port === undefined;
  }

  readonly receive = (event: MessageEvent): void => {
    const frame = this.frame();
    // A frame kept apart from the web app has no origin.
    if (this.isClosed || !frame || event.source !== frame || event.origin !== 'null' || !isFields(event.data)) return;
    const said = event.data;
    if (said['__gvMcpFrameUnloading'] === this.token) this.leave();
    else if ('__gvMcpAlivePort' in said) this.takePort(said['__gvMcpAlivePort'], event.ports?.[0]);
    else if (said['jsonrpc'] !== '2.0') return;
    else if (this.port) void this.hear(said);
    else this.leave();
  };

  /** The frame has loaded something. Some browsers say that for a link to a mark in the page too. */
  loaded(): void {
    this.loads += 1;
    if (this.loads === 1 || this.isClosed) return;
    if (!this.port) {
      this.leave();
      return;
    }
    const timer = setTimeout(() => this.leave(), STILL_THERE_WITHIN_MS);
    void this.isThere().then((isThere) => { if (isThere) clearTimeout(timer); });
  }

  async tell(method: string, params: Fields): Promise<void> {
    await this.send({ method, params });
  }

  /** Is over with the answer, or when the page is gone. */
  async ask(method: string, params: Fields): Promise<void> {
    this.lastId += 1;
    const id = this.lastId;
    const answered = new Promise<void>((resolve) => { this.asked.set(id, resolve); });
    await this.send({ id, method, params });
    if (!this.isClosed) await answered;
  }

  close(): void {
    this.isClosed = true;
    this.port?.close();
    this.port = undefined;
    for (const settle of this.pings.values()) settle(false);
    this.pings.clear();
    for (const settle of this.asked.values()) settle();
    this.asked.clear();
  }

  private leave(): void {
    if (this.isClosed) return;
    this.close();
    this.listener.left();
  }

  private takePort(token: unknown, port: MessagePort | undefined): void {
    if (token !== this.token || !port) return;
    if (this.port) {
      port.close();
      this.leave();
      return;
    }
    this.port = port;
    port.onmessage = ({ data }: MessageEvent) => {
      const nonce: unknown = isFields(data) ? data['__gvMcpAlivePong'] : undefined;
      if (typeof nonce !== 'string') return;
      this.pings.get(nonce)?.(true);
      this.pings.delete(nonce);
    };
    port.start?.();
  }

  private isThere(): Promise<boolean> {
    const { port } = this;
    if (!port) return Promise.resolve(false);
    const nonce = newPageToken();
    return new Promise((resolve) => {
      this.pings.set(nonce, resolve);
      port.postMessage({ __gvMcpAlivePing: nonce });
    });
  }

  private async send(message: Fields): Promise<void> {
    if (await this.isThere()) this.frame()?.postMessage({ jsonrpc: '2.0', ...message }, '*');
  }

  private async hear({ id, method, params }: Fields): Promise<void> {
    if (!(await this.isThere())) return;
    if (typeof method !== 'string') {
      if (typeof id !== 'number') return;
      this.asked.get(id)?.();
      this.asked.delete(id);
      return;
    }
    const given = isFields(params) ? params : {};
    if (typeof id !== 'string' && typeof id !== 'number') {
      this.listener.notice(method, given);
      return;
    }
    try {
      await this.send({ id, result: await this.listener.request(method, given) });
    } catch (error) {
      await this.send({ id, error: { code: error instanceof PageRequestError ? error.code : -32000, message: errMsg(error) } });
    }
  }
}
