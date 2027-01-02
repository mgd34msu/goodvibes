import { unrefTimer } from '@goodvibes/contracts';
import { PageBoxOpenError, readPageBox, type PageBox } from './page-dialog.ts';

/** Calls that only the page itself can answer, which it doesn't while a box is open on it. */
const ANSWERED_BY_THE_PAGE = /^(?:Runtime\.evaluate|Page\.(?:getFrameTree|createIsolatedWorld|captureScreenshot)|Input\.)/;

/** How long the browser may take for an answer. */
export const ANSWER_LIMIT_MS = 15_000;

const CONNECTION_CLOSED = 'The connection to the browser is closed. Open the page again.';

/** The browser, or that part of it, doesn't know the call. */
export function isMethodMissing(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const cdpCode = (err as { cdpCode?: unknown }).cdpCode;
  if (cdpCode === -32601) return true;
  const msg = err instanceof Error ? err.message : String(err);
  return /wasn't found|method not found|not implemented|unknown method/i.test(msg);
}

/** Lightweight Chrome DevTools Protocol (CDP) JSON-RPC client over WebSocket with single-flight connect, flattened session routing, fail-closed disconnect, and leak-free close. */
export class CdpSessionClient {
  private nextId = 1;
  private ws: WebSocket | null = null;
  private connectingWs: WebSocket | null = null;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private connectReject: ((e: Error) => void) | null = null;
  private connectPromise: Promise<void> | null = null;
  private closed = false;
  private defaultSessionId?: string | undefined;
  private onUnexpectedClose?: (() => void) | undefined;
  private readonly pending = new Map<number, {
    resolve: (v: unknown) => void;
    reject: (e: Error) => void;
    /** Set for a call that the page has to answer. */
    readonly onPage?: string | undefined;
    readonly sessionId?: string | undefined;
  }>();
  /** For each frame, tab or worker that has a session of its own, the session it lies in. */
  private readonly around = new Map<string, string | undefined>();
  private box?: PageBox | undefined;
  private readonly eventListeners = new Map<string, Set<(params: Record<string, unknown>, sessionId?: string) => void>>();

  constructor(
    private readonly wsUrl: string,
    options?: { readonly onUnexpectedClose?: (() => void) | undefined },
  ) {
    this.onUnexpectedClose = options?.onUnexpectedClose;
  }

  setDefaultSessionId(sessionId: string | undefined): void {
    this.defaultSessionId = sessionId;
  }

  getDefaultSessionId(): string | undefined {
    return this.defaultSessionId;
  }

  /** The session of the frame that the one with this session lies in. Undefined for the page itself. */
  sessionAround(sessionId: string): string | undefined {
    const around = this.around.get(sessionId);
    return around === this.defaultSessionId ? undefined : around;
  }

  /** The message or question box that is open on the page, if there is one. */
  openBox(): PageBox | undefined {
    return this.box;
  }

  /** Answers the open box; `text` is what a prompt box gets. */
  async answerBox(accept: boolean, text?: string): Promise<void> {
    const answered = this.box;
    await this.send('Page.handleJavaScriptDialog', { accept, ...(text !== undefined ? { promptText: text } : {}) });
    if (this.box === answered) this.box = undefined;
  }

  private trackBox(method: string, params: Record<string, unknown>): void {
    if (method === 'Page.javascriptDialogClosed') this.box = undefined;
    if (method !== 'Page.javascriptDialogOpening') return;
    this.box = readPageBox(params);
    for (const [id, call] of [...this.pending]) {
      if (call.onPage === undefined) continue;
      this.pending.delete(id);
      call.reject(new PageBoxOpenError(call.onPage));
    }
  }

  /** What was asked of a frame or tab that is gone by now, or of one in it, is never answered. */
  private endCallsToGone(method: string, params: Record<string, unknown>, from: string | undefined): void {
    const sessionId = params['sessionId'];
    if (typeof sessionId !== 'string') return;
    if (method === 'Target.attachedToTarget') this.around.set(sessionId, from);
    if (method !== 'Target.detachedFromTarget') return;
    const gone = new Set([sessionId]);
    for (const outer of gone) {
      for (const [inner, around] of this.around) if (around === outer) gone.add(inner);
      this.around.delete(outer);
    }
    for (const [id, call] of [...this.pending]) {
      if (call.sessionId === undefined || !gone.has(call.sessionId)) continue;
      this.pending.delete(id);
      call.reject(new Error('This frame or tab is gone.'));
    }
  }

  private failClosedOnDisconnect(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    const onClose = this.onUnexpectedClose;
    this.onUnexpectedClose = undefined;
    const ws = this.ws;
    const connecting = this.connectingWs;
    const connectReject = this.connectReject;
    this.ws = null;
    this.connectingWs = null;
    this.connectPromise = null;
    this.connectReject = null;
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
    this.eventListeners.clear();
    const pendingEntries = [...this.pending.values()];
    this.pending.clear();
    const err = new Error(reason);
    for (const p of pendingEntries) p.reject(err);
    connectReject?.(err);
    try { ws?.close(); } catch { /* ignore */ }
    if (connecting && connecting !== ws) {
      try { connecting.close(); } catch { /* ignore */ }
    }
    try { onClose?.(); } catch { /* ignore */ }
  }

  isClosed(): boolean {
    return this.closed;
  }

  hasOpenSocket(): boolean {
    return !this.closed && Boolean(this.ws && this.ws.readyState === WebSocket.OPEN);
  }

  onEvent(method: string, handler: (params: Record<string, unknown>, sessionId?: string) => void): () => void {
    if (this.closed) return () => {};
    const set = this.eventListeners.get(method) ?? new Set();
    set.add(handler);
    this.eventListeners.set(method, set);
    return () => {
      set.delete(handler);
      if (set.size === 0) this.eventListeners.delete(method);
    };
  }

  async connect(): Promise<void> {
    if (this.closed) throw new Error(CONNECTION_CLOSED);
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return;
    if (this.connectPromise) return this.connectPromise;
    this.connectPromise = new Promise<void>((resolve, reject) => {
      let settled = false;
      const settleResolve = (): void => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const settleReject = (err: Error): void => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      const clearConnectState = (ws: WebSocket): void => {
        if (this.connectTimer) {
          clearTimeout(this.connectTimer);
          this.connectTimer = null;
        }
        if (this.connectingWs === ws) this.connectingWs = null;
        if (this.connectReject === settleReject) this.connectReject = null;
        this.connectPromise = null;
      };

      const ws = new WebSocket(this.wsUrl);
      this.connectingWs = ws;
      this.connectReject = settleReject;
      const timer = setTimeout(() => {
        const err = new Error('The browser did not answer for 8 seconds.');
        this.failClosedOnDisconnect(err.message);
        clearConnectState(ws);
        settleReject(err);
        try { ws.close(); } catch { /* ignore */ }
      }, 8_000);
      this.connectTimer = timer;
      unrefTimer(timer);

      ws.addEventListener('open', () => {
        clearConnectState(ws);
        if (this.closed) {
          try { ws.close(); } catch { /* ignore */ }
          settleReject(new Error(CONNECTION_CLOSED));
          return;
        }
        this.ws = ws;
        settleResolve();
      });
      ws.addEventListener('error', () => {
        const err = new Error('The browser can\'t be reached. It may have ended.');
        this.failClosedOnDisconnect(err.message);
        clearConnectState(ws);
        settleReject(err);
        try { ws.close(); } catch { /* ignore */ }
      });
      ws.addEventListener('message', (ev) => {
        if (this.closed) return;
        try {
          const msg = JSON.parse(String(ev.data)) as {
            id?: number;
            method?: string;
            sessionId?: string;
            params?: Record<string, unknown>;
            result?: unknown;
            error?: { code?: number; message?: string };
          };
          if (typeof msg.id === 'number') {
            const p = this.pending.get(msg.id);
            if (p) {
              this.pending.delete(msg.id);
              if (msg.error) {
                const err = new Error(msg.error.message ?? 'The browser refused this without a reason.') as Error & { cdpCode?: number };
                if (typeof msg.error.code === 'number') err.cdpCode = msg.error.code;
                p.reject(err);
              } else {
                p.resolve(msg.result);
              }
            }
          } else if (typeof msg.method === 'string') {
            const handlers = this.eventListeners.get(msg.method);
            const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
            const sid = typeof msg.sessionId === 'string' ? msg.sessionId : undefined;
            if (sid === this.defaultSessionId) this.trackBox(msg.method, params);
            this.endCallsToGone(msg.method, params, sid);
            if (handlers) {
              for (const h of [...handlers]) {
                try { h(params, sid); } catch { /* ignore listener errors */ }
              }
            }
          }
        } catch { /* ignore malformed frames */ }
      });
      ws.addEventListener('close', () => {
        const err = new Error(CONNECTION_CLOSED);
        // Never silently reconnect after a CDP WebSocket disconnect because Chromium
        // clears all session-scoped Fetch/Target/Network/script guards on disconnect.
        this.failClosedOnDisconnect(err.message);
        clearConnectState(ws);
        settleReject(err);
      });
    });
    return this.connectPromise;
  }

  async sendRoot(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    return this.sendRaw(method, params, undefined);
  }

  /** With `isPatient` it waits for as long as the answer takes, where that depends on how soon a site answers. */
  async send(method: string, params: Record<string, unknown> = {}, sessionId?: string, isPatient = false): Promise<Record<string, unknown>> {
    const effectiveSessionId = sessionId !== undefined ? sessionId : this.defaultSessionId;
    return this.sendRaw(method, params, effectiveSessionId, effectiveSessionId === this.defaultSessionId, isPatient ? {} : undefined);
  }

  /**
   * Like `send`, for reading or using a frame that has a session of its own: a box on the page stops it as well. `work` is a
   * script of ours that comes to an end by itself, however large the page is, so it is waited for as long as it takes.
   */
  async sendToFrame(method: string, params: Record<string, unknown>, sessionId: string | undefined, work?: { readonly stop?: AbortSignal | undefined }): Promise<Record<string, unknown>> {
    return this.sendRaw(method, params, sessionId ?? this.defaultSessionId, true, work);
  }

  private async sendRaw(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string,
    stopsAtBox = false,
    work?: { readonly stop?: AbortSignal | undefined },
  ): Promise<Record<string, unknown>> {
    if (this.closed) throw new Error(CONNECTION_CLOSED);
    await this.connect();
    work?.stop?.throwIfAborted();
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error(CONNECTION_CLOSED);
    }
    const onPage = stopsAtBox && ANSWERED_BY_THE_PAGE.test(method) ? method : undefined;
    if (onPage !== undefined && this.box) throw new PageBoxOpenError();
    const id = this.nextId++;
    const ws = this.ws;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const giveUp = (why: unknown): void => {
        this.pending.delete(id);
        end();
        reject(why);
      };
      const timer = work ? undefined : setTimeout(() => giveUp(new Error(`The browser did not answer for ${ANSWER_LIMIT_MS / 1_000} seconds (${method}).`)), ANSWER_LIMIT_MS);
      if (timer) unrefTimer(timer);
      const stopped = (): void => giveUp(work?.stop?.reason);
      work?.stop?.addEventListener('abort', stopped, { once: true });
      const end = (): void => {
        clearTimeout(timer);
        work?.stop?.removeEventListener('abort', stopped);
      };
      this.pending.set(id, {
        resolve: (v) => { end(); resolve((v && typeof v === 'object' ? v : {}) as Record<string, unknown>); },
        reject: (e) => { end(); reject(e); },
        onPage,
        sessionId,
      });
      try {
        ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
      } catch (err) {
        giveUp(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.onUnexpectedClose = undefined;
    const ws = this.ws;
    const connecting = this.connectingWs;
    const connectReject = this.connectReject;
    this.ws = null;
    this.connectingWs = null;
    this.connectPromise = null;
    this.connectReject = null;
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
    this.eventListeners.clear();
    const pendingEntries = [...this.pending.values()];
    this.pending.clear();
    for (const p of pendingEntries) {
      p.reject(new Error(CONNECTION_CLOSED));
    }
    connectReject?.(new Error(CONNECTION_CLOSED));
    try { ws?.close(); } catch { /* ignore */ }
    if (connecting && connecting !== ws) {
      try { connecting.close(); } catch { /* ignore */ }
    }
  }
}
