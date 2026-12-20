import { unrefTimer } from '@goodvibes/contracts';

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
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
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
    if (this.closed) throw new Error('CDP session closed');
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
        const err = new Error('CDP WebSocket connection timed out');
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
          settleReject(new Error('CDP session closed'));
          return;
        }
        this.ws = ws;
        settleResolve();
      });
      ws.addEventListener('error', () => {
        const err = new Error('CDP WebSocket connection failed');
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
                const err = new Error(msg.error.message ?? 'CDP error') as Error & { cdpCode?: number };
                if (typeof msg.error.code === 'number') err.cdpCode = msg.error.code;
                p.reject(err);
              } else {
                p.resolve(msg.result);
              }
            }
          } else if (typeof msg.method === 'string') {
            const handlers = this.eventListeners.get(msg.method);
            if (handlers) {
              const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
              const sid = typeof msg.sessionId === 'string' ? msg.sessionId : undefined;
              for (const h of [...handlers]) {
                try { h(params, sid); } catch { /* ignore listener errors */ }
              }
            }
          }
        } catch { /* ignore malformed frames */ }
      });
      ws.addEventListener('close', () => {
        const err = new Error('CDP session closed');
        // H1: Never silently reconnect after a CDP WebSocket disconnect because Chromium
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

  async send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> {
    const effectiveSessionId = sessionId !== undefined ? sessionId : this.defaultSessionId;
    return this.sendRaw(method, params, effectiveSessionId);
  }

  private async sendRaw(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> {
    if (this.closed) throw new Error('CDP session closed');
    await this.connect();
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('CDP session closed');
    }
    const id = this.nextId++;
    const ws = this.ws;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP call "${method}" timed out`));
      }, 15_000);
      unrefTimer(timer);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve((v && typeof v === 'object' ? v : {}) as Record<string, unknown>); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      try {
        ws.send(JSON.stringify(sessionId ? { id, method, params, sessionId } : { id, method, params }));
      } catch (err) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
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
      p.reject(new Error('CDP session closed'));
    }
    connectReject?.(new Error('CDP session closed'));
    try { ws?.close(); } catch { /* ignore */ }
    if (connecting && connecting !== ws) {
      try { connecting.close(); } catch { /* ignore */ }
    }
  }
}
