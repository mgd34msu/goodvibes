import type {
  GoodVibesModule,
  ModuleManifest,
  ModuleToolRegistration,
  RiskClass,
  RpcMethodRegistration,
  WsClientFrame,
  WsServerFrame,
} from '@goodvibes/contracts';
import { WsClientFrameSchema } from '@goodvibes/contracts';
import type { EventSink } from './event-sink.ts';

export interface ModuleToolBridge {
  readonly hasTool: (name: string) => boolean;
  readonly registerTool: (tool: ModuleToolRegistration) => void;
  readonly unregisterTool: (name: string) => void;
}

export class ModuleRegistry {
  private readonly modules = new Map<string, GoodVibesModule>();
  private readonly pendingRegistrations = new Map<string, Promise<void>>();
  private readonly moduleRpcNames = new Map<string, string[]>();
  private readonly moduleToolNames = new Map<string, string[]>();
  private readonly rpcMethods = new Map<string, RpcMethodRegistration>();
  private readonly sink: EventSink;
  private readonly toolBridge?: ModuleToolBridge | undefined;

  constructor(sink: EventSink, toolBridge?: ModuleToolBridge) {
    this.sink = sink;
    this.toolBridge = toolBridge;
  }

  has(moduleId: string): boolean {
    return this.modules.has(moduleId);
  }

  /** Idempotent concurrency-safe registration: concurrent callers await the same setup promise. */
  async ensureRegistered(moduleId: string, factory: () => GoodVibesModule): Promise<void> {
    if (this.modules.has(moduleId)) return;
    const inflight = this.pendingRegistrations.get(moduleId);
    if (inflight) {
      await inflight;
      return;
    }
    await this.register(factory());
  }

  async register(mod: GoodVibesModule): Promise<void> {
    const id = mod.manifest.id;
    if (this.modules.has(id) || this.pendingRegistrations.has(id)) {
      throw new Error(`Duplicate module id: ${id}`);
    }
    const ownedMethods: string[] = [];
    const ownedTools: string[] = [];
    const run = Promise.resolve().then(async () => {
      try {
        await mod.setup({
          registerRpc: (reg) => {
            if (this.rpcMethods.has(reg.method)) {
              throw new Error(`Duplicate RPC method: ${reg.method}`);
            }
            this.rpcMethods.set(reg.method, reg as RpcMethodRegistration);
            ownedMethods.push(reg.method);
          },
          registerTool: (tool) => {
            if (this.toolBridge) {
              if (this.toolBridge.hasTool(tool.name)) {
                throw new Error(`Duplicate tool name: ${tool.name}`);
              }
              this.toolBridge.registerTool(tool);
              ownedTools.push(tool.name);
            }
          },
          publishEvent: (event, sessionId) => this.sink.commit([{ event, sessionId }])[0]!,
        });
        this.modules.set(id, mod);
        this.moduleRpcNames.set(id, ownedMethods);
        this.moduleToolNames.set(id, ownedTools);
      } catch (err) {
        for (const method of ownedMethods) {
          this.rpcMethods.delete(method);
        }
        for (const toolName of ownedTools) {
          this.toolBridge?.unregisterTool(toolName);
        }
        throw err;
      } finally {
        this.pendingRegistrations.delete(id);
      }
    });
    this.pendingRegistrations.set(id, run);
    await run;
  }

  async unregister(moduleId: string): Promise<boolean> {
    const mod = this.modules.get(moduleId);
    if (!mod) return false;
    if (mod.dispose) await mod.dispose();
    for (const method of this.moduleRpcNames.get(moduleId) ?? []) {
      this.rpcMethods.delete(method);
    }
    for (const toolName of this.moduleToolNames.get(moduleId) ?? []) {
      this.toolBridge?.unregisterTool(toolName);
    }
    this.moduleRpcNames.delete(moduleId);
    this.moduleToolNames.delete(moduleId);
    this.modules.delete(moduleId);
    return true;
  }

  listManifests(): ModuleManifest[] {
    return [...this.modules.values()].map((m) => m.manifest);
  }

  listMethods(): Array<{ readonly method: string; readonly riskClass: string; readonly description: string }> {
    return [...this.rpcMethods.values()].map((m) => ({
      method: m.method,
      riskClass: m.riskClass,
      description: m.description,
    }));
  }

  async invoke(
    method: string,
    rawParams: unknown,
    idempotencyKey?: string,
    authorize?: (method: string, riskClass: RiskClass) => string | null,
  ): Promise<{ readonly ok: true; readonly result: unknown } | { readonly ok: false; readonly code: string; readonly message: string; readonly status: number }> {
    const reg = this.rpcMethods.get(method);
    if (!reg) {
      return { ok: false, code: 'METHOD_NOT_FOUND', message: `Unknown RPC method: ${method}`, status: 404 };
    }
    if (authorize) {
      const deniedMsg = authorize(reg.method, reg.riskClass);
      if (deniedMsg) {
        return { ok: false, code: 'FORBIDDEN', message: deniedMsg, status: 403 };
      }
    }
    if (idempotencyKey) {
      const cached = this.sink.getIdempotentResponse(idempotencyKey, method);
      if (cached !== undefined) return { ok: true, result: cached };
    }
    const parsed = reg.inputSchema.safeParse(rawParams ?? {});
    if (!parsed.success) {
      return {
        ok: false,
        code: 'INVALID_PARAMS',
        message: parsed.error.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`).join('; '),
        status: 400,
      };
    }
    try {
      const result = await reg.handler(parsed.data);
      if (idempotencyKey) {
        this.sink.saveIdempotentResponse(idempotencyKey, method, result);
      }
      return { ok: true, result };
    } catch (error) {
      return {
        ok: false,
        code: 'INTERNAL_ERROR',
        message: error instanceof Error ? error.message : String(error),
        status: 500,
      };
    }
  }

  async disposeAll(): Promise<void> {
    for (const mod of this.modules.values()) {
      if (mod.dispose) await mod.dispose();
    }
  }
}

export interface WsConnectionAdapter {
  send(frame: WsServerFrame): void;
  close?: (() => void) | undefined;
  readonly deviceId?: string | undefined;
  readonly authorize?: ((method: string, riskClass: RiskClass) => string | null) | undefined;
}

interface ClientSubState {
  readonly adapter: WsConnectionAdapter;
  sessionFilter?: string | undefined;
  subscribed: boolean;
}

/**
 * Unified WebSocket RPC + cursor-resumable delta hub.
 * Every connected WebUI, Tauri Desktop, and CLI client speaks this exact protocol.
 */
export class KernelWsHub {
  private readonly clients = new Set<ClientSubState>();
  private readonly unsubSink: () => void;

  constructor(
    private readonly sink: EventSink,
    private readonly registry: ModuleRegistry,
  ) {
    this.unsubSink = this.sink.subscribe((envelope) => {
      for (const client of this.clients) {
        if (!client.subscribed) continue;
        if (client.sessionFilter && envelope.sessionId && envelope.sessionId !== client.sessionFilter) {
          continue;
        }
        client.adapter.send({ kind: 'event', envelope });
      }
    });
  }

  /** Immediately disconnect any active WS connections authenticated as `deviceId` (or all paired devices if omitted). */
  disconnectDevice(deviceId?: string): void {
    for (const client of [...this.clients]) {
      if (!client.adapter.deviceId) continue;
      if (deviceId === undefined || client.adapter.deviceId === deviceId) {
        this.clients.delete(client);
        try { client.adapter.close?.(); } catch { /* already closed */ }
      }
    }
  }

  attach(adapter: WsConnectionAdapter): {
    readonly onMessage: (raw: string) => Promise<void>;
    readonly onClose: () => void;
  } {
    const state: ClientSubState = { adapter, subscribed: false };
    this.clients.add(state);

    const onMessage = async (raw: string): Promise<void> => {
      if (!this.clients.has(state)) return;
      let json: unknown;
      try {
        json = JSON.parse(raw);
      } catch {
        return;
      }
      const parsed = WsClientFrameSchema.safeParse(json);
      if (!parsed.success) return;
      await this.handleFrame(state, parsed.data);
    };

    const onClose = (): void => {
      this.clients.delete(state);
    };

    return { onMessage, onClose };
  }

  private async handleFrame(client: ClientSubState, frame: WsClientFrame): Promise<void> {
    switch (frame.kind) {
      case 'ping':
        client.adapter.send({ kind: 'pong', ts: frame.ts });
        break;
      case 'subscribe': {
        if (client.adapter.authorize?.('shell.snapshot', 'read')) {
          return;
        }
        client.subscribed = true;
        client.sessionFilter = frame.sessionId;
        if (frame.sinceSeq === undefined || frame.sinceSeq === 0) {
          client.adapter.send({ kind: 'snapshot', snapshot: this.sink.getShellSnapshot() });
          return;
        }
        const replay = this.sink.readEventsSince(frame.sinceSeq, frame.sessionId);
        if (replay.gap) {
          client.adapter.send({
            kind: 'gap',
            expectedSeq: frame.sinceSeq + 1,
            currentSeq: this.sink.getCurrentSeq(),
          });
          client.adapter.send({ kind: 'snapshot', snapshot: this.sink.getShellSnapshot() });
          return;
        }
        for (const env of replay.events) {
          client.adapter.send({ kind: 'event', envelope: env });
        }
        break;
      }
      case 'unsubscribe':
        if (!frame.sessionId || client.sessionFilter === frame.sessionId) {
          client.sessionFilter = undefined;
          client.subscribed = false;
        }
        break;
      case 'rpc.request': {
        const res = await this.registry.invoke(frame.method, frame.params, frame.idempotencyKey, client.adapter.authorize);
        if (res.ok) {
          client.adapter.send({
            kind: 'rpc.response',
            requestId: frame.requestId,
            ok: true,
            result: res.result,
          });
        } else {
          client.adapter.send({
            kind: 'rpc.response',
            requestId: frame.requestId,
            ok: false,
            error: { code: res.code, message: res.message, status: res.status },
          });
        }
        break;
      }
    }
  }

  dispose(): void {
    this.unsubSink();
    this.clients.clear();
  }
}
