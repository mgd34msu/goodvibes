import { randomUUID } from 'node:crypto';
import {
  permissionModeToAutonomyLevel,
  type ApprovalRecord,
  type ApprovalScope,
  type AttachmentRecord,
  type AutonomyLevel,
  type CheckpointRecord,
  type DriverId,
  type FleetNodeRecord,
  type MessageRecord,
  type PermissionMode,
  type ProjectRecord,
  type QueuedMessageRecord,
  type RiskClass,
  type SessionRecord,
  type ToolActivitySummary,
  type TurnUsage,
} from '@goodvibes/contracts';
import {
  PolicyGate,
  resolveAutonomousAction,
  type AutonomyResolutionOptions,
  type OwnerApproval,
  type TurnInputParty,
} from '@goodvibes/policy';
import { redactLocalText } from '@goodvibes/redaction';
import type { EventSink, OutboxRow } from './event-sink.ts';

export interface TurnExecutionContext {
  readonly session: SessionRecord;
  readonly turnId: string;
  readonly userMessageId: string;
  readonly assistantMessageId: string;
  readonly prompt: string;
  readonly attachments?: readonly AttachmentRecord[] | undefined;
  /** True ONLY when initiated directly by a fresh owner prompt on an idle session (not pre-queued or delegated). */
  readonly explicitOwnerTurn: boolean;
  readonly signal: AbortSignal;
}

export interface SessionLifecycleHooks {
  readonly onPreTurn?: ((ctx: { readonly sessionId: string; readonly turnId: string; readonly prompt: string; readonly cwd: string }) => Promise<{ readonly allow: boolean; readonly reason?: string }> | { readonly allow: boolean; readonly reason?: string }) | undefined;
  readonly onPostTurn?: ((ctx: { readonly sessionId: string; readonly turnId: string; readonly status: 'completed' | 'cancelled' | 'failed'; readonly content: string }) => Promise<void> | void) | undefined;
  readonly onPreTool?: ((ctx: { readonly sessionId: string; readonly turnId: string; readonly toolName: string; readonly summary: string; readonly workspaceRoot: string }) => Promise<{ readonly allow: boolean; readonly reason?: string }> | { readonly allow: boolean; readonly reason?: string }) | undefined;
  readonly onPostTool?: ((ctx: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly callId: string;
    readonly toolName: string;
    readonly status: 'done' | 'error' | 'cancelled';
    readonly detail?: string;
    readonly callDetail?: string;
    readonly startedAt?: number;
  }) => Promise<void> | void) | undefined;
}

export type TurnExecutor = (ctx: TurnExecutionContext) => Promise<void>;

export class SessionEngine {
  readonly sink: EventSink;
  readonly policy: PolicyGate;
  private readonly activeAbortControllers = new Map<string, AbortController>();
  private readonly queuedAttachments = new Map<string, readonly AttachmentRecord[]>();
  private readonly activeToolMeta = new Map<string, { readonly toolName: string; readonly callDetail?: string | undefined; readonly startedAt: number }>();
  private readonly pendingApprovals = new Map<
    string,
    {
      resolve: (res: { readonly approved: boolean; readonly scope: ApprovalScope }) => void;
      sessionId: string;
      toolName: string;
      workspaceRoot: string;
      reachesProduct: boolean;
      decisionId?: string | undefined;
    }
  >();
  private turnExecutor?: TurnExecutor | undefined;
  private lifecycleHooks?: SessionLifecycleHooks | undefined;
  private secretValuesProvider?: (() => readonly string[]) | undefined;
  private judgmentPortProvider?: (() => AutonomyResolutionOptions['port']) | undefined;
  private approvalTruthCallback?: ((info: {
    readonly decisionId?: string | undefined;
    readonly approved: boolean;
    readonly toolName: string;
    readonly sessionId: string;
  }) => void) | undefined;
  private readonly sessionOverrides = new Map<string, {
    readonly permissionMode?: PermissionMode | undefined;
    readonly reasoningEffort?: string | undefined;
    readonly systemPrompt?: string | undefined;
    readonly turnInputParty?: TurnInputParty | undefined;
  }>();
  private drainingOutbox = false;
  private readonly activeEffectIds = new Set<number>();
  private maxConcurrentEffects = 8;
  private outboxRetryBaseMs = 250;
  private outboxRetryMaxMs = 15_000;
  private outboxRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(sink: EventSink, policy?: PolicyGate) {
    this.sink = sink;
    this.policy = policy ?? new PolicyGate();
  }

  configureOutboxWorker(options: {
    readonly maxConcurrentEffects?: number | undefined;
    readonly retryBaseMs?: number | undefined;
    readonly retryMaxMs?: number | undefined;
  }): void {
    if (options.maxConcurrentEffects !== undefined) {
      this.maxConcurrentEffects = Math.max(1, Math.min(64, Math.floor(options.maxConcurrentEffects)));
    }
    if (options.retryBaseMs !== undefined) {
      this.outboxRetryBaseMs = Math.max(0, Math.floor(options.retryBaseMs));
    }
    if (options.retryMaxMs !== undefined) {
      this.outboxRetryMaxMs = Math.max(this.outboxRetryBaseMs, Math.floor(options.retryMaxMs));
    }
  }

  getOutboxWorkerStats(): { readonly activeEffects: number; readonly maxConcurrentEffects: number } {
    return {
      activeEffects: this.activeEffectIds.size,
      maxConcurrentEffects: this.maxConcurrentEffects,
    };
  }

  dispose(): void {
    this.disposed = true;
    if (this.outboxRetryTimer) {
      clearTimeout(this.outboxRetryTimer);
      this.outboxRetryTimer = null;
    }
    for (const controller of this.activeAbortControllers.values()) {
      try { controller.abort(); } catch { /* ignore */ }
    }
    this.activeAbortControllers.clear();
    this.activeToolMeta.clear();
  }

  setTurnExecutor(executor: TurnExecutor): void {
    this.turnExecutor = executor;
  }

  setLifecycleHooks(hooks: SessionLifecycleHooks | undefined): void {
    this.lifecycleHooks = hooks;
  }

  setSecretValuesProvider(provider: (() => readonly string[]) | undefined): void {
    this.secretValuesProvider = provider;
  }

  setJudgmentPortProvider(provider: (() => AutonomyResolutionOptions['port']) | undefined): void {
    this.judgmentPortProvider = provider;
  }

  setApprovalTruthCallback(
    cb: ((info: {
      readonly decisionId?: string | undefined;
      readonly approved: boolean;
      readonly toolName: string;
      readonly sessionId: string;
    }) => void) | undefined,
  ): void {
    this.approvalTruthCallback = cb;
  }

  setSessionOverrides(
    sessionId: string,
    overrides: {
      readonly permissionMode?: PermissionMode | undefined;
      readonly reasoningEffort?: string | undefined;
      readonly systemPrompt?: string | undefined;
      readonly turnInputParty?: TurnInputParty | undefined;
    } | undefined,
  ): void {
    const key = `session.overrides.${sessionId}`;
    const existing = this.getSessionOverrides(sessionId);
    if (!overrides) {
      // Monotonic party pin: once a session is marked as 'other', never drop that pin on clear.
      if (existing?.turnInputParty?.party === 'other') {
        const pinned = { turnInputParty: existing.turnInputParty };
        this.sessionOverrides.set(sessionId, pinned);
        this.sink.setSetting(key, pinned);
      } else {
        this.sessionOverrides.delete(sessionId);
        this.sink.deleteSetting(key);
      }
      return;
    }
    const effectiveParty: TurnInputParty | undefined =
      existing?.turnInputParty?.party === 'other'
        ? existing.turnInputParty
        : overrides.turnInputParty ?? existing?.turnInputParty;
    const merged = {
      ...overrides,
      ...(effectiveParty ? { turnInputParty: effectiveParty } : {}),
    };
    this.sessionOverrides.set(sessionId, merged);
    this.sink.setSetting(key, merged);
  }

  getSessionOverrides(sessionId: string): {
    readonly permissionMode?: PermissionMode | undefined;
    readonly reasoningEffort?: string | undefined;
    readonly systemPrompt?: string | undefined;
    readonly turnInputParty?: TurnInputParty | undefined;
  } | undefined {
    const cached = this.sessionOverrides.get(sessionId);
    if (cached) return cached;
    const stored = this.sink.getSetting<{
      readonly permissionMode?: PermissionMode | undefined;
      readonly reasoningEffort?: string | undefined;
      readonly systemPrompt?: string | undefined;
      readonly turnInputParty?: TurnInputParty | undefined;
    } | null>(`session.overrides.${sessionId}`, null);
    if (stored) {
      this.sessionOverrides.set(sessionId, stored);
      return stored;
    }
    return undefined;
  }

  // -------------------------------------------------------------------------
  // Projects & Settings
  // -------------------------------------------------------------------------

  upsertProject(input: { readonly id?: string; readonly name: string; readonly path: string; readonly defaultBranch?: string }): ProjectRecord {
    const existing = this.sink.listProjects().find((p) => p.path === input.path || (input.id && p.id === input.id));
    const now = Date.now();
    const project: ProjectRecord = {
      id: existing?.id ?? input.id ?? randomUUID(),
      name: input.name,
      path: input.path,
      ...(input.defaultBranch ? { defaultBranch: input.defaultBranch } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.sink.commit([{ event: { type: 'project.upserted', project } }]);
    return project;
  }

  getAutonomyLevel(): AutonomyLevel {
    return this.sink.getAutonomyLevel();
  }

  private emitSettingsUpdated(): void {
    this.sink.commit([{
      event: {
        type: 'settings.updated',
        permissionMode: this.sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides'),
        autonomyLevel: this.getAutonomyLevel(),
        defaultDriver: this.sink.getSetting<DriverId>('drivers.default', 'native'),
        providerDrivers: this.sink.getSetting<Record<string, DriverId>>('drivers.providers', {}),
      },
    }]);
  }

  setPermissionMode(mode: PermissionMode, autonomyLevel?: AutonomyLevel): PermissionMode {
    this.sink.setSetting('permissions.mode', mode);
    this.sink.setSetting('autonomy.level', autonomyLevel ?? permissionModeToAutonomyLevel(mode));
    this.emitSettingsUpdated();
    return mode;
  }

  setDefaultDriver(driverId: DriverId): DriverId {
    this.sink.setSetting('drivers.default', driverId);
    this.emitSettingsUpdated();
    return driverId;
  }

  setProviderDriver(provider: string, driverId: DriverId): Record<string, DriverId> {
    const current = this.sink.getSetting<Record<string, DriverId>>('drivers.providers', {});
    const updated = { ...current, [provider.toLowerCase()]: driverId };
    this.sink.setSetting('drivers.providers', updated);
    this.emitSettingsUpdated();
    return updated;
  }

  // -------------------------------------------------------------------------
  // Sessions
  // -------------------------------------------------------------------------

  createSession(input: {
    readonly projectId: string;
    readonly parentSessionId?: string | undefined;
    readonly title?: string | undefined;
    readonly driverId?: DriverId | undefined;
    readonly model?: string | undefined;
    readonly worktreePath?: string | undefined;
    readonly branchName?: string | undefined;
  }): SessionRecord {
    const now = Date.now();
    const driverId = input.driverId ?? this.sink.getSetting<DriverId>('drivers.default', 'native');
    const session: SessionRecord = {
      id: randomUUID(),
      projectId: input.projectId,
      ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
      title: input.title?.trim() || 'New chat',
      driverId,
      ...(input.model ? { model: input.model } : {}),
      ...(input.worktreePath ? { worktreePath: input.worktreePath } : {}),
      ...(input.branchName ? { branchName: input.branchName } : {}),
      status: 'idle',
      activeTurnId: null,
      createdAt: now,
      updatedAt: now,
    };
    this.sink.commit([{ event: { type: 'session.created', session }, sessionId: session.id }]);
    return session;
  }

  updateSession(
    sessionId: string,
    patch: {
      readonly title?: string | undefined;
      readonly driverId?: DriverId | undefined;
      readonly model?: string | null | undefined;
      readonly worktreePath?: string | undefined;
      readonly branchName?: string | undefined;
    },
  ): SessionRecord {
    const existing = this.sink.getSession(sessionId);
    if (!existing) throw new Error(`Session not found: ${sessionId}`);
    const base: SessionRecord = {
      ...existing,
      ...(patch.title !== undefined ? { title: patch.title } : {}),
      ...(patch.driverId !== undefined ? { driverId: patch.driverId } : {}),
      ...(patch.worktreePath !== undefined ? { worktreePath: patch.worktreePath } : {}),
      ...(patch.branchName !== undefined ? { branchName: patch.branchName } : {}),
      updatedAt: Date.now(),
    };
    const updated: SessionRecord = (() => {
      if (patch.model === null) {
        const { model: _dropped, ...rest } = base;
        return rest;
      }
      if (patch.model !== undefined) {
        return { ...base, model: patch.model };
      }
      return base;
    })();
    this.sink.commit([{ event: { type: 'session.updated', session: updated }, sessionId }]);
    return updated;
  }

  deleteSession(sessionId: string): void {
    this.activeAbortControllers.get(sessionId)?.abort();
    this.activeAbortControllers.delete(sessionId);
    this.sessionOverrides.delete(sessionId);
    this.sink.deleteSetting(`session.overrides.${sessionId}`);
    for (const q of this.sink.listQueued(sessionId)) {
      this.queuedAttachments.delete(q.id);
    }
    this.policy.exposure.clear(sessionId);
    this.policy.taintLedger.clear(sessionId);
    this.sink.commit([{ event: { type: 'session.deleted', sessionId }, sessionId }]);
  }

  // -------------------------------------------------------------------------
  // Sending, Queuing & Steering (Server-Owned Turn Settlement)
  // -------------------------------------------------------------------------

  sendMessage(
    sessionId: string,
    content: string,
    options?: {
      readonly explicitOwnerTurn?: boolean | undefined;
      readonly attachments?: readonly AttachmentRecord[] | undefined;
    },
  ): {
    readonly queued: boolean;
    readonly messageId: string;
    readonly turnId?: string;
  } {
    const session = this.sink.getSession(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    const trimmed = content.trim();
    if (!trimmed) throw new Error('Message content cannot be empty');

    // If a turn is currently running, atomically enqueue — visible to EVERY client immediately.
    if (session.status === 'running' || session.status === 'waiting_approval') {
      const existingQueue = this.sink.listQueued(sessionId);
      const item: QueuedMessageRecord = {
        id: randomUUID(),
        sessionId,
        content: trimmed,
        position: existingQueue.length > 0 ? existingQueue.at(-1)!.position + 1 : 0,
        createdAt: Date.now(),
      };
      if (options?.attachments && options.attachments.length > 0) {
        this.queuedAttachments.set(item.id, options.attachments);
      }
      this.sink.commit([{ event: { type: 'queue.enqueued', item }, sessionId }]);
      return { queued: true, messageId: item.id };
    }

    const { userMessageId, turnId } = this.startTurnInternal(
      session,
      trimmed,
      undefined,
      options?.explicitOwnerTurn ?? true,
      options?.attachments,
    );
    return { queued: false, messageId: userMessageId, turnId };
  }

  steerMessage(sessionId: string, content: string): { readonly messageId: string; readonly steered: boolean } {
    const session = this.sink.getSession(sessionId);
    if (!session) throw new Error(`Session not found: ${sessionId}`);
    const trimmed = content.trim();
    if (!trimmed) throw new Error('Steer content cannot be empty');

    if (session.status === 'idle') {
      const { userMessageId } = this.startTurnInternal(session, trimmed);
      return { messageId: userMessageId, steered: false };
    }

    const item: QueuedMessageRecord = {
      id: randomUUID(),
      sessionId,
      content: trimmed,
      position: 0,
      createdAt: Date.now(),
    };
    // Event-sourced steer: queue.enqueued at position 0 shifts existing queued items atomically in EventSink
    this.sink.commit([{ event: { type: 'queue.enqueued', item }, sessionId }]);
    this.cancelTurn(sessionId);
    return { messageId: item.id, steered: true };
  }

  editQueuedMessage(sessionId: string, itemId: string, content: string): boolean {
    const exists = this.sink.listQueued(sessionId).some((q) => q.id === itemId);
    if (!exists) return false;
    this.sink.commit([{ event: { type: 'queue.edited', sessionId, itemId, content: content.trim() }, sessionId }]);
    return true;
  }

  deleteQueuedMessage(sessionId: string, itemId: string): boolean {
    const exists = this.sink.listQueued(sessionId).some((q) => q.id === itemId);
    if (!exists) return false;
    this.queuedAttachments.delete(itemId);
    this.sink.commit([{ event: { type: 'queue.deleted', sessionId, itemId }, sessionId }]);
    return true;
  }

  cancelTurn(sessionId: string): boolean {
    const session = this.sink.getSession(sessionId);
    if (!session || !session.activeTurnId) return false;
    const controller = this.activeAbortControllers.get(sessionId);
    if (controller) {
      controller.abort();
      return true;
    }
    // If no live controller exists (e.g. recovered orphan turn), settle immediately.
    const msgs = this.sink.listMessages(sessionId);
    const assistant = msgs.findLast((m) => m.turnId === session.activeTurnId && m.role === 'assistant');
    this.settleTurnCancelled(sessionId, session.activeTurnId, assistant?.id ?? randomUUID(), assistant?.content ?? '');
    return true;
  }

  private startTurnInternal(
    session: SessionRecord,
    content: string,
    dequeuedItemId?: string,
    explicitOwnerTurn = dequeuedItemId === undefined,
    attachments?: readonly AttachmentRecord[],
  ): {
    readonly userMessageId: string;
    readonly assistantMessageId: string;
    readonly turnId: string;
  } {
    const now = Date.now();
    const turnId = randomUUID();
    const userMessageId = dequeuedItemId ?? randomUUID();
    const assistantMessageId = randomUUID();
    const resolvedAttachments = attachments ?? (dequeuedItemId ? this.queuedAttachments.get(dequeuedItemId) : undefined);
    if (dequeuedItemId) this.queuedAttachments.delete(dequeuedItemId);
    const userMessage: MessageRecord = {
      id: userMessageId,
      sessionId: session.id,
      turnId,
      role: 'user',
      content,
      driverId: session.driverId,
      deliveryState: 'sent',
      ...(resolvedAttachments && resolvedAttachments.length > 0 ? { attachments: [...resolvedAttachments] } : {}),
      createdAt: now,
      updatedAt: now,
    };
    const events: Array<{ readonly event: Parameters<EventSink['commit']>[0][number]['event']; readonly sessionId: string }> = [];
    if (dequeuedItemId) {
      events.push({ event: { type: 'queue.dequeued', sessionId: session.id, itemId: dequeuedItemId, turnId }, sessionId: session.id });
    }
    events.push(
      { event: { type: 'message.upserted', message: userMessage }, sessionId: session.id },
      {
        event: {
          type: 'turn.started',
          sessionId: session.id,
          turnId,
          userMessageId,
          assistantMessageId,
          driverId: session.driverId,
        },
        sessionId: session.id,
      },
      {
        event: {
          type: 'fleet.upserted',
          node: {
            id: `session:${session.id}`,
            sessionId: session.id,
            kind: 'session',
            driverId: session.driverId,
            label: session.title,
            status: 'running',
            isBackgroundService: false,
            updatedAt: now,
          },
        },
        sessionId: session.id,
      },
    );

    this.sink.commit(events, [
      {
        kind: 'run_turn',
        payload: {
          sessionId: session.id,
          turnId,
          userMessageId,
          assistantMessageId,
          prompt: content,
          explicitOwnerTurn,
          ...(resolvedAttachments && resolvedAttachments.length > 0 ? { attachments: resolvedAttachments } : {}),
        },
      },
    ]);
    void this.drainOutbox();
    return { userMessageId, assistantMessageId, turnId };
  }

  // -------------------------------------------------------------------------
  // Live Turn Telemetry & Settlement
  // -------------------------------------------------------------------------

  emitDelta(sessionId: string, turnId: string, assistantMessageId: string, delta: string): void {
    if (!delta) return;
    const safeDelta = redactLocalText(delta, this.secretValuesProvider?.());
    this.sink.emitStreamingDelta(
      { type: 'turn.delta', sessionId, turnId, assistantMessageId, delta: safeDelta },
      sessionId,
    );
  }

  emitThinkingDelta(sessionId: string, turnId: string, assistantMessageId: string, delta: string): void {
    if (!delta) return;
    const safeDelta = redactLocalText(delta, this.secretValuesProvider?.());
    this.sink.emitStreamingDelta(
      { type: 'turn.thinking_delta', sessionId, turnId, assistantMessageId, delta: safeDelta },
      sessionId,
    );
  }

  emitUsage(sessionId: string, turnId: string, usage: TurnUsage): void {
    this.sink.commit([
      { event: { type: 'turn.usage', sessionId, turnId, usage }, sessionId },
    ]);
  }

  emitToolCall(sessionId: string, turnId: string, tool: ToolActivitySummary): void {
    this.activeToolMeta.set(tool.callId, {
      toolName: tool.toolName,
      callDetail: tool.detail,
      startedAt: tool.startedAt ?? Date.now(),
    });
    if (this.activeToolMeta.size > 1_000) {
      const oldest = this.activeToolMeta.keys().next().value;
      if (oldest !== undefined) this.activeToolMeta.delete(oldest);
    }
    const extraSecrets = this.secretValuesProvider?.();
    const safeTool: ToolActivitySummary = {
      ...tool,
      label: redactLocalText(tool.label, extraSecrets),
      ...(tool.detail !== undefined ? { detail: redactLocalText(tool.detail, extraSecrets) } : {}),
      ...(tool.error !== undefined ? { error: redactLocalText(tool.error, extraSecrets) } : {}),
    };
    this.sink.commit([{ event: { type: 'turn.tool_call', sessionId, turnId, tool: safeTool }, sessionId }]);
  }

  emitToolResult(
    sessionId: string,
    turnId: string,
    callId: string,
    status: 'done' | 'error' | 'cancelled',
    detail?: string,
    error?: string,
  ): void {
    const meta = this.activeToolMeta.get(callId);
    const toolName = meta?.toolName ?? 'unknown';
    this.activeToolMeta.delete(callId);
    const extraSecrets = this.secretValuesProvider?.();
    const safeDetail = detail !== undefined ? redactLocalText(detail, extraSecrets) : undefined;
    const safeCallDetail = meta?.callDetail !== undefined ? redactLocalText(meta.callDetail, extraSecrets) : undefined;
    this.sink.commit([
      {
        event: {
          type: 'turn.tool_result',
          sessionId,
          turnId,
          callId,
          status,
          ...(safeDetail !== undefined ? { detail: safeDetail } : {}),
          ...(error !== undefined ? { error: redactLocalText(error, extraSecrets) } : {}),
          finishedAt: Date.now(),
        },
        sessionId,
      },
    ]);
    void Promise.resolve(this.lifecycleHooks?.onPostTool?.({
      sessionId,
      turnId,
      callId,
      toolName,
      status,
      ...(safeDetail !== undefined ? { detail: safeDetail } : {}),
      ...(safeCallDetail !== undefined ? { callDetail: safeCallDetail } : {}),
      ...(meta?.startedAt !== undefined ? { startedAt: meta.startedAt } : {}),
    })).catch(() => {});
  }

  private scrubPersistedThinking(assistantMessageId: string): void {
    this.sink.flushStreamingDeltas();
    const extraSecrets = this.secretValuesProvider?.();
    const row = this.sink.db.query<{ thinking: string | null }, [string]>('SELECT thinking FROM messages WHERE id = ?').get(assistantMessageId);
    if (!row?.thinking) return;
    const scrubbed = redactLocalText(row.thinking, extraSecrets);
    if (scrubbed !== row.thinking) {
      this.sink.db.query('UPDATE messages SET thinking = ? WHERE id = ?').run(scrubbed, assistantMessageId);
    }
  }

  settleTurnCompleted(sessionId: string, turnId: string, assistantMessageId: string, content: string): void {
    this.activeAbortControllers.delete(sessionId);
    this.scrubPersistedThinking(assistantMessageId);
    const safeContent = redactLocalText(content, this.secretValuesProvider?.());
    this.sink.commit([
      { event: { type: 'turn.completed', sessionId, turnId, assistantMessageId, content: safeContent }, sessionId },
      {
        event: {
          type: 'fleet.upserted',
          node: {
            id: `session:${sessionId}`,
            sessionId,
            kind: 'session',
            label: this.sink.getSession(sessionId)?.title ?? sessionId,
            status: 'idle',
            isBackgroundService: false,
            updatedAt: Date.now(),
          },
        },
        sessionId,
      },
    ]);
    void Promise.resolve(this.lifecycleHooks?.onPostTurn?.({ sessionId, turnId, status: 'completed', content: safeContent })).catch(() => {});
    this.drainNextQueuedTurn(sessionId);
  }

  settleTurnCancelled(sessionId: string, turnId: string, assistantMessageId: string, partialContent: string): void {
    this.activeAbortControllers.delete(sessionId);
    this.scrubPersistedThinking(assistantMessageId);
    const safePartial = redactLocalText(partialContent, this.secretValuesProvider?.());
    this.sink.commit([
      { event: { type: 'turn.cancelled', sessionId, turnId, assistantMessageId, partialContent: safePartial }, sessionId },
      {
        event: {
          type: 'fleet.upserted',
          node: {
            id: `session:${sessionId}`,
            sessionId,
            kind: 'session',
            label: this.sink.getSession(sessionId)?.title ?? sessionId,
            status: 'idle',
            isBackgroundService: false,
            updatedAt: Date.now(),
          },
        },
        sessionId,
      },
    ]);
    void Promise.resolve(this.lifecycleHooks?.onPostTurn?.({ sessionId, turnId, status: 'cancelled', content: safePartial })).catch(() => {});
    this.drainNextQueuedTurn(sessionId);
  }

  settleTurnFailed(sessionId: string, turnId: string, assistantMessageId: string, error: string): void {
    this.activeAbortControllers.delete(sessionId);
    this.scrubPersistedThinking(assistantMessageId);
    const safeError = redactLocalText(error, this.secretValuesProvider?.());
    this.sink.commit([
      { event: { type: 'turn.failed', sessionId, turnId, assistantMessageId, error: safeError }, sessionId },
      {
        event: {
          type: 'fleet.upserted',
          node: {
            id: `session:${sessionId}`,
            sessionId,
            kind: 'session',
            label: this.sink.getSession(sessionId)?.title ?? sessionId,
            status: 'error',
            isBackgroundService: false,
            updatedAt: Date.now(),
          },
        },
        sessionId,
      },
    ]);
    void Promise.resolve(this.lifecycleHooks?.onPostTurn?.({ sessionId, turnId, status: 'failed', content: safeError })).catch(() => {});
    this.drainNextQueuedTurn(sessionId);
  }

  private drainNextQueuedTurn(sessionId: string): void {
    const session = this.sink.getSession(sessionId);
    if (!session || session.status !== 'idle') return;
    const next = this.sink.listQueued(sessionId)[0];
    if (!next) return;
    this.startTurnInternal(session, next.content, next.id);
  }

  // -------------------------------------------------------------------------
  // Approvals & Policy
  // -------------------------------------------------------------------------

  async gateToolAction(input: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly callId: string;
    readonly workspaceRoot: string;
    readonly toolName: string;
    readonly riskClass: RiskClass;
    readonly summary: string;
    readonly command?: string | undefined;
    readonly targetPaths?: readonly string[] | undefined;
    readonly rawInput?: Readonly<Record<string, unknown>> | undefined;
    readonly rawCommandUnverifiable?: string | undefined;
    readonly turnInputParty?: TurnInputParty | undefined;
    readonly goodvibesHomes?: readonly string[] | undefined;
    readonly autonomous?: boolean | undefined;
    readonly outgoingFields?: Readonly<Record<string, string | undefined>> | undefined;
    readonly exactMatchFields?: readonly string[] | undefined;
    readonly replyToEnvelopeSenders?: readonly string[] | undefined;
    readonly stripQuotedFields?: readonly string[] | undefined;
    readonly ownerAddresses?: readonly string[] | undefined;
    readonly ownerApproval?: OwnerApproval | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<{ readonly allowed: boolean; readonly scope: ApprovalScope; readonly reason: string }> {
    if (this.lifecycleHooks?.onPreTool) {
      try {
        const hookRes = await this.lifecycleHooks.onPreTool({
          sessionId: input.sessionId,
          turnId: input.turnId,
          toolName: input.toolName,
          summary: input.summary,
          workspaceRoot: input.workspaceRoot,
        });
        if (!hookRes.allow) {
          return { allowed: false, scope: 'once', reason: hookRes.reason ?? 'Blocked by pre-tool hook' };
        }
      } catch (err) {
        return { allowed: false, scope: 'once', reason: `Pre-tool hook failed: ${err instanceof Error ? err.message : String(err)}` };
      }
    }
    const overrides = this.getSessionOverrides(input.sessionId);
    const mode = overrides?.permissionMode
      ?? this.sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides');
    const effectiveParty: TurnInputParty | undefined =
      overrides?.turnInputParty?.party === 'other'
        ? overrides.turnInputParty
        : input.turnInputParty ?? overrides?.turnInputParty;
    const policyReq = {
      sessionId: input.sessionId,
      workspaceRoot: input.workspaceRoot,
      toolName: input.toolName,
      riskClass: input.riskClass,
      summary: input.summary,
      command: input.command,
      targetPaths: input.targetPaths,
      rawInput: input.rawInput,
      rawCommandUnverifiable: input.rawCommandUnverifiable,
      turnInputParty: effectiveParty,
      goodvibesHomes: input.goodvibesHomes,
      mode,
      ...(input.outgoingFields ? { outgoingFields: input.outgoingFields } : {}),
      ...(input.exactMatchFields ? { exactMatchFields: input.exactMatchFields } : {}),
      ...(input.replyToEnvelopeSenders ? { replyToEnvelopeSenders: input.replyToEnvelopeSenders } : {}),
      ...(input.stripQuotedFields ? { stripQuotedFields: input.stripQuotedFields } : {}),
      ...(input.ownerAddresses ? { ownerAddresses: input.ownerAddresses } : {}),
      ...(input.ownerApproval ? { ownerApproval: input.ownerApproval } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    };
    const decision = await this.policy.evaluate(policyReq);
    if (decision.action === 'allow') return { allowed: true, scope: 'once', reason: decision.reason };
    if (decision.action === 'deny') return { allowed: false, scope: 'once', reason: decision.reason };

    // When Autonomy Slider is on `high` (self-driving, ONLY while active effective mode is `jev-decides` —
    // never overriding `ask` mode or a per-session `permissionMode: 'ask'` override) or session is autonomous/unattended,
    // consult `resolveAutonomousAction` (respecting hard boundaries, credential withholding, and drift).
    const autonomySetting = this.sink.getSetting<string>('autonomy.level', 'medium');
    const useAutonomousHigh = mode === 'jev-decides' && autonomySetting === 'high';
    if (input.autonomous || useAutonomousHigh) {
      const profile = input.autonomous ? 'unattended-strict' : 'autonomous';
      const resolved = await resolveAutonomousAction(policyReq, decision, {
        profile,
        port: this.judgmentPortProvider?.(),
        secretValuesProvider: this.secretValuesProvider,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      if (resolved.kind === 'act') {
        return { allowed: true, scope: 'once', reason: resolved.reason };
      }
      if (resolved.kind === 'revise') {
        return { allowed: false, scope: 'once', reason: `${resolved.reason} Revise guidance: ${resolved.guidance}` };
      }
      if (resolved.kind === 'reject') {
        return { allowed: false, scope: 'once', reason: resolved.reason };
      }
      if (input.autonomous) {
        return {
          allowed: false,
          scope: 'once',
          reason: `Autonomous session deferred to owner approval (fail-closed): ${resolved.reason}`,
        };
      }
      // For interactive `autonomy.level === 'high'` with `defer` or `ask`, fall through to owner approval prompt below.
    }

    const extraSecrets = this.secretValuesProvider?.();
    const approval: ApprovalRecord = {
      id: randomUUID(),
      sessionId: input.sessionId,
      turnId: input.turnId,
      callId: input.callId,
      toolName: input.toolName,
      riskClass: input.riskClass,
      summary: redactLocalText(input.summary, extraSecrets),
      ...(input.command ? { detail: redactLocalText(input.command, extraSecrets) } : {}),
      status: 'pending',
      createdAt: Date.now(),
    };
    const reachesProduct = Boolean(decision.reachesProduct);
    const outcome = await new Promise<{ readonly approved: boolean; readonly scope: ApprovalScope }>((resolve) => {
      const onAbort = (): void => {
        if (!this.pendingApprovals.has(approval.id)) return;
        this.pendingApprovals.delete(approval.id);
        this.sink.commit([{
          event: {
            type: 'approval.resolved',
            approval: {
              ...approval,
              status: 'denied',
              decisionReason: 'Turn cancelled before approval',
              resolvedAt: Date.now(),
            },
          },
          sessionId: input.sessionId,
        }]);
        resolve({ approved: false, scope: 'once' });
      };
      // Register pending approval BEFORE emitting `approval.requested` so synchronous EventSink subscribers
      // can resolve immediately without racing the promise listener.
      this.pendingApprovals.set(approval.id, {
        resolve: (val) => {
          input.signal?.removeEventListener('abort', onAbort);
          resolve(val);
        },
        sessionId: input.sessionId,
        toolName: input.toolName,
        workspaceRoot: input.workspaceRoot,
        reachesProduct,
        decisionId: decision.decisionId,
      });
      this.sink.commit([{ event: { type: 'approval.requested', approval }, sessionId: input.sessionId }]);
      if (!this.pendingApprovals.has(approval.id)) {
        return;
      }
      if (input.signal?.aborted) {
        onAbort();
        return;
      }
      input.signal?.addEventListener('abort', onAbort, { once: true });
    });

    return {
      allowed: outcome.approved,
      scope: reachesProduct ? 'once' : outcome.scope,
      reason: outcome.approved ? 'Approved by owner.' : 'Denied by owner.',
    };
  }

  resolveApproval(
    approvalId: string,
    approved: boolean,
    options?: { readonly scope?: ApprovalScope; readonly reason?: string },
  ): ApprovalRecord | undefined {
    const existing = this.sink.getApproval(approvalId);
    if (!existing || existing.status !== 'pending') return undefined;
    const pending = this.pendingApprovals.get(approvalId);
    const requestedScope: ApprovalScope = options?.scope ?? 'once';
    // Actions reaching GoodVibes product state / CLI / secrets are strictly one-shot and NEVER cached across turns/sessions.
    const effectiveScope: ApprovalScope = pending?.reachesProduct ? 'once' : requestedScope;
    if (pending && effectiveScope !== 'once' && !pending.reachesProduct) {
      this.policy.remember({
        scope: effectiveScope,
        sessionId: pending.sessionId,
        workspaceRoot: pending.workspaceRoot,
        toolName: pending.toolName,
        action: approved ? 'allow' : 'deny',
      });
    }
    const resolved: ApprovalRecord = {
      ...existing,
      status: approved ? 'approved' : 'denied',
      ...(options?.reason ? { decisionReason: options.reason } : {}),
      resolvedAt: Date.now(),
    };
    this.sink.commit([{ event: { type: 'approval.resolved', approval: resolved }, sessionId: existing.sessionId }]);
    if (pending) {
      try {
        this.approvalTruthCallback?.({
          decisionId: pending.decisionId,
          approved,
          toolName: pending.toolName,
          sessionId: pending.sessionId,
        });
      } catch { /* never let decision-log telemetry fail approval resolution */ }
    }
    pending?.resolve({ approved, scope: effectiveScope });
    this.pendingApprovals.delete(approvalId);
    return resolved;
  }

  /** Fork an existing session (copying messages up to an optional anchor message ID) into a new branch session. */
  forkSession(sourceSessionId: string, options?: { readonly title?: string | undefined; readonly upToMessageId?: string | undefined }): SessionRecord {
    const src = this.sink.getSession(sourceSessionId);
    if (!src) throw new Error(`Session not found: ${sourceSessionId}`);
    const forked = this.createSession({
      projectId: src.projectId,
      parentSessionId: src.parentSessionId ?? src.id,
      title: options?.title?.trim() || `${src.title} (fork)`,
      driverId: src.driverId,
      ...(src.model !== undefined ? { model: src.model } : {}),
      ...(src.worktreePath !== undefined ? { worktreePath: src.worktreePath } : {}),
      ...(src.branchName !== undefined ? { branchName: src.branchName } : {}),
    });
    const srcMessages = this.sink.listMessages(sourceSessionId);
    const copied: MessageRecord[] = [];
    for (const m of srcMessages) {
      copied.push({
        ...m,
        id: randomUUID(),
        sessionId: forked.id,
      });
      if (options?.upToMessageId && m.id === options.upToMessageId) break;
    }
    if (copied.length > 0) {
      this.sink.commit(copied.map((message) => ({ event: { type: 'message.upserted' as const, message }, sessionId: forked.id })));
    }
    // Propagate untrusted-content exposure & retained taint ledger into the forked session
    this.policy.exposure.inherit(sourceSessionId, forked.id);
    this.policy.taintLedger.inherit(sourceSessionId, forked.id);
    return forked;
  }

  recordCheckpoint(checkpoint: CheckpointRecord): void {
    this.sink.commit([{ event: { type: 'checkpoint.created', checkpoint }, sessionId: checkpoint.sessionId }]);
  }

  upsertFleetNode(node: FleetNodeRecord): void {
    this.sink.commit([{ event: { type: 'fleet.upserted', node }, sessionId: node.sessionId }]);
  }

  removeFleetNode(nodeId: string): void {
    this.sink.commit([{ event: { type: 'fleet.removed', nodeId } }]);
  }

  // -------------------------------------------------------------------------
  // Outbox EffectWorker (bounded cross-session concurrency + backoff + DLQ)
  // -------------------------------------------------------------------------

  private scheduleNextOutboxWakeup(): void {
    if (this.disposed || this.sink.isClosed()) return;
    // Never spin-poll when all concurrency slots are occupied; `.finally()` triggers drainOutbox() on completion
    if (this.activeEffectIds.size >= this.maxConcurrentEffects) return;
    const delayMs = this.sink.getNextOutboxDelayMs();
    if (delayMs === null) return;
    if (this.outboxRetryTimer) {
      clearTimeout(this.outboxRetryTimer);
      this.outboxRetryTimer = null;
    }
    this.outboxRetryTimer = setTimeout(() => {
      this.outboxRetryTimer = null;
      void this.drainOutbox();
    }, Math.max(1, delayMs));
    (this.outboxRetryTimer as unknown as { unref?: () => void }).unref?.();
  }

  private computeOutboxBackoffMs(attempts: number): number {
    if (this.outboxRetryBaseMs === 0) return 0;
    const raw = this.outboxRetryBaseMs * (2 ** Math.max(0, attempts - 1));
    return Math.min(this.outboxRetryMaxMs, raw);
  }

  async drainOutbox(): Promise<void> {
    if (this.disposed || this.sink.isClosed() || this.drainingOutbox || !this.turnExecutor) return;
    this.drainingOutbox = true;
    try {
      while (!this.disposed && !this.sink.isClosed()) {
        const capacity = this.maxConcurrentEffects - this.activeEffectIds.size;
        if (capacity <= 0) break;
        const rows = this.sink.claimPendingOutbox(capacity);
        if (rows.length === 0) break;
        for (const row of rows) {
          this.activeEffectIds.add(row.id);
          void this.runEffectRow(row).finally(() => {
            this.activeEffectIds.delete(row.id);
            if (!this.disposed && !this.sink.isClosed()) {
              void this.drainOutbox();
            }
          });
        }
      }
      this.scheduleNextOutboxWakeup();
    } finally {
      this.drainingOutbox = false;
    }
  }

  private async runEffectRow(row: OutboxRow): Promise<void> {
    if (row.kind !== 'run_turn' || !this.turnExecutor) {
      this.sink.markOutboxDone(row.id);
      return;
    }
    const sessionId = String(row.payload['sessionId'] ?? '');
    const turnId = String(row.payload['turnId'] ?? '');
    const userMessageId = String(row.payload['userMessageId'] ?? '');
    const assistantMessageId = String(row.payload['assistantMessageId'] ?? '');
    const prompt = String(row.payload['prompt'] ?? '');
    const explicitOwnerTurn = row.payload['explicitOwnerTurn'] === true;
    const rawAtts = row.payload['attachments'];
    const attachments = Array.isArray(rawAtts) ? (rawAtts as AttachmentRecord[]) : undefined;
    const session = this.sink.getSession(sessionId);
    if (!session || session.activeTurnId !== turnId) {
      this.sink.markOutboxDone(row.id);
      return;
    }
    // Register AbortController BEFORE awaiting async onPreTurn so cancelTurn/deleteSession always signals cleanly
    const controller = new AbortController();
    this.activeAbortControllers.set(sessionId, controller);
    try {
      if (this.lifecycleHooks?.onPreTurn) {
        try {
          const project = this.sink.listProjects().find((p) => p.id === session.projectId);
          const hookRes = await this.lifecycleHooks.onPreTurn({
            sessionId,
            turnId,
            prompt,
            cwd: session.worktreePath ?? project?.path ?? process.cwd(),
          });
          if (this.disposed || this.sink.isClosed()) return;
          const liveAfterHook = this.sink.getSession(sessionId);
          if (controller.signal.aborted || !liveAfterHook || liveAfterHook.activeTurnId !== turnId) {
            if (liveAfterHook?.activeTurnId === turnId) {
              this.settleTurnCancelled(sessionId, turnId, assistantMessageId, '');
            }
            this.sink.markOutboxDone(row.id);
            return;
          }
          if (!hookRes.allow) {
            this.settleTurnFailed(sessionId, turnId, assistantMessageId, hookRes.reason ?? 'Blocked by pre-turn hook');
            this.sink.markOutboxDone(row.id);
            return;
          }
        } catch (err) {
          if (this.disposed || this.sink.isClosed()) return;
          const liveAfterErr = this.sink.getSession(sessionId);
          if (liveAfterErr?.activeTurnId === turnId) {
            this.settleTurnFailed(sessionId, turnId, assistantMessageId, `Pre-turn hook error: ${err instanceof Error ? err.message : String(err)}`);
          }
          this.sink.markOutboxDone(row.id);
          return;
        }
      }
      await this.turnExecutor({
        session,
        turnId,
        userMessageId,
        assistantMessageId,
        prompt,
        ...(attachments && attachments.length > 0 ? { attachments } : {}),
        explicitOwnerTurn,
        signal: controller.signal,
      });
      if (this.disposed || this.sink.isClosed()) return;
      this.sink.markOutboxDone(row.id);
    } catch (error) {
      if (this.disposed || this.sink.isClosed()) return;
      const errMsg = error instanceof Error ? error.message : String(error);
      const current = this.sink.getSession(sessionId);
      // Aborted or superseded turns must NEVER be re-queued as pending
      if (controller.signal.aborted || !current || current.activeTurnId !== turnId) {
        if (controller.signal.aborted && current?.activeTurnId === turnId) {
          const partial = this.sink.listMessages(sessionId).find((m) => m.id === assistantMessageId)?.content ?? '';
          this.settleTurnCancelled(sessionId, turnId, assistantMessageId, partial);
        }
        this.sink.markOutboxDone(row.id);
        return;
      }
      const isRetryable = isTransientEffectError(error);
      if (isRetryable) {
        const outcome = this.sink.retryOrDeadLetterOutbox(
          row.id,
          errMsg,
          this.computeOutboxBackoffMs(row.attempts),
        );
        if (outcome.status === 'pending') {
          this.scheduleNextOutboxWakeup();
          return;
        }
      } else {
        this.sink.deadLetterOutbox(row.id, errMsg);
      }
      const after = this.sink.getSession(sessionId);
      if (after?.activeTurnId === turnId) {
        this.settleTurnFailed(sessionId, turnId, assistantMessageId, errMsg);
      }
    } finally {
      if (this.activeAbortControllers.get(sessionId) === controller) {
        this.activeAbortControllers.delete(sessionId);
      }
    }
  }
}

function isTransientEffectError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if ('retryable' in error && (error as { retryable?: unknown }).retryable === true) return true;
  const code = 'code' in error && typeof (error as { code?: unknown }).code === 'string'
    ? (error as { code: string }).code
    : '';
  if (code === 'SQLITE_BUSY' || code === 'ECONNRESET' || code === 'ETIMEDOUT' || code === 'EAGAIN') {
    return true;
  }
  return false;
}
