import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import { redactLocalText } from '@goodvibes/redaction';
import { chmodPrivateFile, ensurePrivateDir } from '@goodvibes/sandbox';
import {
  AUTONOMY_LEVELS,
  permissionModeToAutonomyLevel,
  type ApprovalRecord,
  type AttachmentRecord,
  type AutonomyLevel,
  type CheckpointRecord,
  type DriverId,
  type DriverStatusRecord,
  type EventEnvelope,
  type FleetNodeRecord,
  type MessageRecord,
  type PermissionMode,
  type PreviewTargetRecord,
  type ProjectRecord,
  type QueuedMessageRecord,
  type SessionDetailSnapshot,
  type SessionEvent,
  type SessionRecord,
  type ShellSnapshot,
  type ToolActivitySummary,
  type TurnUsage,
} from '@goodvibes/contracts';

export interface OutboxEffectInput {
  readonly kind: string;
  readonly payload: Record<string, unknown>;
  readonly maxAttempts?: number | undefined;
}

export interface OutboxRow {
  readonly id: number;
  readonly eventSeq: number;
  readonly kind: string;
  readonly payload: Record<string, unknown>;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly nextAttemptAt: number;
  readonly lastError?: string | undefined;
  readonly deadLetteredAt?: number | undefined;
}

export interface PendingStreamingDelta {
  readonly kind: 'turn.delta' | 'turn.thinking_delta';
  readonly sessionId: string;
  readonly turnId: string;
  readonly assistantMessageId: string;
  readonly offset: number;
  delta: string;
}

export type EventSubscriber = (envelope: EventEnvelope) => void;

const MAX_RETAINED_EVENTS = 25_000;
const DELTA_FLUSH_INTERVAL_MS = 50;
const DELTA_FLUSH_MAX_CHARS = 512;

export class EventSink {
  readonly db: Database;
  private readonly subscribers = new Set<EventSubscriber>();
  private readonly liveDeltaSubscribers = new Set<EventSubscriber>();
  private previewTargets: PreviewTargetRecord[] = [];
  private driverStatuses: DriverStatusRecord[] = [];
  private eventsSincePrune = 0;
  private readonly pendingDeltas = new Map<string, PendingStreamingDelta>();
  private readonly deltaOffsets = new Map<string, number>();
  private deltaFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      ensurePrivateDir(dirname(dbPath));
    }
    this.db = new Database(dbPath);
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.initSchema();
    if (dbPath !== ':memory:') {
      chmodPrivateFile(dbPath);
      chmodPrivateFile(`${dbPath}-wal`);
      chmodPrivateFile(`${dbPath}-shm`);
    }
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE,
        ts INTEGER NOT NULL,
        session_id TEXT,
        type TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_events_session_seq ON events(session_id, seq);

      CREATE TABLE IF NOT EXISTS outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_seq INTEGER NOT NULL,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_outbox_status ON outbox(status, id);

      CREATE TABLE IF NOT EXISTS idempotency (
        key TEXT NOT NULL,
        method TEXT NOT NULL,
        response_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (key, method)
      );

      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        path TEXT NOT NULL UNIQUE,
        default_branch TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        parent_session_id TEXT,
        title TEXT NOT NULL,
        driver_id TEXT NOT NULL,
        model TEXT,
        worktree_path TEXT,
        branch_name TEXT,
        status TEXT NOT NULL,
        active_turn_id TEXT,
        last_usage_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        turn_id TEXT,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        thinking TEXT,
        driver_id TEXT,
        delivery_state TEXT NOT NULL,
        tools_json TEXT,
        attachments_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, created_at);

      CREATE TABLE IF NOT EXISTS queued_messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        content TEXT NOT NULL,
        position INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_queued_session ON queued_messages(session_id, position, created_at);

      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        call_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        risk_class TEXT NOT NULL,
        summary TEXT NOT NULL,
        detail TEXT,
        status TEXT NOT NULL,
        decision_reason TEXT,
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS checkpoints (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        turn_id TEXT,
        ref_name TEXT NOT NULL,
        commit_sha TEXT NOT NULL,
        label TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS fleet_nodes (
        id TEXT PRIMARY KEY,
        parent_id TEXT,
        session_id TEXT,
        kind TEXT NOT NULL,
        driver_id TEXT,
        label TEXT NOT NULL,
        status TEXT NOT NULL,
        is_background_service INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS permission_rules (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        session_id TEXT,
        workspace_root TEXT,
        tool_name TEXT NOT NULL,
        command_prefix TEXT,
        path_prefix TEXT,
        action TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS session_exposure (
        session_id TEXT NOT NULL,
        surface TEXT NOT NULL,
        origin TEXT NOT NULL,
        at INTEGER NOT NULL,
        PRIMARY KEY (session_id, surface, origin)
      );
      CREATE INDEX IF NOT EXISTS idx_session_exposure_session ON session_exposure(session_id);
    `);
    // Safe additive migrations for existing SQLite databases created before Milestone 9
    const permCols = new Set(
      this.db.query<{ name: string }, []>('PRAGMA table_info(permission_rules)').all().map((c) => c.name),
    );
    if (!permCols.has('command_prefix')) {
      this.db.exec('ALTER TABLE permission_rules ADD COLUMN command_prefix TEXT');
    }
    if (!permCols.has('path_prefix')) {
      this.db.exec('ALTER TABLE permission_rules ADD COLUMN path_prefix TEXT');
    }
    const sessCols = new Set(
      this.db.query<{ name: string }, []>('PRAGMA table_info(sessions)').all().map((c) => c.name),
    );
    if (!sessCols.has('parent_session_id')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN parent_session_id TEXT');
    }
    if (!sessCols.has('last_usage_json')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN last_usage_json TEXT');
    }
    const msgCols = new Set(
      this.db.query<{ name: string }, []>('PRAGMA table_info(messages)').all().map((c) => c.name),
    );
    if (!msgCols.has('attachments_json')) {
      this.db.exec('ALTER TABLE messages ADD COLUMN attachments_json TEXT');
    }
    if (!msgCols.has('thinking')) {
      this.db.exec('ALTER TABLE messages ADD COLUMN thinking TEXT');
    }
    const outboxCols = new Set(
      this.db.query<{ name: string }, []>('PRAGMA table_info(outbox)').all().map((c) => c.name),
    );
    if (!outboxCols.has('next_attempt_at')) {
      this.db.exec('ALTER TABLE outbox ADD COLUMN next_attempt_at INTEGER NOT NULL DEFAULT 0');
    }
    if (!outboxCols.has('max_attempts')) {
      this.db.exec('ALTER TABLE outbox ADD COLUMN max_attempts INTEGER NOT NULL DEFAULT 3');
    }
    if (!outboxCols.has('last_error')) {
      this.db.exec('ALTER TABLE outbox ADD COLUMN last_error TEXT');
    }
    if (!outboxCols.has('dead_lettered_at')) {
      this.db.exec('ALTER TABLE outbox ADD COLUMN dead_lettered_at INTEGER');
    }
  }

  /**
   * Recover from an unclean daemon crash:
   * - Emits real domain events (`approval.resolved`, `turn.cancelled`, `session.updated`, `fleet.upserted`)
   *   so cursor-resumable clients synchronize cleanly on reconnect instead of staying stuck in `running`.
   * - Leaves unstarted `pending` outbox rows intact so they execute after restart.
   * - Moves interrupted `running` outbox rows to `dead_letter` with `last_error` so operators can inspect/requeue.
   */
  recoverInterruptedWork(secretValues?: readonly string[]): { readonly recoveredSessions: number; readonly recoveredOutbox: number } {
    const now = Date.now();
    const eventsToCommit: Array<{ readonly event: SessionEvent; readonly sessionId?: string | undefined }> = [];

    const pendingApprovals = this.db.query<
      {
        id: string;
        session_id: string;
        turn_id: string;
        call_id: string;
        tool_name: string;
        risk_class: string;
        summary: string;
        detail: string | null;
        created_at: number;
      },
      []
    >("SELECT id, session_id, turn_id, call_id, tool_name, risk_class, summary, detail, created_at FROM approvals WHERE status = 'pending'").all();
    for (const a of pendingApprovals) {
      eventsToCommit.push({
        sessionId: a.session_id,
        event: {
          type: 'approval.resolved',
          approval: {
            id: a.id,
            sessionId: a.session_id,
            turnId: a.turn_id,
            callId: a.call_id,
            toolName: a.tool_name,
            riskClass: a.risk_class as ApprovalRecord['riskClass'],
            summary: a.summary,
            ...(a.detail !== null ? { detail: a.detail } : {}),
            status: 'denied',
            decisionReason: 'Interrupted by daemon restart',
            createdAt: a.created_at,
            resolvedAt: now,
          },
        },
      });
    }

    const stuckSessions = this.listSessions().filter((s) => s.status === 'running' || s.status === 'waiting_approval');
    const activeTurnBySession = new Map<string, string | null>(stuckSessions.map((s) => [s.id, s.activeTurnId]));
    const streamingMsgs = this.db.query<
      { id: string; session_id: string; turn_id: string | null; content: string; thinking: string | null },
      []
    >("SELECT id, session_id, turn_id, content, thinking FROM messages WHERE delivery_state = 'streaming'").all();
    const settledSessions = new Set<string>();
    const updateMsgContent = this.db.query('UPDATE messages SET content = ? WHERE id = ?');
    const updateMsgThinking = this.db.query('UPDATE messages SET thinking = ? WHERE id = ?');
    const selectDeltaEvents = this.db.query<{ seq: number; type: string; payload_json: string }, [string]>(
      "SELECT seq, type, payload_json FROM events WHERE session_id = ? AND type IN ('turn.delta', 'turn.thinking_delta')",
    );
    const updateEventPayload = this.db.query('UPDATE events SET payload_json = ? WHERE seq = ?');
    for (const m of streamingMsgs) {
      const safeContent = redactLocalText(m.content, secretValues);
      const safeThinking = m.thinking ? redactLocalText(m.thinking, secretValues) : m.thinking;
      const contentScrubbed = safeContent !== m.content;
      const thinkingScrubbed = Boolean(m.thinking && safeThinking !== m.thinking);
      if (contentScrubbed) {
        updateMsgContent.run(safeContent, m.id);
      }
      if (thinkingScrubbed) {
        updateMsgThinking.run(safeThinking, m.id);
      }
      if (contentScrubbed || thinkingScrubbed) {
        const deltaRows = selectDeltaEvents.all(m.session_id);
        for (const evRow of deltaRows) {
          try {
            const parsed = JSON.parse(evRow.payload_json) as { turnId?: string; assistantMessageId?: string; delta?: string };
            if (
              parsed.assistantMessageId === m.id
              && (!m.turn_id || parsed.turnId === m.turn_id)
              && typeof parsed.delta === 'string'
            ) {
              parsed.delta = '[REDACTED]';
              updateEventPayload.run(JSON.stringify(parsed), evRow.seq);
            }
          } catch {
            // ignore malformed row
          }
        }
        const refreshed = this.listMessages(m.session_id).find((msg) => msg.id === m.id);
        if (refreshed) {
          eventsToCommit.push({
            sessionId: m.session_id,
            event: { type: 'message.upserted', message: refreshed },
          });
        }
      }
      if (m.turn_id) {
        if (activeTurnBySession.get(m.session_id) === m.turn_id) {
          settledSessions.add(m.session_id);
        }
        eventsToCommit.push({
          sessionId: m.session_id,
          event: {
            type: 'turn.cancelled',
            sessionId: m.session_id,
            turnId: m.turn_id,
            assistantMessageId: m.id,
            partialContent: safeContent,
          },
        });
      }
    }

    for (const s of stuckSessions) {
      if (!settledSessions.has(s.id)) {
        eventsToCommit.push({
          sessionId: s.id,
          event: {
            type: 'session.updated',
            session: { ...s, status: 'idle', activeTurnId: null, updatedAt: now },
          },
        });
      }
    }

    const stuckFleet = this.listFleetNodes().filter((f) => f.status === 'running' && !f.isBackgroundService);
    for (const f of stuckFleet) {
      eventsToCommit.push({
        sessionId: f.sessionId,
        event: {
          type: 'fleet.upserted',
          node: { ...f, status: 'idle', updatedAt: now },
        },
      });
    }

    if (eventsToCommit.length > 0) {
      this.commit(eventsToCommit);
    }

    const recoveredOutbox = this.db.transaction(() => {
      // Clean any streaming messages without a turn_id
      this.db.query(
        "UPDATE messages SET delivery_state = 'cancelled', updated_at = ? WHERE delivery_state = 'streaming'",
      ).run(now);
      // Only dead-letter actively interrupted `running` outbox rows; leave `pending` rows to execute cleanly
      return this.db.query(
        "UPDATE outbox SET status = 'dead_letter', last_error = 'Interrupted by daemon restart', dead_lettered_at = ? WHERE status = 'running'",
      ).run(now).changes;
    })();

    return { recoveredSessions: stuckSessions.length, recoveredOutbox };
  }

  listPermissionRules(): Array<{
    readonly id: string;
    readonly scope: 'once' | 'session' | 'workspace' | 'always';
    readonly sessionId?: string | undefined;
    readonly workspaceRoot?: string | undefined;
    readonly toolName: string;
    readonly commandPrefix?: string | undefined;
    readonly pathPrefix?: string | undefined;
    readonly action: 'allow' | 'deny';
    readonly createdAt: number;
  }> {
    return this.db.query<
      {
        id: string;
        scope: string;
        session_id: string | null;
        workspace_root: string | null;
        tool_name: string;
        command_prefix: string | null;
        path_prefix: string | null;
        action: string;
        created_at: number;
      },
      []
    >('SELECT * FROM permission_rules ORDER BY created_at ASC').all().map((r) => ({
      id: r.id,
      scope: r.scope as 'once' | 'session' | 'workspace' | 'always',
      ...(r.session_id !== null ? { sessionId: r.session_id } : {}),
      ...(r.workspace_root !== null ? { workspaceRoot: r.workspace_root } : {}),
      toolName: r.tool_name,
      ...(r.command_prefix !== null ? { commandPrefix: r.command_prefix } : {}),
      ...(r.path_prefix !== null ? { pathPrefix: r.path_prefix } : {}),
      action: r.action as 'allow' | 'deny',
      createdAt: r.created_at,
    }));
  }

  savePermissionRule(rule: {
    readonly id?: string | undefined;
    readonly scope: string;
    readonly sessionId?: string | undefined;
    readonly workspaceRoot?: string | undefined;
    readonly toolName: string;
    readonly commandPrefix?: string | undefined;
    readonly pathPrefix?: string | undefined;
    readonly action: 'allow' | 'deny';
    readonly createdAt?: number | undefined;
  }): void {
    const id = rule.id ?? `rule_${randomUUID().slice(0, 10)}`;
    this.db.query(`
      INSERT OR REPLACE INTO permission_rules (id, scope, session_id, workspace_root, tool_name, command_prefix, path_prefix, action, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      rule.scope,
      rule.sessionId ?? null,
      rule.workspaceRoot ?? null,
      rule.toolName,
      rule.commandPrefix ?? null,
      rule.pathPrefix ?? null,
      rule.action,
      rule.createdAt ?? Date.now(),
    );
  }

  revokePermissionRule(id: string): boolean {
    return this.db.query('DELETE FROM permission_rules WHERE id = ?').run(id).changes > 0;
  }

  listExposures(): Array<{ readonly sessionId: string; readonly surface: string; readonly origin: string; readonly at: number }> {
    return this.db.query<{ session_id: string; surface: string; origin: string; at: number }, []>(
      'SELECT session_id, surface, origin, at FROM session_exposure ORDER BY at ASC',
    ).all().map((r) => ({
      sessionId: r.session_id,
      surface: r.surface,
      origin: r.origin,
      at: r.at,
    }));
  }

  saveExposure(sessionId: string, entry: { readonly surface: string; readonly origin: string; readonly at: number }): void {
    this.db.query(
      'INSERT OR IGNORE INTO session_exposure (session_id, surface, origin, at) VALUES (?, ?, ?, ?)',
    ).run(sessionId, entry.surface, entry.origin, entry.at);
  }

  clearSessionExposure(sessionId: string): void {
    this.db.query('DELETE FROM session_exposure WHERE session_id = ?').run(sessionId);
  }

  isClosed(): boolean {
    return this.closed;
  }

  close(): void {
    if (this.closed) return;
    try {
      this.flushStreamingDeltas();
    } catch {
      // Best-effort flush; always clear timer and close DB handle to avoid FD leaks
    } finally {
      if (this.deltaFlushTimer) {
        clearTimeout(this.deltaFlushTimer);
        this.deltaFlushTimer = null;
      }
      this.closed = true;
      this.db.close();
    }
  }

  subscribe(fn: EventSubscriber): () => void {
    this.subscribers.add(fn);
    return () => {
      this.subscribers.delete(fn);
    };
  }

  /** Subscribe to immediate per-token ephemeral streaming deltas (`seq: 0`, with idempotent `offset`). */
  subscribeLiveDelta(fn: EventSubscriber): () => void {
    this.liveDeltaSubscribers.add(fn);
    return () => {
      this.liveDeltaSubscribers.delete(fn);
    };
  }

  setDriverStatuses(statuses: DriverStatusRecord[]): void {
    this.driverStatuses = statuses;
  }

  getDriverStatuses(): DriverStatusRecord[] {
    return this.driverStatuses;
  }

  getCurrentSeq(): number {
    const row = this.db.query<{ seq: number | null }, []>('SELECT MAX(seq) AS seq FROM events').get();
    return row?.seq ?? 0;
  }

  getOldestRetainedSeq(): number {
    const row = this.db.query<{ seq: number | null }, []>('SELECT MIN(seq) AS seq FROM events').get();
    return row?.seq ?? 0;
  }

  /**
   * Stream each token immediately to live subscribers (`seq: 0` + `offset`), while batching
   * SQLite event/message persistence up to 50ms / 512 chars or until the next durable boundary.
   */
  emitStreamingDelta(
    event: Extract<SessionEvent, { type: 'turn.delta' | 'turn.thinking_delta' }>,
    sessionId?: string,
  ): void {
    if (this.closed || !event.delta) return;
    const resolvedSessionId = sessionId ?? event.sessionId;
    const key = `${event.type}:${event.turnId}:${event.assistantMessageId}`;

    const offset = this.deltaOffsets.get(key) ?? 0;
    if (this.deltaOffsets.size >= 1000 && !this.deltaOffsets.has(key)) {
      // Evict only the oldest non-pending entry so active streaming turns never lose their offsets
      for (const oldKey of this.deltaOffsets.keys()) {
        if (!this.pendingDeltas.has(oldKey)) {
          this.deltaOffsets.delete(oldKey);
          break;
        }
      }
    }
    this.deltaOffsets.set(key, offset + event.delta.length);

    if (this.liveDeltaSubscribers.size > 0) {
      const liveEnv: EventEnvelope = {
        seq: 0,
        eventId: randomUUID(),
        ts: Date.now(),
        sessionId: resolvedSessionId,
        event: { ...event, offset },
      };
      for (const fn of this.liveDeltaSubscribers) {
        try { fn(liveEnv); } catch { /* isolate subscriber errors */ }
      }
    }

    const existing = this.pendingDeltas.get(key);
    if (existing) {
      existing.delta += event.delta;
    } else {
      this.pendingDeltas.set(key, {
        kind: event.type,
        sessionId: resolvedSessionId,
        turnId: event.turnId,
        assistantMessageId: event.assistantMessageId,
        offset,
        delta: event.delta,
      });
    }

    const current = this.pendingDeltas.get(key)!;
    if (current.delta.length >= DELTA_FLUSH_MAX_CHARS) {
      this.flushStreamingDeltas();
      return;
    }

    if (!this.deltaFlushTimer) {
      this.deltaFlushTimer = setTimeout(() => {
        this.deltaFlushTimer = null;
        try {
          this.flushStreamingDeltas();
        } catch {
          // Retain pendingDeltas on transient SQLite errors; next boundary/timer will retry
        }
      }, DELTA_FLUSH_INTERVAL_MS);
      (this.deltaFlushTimer as unknown as { unref?: () => void }).unref?.();
    }
  }

  private purgeSessionDeltaTracking(sessionId: string): void {
    for (const [k, item] of this.pendingDeltas.entries()) {
      if (item.sessionId === sessionId) this.pendingDeltas.delete(k);
    }
    const msgIds = new Set(
      this.db.query<{ id: string }, [string]>('SELECT id FROM messages WHERE session_id = ?').all(sessionId).map((r) => r.id),
    );
    for (const k of [...this.deltaOffsets.keys()]) {
      const lastColon = k.lastIndexOf(':');
      const msgId = lastColon >= 0 ? k.slice(lastColon + 1) : '';
      if (msgIds.has(msgId)) this.deltaOffsets.delete(k);
    }
  }

  /** Flush all coalesced streaming deltas to SQLite and subscribers immediately. */
  flushStreamingDeltas(): EventEnvelope[] {
    if (this.deltaFlushTimer) {
      clearTimeout(this.deltaFlushTimer);
      this.deltaFlushTimer = null;
    }
    if (this.closed || this.pendingDeltas.size === 0) return [];
    const snapshotKeys: string[] = [];
    const entries: Array<{ readonly event: SessionEvent; readonly sessionId: string }> = [];
    for (const [key, item] of this.pendingDeltas.entries()) {
      snapshotKeys.push(key);
      if (!item.delta) continue;
      entries.push({
        sessionId: item.sessionId,
        event: item.kind === 'turn.delta'
          ? {
              type: 'turn.delta',
              sessionId: item.sessionId,
              turnId: item.turnId,
              assistantMessageId: item.assistantMessageId,
              delta: item.delta,
              offset: item.offset,
            }
          : {
              type: 'turn.thinking_delta',
              sessionId: item.sessionId,
              turnId: item.turnId,
              assistantMessageId: item.assistantMessageId,
              delta: item.delta,
              offset: item.offset,
            },
      });
    }
    if (entries.length === 0) {
      for (const k of snapshotKeys) this.pendingDeltas.delete(k);
      return [];
    }
    // Clear snapshotKeys right after SQLite tx commits and BEFORE synchronous subscriber fanout
    // so re-entrant subscribers cannot recursively re-commit duplicates or lose newly buffered tokens
    return this.commitRaw(entries, [], () => {
      for (const k of snapshotKeys) this.pendingDeltas.delete(k);
    });
  }

  /**
   * Atomically commit a batch of domain events, apply their materialized projections,
   * and enqueue outbox side effects in a single SQLite transaction.
   */
  commit(
    entries: ReadonlyArray<{ readonly event: SessionEvent; readonly sessionId?: string | undefined }>,
    effects: ReadonlyArray<OutboxEffectInput> = [],
  ): EventEnvelope[] {
    if (this.closed) {
      throw new Error('EventSink is closed');
    }
    // Flush any buffered streaming deltas first so turn ordering is strictly preserved
    this.flushStreamingDeltas();
    for (const entry of entries) {
      if (entry.event.type === 'turn.completed' || entry.event.type === 'turn.cancelled' || entry.event.type === 'turn.failed') {
        this.deltaOffsets.delete(`turn.delta:${entry.event.turnId}:${entry.event.assistantMessageId}`);
        this.deltaOffsets.delete(`turn.thinking_delta:${entry.event.turnId}:${entry.event.assistantMessageId}`);
      } else if (entry.event.type === 'session.deleted' || entry.event.type === 'session.rewound') {
        this.purgeSessionDeltaTracking(entry.event.sessionId);
      }
    }
    return this.commitRaw(entries, effects);
  }

  private commitRaw(
    entries: ReadonlyArray<{ readonly event: SessionEvent; readonly sessionId?: string | undefined }>,
    effects: ReadonlyArray<OutboxEffectInput>,
    onAfterTx?: () => void,
  ): EventEnvelope[] {
    const now = Date.now();
    const committed: EventEnvelope[] = [];

    const tx = this.db.transaction(() => {
      const insertEvent = this.db.query(
        'INSERT INTO events (event_id, ts, session_id, type, payload_json) VALUES (?, ?, ?, ?, ?)',
      );
      let lastSeq = 0;

      for (const entry of entries) {
        const eventId = randomUUID();
        const sessionId = entry.sessionId ?? inferSessionId(entry.event);
        const res = insertEvent.run(
          eventId,
          now,
          sessionId ?? null,
          entry.event.type,
          JSON.stringify(entry.event),
        );
        const seq = Number(res.lastInsertRowid);
        lastSeq = seq;
        this.applyProjection(entry.event, now);
        committed.push({
          seq,
          eventId,
          ts: now,
          ...(sessionId !== undefined ? { sessionId } : {}),
          event: entry.event,
        });
      }

      if (effects.length > 0) {
        const insertOutbox = this.db.query(
          'INSERT INTO outbox (event_seq, kind, payload_json, status, attempts, next_attempt_at, max_attempts, created_at) VALUES (?, ?, ?, \'pending\', 0, 0, ?, ?)',
        );
        for (const eff of effects) {
          const maxAttempts = Math.max(1, Math.min(10, Math.floor(eff.maxAttempts ?? 3)));
          insertOutbox.run(lastSeq, eff.kind, JSON.stringify(eff.payload), maxAttempts, now);
        }
      }

      // Bounded replay window retention (counter-based so multi-event batches never skip pruning)
      this.eventsSincePrune += entries.length;
      if (lastSeq > MAX_RETAINED_EVENTS && this.eventsSincePrune >= 500) {
        this.eventsSincePrune = 0;
        this.db.query('DELETE FROM events WHERE seq <= ?').run(lastSeq - MAX_RETAINED_EVENTS);
      }
    });

    tx();
    onAfterTx?.();

    for (const env of committed) {
      for (const sub of this.subscribers) {
        try {
          sub(env);
        } catch {
          // isolate subscriber failure
        }
      }
    }

    return committed;
  }

  private applyProjection(event: SessionEvent, now: number): void {
    switch (event.type) {
      case 'project.upserted': {
        const p = event.project;
        this.db.query(`
          INSERT INTO projects (id, name, path, default_branch, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            path = excluded.path,
            default_branch = excluded.default_branch,
            updated_at = excluded.updated_at
        `).run(p.id, p.name, p.path, p.defaultBranch ?? null, p.createdAt, p.updatedAt);
        break;
      }
      case 'project.deleted':
        this.db.query('DELETE FROM projects WHERE id = ?').run(event.projectId);
        break;
      case 'session.created':
      case 'session.updated': {
        const s = event.session;
        this.db.query(`
          INSERT INTO sessions (id, project_id, parent_session_id, title, driver_id, model, worktree_path, branch_name, status, active_turn_id, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            parent_session_id = COALESCE(excluded.parent_session_id, sessions.parent_session_id),
            title = excluded.title,
            driver_id = excluded.driver_id,
            model = excluded.model,
            worktree_path = excluded.worktree_path,
            branch_name = excluded.branch_name,
            status = excluded.status,
            active_turn_id = excluded.active_turn_id,
            updated_at = excluded.updated_at
        `).run(
          s.id, s.projectId, s.parentSessionId ?? null, s.title, s.driverId, s.model ?? null, s.worktreePath ?? null,
          s.branchName ?? null, s.status, s.activeTurnId, s.createdAt, s.updatedAt,
        );
        break;
      }
      case 'session.deleted':
        this.db.query('DELETE FROM sessions WHERE id = ?').run(event.sessionId);
        this.db.query('DELETE FROM messages WHERE session_id = ?').run(event.sessionId);
        this.db.query('DELETE FROM queued_messages WHERE session_id = ?').run(event.sessionId);
        this.db.query('DELETE FROM approvals WHERE session_id = ?').run(event.sessionId);
        this.db.query('DELETE FROM checkpoints WHERE session_id = ?').run(event.sessionId);
        this.db.query('DELETE FROM fleet_nodes WHERE session_id = ?').run(event.sessionId);
        this.db.query('DELETE FROM session_exposure WHERE session_id = ?').run(event.sessionId);
        this.db.query('DELETE FROM permission_rules WHERE session_id = ?').run(event.sessionId);
        this.db.query("DELETE FROM outbox WHERE status IN ('pending', 'dead_letter') AND INSTR(payload_json, ?) > 0").run(`"sessionId":"${event.sessionId}"`);
        break;
      case 'session.rewound': {
        if (event.clearAll) {
          this.db.query('DELETE FROM messages WHERE session_id = ?').run(event.sessionId);
        } else if (event.upToMessageId) {
          const anchor = this.db.query<{ created_at: number; rid: number }, [string, string]>(
            'SELECT created_at, rowid AS rid FROM messages WHERE session_id = ? AND id = ?',
          ).get(event.sessionId, event.upToMessageId);
          if (anchor) {
            this.db.query(
              'DELETE FROM messages WHERE session_id = ? AND (created_at > ? OR (created_at = ? AND rowid > ?))',
            ).run(event.sessionId, anchor.created_at, anchor.created_at, anchor.rid);
          }
        }
        this.db.query('UPDATE sessions SET updated_at = ? WHERE id = ?').run(Date.now(), event.sessionId);
        break;
      }
      case 'message.upserted': {
        const m = event.message;
        this.db.query(`
          INSERT INTO messages (id, session_id, turn_id, role, content, thinking, driver_id, delivery_state, tools_json, attachments_json, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            content = excluded.content,
            thinking = COALESCE(excluded.thinking, messages.thinking),
            delivery_state = excluded.delivery_state,
            tools_json = excluded.tools_json,
            attachments_json = COALESCE(excluded.attachments_json, messages.attachments_json),
            updated_at = excluded.updated_at
        `).run(
          m.id, m.sessionId, m.turnId ?? null, m.role, m.content, m.thinking ?? null, m.driverId ?? null,
          m.deliveryState, m.tools ? JSON.stringify(m.tools) : null,
          m.attachments ? JSON.stringify(m.attachments) : null, m.createdAt, m.updatedAt,
        );
        break;
      }
      case 'queue.enqueued': {
        const q = event.item;
        // Event-sourced steer priority: inserting at position 0 shifts existing queued items atomically
        if (q.position === 0) {
          this.db.query('UPDATE queued_messages SET position = position + 1 WHERE session_id = ?').run(q.sessionId);
        }
        this.db.query(
          'INSERT OR REPLACE INTO queued_messages (id, session_id, content, position, created_at) VALUES (?, ?, ?, ?, ?)',
        ).run(q.id, q.sessionId, q.content, q.position, q.createdAt);
        break;
      }
      case 'queue.edited':
        this.db.query('UPDATE queued_messages SET content = ? WHERE id = ? AND session_id = ?')
          .run(event.content, event.itemId, event.sessionId);
        break;
      case 'queue.deleted':
      case 'queue.dequeued':
        this.db.query('DELETE FROM queued_messages WHERE id = ? AND session_id = ?')
          .run(event.itemId, event.sessionId);
        break;
      case 'turn.started':
        this.db.query('UPDATE sessions SET status = ?, active_turn_id = ?, updated_at = ? WHERE id = ?')
          .run('running', event.turnId, now, event.sessionId);
        this.db.query(`
          INSERT OR REPLACE INTO messages (id, session_id, turn_id, role, content, driver_id, delivery_state, tools_json, created_at, updated_at)
          VALUES (?, ?, ?, 'assistant', '', ?, 'streaming', '[]', ?, ?)
        `).run(event.assistantMessageId, event.sessionId, event.turnId, event.driverId, now, now);
        break;
      case 'turn.delta':
        this.db.query("UPDATE messages SET content = content || ?, updated_at = ? WHERE id = ? AND delivery_state = 'streaming'")
          .run(event.delta, now, event.assistantMessageId);
        break;
      case 'turn.thinking_delta':
        this.db.query("UPDATE messages SET thinking = COALESCE(thinking, '') || ?, updated_at = ? WHERE id = ? AND delivery_state = 'streaming'")
          .run(event.delta, now, event.assistantMessageId);
        break;
      case 'turn.usage':
        this.db.query('UPDATE sessions SET last_usage_json = ?, updated_at = ? WHERE id = ?')
          .run(JSON.stringify(event.usage), now, event.sessionId);
        break;
      case 'turn.tool_call': {
        const msgRow = this.db.query<{ id: string; tools_json: string | null }, [string, string]>(
          'SELECT id, tools_json FROM messages WHERE session_id = ? AND turn_id = ? AND role = \'assistant\' LIMIT 1',
        ).get(event.sessionId, event.turnId);
        if (msgRow) {
          const tools: ToolActivitySummary[] = msgRow.tools_json ? JSON.parse(msgRow.tools_json) as ToolActivitySummary[] : [];
          const idx = tools.findIndex((t) => t.callId === event.tool.callId);
          if (idx >= 0) tools[idx] = event.tool;
          else tools.push(event.tool);
          this.db.query('UPDATE messages SET tools_json = ?, updated_at = ? WHERE id = ?')
            .run(JSON.stringify(tools), now, msgRow.id);
        }
        break;
      }
      case 'turn.tool_result': {
        const msgRow = this.db.query<{ id: string; tools_json: string | null }, [string, string]>(
          'SELECT id, tools_json FROM messages WHERE session_id = ? AND turn_id = ? AND role = \'assistant\' LIMIT 1',
        ).get(event.sessionId, event.turnId);
        if (msgRow) {
          const tools: ToolActivitySummary[] = msgRow.tools_json ? JSON.parse(msgRow.tools_json) as ToolActivitySummary[] : [];
          const idx = tools.findIndex((t) => t.callId === event.callId);
          if (idx >= 0) {
            const existing = tools[idx]!;
            tools[idx] = {
              ...existing,
              status: event.status,
              finishedAt: event.finishedAt,
              ...(event.detail !== undefined ? { detail: event.detail } : {}),
              ...(event.error !== undefined ? { error: event.error } : {}),
            };
            this.db.query('UPDATE messages SET tools_json = ?, updated_at = ? WHERE id = ?')
              .run(JSON.stringify(tools), now, msgRow.id);
          }
        }
        break;
      }
      case 'turn.completed':
        this.db.query('UPDATE messages SET content = ?, delivery_state = \'sent\', updated_at = ? WHERE id = ?')
          .run(event.content, now, event.assistantMessageId);
        this.db.query('UPDATE sessions SET status = \'idle\', active_turn_id = NULL, updated_at = ? WHERE id = ? AND active_turn_id = ?')
          .run(now, event.sessionId, event.turnId);
        break;
      case 'turn.cancelled':
        this.db.query('UPDATE messages SET content = ?, delivery_state = \'cancelled\', updated_at = ? WHERE id = ?')
          .run(event.partialContent, now, event.assistantMessageId);
        this.db.query('UPDATE sessions SET status = \'idle\', active_turn_id = NULL, updated_at = ? WHERE id = ? AND active_turn_id = ?')
          .run(now, event.sessionId, event.turnId);
        break;
      case 'turn.failed':
        this.db.query(
          'UPDATE messages SET content = CASE WHEN content = \'\' THEN \'Error: \' || ? WHEN INSTR(content, ?) > 0 THEN content ELSE content || CHAR(10) || CHAR(10) || \'> **Error:** \' || ? END, delivery_state = \'failed\', updated_at = ? WHERE id = ?',
        ).run(event.error, event.error, event.error, now, event.assistantMessageId);
        this.db.query('UPDATE sessions SET status = \'idle\', active_turn_id = NULL, updated_at = ? WHERE id = ? AND active_turn_id = ?')
          .run(now, event.sessionId, event.turnId);
        break;
      case 'approval.requested':
      case 'approval.resolved': {
        const a = event.approval;
        this.db.query(`
          INSERT INTO approvals (id, session_id, turn_id, call_id, tool_name, risk_class, summary, detail, status, decision_reason, created_at, resolved_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            status = excluded.status,
            decision_reason = excluded.decision_reason,
            resolved_at = excluded.resolved_at
        `).run(
          a.id, a.sessionId, a.turnId, a.callId, a.toolName, a.riskClass, a.summary,
          a.detail ?? null, a.status, a.decisionReason ?? null, a.createdAt, a.resolvedAt ?? null,
        );
        if (event.type === 'approval.requested') {
          this.db.query('UPDATE sessions SET status = \'waiting_approval\', updated_at = ? WHERE id = ?').run(now, a.sessionId);
        } else {
          const stillPending = this.db.query<{ cnt: number }, [string]>(
            "SELECT COUNT(*) AS cnt FROM approvals WHERE session_id = ? AND status = 'pending'",
          ).get(a.sessionId)?.cnt ?? 0;
          if (stillPending === 0) {
            this.db.query('UPDATE sessions SET status = CASE WHEN active_turn_id IS NOT NULL THEN \'running\' ELSE \'idle\' END, updated_at = ? WHERE id = ?')
              .run(now, a.sessionId);
          }
        }
        break;
      }
      case 'checkpoint.created': {
        const c = event.checkpoint;
        this.db.query(
          'INSERT OR REPLACE INTO checkpoints (id, session_id, turn_id, ref_name, commit_sha, label, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        ).run(c.id, c.sessionId, c.turnId ?? null, c.refName, c.commitSha, c.label, c.createdAt);
        break;
      }
      case 'fleet.upserted': {
        const f = event.node;
        this.db.query(`
          INSERT INTO fleet_nodes (id, parent_id, session_id, kind, driver_id, label, status, is_background_service, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            parent_id = excluded.parent_id,
            session_id = excluded.session_id,
            kind = excluded.kind,
            driver_id = excluded.driver_id,
            label = excluded.label,
            status = excluded.status,
            is_background_service = excluded.is_background_service,
            updated_at = excluded.updated_at
        `).run(
          f.id, f.parentId ?? null, f.sessionId ?? null, f.kind, f.driverId ?? null,
          f.label, f.status, f.isBackgroundService ? 1 : 0, f.updatedAt,
        );
        break;
      }
      case 'fleet.removed':
        this.db.query('DELETE FROM fleet_nodes WHERE id = ?').run(event.nodeId);
        break;
      case 'preview.updated':
        this.previewTargets = event.targets;
        break;
      case 'pty.output':
      case 'pty.exited':
      case 'settings.updated':
        break;
    }
  }

  // -------------------------------------------------------------------------
  // Outbox & Idempotency
  // -------------------------------------------------------------------------

  claimPendingOutbox(limit = 16, now = Date.now()): OutboxRow[] {
    if (this.closed) return [];
    return this.db.transaction(() => {
      const rows = this.db.query<
        {
          id: number;
          event_seq: number;
          kind: string;
          payload_json: string;
          attempts: number;
          max_attempts: number;
          next_attempt_at: number;
          last_error: string | null;
        },
        [number, number]
      >('SELECT id, event_seq, kind, payload_json, attempts, max_attempts, next_attempt_at, last_error FROM outbox WHERE status = \'pending\' AND next_attempt_at <= ? ORDER BY id ASC LIMIT ?')
        .all(now, limit);
      const mark = this.db.query('UPDATE outbox SET status = \'running\', attempts = attempts + 1 WHERE id = ?');
      for (const r of rows) mark.run(r.id);
      return rows.map((r) => ({
        id: r.id,
        eventSeq: r.event_seq,
        kind: r.kind,
        payload: JSON.parse(r.payload_json) as Record<string, unknown>,
        attempts: r.attempts + 1,
        maxAttempts: r.max_attempts,
        nextAttemptAt: r.next_attempt_at,
        ...(r.last_error ? { lastError: r.last_error } : {}),
      }));
    })();
  }

  markOutboxDone(id: number): void {
    if (this.closed) return;
    this.db.query('UPDATE outbox SET status = \'done\', last_error = NULL WHERE id = ?').run(id);
  }

  markOutboxFailed(id: number, error?: string): void {
    if (this.closed) return;
    this.db.query('UPDATE outbox SET status = \'failed\', last_error = ? WHERE id = ?').run(error ?? null, id);
  }

  deadLetterOutbox(id: number, error: string, now = Date.now()): void {
    if (this.closed) return;
    this.db.query(
      'UPDATE outbox SET status = \'dead_letter\', last_error = ?, dead_lettered_at = ? WHERE id = ?',
    ).run(error, now, id);
  }

  /**
   * Schedule an exponential-backoff retry if attempts remain, otherwise transition
   * the outbox row cleanly to `dead_letter` for inspection/manual replay.
   */
  retryOrDeadLetterOutbox(
    id: number,
    error: string,
    backoffMs: number,
    now = Date.now(),
  ): { readonly status: 'pending' | 'dead_letter'; readonly nextAttemptAt?: number | undefined } {
    if (this.closed) return { status: 'dead_letter' as const };
    return this.db.transaction(() => {
      const row = this.db.query<{ attempts: number; max_attempts: number }, [number]>(
        'SELECT attempts, max_attempts FROM outbox WHERE id = ?',
      ).get(id);
      if (!row) return { status: 'dead_letter' as const };
      if (row.attempts >= row.max_attempts) {
        this.db.query(
          'UPDATE outbox SET status = \'dead_letter\', last_error = ?, dead_lettered_at = ? WHERE id = ?',
        ).run(error, now, id);
        return { status: 'dead_letter' as const };
      }
      const nextAttemptAt = now + Math.max(0, Math.floor(backoffMs));
      this.db.query(
        'UPDATE outbox SET status = \'pending\', next_attempt_at = ?, last_error = ? WHERE id = ?',
      ).run(nextAttemptAt, error, id);
      return { status: 'pending' as const, nextAttemptAt };
    })();
  }

  getNextOutboxDelayMs(now = Date.now()): number | null {
    if (this.closed) return null;
    const row = this.db.query<{ next_at: number | null }, []>(
      'SELECT MIN(next_attempt_at) AS next_at FROM outbox WHERE status = \'pending\'',
    ).get();
    if (!row || row.next_at === null) return null;
    return Math.max(0, row.next_at - now);
  }

  listDeadLetterOutbox(limit = 50): OutboxRow[] {
    const clamped = Math.max(1, Math.min(200, Math.floor(limit)));
    return this.db.query<
      {
        id: number;
        event_seq: number;
        kind: string;
        payload_json: string;
        attempts: number;
        max_attempts: number;
        next_attempt_at: number;
        last_error: string | null;
        dead_lettered_at: number | null;
      },
      [number]
    >('SELECT id, event_seq, kind, payload_json, attempts, max_attempts, next_attempt_at, last_error, dead_lettered_at FROM outbox WHERE status = \'dead_letter\' ORDER BY dead_lettered_at DESC, id DESC LIMIT ?')
      .all(clamped)
      .map((r) => ({
        id: r.id,
        eventSeq: r.event_seq,
        kind: r.kind,
        payload: JSON.parse(r.payload_json) as Record<string, unknown>,
        attempts: r.attempts,
        maxAttempts: r.max_attempts,
        nextAttemptAt: r.next_attempt_at,
        ...(r.last_error ? { lastError: r.last_error } : {}),
        ...(r.dead_lettered_at !== null ? { deadLetteredAt: r.dead_lettered_at } : {}),
      }));
  }

  /** Reset a partial streaming assistant message before an outbox retry attempt so attempt 2 starts cleanly. */
  resetAssistantMessageForRetry(
    sessionId: string,
    turnId: string,
    userMessageId: string,
    assistantMessageId: string,
    driverId: SessionRecord['driverId'],
  ): void {
    if (this.closed) return;
    this.flushStreamingDeltas();
    this.deltaOffsets.delete(`turn.delta:${turnId}:${assistantMessageId}`);
    this.deltaOffsets.delete(`turn.thinking_delta:${turnId}:${assistantMessageId}`);
    this.commit([{
      sessionId,
      event: {
        type: 'turn.started',
        sessionId,
        turnId,
        userMessageId,
        assistantMessageId,
        driverId,
      },
    }]);
    this.db.query("UPDATE messages SET content = '', thinking = NULL, tools_json = '[]', delivery_state = 'streaming', updated_at = ? WHERE id = ?")
      .run(Date.now(), assistantMessageId);
  }

  requeueDeadLetterOutbox(id: number): boolean {
    if (this.closed) return false;
    let turnRestartInfo: { sessionId: string; turnId: string; userMessageId: string; assistantMessageId: string; driverId: SessionRecord['driverId'] } | null = null;
    const ok = this.db.transaction(() => {
      const row = this.db.query<{ kind: string; payload_json: string }, [number]>(
        'SELECT kind, payload_json FROM outbox WHERE id = ? AND status = \'dead_letter\'',
      ).get(id);
      if (!row) return false;
      if (row.kind === 'run_turn') {
        const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
        const sessionId = typeof payload['sessionId'] === 'string' ? payload['sessionId'] : '';
        const turnId = typeof payload['turnId'] === 'string' ? payload['turnId'] : '';
        const userMessageId = typeof payload['userMessageId'] === 'string' ? payload['userMessageId'] : '';
        const assistantMessageId = typeof payload['assistantMessageId'] === 'string' ? payload['assistantMessageId'] : '';
        if (!sessionId || !turnId) return false;
        const sess = this.db.query<{ status: string; active_turn_id: string | null; driver_id: string }, [string]>(
          'SELECT status, active_turn_id, driver_id FROM sessions WHERE id = ?',
        ).get(sessionId);
        // Refuse requeue if session was deleted or is busy running a different turn
        if (!sess || (sess.active_turn_id !== null && sess.active_turn_id !== turnId)) {
          return false;
        }
        const now = Date.now();
        this.db.query(
          'UPDATE sessions SET status = \'running\', active_turn_id = ?, updated_at = ? WHERE id = ?',
        ).run(turnId, now, sessionId);
        if (assistantMessageId) {
          this.db.query(
            "UPDATE messages SET content = '', thinking = NULL, tools_json = '[]', delivery_state = 'streaming', updated_at = ? WHERE id = ?",
          ).run(now, assistantMessageId);
          this.deltaOffsets.delete(`turn.delta:${turnId}:${assistantMessageId}`);
          this.deltaOffsets.delete(`turn.thinking_delta:${turnId}:${assistantMessageId}`);
          turnRestartInfo = {
            sessionId,
            turnId,
            userMessageId,
            assistantMessageId,
            driverId: sess.driver_id as SessionRecord['driverId'],
          };
        }
      }
      const res = this.db.query(
        'UPDATE outbox SET status = \'pending\', attempts = 0, next_attempt_at = 0, last_error = NULL, dead_lettered_at = NULL WHERE id = ? AND status = \'dead_letter\'',
      ).run(id);
      return res.changes > 0;
    })();
    if (ok && turnRestartInfo) {
      const info = turnRestartInfo as { sessionId: string; turnId: string; userMessageId: string; assistantMessageId: string; driverId: SessionRecord['driverId'] };
      this.commit([{
        sessionId: info.sessionId,
        event: {
          type: 'turn.started',
          sessionId: info.sessionId,
          turnId: info.turnId,
          userMessageId: info.userMessageId,
          assistantMessageId: info.assistantMessageId,
          driverId: info.driverId,
        },
      }]);
    }
    return ok;
  }

  getIdempotentResponse(key: string, method?: string): unknown | undefined {
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    const row = method !== undefined
      ? this.db.query<{ response_json: string }, [string, string, number]>(
          'SELECT response_json FROM idempotency WHERE key = ? AND method = ? AND created_at >= ?',
        ).get(key, method, cutoff)
      : this.db.query<{ response_json: string }, [string, number]>(
          'SELECT response_json FROM idempotency WHERE key = ? AND created_at >= ?',
        ).get(key, cutoff);
    return row ? (JSON.parse(row.response_json) as unknown) : undefined;
  }

  saveIdempotentResponse(key: string, method: string, response: unknown): void {
    const now = Date.now();
    this.db.query('INSERT OR REPLACE INTO idempotency (key, method, response_json, created_at) VALUES (?, ?, ?, ?)')
      .run(key, method, JSON.stringify(response ?? null), now);
    this.db.query('DELETE FROM idempotency WHERE created_at < ?').run(now - 24 * 60 * 60 * 1000);
  }

  getApproval(approvalId: string): ApprovalRecord | undefined {
    const r = this.db.query<
      {
        id: string;
        session_id: string;
        turn_id: string;
        call_id: string;
        tool_name: string;
        risk_class: string;
        summary: string;
        detail: string | null;
        status: string;
        decision_reason: string | null;
        created_at: number;
        resolved_at: number | null;
      },
      [string]
    >('SELECT * FROM approvals WHERE id = ?').get(approvalId);
    if (!r) return undefined;
    return {
      id: r.id,
      sessionId: r.session_id,
      turnId: r.turn_id,
      callId: r.call_id,
      toolName: r.tool_name,
      riskClass: r.risk_class as ApprovalRecord['riskClass'],
      summary: r.summary,
      ...(r.detail !== null ? { detail: r.detail } : {}),
      status: r.status as ApprovalRecord['status'],
      ...(r.decision_reason !== null ? { decisionReason: r.decision_reason } : {}),
      createdAt: r.created_at,
      ...(r.resolved_at !== null ? { resolvedAt: r.resolved_at } : {}),
    };
  }

  /** Cross-session search over session titles and message content using literal case-insensitive substring matching. */
  searchSessionsAndMessages(query: string, limit = 50): {
    readonly sessions: SessionRecord[];
    readonly messages: Array<{ readonly sessionId: string; readonly sessionTitle: string; readonly message: MessageRecord }>;
  } {
    this.flushStreamingDeltas();
    const clamped = Math.max(1, Math.min(200, Math.floor(Number.isFinite(limit) ? limit : 50)));
    const needle = query.trim().toLowerCase();
    if (!needle) return { sessions: this.listSessions().slice(0, clamped), messages: [] };
    const sessions = this.db.query<
      {
        id: string;
        project_id: string;
        parent_session_id: string | null;
        title: string;
        driver_id: string;
        model: string | null;
        worktree_path: string | null;
        branch_name: string | null;
        status: string;
        active_turn_id: string | null;
        last_usage_json: string | null;
        created_at: number;
        updated_at: number;
      },
      [string, number]
    >('SELECT * FROM sessions WHERE INSTR(LOWER(title), ?) > 0 ORDER BY updated_at DESC LIMIT ?').all(needle, clamped).map((r) => ({
      id: r.id,
      projectId: r.project_id,
      ...(r.parent_session_id !== null ? { parentSessionId: r.parent_session_id } : {}),
      title: r.title,
      driverId: r.driver_id as SessionRecord['driverId'],
      ...(r.model !== null ? { model: r.model } : {}),
      ...(r.worktree_path !== null ? { worktreePath: r.worktree_path } : {}),
      ...(r.branch_name !== null ? { branchName: r.branch_name } : {}),
      status: r.status as SessionRecord['status'],
      activeTurnId: r.active_turn_id,
      ...(r.last_usage_json !== null ? { lastUsage: JSON.parse(r.last_usage_json) as SessionRecord['lastUsage'] } : {}),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
    const msgRows = this.db.query<
      {
        id: string;
        session_id: string;
        session_title: string;
        turn_id: string | null;
        role: string;
        content: string;
        thinking: string | null;
        driver_id: string | null;
        delivery_state: string;
        tools_json: string | null;
        attachments_json: string | null;
        created_at: number;
        updated_at: number;
      },
      [string, number]
    >(`
      SELECT m.*, s.title AS session_title
      FROM messages m
      JOIN sessions s ON s.id = m.session_id
      WHERE INSTR(LOWER(m.content), ?) > 0
      ORDER BY m.created_at DESC
      LIMIT ?
    `).all(needle, clamped);
    const messages = msgRows.map((r) => ({
      sessionId: r.session_id,
      sessionTitle: r.session_title,
      message: {
        id: r.id,
        sessionId: r.session_id,
        ...(r.turn_id !== null ? { turnId: r.turn_id } : {}),
        role: r.role as MessageRecord['role'],
        content: r.content,
        ...(r.thinking !== null ? { thinking: r.thinking } : {}),
        ...(r.driver_id !== null ? { driverId: r.driver_id as SessionRecord['driverId'] } : {}),
        deliveryState: r.delivery_state as MessageRecord['deliveryState'],
        ...(r.tools_json !== null ? { tools: JSON.parse(r.tools_json) as MessageRecord['tools'] } : {}),
        ...(r.attachments_json !== null ? { attachments: JSON.parse(r.attachments_json) as MessageRecord['attachments'] } : {}),
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      },
    }));
    return { sessions, messages };
  }

  /** Rewind a session's messages by removing all messages strictly after `upToMessageId` (tie-breaking on rowid), or all messages when `upToMessageId` is `null` (`clearAll`). */
  rewindSessionMessages(sessionId: string, upToMessageId: string | null, secretValues?: readonly string[]): number {
    this.flushStreamingDeltas();
    let deletedStreaming: Array<{ id: string; turn_id: string | null; content: string; thinking: string | null }>;
    let removedCount: number;
    if (upToMessageId !== null) {
      const anchor = this.db.query<{ created_at: number; rid: number }, [string, string]>(
        'SELECT created_at, rowid AS rid FROM messages WHERE session_id = ? AND id = ?',
      ).get(sessionId, upToMessageId);
      if (!anchor) throw new Error(`Message not found in session: ${upToMessageId}`);
      deletedStreaming = this.db.query<
        { id: string; turn_id: string | null; content: string; thinking: string | null },
        [string, number, number, number]
      >(
        "SELECT id, turn_id, content, thinking FROM messages WHERE session_id = ? AND delivery_state = 'streaming' AND (created_at > ? OR (created_at = ? AND rowid > ?))",
      ).all(sessionId, anchor.created_at, anchor.created_at, anchor.rid);
      removedCount = this.db.query<{ c: number }, [string, number, number, number]>(
        'SELECT COUNT(*) AS c FROM messages WHERE session_id = ? AND (created_at > ? OR (created_at = ? AND rowid > ?))',
      ).get(sessionId, anchor.created_at, anchor.created_at, anchor.rid)?.c ?? 0;
    } else {
      const sess = this.getSession(sessionId);
      if (!sess) throw new Error(`Session not found: ${sessionId}`);
      deletedStreaming = this.db.query<
        { id: string; turn_id: string | null; content: string; thinking: string | null },
        [string]
      >(
        "SELECT id, turn_id, content, thinking FROM messages WHERE session_id = ? AND delivery_state = 'streaming'",
      ).all(sessionId);
      removedCount = this.db.query<{ c: number }, [string]>(
        'SELECT COUNT(*) AS c FROM messages WHERE session_id = ?',
      ).get(sessionId)?.c ?? 0;
    }
    this.purgeSessionDeltaTracking(sessionId);
    // Scrub any split-chunk streaming secrets from WAL delta events BEFORE deleting streaming message rows
    if (deletedStreaming.length > 0) {
      const selectDeltaEvents = this.db.query<{ seq: number; payload_json: string }, [string]>(
        "SELECT seq, payload_json FROM events WHERE session_id = ? AND type IN ('turn.delta', 'turn.thinking_delta')",
      );
      const updateEventPayload = this.db.query('UPDATE events SET payload_json = ? WHERE seq = ?');
      let cachedDeltaRows: Array<{ seq: number; payload_json: string }> | undefined;
      for (const m of deletedStreaming) {
        const safeContent = redactLocalText(m.content, secretValues);
        const safeThinking = m.thinking ? redactLocalText(m.thinking, secretValues) : m.thinking;
        if (safeContent !== m.content || (m.thinking && safeThinking !== m.thinking)) {
          if (!cachedDeltaRows) cachedDeltaRows = selectDeltaEvents.all(sessionId);
          for (const evRow of cachedDeltaRows) {
            try {
              const parsed = JSON.parse(evRow.payload_json) as { turnId?: string; assistantMessageId?: string; delta?: string };
              if (
                parsed.assistantMessageId === m.id
                && (!m.turn_id || parsed.turnId === m.turn_id)
                && typeof parsed.delta === 'string'
              ) {
                parsed.delta = '[REDACTED]';
                updateEventPayload.run(JSON.stringify(parsed), evRow.seq);
              }
            } catch {
              // ignore malformed row
            }
          }
        }
      }
    }
    this.commit([
      {
        sessionId,
        event: {
          type: 'session.rewound',
          sessionId,
          ...(upToMessageId !== null ? { upToMessageId } : { clearAll: true }),
          removedCount,
        },
      },
    ]);
    return removedCount;
  }

  // -------------------------------------------------------------------------
  // Settings
  // -------------------------------------------------------------------------

  getSetting<T>(key: string, fallback: T): T {
    const row = this.db.query<{ value_json: string }, [string]>('SELECT value_json FROM settings WHERE key = ?').get(key);
    return row ? (JSON.parse(row.value_json) as T) : fallback;
  }

  hasSetting(key: string): boolean {
    const row = this.db.query<{ key: string }, [string]>('SELECT key FROM settings WHERE key = ?').get(key);
    return Boolean(row);
  }

  setSetting(key: string, value: unknown): void {
    this.db.query('INSERT OR REPLACE INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)')
      .run(key, JSON.stringify(value), Date.now());
  }

  deleteSetting(key: string): boolean {
    return this.db.query('DELETE FROM settings WHERE key = ?').run(key).changes > 0;
  }

  // -------------------------------------------------------------------------
  // Queries & Snapshots
  // -------------------------------------------------------------------------

  readEventsSince(sinceSeq: number, sessionId?: string): { readonly gap: boolean; readonly events: EventEnvelope[] } {
    this.flushStreamingDeltas();
    const current = this.getCurrentSeq();
    if (!Number.isSafeInteger(sinceSeq) || sinceSeq < 0 || sinceSeq > current) {
      return { gap: true, events: [] };
    }
    const oldest = this.getOldestRetainedSeq();
    if (oldest > 1 && sinceSeq < oldest - 1) {
      return { gap: true, events: [] };
    }
    const rows = sessionId
      ? this.db.query<
          { seq: number; event_id: string; ts: number; session_id: string | null; payload_json: string },
          [number, string]
        >('SELECT seq, event_id, ts, session_id, payload_json FROM events WHERE seq > ? AND (session_id IS NULL OR session_id = ?) ORDER BY seq ASC LIMIT 1001')
          .all(sinceSeq, sessionId)
      : this.db.query<
          { seq: number; event_id: string; ts: number; session_id: string | null; payload_json: string },
          [number]
        >('SELECT seq, event_id, ts, session_id, payload_json FROM events WHERE seq > ? ORDER BY seq ASC LIMIT 1001')
          .all(sinceSeq);

    if (rows.length > 1000) {
      return { gap: true, events: [] };
    }

    return {
      gap: false,
      events: rows.map((r) => ({
        seq: r.seq,
        eventId: r.event_id,
        ts: r.ts,
        ...(r.session_id ? { sessionId: r.session_id } : {}),
        event: JSON.parse(r.payload_json) as SessionEvent,
      })),
    };
  }

  listProjects(): ProjectRecord[] {
    return this.db.query<
      { id: string; name: string; path: string; default_branch: string | null; created_at: number; updated_at: number },
      []
    >('SELECT * FROM projects ORDER BY updated_at DESC').all().map((r) => ({
      id: r.id,
      name: r.name,
      path: r.path,
      ...(r.default_branch ? { defaultBranch: r.default_branch } : {}),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  listSessions(): SessionRecord[] {
    return this.db.query<
      {
        id: string; project_id: string; parent_session_id: string | null; title: string; driver_id: string; model: string | null;
        worktree_path: string | null; branch_name: string | null; status: string;
        active_turn_id: string | null; last_usage_json: string | null; created_at: number; updated_at: number;
      },
      []
    >('SELECT * FROM sessions ORDER BY updated_at DESC').all().map(rowToSession);
  }

  getSession(id: string): SessionRecord | undefined {
    const row = this.db.query<
      {
        id: string; project_id: string; parent_session_id: string | null; title: string; driver_id: string; model: string | null;
        worktree_path: string | null; branch_name: string | null; status: string;
        active_turn_id: string | null; last_usage_json: string | null; created_at: number; updated_at: number;
      },
      [string]
    >('SELECT * FROM sessions WHERE id = ?').get(id);
    return row ? rowToSession(row) : undefined;
  }

  listMessages(sessionId: string): MessageRecord[] {
    this.flushStreamingDeltas();
    return this.db.query<
      {
        id: string; session_id: string; turn_id: string | null; role: string; content: string; thinking: string | null;
        driver_id: string | null; delivery_state: string; tools_json: string | null; attachments_json: string | null;
        created_at: number; updated_at: number;
      },
      [string]
    >('SELECT * FROM messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC').all(sessionId).map((r) => ({
      id: r.id,
      sessionId: r.session_id,
      ...(r.turn_id ? { turnId: r.turn_id } : {}),
      role: r.role as MessageRecord['role'],
      content: r.content,
      ...(r.thinking ? { thinking: r.thinking } : {}),
      ...(r.driver_id ? { driverId: r.driver_id as DriverId } : {}),
      deliveryState: r.delivery_state as MessageRecord['deliveryState'],
      ...(r.tools_json ? { tools: JSON.parse(r.tools_json) as ToolActivitySummary[] } : {}),
      ...(r.attachments_json ? { attachments: JSON.parse(r.attachments_json) as AttachmentRecord[] } : {}),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }));
  }

  listQueued(sessionId: string): QueuedMessageRecord[] {
    return this.db.query<
      { id: string; session_id: string; content: string; position: number; created_at: number },
      [string]
    >('SELECT * FROM queued_messages WHERE session_id = ? ORDER BY position ASC, created_at ASC')
      .all(sessionId)
      .map((r) => ({
        id: r.id,
        sessionId: r.session_id,
        content: r.content,
        position: r.position,
        createdAt: r.created_at,
      }));
  }

  listApprovals(pendingOnly = true): ApprovalRecord[] {
    const sql = pendingOnly
      ? 'SELECT * FROM approvals WHERE status = \'pending\' ORDER BY created_at ASC'
      : 'SELECT * FROM approvals ORDER BY created_at DESC LIMIT 100';
    return this.db.query<
      {
        id: string; session_id: string; turn_id: string; call_id: string; tool_name: string;
        risk_class: string; summary: string; detail: string | null; status: string;
        decision_reason: string | null; created_at: number; resolved_at: number | null;
      },
      []
    >(sql).all().map((r) => ({
      id: r.id,
      sessionId: r.session_id,
      turnId: r.turn_id,
      callId: r.call_id,
      toolName: r.tool_name,
      riskClass: r.risk_class as ApprovalRecord['riskClass'],
      summary: r.summary,
      ...(r.detail ? { detail: r.detail } : {}),
      status: r.status as ApprovalRecord['status'],
      ...(r.decision_reason ? { decisionReason: r.decision_reason } : {}),
      createdAt: r.created_at,
      ...(r.resolved_at !== null ? { resolvedAt: r.resolved_at } : {}),
    }));
  }

  listCheckpoints(sessionId: string): CheckpointRecord[] {
    return this.db.query<
      { id: string; session_id: string; turn_id: string | null; ref_name: string; commit_sha: string; label: string; created_at: number },
      [string]
    >('SELECT * FROM checkpoints WHERE session_id = ? ORDER BY created_at DESC').all(sessionId).map((r) => ({
      id: r.id,
      sessionId: r.session_id,
      ...(r.turn_id ? { turnId: r.turn_id } : {}),
      refName: r.ref_name,
      commitSha: r.commit_sha,
      label: r.label,
      createdAt: r.created_at,
    }));
  }

  listFleetNodes(): FleetNodeRecord[] {
    return this.db.query<
      {
        id: string; parent_id: string | null; session_id: string | null; kind: string;
        driver_id: string | null; label: string; status: string; is_background_service: number; updated_at: number;
      },
      []
    >('SELECT * FROM fleet_nodes ORDER BY updated_at DESC').all().map((r) => ({
      id: r.id,
      ...(r.parent_id ? { parentId: r.parent_id } : {}),
      ...(r.session_id ? { sessionId: r.session_id } : {}),
      kind: r.kind as FleetNodeRecord['kind'],
      ...(r.driver_id ? { driverId: r.driver_id as DriverId } : {}),
      label: r.label,
      status: r.status as FleetNodeRecord['status'],
      isBackgroundService: r.is_background_service === 1,
      updatedAt: r.updated_at,
    }));
  }

  getAutonomyLevel(): AutonomyLevel {
    const permissionMode = this.getSetting<PermissionMode>('permissions.mode', 'jev-decides');
    const storedAutonomy = this.getSetting<string | null>('autonomy.level', null);
    return storedAutonomy && (AUTONOMY_LEVELS as readonly string[]).includes(storedAutonomy)
      ? (storedAutonomy as AutonomyLevel)
      : permissionModeToAutonomyLevel(permissionMode);
  }

  getShellSnapshot(): ShellSnapshot {
    this.flushStreamingDeltas();
    const permissionMode = this.getSetting<PermissionMode>('permissions.mode', 'jev-decides');
    const autonomyLevel = this.getAutonomyLevel();
    return {
      cursor: this.getCurrentSeq(),
      permissionMode,
      autonomyLevel,
      defaultDriver: this.getSetting<DriverId>('drivers.default', 'native'),
      providerDrivers: this.getSetting<Record<string, DriverId>>('drivers.providers', {}),
      drivers: this.driverStatuses,
      projects: this.listProjects(),
      sessions: this.listSessions(),
      approvals: this.listApprovals(true),
      fleet: this.listFleetNodes(),
      previews: this.previewTargets,
    };
  }

  getSessionDetail(sessionId: string): SessionDetailSnapshot | undefined {
    this.flushStreamingDeltas();
    const session = this.getSession(sessionId);
    if (!session) return undefined;
    return {
      cursor: this.getCurrentSeq(),
      session,
      messages: this.listMessages(sessionId),
      queued: this.listQueued(sessionId),
      checkpoints: this.listCheckpoints(sessionId),
    };
  }
}

function rowToSession(r: {
  id: string; project_id: string; parent_session_id?: string | null; title: string; driver_id: string; model: string | null;
  worktree_path: string | null; branch_name: string | null; status: string;
  active_turn_id: string | null; last_usage_json?: string | null; created_at: number; updated_at: number;
}): SessionRecord {
  let lastUsage: TurnUsage | undefined;
  if (r.last_usage_json) {
    try { lastUsage = JSON.parse(r.last_usage_json) as TurnUsage; } catch { /* ignore */ }
  }
  return {
    id: r.id,
    projectId: r.project_id,
    ...(r.parent_session_id ? { parentSessionId: r.parent_session_id } : {}),
    title: r.title,
    driverId: r.driver_id as DriverId,
    ...(r.model ? { model: r.model } : {}),
    ...(r.worktree_path ? { worktreePath: r.worktree_path } : {}),
    ...(r.branch_name ? { branchName: r.branch_name } : {}),
    status: r.status as SessionRecord['status'],
    activeTurnId: r.active_turn_id,
    ...(lastUsage ? { lastUsage } : {}),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function inferSessionId(event: SessionEvent): string | undefined {
  if ('sessionId' in event && typeof event.sessionId === 'string') return event.sessionId;
  if (event.type === 'session.created' || event.type === 'session.updated') return event.session.id;
  if (event.type === 'message.upserted') return event.message.sessionId;
  if (event.type === 'queue.enqueued') return event.item.sessionId;
  if (event.type === 'approval.requested' || event.type === 'approval.resolved') return event.approval.sessionId;
  if (event.type === 'checkpoint.created') return event.checkpoint.sessionId;
  if (event.type === 'fleet.upserted') return event.node.sessionId;
  return undefined;
}
