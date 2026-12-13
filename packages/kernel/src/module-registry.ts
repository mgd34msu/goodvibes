import { createHash } from 'node:crypto';
import type {
  EventDomain,
  EventEnvelope,
  GoodVibesModule,
  ModuleManifest,
  ModuleToolRegistration,
  RiskClass,
  RpcMethodRegistration,
  WsClientFrame,
  WsServerFrame,
} from '@goodvibes/contracts';
import { getEventDomain, WsClientFrameSchema } from '@goodvibes/contracts';
import type { EventSink } from './event-sink.ts';
import { WebSocketMessageAssembler } from './ws-transport.ts';

export interface ModuleToolBridge {
  readonly hasTool: (name: string) => boolean;
  readonly registerTool: (tool: ModuleToolRegistration) => void;
  readonly unregisterTool: (name: string) => void;
}

export class ModuleRegistry {
  private readonly modules = new Map<string, GoodVibesModule>();
  private readonly pendingRegistrations = new Map<string, Promise<void>>();
  private readonly pendingUnregistrations = new Map<string, Promise<void>>();
  private readonly moduleRpcNames = new Map<string, string[]>();
  private readonly moduleToolNames = new Map<string, string[]>();
  private readonly rpcMethods = new Map<string, RpcMethodRegistration>();
  private readonly inFlightIdempotent = new Map<string, Promise<{ readonly ok: true; readonly result: unknown } | { readonly ok: false; readonly code: string; readonly message: string; readonly status: number }>>();
  private readonly sink: EventSink;
  private readonly toolBridge?: ModuleToolBridge | undefined;

  constructor(sink: EventSink, toolBridge?: ModuleToolBridge) {
    this.sink = sink;
    this.toolBridge = toolBridge;
  }

  has(moduleId: string): boolean {
    return this.modules.has(moduleId);
  }

  /** Idempotent concurrency-safe registration: concurrent callers await any in-flight unregister/register. */
  async ensureRegistered(moduleId: string, factory: () => GoodVibesModule): Promise<void> {
    while (true) {
      const inflightUnreg = this.pendingUnregistrations.get(moduleId);
      if (inflightUnreg) {
        await inflightUnreg;
        continue;
      }
      const inflightReg = this.pendingRegistrations.get(moduleId);
      if (inflightReg) {
        await inflightReg;
        if (this.modules.has(moduleId) && !this.pendingUnregistrations.has(moduleId)) return;
        continue;
      }
      if (this.modules.has(moduleId)) return;
      await this.register(factory());
      return;
    }
  }

  async register(mod: GoodVibesModule): Promise<void> {
    const id = mod.manifest.id;
    while (this.pendingUnregistrations.has(id)) {
      await this.pendingUnregistrations.get(id);
    }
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
    const existingUnreg = this.pendingUnregistrations.get(moduleId);
    if (existingUnreg) {
      await existingUnreg;
      return false;
    }
    let didUnregister = false;
    const run = Promise.resolve().then(async () => {
      try {
        const inflightReg = this.pendingRegistrations.get(moduleId);
        if (inflightReg) {
          try {
            await inflightReg;
          } catch {
            // Registration failed and rolled itself back; nothing to dispose.
          }
        }
        const mod = this.modules.get(moduleId);
        if (!mod) return;
        try {
          if (mod.dispose) await mod.dispose();
        } finally {
          for (const method of this.moduleRpcNames.get(moduleId) ?? []) {
            this.rpcMethods.delete(method);
          }
          for (const toolName of this.moduleToolNames.get(moduleId) ?? []) {
            this.toolBridge?.unregisterTool(toolName);
          }
          this.moduleRpcNames.delete(moduleId);
          this.moduleToolNames.delete(moduleId);
          this.modules.delete(moduleId);
          didUnregister = true;
        }
      } finally {
        this.pendingUnregistrations.delete(moduleId);
      }
    });
    this.pendingUnregistrations.set(moduleId, run);
    await run;
    return didUnregister;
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
    principalScope = 'owner',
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
    const parsed = reg.inputSchema.safeParse(rawParams ?? {});
    if (!parsed.success) {
      return {
        ok: false,
        code: 'INVALID_PARAMS',
        message: parsed.error.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`).join('; '),
        status: 400,
      };
    }
    const scopedIdemKey = idempotencyKey
      ? `${principalScope}:${createHash('sha256').update(JSON.stringify(parsed.data ?? null)).digest('hex').slice(0, 16)}:${idempotencyKey}`
      : undefined;
    if (scopedIdemKey) {
      const cached = this.sink.getIdempotentResponse(scopedIdemKey, method);
      if (cached !== undefined) return { ok: true, result: cached };
      const pending = this.inFlightIdempotent.get(`${method}\0${scopedIdemKey}`);
      if (pending) return pending;
    }
    const run = (async (): Promise<{ readonly ok: true; readonly result: unknown } | { readonly ok: false; readonly code: string; readonly message: string; readonly status: number }> => {
      try {
        const result = await reg.handler(parsed.data);
        if (scopedIdemKey) {
          this.sink.saveIdempotentResponse(scopedIdemKey, method, result);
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
    })();
    if (scopedIdemKey) {
      const inflightKey = `${method}\0${scopedIdemKey}`;
      this.inFlightIdempotent.set(inflightKey, run);
      void run.finally(() => {
        if (this.inFlightIdempotent.get(inflightKey) === run) {
          this.inFlightIdempotent.delete(inflightKey);
        }
      });
    }
    return run;
  }

  async disposeAll(): Promise<void> {
    for (const mod of this.modules.values()) {
      if (mod.dispose) await mod.dispose();
    }
  }
}

export interface WsRpcRejection {
  readonly code: string;
  readonly message: string;
  readonly status?: number | undefined;
  readonly refusalCode?: string | undefined;
  readonly nextAction?: string | undefined;
  readonly next?: readonly string[] | undefined;
}

export interface WsConnectionAdapter {
  send(frame: WsServerFrame): void;
  /** Optional pre-serialized frame delivery path used for WeakMap-memoized fanout and outbox backpressure. */
  sendRaw?: ((serializedFrame: string) => void) | undefined;
  close?: (() => void) | undefined;
  readonly deviceId?: string | undefined;
  readonly authorize?: ((method: string, riskClass: RiskClass) => string | null) | undefined;
  readonly authorizeSubscribe?: ((domains?: readonly EventDomain[]) => string | null) | undefined;
  readonly beforeRpc?: ((
    frame: Extract<WsClientFrame, { readonly kind: 'rpc.request' }>,
    rawAssembled: Record<string, unknown>,
  ) => Promise<WsRpcRejection | null> | WsRpcRejection | null) | undefined;
  readonly runRpc?: (<T>(fn: () => Promise<T>) => Promise<T>) | undefined;
}

interface ClientSubState {
  readonly adapter: WsConnectionAdapter;
  readonly assembler: WebSocketMessageAssembler;
  sessionFilter?: string | undefined;
  domainFilter?: ReadonlySet<EventDomain> | undefined;
  subscribed: boolean;
}

export interface KernelWsHubMetrics {
  readonly connectedClients: number;
  readonly subscribedClients: number;
  readonly memoizedSerializationHits: number;
  readonly memoizedSerializationMisses: number;
  readonly broadcastDeliveries: number;
}

/**
 * Unified WebSocket RPC + cursor-resumable delta hub.
 * Every connected WebUI, Tauri Desktop, and CLI client speaks this exact protocol.
 * Memoizes serialized event frames per `EventEnvelope` in a `WeakMap` so multi-client
 * fanout serializes each envelope at most once.
 */
export class KernelWsHub {
  private readonly clients = new Set<ClientSubState>();
  private readonly serializedFrameCache = new WeakMap<EventEnvelope, string>();
  private readonly unsubSink: () => void;
  private readonly unsubLiveDelta: () => void;
  private memoHits = 0;
  private memoMisses = 0;
  private broadcastDeliveries = 0;

  constructor(
    private readonly sink: EventSink,
    private readonly registry: ModuleRegistry,
  ) {
    const fanout = (envelope: EventEnvelope): void => {
      const domain = getEventDomain(envelope.event);
      for (const client of this.clients) {
        if (!client.subscribed) continue;
        if (client.sessionFilter && envelope.sessionId && envelope.sessionId !== client.sessionFilter) {
          continue;
        }
        if (client.domainFilter && !client.domainFilter.has(domain)) {
          continue;
        }
        this.deliverEvent(client, envelope);
      }
    };
    this.unsubSink = this.sink.subscribe(fanout);
    this.unsubLiveDelta = this.sink.subscribeLiveDelta(fanout);
  }

  private getSerializedEventFrame(envelope: EventEnvelope): string {
    const cached = this.serializedFrameCache.get(envelope);
    if (cached !== undefined) {
      this.memoHits += 1;
      return cached;
    }
    this.memoMisses += 1;
    const serialized = JSON.stringify({ kind: 'event', envelope } satisfies WsServerFrame);
    this.serializedFrameCache.set(envelope, serialized);
    return serialized;
  }

  private deliverEvent(client: ClientSubState, envelope: EventEnvelope): void {
    if (!this.clients.has(client)) return;
    this.broadcastDeliveries += 1;
    if (client.adapter.sendRaw) {
      client.adapter.sendRaw(this.getSerializedEventFrame(envelope));
    } else {
      client.adapter.send({ kind: 'event', envelope });
    }
  }

  getMetrics(): KernelWsHubMetrics {
    let subscribedClients = 0;
    for (const c of this.clients) {
      if (c.subscribed) subscribedClients += 1;
    }
    return {
      connectedClients: this.clients.size,
      subscribedClients,
      memoizedSerializationHits: this.memoHits,
      memoizedSerializationMisses: this.memoMisses,
      broadcastDeliveries: this.broadcastDeliveries,
    };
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
    const state: ClientSubState = {
      adapter,
      assembler: new WebSocketMessageAssembler(),
      subscribed: false,
    };
    this.clients.add(state);

    const onMessage = async (raw: string): Promise<void> => {
      if (!this.clients.has(state)) return;
      let rawJson: unknown;
      try {
        rawJson = JSON.parse(raw);
      } catch {
        state.assembler.reset();
        return;
      }
      let assembled: unknown;
      try {
        assembled = state.assembler.accept(rawJson);
      } catch (err) {
        state.assembler.reset();
        state.adapter.send({
          kind: 'error',
          code: 'INVALID_FRAME',
          message: err instanceof Error ? err.message : 'Invalid WebSocket chunk frame',
        });
        return;
      }
      if (assembled === undefined) return;
      const parsed = WsClientFrameSchema.safeParse(assembled);
      if (!parsed.success) {
        state.adapter.send({
          kind: 'error',
          code: 'INVALID_PARAMS',
          message: parsed.error.issues.map((i) => `${i.path.join('.') || 'frame'}: ${i.message}`).join('; '),
        });
        return;
      }
      const rawAssembled: Record<string, unknown> = assembled && typeof assembled === 'object' && !Array.isArray(assembled)
        ? (assembled as Record<string, unknown>)
        : {};
      await this.handleFrame(state, parsed.data, rawAssembled);
    };

    const onClose = (): void => {
      state.subscribed = false;
      state.assembler.reset();
      this.clients.delete(state);
    };

    return { onMessage, onClose };
  }

  private async handleFrame(
    client: ClientSubState,
    frame: WsClientFrame,
    rawAssembled: Record<string, unknown>,
  ): Promise<void> {
    switch (frame.kind) {
      case 'ping':
        client.adapter.send({ kind: 'pong', ts: frame.ts });
        break;
      case 'subscribe': {
        if (client.adapter.authorize?.('shell.snapshot', 'read')) {
          client.adapter.send({ kind: 'error', code: 'FORBIDDEN', message: 'Insufficient scope for subscription' });
          return;
        }
        const subDenied = client.adapter.authorizeSubscribe?.(frame.domains);
        if (subDenied) {
          client.adapter.send({ kind: 'error', code: 'FORBIDDEN', message: subDenied });
          return;
        }
        // Keep subscribed=false while flushing/reading snapshot or replay so flushStreamingDeltas()
        // cannot fanout a future seq before replay events are delivered.
        client.subscribed = false;
        client.sessionFilter = frame.sessionId;
        client.domainFilter = frame.domains && frame.domains.length > 0
          ? new Set<EventDomain>(frame.domains)
          : undefined;
        if (frame.sinceSeq === undefined || frame.sinceSeq === 0) {
          client.adapter.send({ kind: 'snapshot', snapshot: this.sink.getShellSnapshot() });
          if (this.clients.has(client)) client.subscribed = true;
          return;
        }
        const replay = this.sink.readEventsSince(frame.sinceSeq, frame.sessionId);
        if (replay.gap) {
          client.adapter.send({
            kind: 'gap',
            expectedSeq: frame.sinceSeq + 1,
            currentSeq: this.sink.getCurrentSeq(),
          });
          if (!this.clients.has(client)) return;
          client.adapter.send({ kind: 'snapshot', snapshot: this.sink.getShellSnapshot() });
          if (this.clients.has(client)) client.subscribed = true;
          return;
        }
        for (const env of replay.events) {
          if (!this.clients.has(client)) return;
          if (client.domainFilter && !client.domainFilter.has(getEventDomain(env.event))) {
            continue;
          }
          this.deliverEvent(client, env);
        }
        if (this.clients.has(client)) client.subscribed = true;
        break;
      }
      case 'unsubscribe':
        if (!frame.sessionId || client.sessionFilter === frame.sessionId) {
          client.sessionFilter = undefined;
          client.domainFilter = undefined;
          client.subscribed = false;
        }
        break;
      case 'rpc.request': {
        if (client.adapter.beforeRpc) {
          let rejected: WsRpcRejection | null;
          try {
            rejected = await client.adapter.beforeRpc(frame, rawAssembled);
          } catch (error) {
            rejected = {
              code: 'INTERNAL_ERROR',
              message: error instanceof Error ? error.message : String(error),
              status: 500,
            };
          }
          if (!this.clients.has(client)) break;
          if (rejected) {
            const errorPayload: WsRpcRejection = {
              code: rejected.code,
              message: rejected.message,
              ...(rejected.status !== undefined ? { status: rejected.status } : {}),
              ...(rejected.refusalCode !== undefined ? { refusalCode: rejected.refusalCode } : {}),
              ...(rejected.nextAction !== undefined ? { nextAction: rejected.nextAction } : {}),
              ...(rejected.next !== undefined ? { next: rejected.next } : {}),
            };
            client.adapter.send({
              kind: 'rpc.response',
              requestId: frame.requestId,
              ok: false,
              error: errorPayload,
            });
            break;
          }
        }
        const invokeRpc = () => this.registry.invoke(
          frame.method,
          frame.params,
          frame.idempotencyKey,
          client.adapter.authorize,
          client.adapter.deviceId ? `device:${client.adapter.deviceId}` : 'owner',
        );
        const res = client.adapter.runRpc
          ? await client.adapter.runRpc(invokeRpc)
          : await invokeRpc();
        if (!this.clients.has(client)) break;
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
    this.unsubLiveDelta();
    for (const c of this.clients) c.assembler.reset();
    this.clients.clear();
  }
}
