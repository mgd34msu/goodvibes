import type { AcpPermissionResponseResult } from './protocol.ts';

/**
 * Synchronous pre-write fence for ACP `session/request_permission` responses,
 * lifted directly from `main@0793f5bee:platform/acp/permission-wire.ts`:
 * - Intercepts raw incoming `session/request_permission` asks BEFORE handler dispatch.
 * - Enforces a hard capacity cap (`MAX_PENDING_PERMISSION_ASKS = 1024`).
 * - Reused JSON-RPC `id` or `toolCallId` while pending aborts & invalidates the prior incarnation.
 * - Binds each ask to a single-incarnation `WireScope` (`assertCurrent()` + `AbortController`).
 * - On outgoing `write(message, send)`: synchronously verifies not invalid/finished, `result` identity
 *   & serialized JSON match the bound decision, `scope.assertCurrent()` succeeds, and if approved (`claim`),
 *   runs `claim()` synchronously immediately before writing bytes. Any violation replaces the outgoing
 *   frame with `{ outcome: { outcome: 'cancelled' } }` and notifies `onRefused(reason)`.
 */

export const MAX_PENDING_PERMISSION_ASKS = 1_024;

export interface AcpWireScope {
  readonly signal: AbortSignal;
  assertCurrent(): void;
}

export interface AcpPermissionWriteResult {
  readonly sent: boolean;
  readonly cancelledByFence: boolean;
  readonly reason?: string | undefined;
}

/**
 * Incarnation-bound permission handle returned by `AcpPermissionWire.observeIncoming(...)`.
 * Binds `bindDecision` and `write` directly to the exact `PendingPermissionAsk` incarnation
 * so a stale async handler for a superseded duplicate `rpcId` can NEVER mutate or resolve the
 * newer incarnation, and capacity-rejected asks still emit exactly one `cancelled` frame.
 */
export interface AcpPermissionHandle extends AcpWireScope {
  bindDecision(response: AcpPermissionResponseResult, claim?: () => boolean): void;
  write(
    send: (frame: Record<string, unknown>) => void,
    result?: AcpPermissionResponseResult,
  ): AcpPermissionWriteResult;
}

interface PendingPermissionAsk {
  readonly idKey: string;
  readonly rpcId: string | number;
  readonly toolCallId?: string | undefined;
  readonly scope: AcpWireScope;
  readonly abortController: AbortController;
  readonly overCapacity: boolean;
  emitCancelledOnWrite?: boolean | undefined;
  invalidReason?: string | undefined;
  poisonTrackedId?: string | undefined;
  poisonTrackedToolCallId?: string | undefined;
  finished: boolean;
  boundResponse?: AcpPermissionResponseResult | undefined;
  boundResponseText?: string | undefined;
  boundClaim?: (() => boolean) | undefined;
}

export interface AcpPermissionWireOptions {
  readonly maxPending?: number | undefined;
  readonly onRefused?: ((reason: string, rpcId: string | number) => void) | undefined;
}

function rpcIdKey(id: string | number): string {
  return `${typeof id}:${String(id)}`;
}

export class AcpPermissionWire {
  private readonly byId = new Map<string, PendingPermissionAsk>();
  private readonly byToolCallId = new Map<string, PendingPermissionAsk>();
  private readonly poisonedIds = new Map<string, { count: number; reason: string }>();
  private readonly poisonedToolCallIds = new Map<string, { count: number; reason: string }>();
  private readonly maxPending: number;
  private readonly onRefused?: ((reason: string, rpcId: string | number) => void) | undefined;
  private disposed = false;

  constructor(options?: AcpPermissionWireOptions) {
    this.maxPending = Math.max(1, options?.maxPending ?? MAX_PENDING_PERMISSION_ASKS);
    this.onRefused = options?.onRefused;
  }

  get pendingCount(): number {
    return this.byId.size;
  }

  private trackPoison(
    ask: PendingPermissionAsk,
    reason: string,
    trackId: boolean,
    trackToolCallId: boolean,
  ): void {
    if (ask.finished) return;
    if (trackId && !ask.poisonTrackedId) {
      ask.poisonTrackedId = ask.idKey;
      const existing = this.poisonedIds.get(ask.idKey);
      if (existing) {
        existing.count += 1;
      } else {
        this.poisonedIds.set(ask.idKey, { count: 1, reason });
      }
    }
    if (trackToolCallId && ask.toolCallId && !ask.poisonTrackedToolCallId) {
      ask.poisonTrackedToolCallId = ask.toolCallId;
      const existing = this.poisonedToolCallIds.get(ask.toolCallId);
      if (existing) {
        existing.count += 1;
      } else {
        this.poisonedToolCallIds.set(ask.toolCallId, { count: 1, reason });
      }
    }
  }

  private releasePoison(ask: PendingPermissionAsk): void {
    if (ask.poisonTrackedId) {
      const entry = this.poisonedIds.get(ask.poisonTrackedId);
      if (entry) {
        entry.count -= 1;
        if (entry.count <= 0) this.poisonedIds.delete(ask.poisonTrackedId);
      }
      ask.poisonTrackedId = undefined;
    }
    if (ask.poisonTrackedToolCallId) {
      const entry = this.poisonedToolCallIds.get(ask.poisonTrackedToolCallId);
      if (entry) {
        entry.count -= 1;
        if (entry.count <= 0) this.poisonedToolCallIds.delete(ask.poisonTrackedToolCallId);
      }
      ask.poisonTrackedToolCallId = undefined;
    }
  }

  private finishAsk(ask: PendingPermissionAsk): void {
    ask.finished = true;
    this.releasePoison(ask);
  }

  private invalidateAsk(ask: PendingPermissionAsk, reason: string, emitCancelledOnWrite = false): void {
    if (!ask.invalidReason) {
      ask.invalidReason = reason;
    }
    if (emitCancelledOnWrite) {
      ask.emitCancelledOnWrite = true;
    }
    try {
      ask.abortController.abort(new Error(reason));
    } catch {
      // ignore
    }
    if (this.byId.get(ask.idKey) === ask) {
      this.byId.delete(ask.idKey);
    }
    if (ask.toolCallId && this.byToolCallId.get(ask.toolCallId) === ask) {
      this.byToolCallId.delete(ask.toolCallId);
    }
  }

  private bindAskDecision(
    ask: PendingPermissionAsk,
    response: AcpPermissionResponseResult,
    claim?: () => boolean,
  ): void {
    if (ask.finished || ask.invalidReason || ask.overCapacity) return;
    if (this.byId.get(ask.idKey) !== ask) return;
    ask.boundResponse = response;
    ask.boundResponseText = JSON.stringify(response);
    ask.boundClaim = claim;
  }

  private writeAsk(
    ask: PendingPermissionAsk,
    result: AcpPermissionResponseResult | undefined,
    send: (frame: Record<string, unknown>) => void,
  ): AcpPermissionWriteResult {
    if (ask.finished) {
      this.onRefused?.('Duplicate write attempt for ACP permission ask', ask.rpcId);
      return { sent: false, cancelledByFence: true, reason: 'Duplicate write attempt for ACP permission ask' };
    }

    if (this.disposed) {
      this.finishAsk(ask);
      const reason = ask.invalidReason ?? 'ACP permission wire disposed';
      this.onRefused?.(reason, ask.rpcId);
      return { sent: false, cancelledByFence: true, reason };
    }

    // If this ask was rejected at admission due to capacity overflow, it never entered `byId`,
    // yet the remote ACP peer is still waiting for a JSON-RPC reply on `ask.rpcId`.
    // Emit exactly one `{ outcome: { outcome: 'cancelled' } }` frame so the peer never hangs.
    if (ask.overCapacity || ask.emitCancelledOnWrite) {
      const currentOwner = this.byId.get(ask.idKey);
      if (currentOwner && currentOwner !== ask) {
        this.finishAsk(ask);
        const reason = ask.invalidReason ?? 'ACP permission ask superseded';
        this.onRefused?.(reason, ask.rpcId);
        return { sent: false, cancelledByFence: true, reason };
      }
      this.finishAsk(ask);
      const reason = ask.invalidReason ?? `ACP pending permission ask capacity (${this.maxPending}) exceeded`;
      this.onRefused?.(reason, ask.rpcId);
      send({
        jsonrpc: '2.0',
        id: ask.rpcId,
        result: { outcome: { outcome: 'cancelled' } },
      });
      return { sent: true, cancelledByFence: true, reason };
    }

    // If a newer incarnation superseded this ask on the same rpcId, NEVER write a conflicting
    // frame for the shared rpcId and NEVER remove the newer incarnation from `byId`.
    if (this.byId.get(ask.idKey) !== ask) {
      this.finishAsk(ask);
      const reason = ask.invalidReason ?? 'ACP permission ask superseded';
      this.onRefused?.(reason, ask.rpcId);
      return { sent: false, cancelledByFence: true, reason };
    }

    const failAndCancel = (reason: string): AcpPermissionWriteResult => {
      this.finishAsk(ask);
      if (this.byId.get(ask.idKey) === ask) {
        this.byId.delete(ask.idKey);
      }
      if (ask.toolCallId && this.byToolCallId.get(ask.toolCallId) === ask) {
        this.byToolCallId.delete(ask.toolCallId);
      }
      this.onRefused?.(reason, ask.rpcId);
      send({
        jsonrpc: '2.0',
        id: ask.rpcId,
        result: { outcome: { outcome: 'cancelled' } },
      });
      return { sent: true, cancelledByFence: true, reason };
    };

    try {
      ask.scope.assertCurrent();
    } catch (err) {
      return failAndCancel(err instanceof Error ? err.message : String(err));
    }

    const effectiveResult = result ?? ask.boundResponse;
    if (!ask.boundResponse || !effectiveResult || effectiveResult !== ask.boundResponse) {
      return failAndCancel('Outgoing permission response object does not match bound decision');
    }
    if (JSON.stringify(effectiveResult) !== ask.boundResponseText) {
      return failAndCancel('Outgoing permission response mutated after binding');
    }
    if (ask.boundClaim) {
      let claimed = false;
      try {
        claimed = ask.boundClaim();
      } catch {
        claimed = false;
      }
      if (!claimed) {
        return failAndCancel('Synchronous permission admission claim refused');
      }
    }

    this.finishAsk(ask);
    this.byId.delete(ask.idKey);
    if (ask.toolCallId && this.byToolCallId.get(ask.toolCallId) === ask) {
      this.byToolCallId.delete(ask.toolCallId);
    }
    send({
      jsonrpc: '2.0',
      id: ask.rpcId,
      result: effectiveResult,
    });
    return { sent: true, cancelledByFence: false };
  }

  /**
   * Register an incoming `session/request_permission` ask synchronously BEFORE dispatching to async handlers.
   * Returns a single-incarnation `AcpPermissionHandle` (which also implements `AcpWireScope`).
   */
  observeIncoming(rpcId: string | number, toolCallId?: string): AcpPermissionHandle {
    const idKey = rpcIdKey(rpcId);
    const ac = new AbortController();

    let collisionReason: string | undefined;
    let collidedId = false;
    let collidedToolCallId = false;
    const priorById = this.byId.get(idKey);
    const poisonedById = this.poisonedIds.get(idKey);
    if (priorById) {
      collisionReason = `Duplicate ACP permission JSON-RPC id ${String(rpcId)}`;
      collidedId = true;
      this.trackPoison(priorById, collisionReason, true, Boolean(priorById.toolCallId));
      this.invalidateAsk(priorById, collisionReason);
    } else if (poisonedById) {
      collisionReason = poisonedById.reason;
      collidedId = true;
    }
    if (toolCallId) {
      const priorByTool = this.byToolCallId.get(toolCallId);
      const poisonedByTool = this.poisonedToolCallIds.get(toolCallId);
      if (priorByTool) {
        const toolReason = `Duplicate ACP permission toolCallId ${toolCallId}`;
        collisionReason ??= toolReason;
        collidedToolCallId = true;
        // If `priorByTool` has a distinct rpcId, keep it in `byId` so its write emits a single `cancelled` reply instead of hanging the peer
        const distinctRpcId = priorByTool.idKey !== idKey;
        this.trackPoison(priorByTool, toolReason, !distinctRpcId, true);
        this.invalidateAsk(priorByTool, toolReason, distinctRpcId);
      } else if (poisonedByTool) {
        collisionReason ??= poisonedByTool.reason;
        collidedToolCallId = true;
      }
    }

    const overCapacity = !this.disposed && !collisionReason && this.byId.size >= this.maxPending;

    const ask: PendingPermissionAsk = {
      idKey,
      rpcId,
      toolCallId,
      abortController: ac,
      overCapacity: overCapacity || Boolean(collisionReason),
      finished: false,
      scope: {
        signal: ac.signal,
        assertCurrent: () => {
          if (this.disposed) throw new Error('ACP permission wire disposed');
          if (ask.finished) throw new Error('ACP permission ask already finished');
          if (ask.invalidReason) throw new Error(ask.invalidReason);
          if (this.byId.get(idKey) !== ask) throw new Error('ACP permission ask superseded');
          if (toolCallId && this.byToolCallId.get(toolCallId) !== ask) {
            throw new Error('ACP permission toolCallId superseded');
          }
          if (ac.signal.aborted) throw new Error('ACP permission ask aborted');
        },
      },
    };

    const handle: AcpPermissionHandle = {
      signal: ask.scope.signal,
      assertCurrent: () => ask.scope.assertCurrent(),
      bindDecision: (response, claim) => this.bindAskDecision(ask, response, claim),
      write: (send, result) => this.writeAsk(ask, result, send),
    };

    if (this.disposed) {
      ask.invalidReason = 'ACP permission wire disposed';
      ac.abort(new Error(ask.invalidReason));
      return handle;
    }

    if (collisionReason) {
      ask.invalidReason = collisionReason;
      this.trackPoison(ask, collisionReason, collidedId || true, Boolean(toolCallId && (collidedToolCallId || true)));
      ac.abort(new Error(collisionReason));
      return handle;
    }

    if (overCapacity) {
      ask.invalidReason = `ACP pending permission ask capacity (${this.maxPending}) exceeded`;
      ac.abort(new Error(ask.invalidReason));
      return handle;
    }

    this.byId.set(idKey, ask);
    if (toolCallId) {
      this.byToolCallId.set(toolCallId, ask);
    }
    return handle;
  }

  /** Bind the exact computed response object (and optional synchronous approval claim) to the active ask by `rpcId`. */
  bindDecision(
    rpcId: string | number,
    response: AcpPermissionResponseResult,
    claim?: () => boolean,
  ): void {
    const ask = this.byId.get(rpcIdKey(rpcId));
    if (!ask) return;
    this.bindAskDecision(ask, response, claim);
  }

  /**
   * Synchronous pre-write fence by `rpcId`: verifies every invariant immediately before writing bytes.
   * Prefer `handle.write(send)` returned by `observeIncoming(...)` for incarnation-isolated safety.
   */
  write(
    message: { readonly jsonrpc: '2.0'; readonly id: string | number; readonly result: AcpPermissionResponseResult },
    send: (frame: Record<string, unknown>) => void,
  ): AcpPermissionWriteResult {
    const idKey = rpcIdKey(message.id);
    const ask = this.byId.get(idKey);
    if (!ask) {
      this.onRefused?.('Unknown or already-completed ACP permission ask', message.id);
      return { sent: false, cancelledByFence: true, reason: 'Unknown or already-completed ACP permission ask' };
    }
    return this.writeAsk(ask, message.result, send);
  }

  /** Abort and invalidate all pending asks for an aborted turn without disposing the wire for subsequent turns. */
  cancelAllPending(reason = 'ACP turn aborted'): void {
    for (const ask of [...this.byId.values()]) {
      this.invalidateAsk(ask, reason, true);
    }
    this.byToolCallId.clear();
  }

  /** Abort and invalidate all pending asks when the ACP connection shuts down. */
  dispose(reason = 'ACP connection closed'): void {
    this.disposed = true;
    for (const ask of this.byId.values()) {
      this.invalidateAsk(ask, reason);
    }
    this.byId.clear();
    this.byToolCallId.clear();
    this.poisonedIds.clear();
    this.poisonedToolCallIds.clear();
  }
}
