import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { redactLocalText, redactValue } from '@goodvibes/redaction';
import { chmodPrivateFile, ensurePrivateDir } from '@goodvibes/sandbox';
import { detectFilesystemTypeForPath, isWalUnsafeFilesystem } from './home-lock.ts';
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

export type OutboxReplayClass = 'replay_safe' | 'process_bound';

export interface OutboxEffectInput {
  readonly kind: string;
  readonly payload: Record<string, unknown>;
  readonly sessionId?: string | undefined;
  readonly replayClass?: OutboxReplayClass | undefined;
  readonly maxAttempts?: number | undefined;
}

export interface OutboxRow {
  readonly id: number;
  readonly eventSeq: number;
  readonly kind: string;
  readonly payload: Record<string, unknown>;
  readonly sessionId?: string | undefined;
  readonly replayClass: OutboxReplayClass;
  readonly ownerEpoch?: number | undefined;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly nextAttemptAt: number;
  readonly lastError?: string | undefined;
  readonly deadLetteredAt?: number | undefined;
}

export interface EventSinkOptions {
  /** Override detected filesystem type (primarily for deterministic testing). */
  readonly filesystemType?: string | null | undefined;
  /** Override platform check (defaults to `process.platform`). */
  readonly platform?: NodeJS.Platform | undefined;
  /** Override `/proc/self/mountinfo` content (primarily for deterministic testing). */
  readonly mountInfoContent?: string | undefined;
}

export interface EventSinkDiagnostics {
  readonly journalMode: string;
  readonly synchronousMode: 'FULL' | 'NORMAL';
  readonly filesystemType: string | null;
  readonly runtimeEpoch: number;
  readonly checkpointFullfsync: boolean;
  readonly fts5Enabled: boolean;
  readonly integrityWarning: string | null;
}

export type QueuedMessageWithAttachments = QueuedMessageRecord & {
  readonly attachments?: readonly AttachmentRecord[] | undefined;
};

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
  readonly journalMode: string;
  readonly synchronousMode: 'FULL' | 'NORMAL';
  readonly filesystemType: string | null;
  private readonly checkpointFullfsync: boolean;
  private integrityWarning: string | null = null;
  private runtimeEpoch = 0;
  private fts5Enabled = false;
  private readonly subscribers = new Set<EventSubscriber>();
  private readonly fanoutQueue: EventEnvelope[] = [];
  private fanningOut = false;
  private readonly liveDeltaSubscribers = new Set<EventSubscriber>();
  private previewTargets: PreviewTargetRecord[] = [];
  private driverStatuses: DriverStatusRecord[] = [];
  private eventsSincePrune = 0;
  private readonly pendingDeltas = new Map<string, PendingStreamingDelta>();
  private readonly deltaOffsets = new Map<string, number>();
  private deltaFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  constructor(dbPath: string, options?: EventSinkOptions) {
    const effectivePlatform = options?.platform ?? process.platform;
    let dbAlreadyExists = false;
    let walSidecarExists = false;
    if (dbPath !== ':memory:') {
      ensurePrivateDir(dirname(dbPath));
      try {
        dbAlreadyExists = existsSync(dbPath) && statSync(dbPath).size > 0;
      } catch {
        dbAlreadyExists = false;
      }
      walSidecarExists = existsSync(`${dbPath}-wal`);
      this.filesystemType = options?.filesystemType !== undefined
        ? options.filesystemType
        : detectFilesystemTypeForPath(dbPath, {
            platform: effectivePlatform,
            mountInfoContent: options?.mountInfoContent,
          });
    } else {
      this.filesystemType = null;
    }

    this.db = new Database(dbPath);
    this.db.exec('PRAGMA busy_timeout = 5000;');

    const existingMode = this.db.query<{ journal_mode: string }, []>('PRAGMA journal_mode').get()?.journal_mode?.toLowerCase();
    const isExistingWalDb = dbPath !== ':memory:' && (walSidecarExists || (dbAlreadyExists && existingMode === 'wal'));
    const refuseWal =
      dbPath !== ':memory:'
      && effectivePlatform === 'linux'
      && isWalUnsafeFilesystem(this.filesystemType)
      && !isExistingWalDb;

    if (refuseWal) {
      this.db.exec('PRAGMA journal_mode = DELETE;');
    } else if (!isExistingWalDb) {
      this.db.exec('PRAGMA journal_mode = WAL;');
    }

    this.journalMode =
      this.db.query<{ journal_mode: string }, []>('PRAGMA journal_mode').get()?.journal_mode?.toLowerCase()
      ?? (refuseWal ? 'delete' : 'wal');

    if (effectivePlatform === 'darwin' && this.journalMode === 'wal') {
      this.db.exec('PRAGMA checkpoint_fullfsync = ON;');
      this.checkpointFullfsync = true;
    } else {
      this.checkpointFullfsync = false;
    }

    this.synchronousMode = this.journalMode === 'delete' ? 'FULL' : 'NORMAL';
    this.db.exec(`PRAGMA synchronous = ${this.synchronousMode};`);
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.runBoundedQuickCheck(dbPath);
    this.initSchema();
    this.bumpRuntimeEpoch();
    this.initFts5();
    if (dbPath !== ':memory:') {
      chmodPrivateFile(dbPath);
      chmodPrivateFile(`${dbPath}-wal`);
      chmodPrivateFile(`${dbPath}-shm`);
    }
  }

  getRuntimeEpoch(): number {
    return this.runtimeEpoch;
  }

  getIntegrityWarning(): string | null {
    return this.integrityWarning;
  }

  getDiagnostics(): EventSinkDiagnostics {
    return {
      journalMode: this.journalMode,
      synchronousMode: this.synchronousMode,
      filesystemType: this.filesystemType,
      runtimeEpoch: this.runtimeEpoch,
      checkpointFullfsync: this.checkpointFullfsync,
      fts5Enabled: this.fts5Enabled,
      integrityWarning: this.integrityWarning,
    };
  }

  private runBoundedQuickCheck(dbPath: string): void {
    try {
      const row = this.db.query<{ quick_check: string }, []>('PRAGMA quick_check(1)').get();
      const status = row?.quick_check?.trim();
      if (status && status.toLowerCase() !== 'ok') {
        this.integrityWarning = status;
        console.error(`[goodvibes:event-sink] SQLite quick_check(1) reported integrity issue on ${dbPath}: ${status}`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.integrityWarning = msg;
      console.error(`[goodvibes:event-sink] SQLite quick_check(1) failed on ${dbPath}: ${msg}`);
    }
  }

  private bumpRuntimeEpoch(): void {
    const now = Date.now();
    this.runtimeEpoch = this.db.transaction(() => {
      this.db.query(`
        INSERT INTO runtime_meta (key, value_int, updated_at)
        VALUES ('runtime_epoch', 1, ?)
        ON CONFLICT(key) DO UPDATE SET
          value_int = runtime_meta.value_int + 1,
          updated_at = excluded.updated_at
      `).run(now);
      const row = this.db.query<{ value_int: number }, []>(
        "SELECT value_int FROM runtime_meta WHERE key = 'runtime_epoch'",
      ).get();
      return row?.value_int ?? 1;
    })();
  }

  private disableBrokenFts5Triggers(): void {
    try {
      this.db.exec(`
        DROP TRIGGER IF EXISTS trg_messages_fts_ai;
        DROP TRIGGER IF EXISTS trg_messages_fts_au;
        DROP TRIGGER IF EXISTS trg_messages_fts_au_reset;
        DROP TRIGGER IF EXISTS trg_messages_fts_ad;
        DELETE FROM runtime_meta WHERE key = 'messages_fts_backfilled';
      `);
    } catch {
      // Best-effort cleanup so writes continue fail-open
    }
  }

  private initFts5(): void {
    try {
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
          content,
          session_id UNINDEXED,
          message_id UNINDEXED,
          tokenize='unicode61'
        );
        DROP TRIGGER IF EXISTS trg_messages_fts_ai;
        DROP TRIGGER IF EXISTS trg_messages_fts_au;
        DROP TRIGGER IF EXISTS trg_messages_fts_au_reset;
        DROP TRIGGER IF EXISTS trg_messages_fts_ad;
        CREATE TRIGGER trg_messages_fts_ai
        AFTER INSERT ON messages
        WHEN new.delivery_state != 'streaming'
        BEGIN
          INSERT OR REPLACE INTO messages_fts(rowid, content, session_id, message_id)
          VALUES (new.rowid, new.content, new.session_id, new.id);
        END;
        CREATE TRIGGER trg_messages_fts_au
        AFTER UPDATE OF content, delivery_state ON messages
        WHEN new.delivery_state != 'streaming'
        BEGIN
          DELETE FROM messages_fts WHERE rowid = old.rowid;
          INSERT OR REPLACE INTO messages_fts(rowid, content, session_id, message_id)
          VALUES (new.rowid, new.content, new.session_id, new.id);
        END;
        CREATE TRIGGER trg_messages_fts_au_reset
        AFTER UPDATE OF delivery_state ON messages
        WHEN old.delivery_state != 'streaming' AND new.delivery_state = 'streaming'
        BEGIN
          DELETE FROM messages_fts WHERE rowid = old.rowid;
        END;
        CREATE TRIGGER trg_messages_fts_ad AFTER DELETE ON messages BEGIN
          DELETE FROM messages_fts WHERE rowid = old.rowid;
        END;
      `);
      const backfilled = this.db.query<{ value_int: number }, []>(
        "SELECT value_int FROM runtime_meta WHERE key = 'messages_fts_backfilled'",
      ).get()?.value_int === 1;
      if (!backfilled) {
        this.db.transaction(() => {
          this.db.exec('DELETE FROM messages_fts');
          this.db.exec(
            "INSERT INTO messages_fts(rowid, content, session_id, message_id) SELECT rowid, content, session_id, id FROM messages WHERE delivery_state != 'streaming'",
          );
          this.db.query(
            "INSERT OR REPLACE INTO runtime_meta (key, value_int, updated_at) VALUES ('messages_fts_backfilled', 1, ?)",
          ).run(Date.now());
        })();
      }
      this.fts5Enabled = true;
    } catch {
      this.fts5Enabled = false;
      this.disableBrokenFts5Triggers();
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

      CREATE TABLE IF NOT EXISTS runtime_meta (
        key TEXT PRIMARY KEY,
        value_int INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_seq INTEGER NOT NULL,
        kind TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        session_id TEXT,
        replay_class TEXT NOT NULL DEFAULT 'process_bound',
        owner_epoch INTEGER,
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
      CREATE INDEX IF NOT EXISTS idx_messages_streaming ON messages(id) WHERE delivery_state = 'streaming';

      CREATE TABLE IF NOT EXISTS queued_messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        content TEXT NOT NULL,
        attachments_json TEXT,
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
    // Safe additive schema migrations for existing SQLite databases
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
    if (!outboxCols.has('session_id')) {
      this.db.exec('ALTER TABLE outbox ADD COLUMN session_id TEXT');
    }
    if (!outboxCols.has('replay_class')) {
      this.db.exec("ALTER TABLE outbox ADD COLUMN replay_class TEXT NOT NULL DEFAULT 'process_bound'");
    }
    if (!outboxCols.has('owner_epoch')) {
      this.db.exec('ALTER TABLE outbox ADD COLUMN owner_epoch INTEGER');
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_outbox_session_id ON outbox(session_id)');

    const queuedCols = new Set(
      this.db.query<{ name: string }, []>('PRAGMA table_info(queued_messages)').all().map((c) => c.name),
    );
    if (!queuedCols.has('attachments_json')) {
      this.db.exec('ALTER TABLE queued_messages ADD COLUMN attachments_json TEXT');
    }
  }

  /**
   * Recover from an unclean daemon crash:
   * - Emits real domain events (`approval.resolved`, `turn.cancelled`, `session.updated`, `fleet.upserted`)
   *   so cursor-resumable clients synchronize cleanly on reconnect instead of staying stuck in `running`.
   * - Leaves unstarted `pending` outbox rows intact so they execute after restart.
   * - Re-queues prior-epoch `running` outbox rows marked `'replay_safe'` back to `'pending'`.
   * - Fencing: transitions prior-epoch `running` outbox rows marked `'process_bound'` to `'unknown'`
   *   (never blindly replaying side-effecting work whose external outcome is ambiguous).
   */
  recoverInterruptedWork(secretValues?: readonly string[]): {
    readonly recoveredSessions: number;
    readonly recoveredOutbox: number;
    readonly requeuedOutbox: number;
    readonly unknownOutbox: number;
  } {
    const now = Date.now();
    // Prune any legacy completed outbox rows left from earlier daemon versions.
    this.db.query("DELETE FROM outbox WHERE status = 'done'").run();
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

    const sessionsWithPendingApproval = new Set<string>(pendingApprovals.map((a) => a.session_id));
    const allSessions = this.listSessions();
    const sessionById = new Map<string, SessionRecord>(allSessions.map((s) => [s.id, s]));

    // Preserve unstarted & retry-scheduled `pending` `run_turn` rows (as well as any live
    // current-epoch `running` or prior-epoch `replay_safe` `run_turn` rows that will execute)
    // so daemon restart NEVER cancels queued/retry-backoff turns before `drainOutbox()` claims them.
    const preservedRunTurnRows = this.db.query<{ session_id: string | null; payload_json: string }, [number]>(
      `SELECT session_id, payload_json FROM outbox
       WHERE kind = 'run_turn'
         AND (
           status = 'pending'
           OR (status = 'running' AND owner_epoch >= ?)
           OR (status = 'running' AND replay_class = 'replay_safe')
         )`,
    ).all(this.runtimeEpoch);
    const preservedSessionIds = new Set<string>();
    const preservedTurnKeys = new Set<string>();
    const preservedMessageIds = new Set<string>();
    for (const row of preservedRunTurnRows) {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(row.payload_json) as Record<string, unknown>;
      } catch {
        continue;
      }
      const sessionId = typeof parsed['sessionId'] === 'string' && parsed['sessionId']
        ? parsed['sessionId']
        : (row.session_id ?? '');
      const turnId = typeof parsed['turnId'] === 'string' ? parsed['turnId'] : '';
      const assistantMessageId = typeof parsed['assistantMessageId'] === 'string' ? parsed['assistantMessageId'] : '';
      if (!sessionId || !turnId) continue;
      if (sessionsWithPendingApproval.has(sessionId)) continue;
      const sess = sessionById.get(sessionId);
      if (!sess || sess.status !== 'running' || sess.activeTurnId !== turnId) continue;
      preservedSessionIds.add(sessionId);
      preservedTurnKeys.add(`${sessionId}:${turnId}`);
      if (assistantMessageId) {
        preservedMessageIds.add(assistantMessageId);
      }
    }

    const stuckSessions = allSessions.filter(
      (s) => (s.status === 'running' || s.status === 'waiting_approval') && !preservedSessionIds.has(s.id),
    );
    const activeTurnBySession = new Map<string, string | null>(stuckSessions.map((s) => [s.id, s.activeTurnId]));
    const streamingMsgs = this.db.query<
      { id: string; session_id: string; turn_id: string | null; content: string; thinking: string | null },
      []
    >("SELECT id, session_id, turn_id, content, thinking FROM messages WHERE delivery_state = 'streaming'").all();
    const isPreservedStreamingMsg = (m: { readonly id: string; readonly session_id: string; readonly turn_id: string | null }): boolean =>
      preservedMessageIds.has(m.id)
      || (m.turn_id !== null && preservedTurnKeys.has(`${m.session_id}:${m.turn_id}`));
    const interruptedStreamingMsgs = streamingMsgs.filter((m) => !isPreservedStreamingMsg(m));
    const settledSessions = new Set<string>();
    const updateMsgContent = this.db.query('UPDATE messages SET content = ? WHERE id = ?');
    const updateMsgThinking = this.db.query('UPDATE messages SET thinking = ? WHERE id = ?');
    const selectDeltaEvents = this.db.query<{ seq: number; type: string; payload_json: string }, [string]>(
      "SELECT seq, type, payload_json FROM events WHERE session_id = ? AND type IN ('turn.delta', 'turn.thinking_delta')",
    );
    const updateEventPayload = this.db.query('UPDATE events SET payload_json = ? WHERE seq = ?');
    for (const m of interruptedStreamingMsgs) {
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

    const stuckFleet = this.listFleetNodes().filter(
      (f) => f.status === 'running' && !f.isBackgroundService && !(f.sessionId !== undefined && preservedSessionIds.has(f.sessionId)),
    );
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

    const cancelMsgStmt = this.db.query(
      "UPDATE messages SET delivery_state = 'cancelled', updated_at = ? WHERE id = ? AND delivery_state = 'streaming'",
    );
    const outboxRecovery = this.db.transaction(() => {
      // Clean only genuinely interrupted streaming messages (including any without a turn_id),
      // NEVER touching preserved pending/retry-scheduled streaming assistant messages.
      for (const m of interruptedStreamingMsgs) {
        cancelMsgStmt.run(now, m.id);
      }
      // Prior-epoch `replay_safe` running rows can be safely re-queued to `pending`
      const requeued = this.db.query(
        "UPDATE outbox SET status = 'pending', next_attempt_at = 0, owner_epoch = NULL, last_error = NULL WHERE status = 'running' AND replay_class = 'replay_safe' AND (owner_epoch IS NULL OR owner_epoch < ?)",
      ).run(this.runtimeEpoch).changes;
      // Prior-epoch `process_bound` running rows transition to `unknown` so external side effects are never blindly replayed
      const unknown = this.db.query(
        "UPDATE outbox SET status = 'unknown', last_error = 'Interrupted by daemon restart (outcome unknown)' WHERE status = 'running' AND replay_class != 'replay_safe' AND (owner_epoch IS NULL OR owner_epoch < ?)",
      ).run(this.runtimeEpoch).changes;
      return { requeued, unknown };
    })();

    return {
      recoveredSessions: stuckSessions.length,
      recoveredOutbox: outboxRecovery.requeued + outboxRecovery.unknown,
      requeuedOutbox: outboxRecovery.requeued,
      unknownOutbox: outboxRecovery.unknown,
    };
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
      if (this.journalMode === 'wal') {
        try {
          this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
        } catch {
          // Best-effort WAL truncate on close (concurrent readers or busy handles may prevent full truncate)
        }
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

  /**
   * Atomically enqueue a queued message (including optional attachments persisted in `queued_messages.attachments_json`)
   * in a single SQLite transaction.
   */
  enqueueQueuedMessage(
    item: QueuedMessageRecord,
    attachments?: readonly AttachmentRecord[] | undefined,
  ): EventEnvelope[] {
    if (this.closed) {
      throw new Error('EventSink is closed');
    }
    this.flushStreamingDeltas();
    const effectiveAttachments = attachments && attachments.length > 0
      ? [...attachments]
      : (item.attachments && item.attachments.length > 0 ? [...item.attachments] : undefined);
    const enrichedItem: QueuedMessageRecord = effectiveAttachments
      ? { ...item, attachments: effectiveAttachments }
      : item;
    return this.commitRaw(
      [{ event: { type: 'queue.enqueued', item: enrichedItem }, sessionId: item.sessionId }],
      [],
      undefined,
      effectiveAttachments
        ? () => {
            this.db.query('UPDATE queued_messages SET attachments_json = ? WHERE id = ? AND session_id = ?')
              .run(JSON.stringify(effectiveAttachments), item.id, item.sessionId);
          }
        : undefined,
    );
  }

  private commitRaw(
    entries: ReadonlyArray<{ readonly event: SessionEvent; readonly sessionId?: string | undefined }>,
    effects: ReadonlyArray<OutboxEffectInput>,
    onAfterTx?: () => void,
    inTxAfterProjections?: () => void,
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

      inTxAfterProjections?.();

      if (effects.length > 0) {
        const insertOutbox = this.db.query(
          'INSERT INTO outbox (event_seq, kind, payload_json, session_id, replay_class, status, attempts, next_attempt_at, max_attempts, created_at) VALUES (?, ?, ?, ?, ?, \'pending\', 0, 0, ?, ?)',
        );
        for (const eff of effects) {
          const maxAttempts = Math.max(1, Math.min(10, Math.floor(eff.maxAttempts ?? 3)));
          const effSessionId = eff.sessionId ?? inferOutboxSessionId(eff.payload);
          const replayClass: OutboxReplayClass = eff.replayClass ?? 'process_bound';
          insertOutbox.run(
            lastSeq,
            eff.kind,
            JSON.stringify(eff.payload),
            effSessionId ?? null,
            replayClass,
            maxAttempts,
            now,
          );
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

    // Deliver committed events in strict monotonic `seq` order even when a subscriber
    // synchronously triggers a nested `commit()` (e.g. `approval.requested` -> `fleet.upserted`).
    this.fanoutQueue.push(...committed);
    if (!this.fanningOut) {
      this.fanningOut = true;
      try {
        let head = 0;
        while (head < this.fanoutQueue.length) {
          const env = this.fanoutQueue[head]!;
          head += 1;
          for (const sub of [...this.subscribers]) {
            if (!this.subscribers.has(sub)) continue;
            try {
              sub(env);
            } catch {
              // isolate subscriber failure
            }
          }
        }
      } finally {
        this.fanoutQueue.length = 0;
        this.fanningOut = false;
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
        this.db.query(
          'DELETE FROM outbox WHERE session_id = ? OR INSTR(payload_json, ?) > 0',
        ).run(event.sessionId, `"sessionId":"${event.sessionId}"`);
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
        const q = event.item as QueuedMessageWithAttachments;
        // Event-sourced steer priority: inserting at position 0 shifts existing queued items atomically
        if (q.position === 0) {
          this.db.query('UPDATE queued_messages SET position = position + 1 WHERE session_id = ?').run(q.sessionId);
        }
        const attsJson = Array.isArray(q.attachments) && q.attachments.length > 0 ? JSON.stringify(q.attachments) : null;
        this.db.query(
          'INSERT OR REPLACE INTO queued_messages (id, session_id, content, attachments_json, position, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        ).run(q.id, q.sessionId, q.content, attsJson, q.position, q.createdAt);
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
        this.db.query('UPDATE sessions SET status = ?, active_turn_id = ?, updated_at = ? WHERE id = ? AND status != \'closed\'')
          .run('running', event.turnId, now, event.sessionId);
        this.db.query(`
          INSERT INTO messages (id, session_id, turn_id, role, content, driver_id, delivery_state, tools_json, created_at, updated_at)
          VALUES (?, ?, ?, 'assistant', '', ?, 'streaming', '[]', ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            session_id = excluded.session_id,
            turn_id = excluded.turn_id,
            role = excluded.role,
            content = excluded.content,
            driver_id = excluded.driver_id,
            delivery_state = excluded.delivery_state,
            tools_json = excluded.tools_json,
            updated_at = excluded.updated_at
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
        this.db.query('UPDATE sessions SET status = CASE WHEN status = \'closed\' THEN \'closed\' ELSE \'idle\' END, active_turn_id = NULL, updated_at = ? WHERE id = ? AND active_turn_id = ?')
          .run(now, event.sessionId, event.turnId);
        break;
      case 'turn.cancelled':
        this.db.query('UPDATE messages SET content = ?, delivery_state = \'cancelled\', updated_at = ? WHERE id = ?')
          .run(event.partialContent, now, event.assistantMessageId);
        this.db.query('UPDATE sessions SET status = CASE WHEN status = \'closed\' THEN \'closed\' ELSE \'idle\' END, active_turn_id = NULL, updated_at = ? WHERE id = ? AND active_turn_id = ?')
          .run(now, event.sessionId, event.turnId);
        break;
      case 'turn.failed':
        this.db.query(
          'UPDATE messages SET content = CASE WHEN content = \'\' THEN \'Error: \' || ? WHEN INSTR(content, ?) > 0 THEN content ELSE content || CHAR(10) || CHAR(10) || \'> **Error:** \' || ? END, delivery_state = \'failed\', updated_at = ? WHERE id = ?',
        ).run(event.error, event.error, event.error, now, event.assistantMessageId);
        this.db.query('UPDATE sessions SET status = CASE WHEN status = \'closed\' THEN \'closed\' ELSE \'idle\' END, active_turn_id = NULL, updated_at = ? WHERE id = ? AND active_turn_id = ?')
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
          this.db.query('UPDATE sessions SET status = \'waiting_approval\', updated_at = ? WHERE id = ? AND status != \'closed\'').run(now, a.sessionId);
        } else {
          const stillPending = this.db.query<{ cnt: number }, [string]>(
            "SELECT COUNT(*) AS cnt FROM approvals WHERE session_id = ? AND status = 'pending'",
          ).get(a.sessionId)?.cnt ?? 0;
          if (stillPending === 0) {
            this.db.query('UPDATE sessions SET status = CASE WHEN active_turn_id IS NOT NULL THEN \'running\' ELSE \'idle\' END, updated_at = ? WHERE id = ? AND status != \'closed\'')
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

  enqueueOutboxEffect(effect: OutboxEffectInput, eventSeq?: number): number {
    if (this.closed) {
      throw new Error('EventSink is closed');
    }
    const now = Date.now();
    const seq = eventSeq ?? this.getCurrentSeq();
    const maxAttempts = Math.max(1, Math.min(10, Math.floor(effect.maxAttempts ?? 3)));
    const sessionId = effect.sessionId ?? inferOutboxSessionId(effect.payload);
    const replayClass: OutboxReplayClass = effect.replayClass ?? 'process_bound';
    const res = this.db.query(
      'INSERT INTO outbox (event_seq, kind, payload_json, session_id, replay_class, status, attempts, next_attempt_at, max_attempts, created_at) VALUES (?, ?, ?, ?, ?, \'pending\', 0, 0, ?, ?)',
    ).run(seq, effect.kind, JSON.stringify(effect.payload), sessionId ?? null, replayClass, maxAttempts, now);
    return Number(res.lastInsertRowid);
  }

  claimPendingOutbox(
    limit = 16,
    now = Date.now(),
    options?: { readonly excludeKinds?: readonly string[] | undefined },
  ): OutboxRow[] {
    if (this.closed) return [];
    const excludeKinds = options?.excludeKinds?.filter((k) => k.length > 0) ?? [];
    return this.db.transaction(() => {
      type RawOutboxDbRow = {
        id: number;
        event_seq: number;
        kind: string;
        payload_json: string;
        session_id: string | null;
        replay_class: string | null;
        owner_epoch: number | null;
        attempts: number;
        max_attempts: number;
        next_attempt_at: number;
        last_error: string | null;
      };
      let rows: RawOutboxDbRow[];
      if (excludeKinds.length === 0) {
        rows = this.db.query<RawOutboxDbRow, [number, number]>(
          'SELECT id, event_seq, kind, payload_json, session_id, replay_class, owner_epoch, attempts, max_attempts, next_attempt_at, last_error FROM outbox WHERE status = \'pending\' AND next_attempt_at <= ? ORDER BY id ASC LIMIT ?',
        ).all(now, limit);
      } else {
        const placeholders = excludeKinds.map(() => '?').join(', ');
        rows = this.db.query<RawOutboxDbRow, (number | string)[]>(
          `SELECT id, event_seq, kind, payload_json, session_id, replay_class, owner_epoch, attempts, max_attempts, next_attempt_at, last_error FROM outbox WHERE status = 'pending' AND next_attempt_at <= ? AND kind NOT IN (${placeholders}) ORDER BY id ASC LIMIT ?`,
        ).all(now, ...excludeKinds, limit);
      }
      const mark = this.db.query('UPDATE outbox SET status = \'running\', attempts = attempts + 1, owner_epoch = ? WHERE id = ?');
      for (const r of rows) mark.run(this.runtimeEpoch, r.id);
      return rows.map((r) => ({
        id: r.id,
        eventSeq: r.event_seq,
        kind: r.kind,
        payload: JSON.parse(r.payload_json) as Record<string, unknown>,
        ...(r.session_id ? { sessionId: r.session_id } : {}),
        replayClass: normalizeReplayClass(r.replay_class),
        ownerEpoch: this.runtimeEpoch,
        attempts: r.attempts + 1,
        maxAttempts: r.max_attempts,
        nextAttemptAt: r.next_attempt_at,
        ...(r.last_error ? { lastError: r.last_error } : {}),
      }));
    })();
  }

  markOutboxDone(id: number): void {
    if (this.closed) return;
    this.db.query('DELETE FROM outbox WHERE id = ?').run(id);
  }

  markOutboxFailed(id: number, error?: string, secretValues?: readonly string[]): void {
    if (this.closed) return;
    const safeError = error !== undefined ? redactLocalText(error, secretValues) : null;
    this.db.query('UPDATE outbox SET status = \'failed\', last_error = ? WHERE id = ?').run(safeError, id);
  }

  deadLetterOutbox(id: number, error: string, now = Date.now(), secretValues?: readonly string[]): void {
    if (this.closed) return;
    const safeError = redactLocalText(error, secretValues);
    this.db.query(
      'UPDATE outbox SET status = \'dead_letter\', last_error = ?, dead_lettered_at = ? WHERE id = ?',
    ).run(safeError, now, id);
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
    secretValues?: readonly string[],
  ): { readonly status: 'pending' | 'dead_letter'; readonly nextAttemptAt?: number | undefined } {
    if (this.closed) return { status: 'dead_letter' as const };
    const safeError = redactLocalText(error, secretValues);
    return this.db.transaction(() => {
      const row = this.db.query<{ attempts: number; max_attempts: number }, [number]>(
        'SELECT attempts, max_attempts FROM outbox WHERE id = ?',
      ).get(id);
      if (!row) return { status: 'dead_letter' as const };
      if (row.attempts >= row.max_attempts) {
        this.db.query(
          'UPDATE outbox SET status = \'dead_letter\', last_error = ?, dead_lettered_at = ? WHERE id = ?',
        ).run(safeError, now, id);
        return { status: 'dead_letter' as const };
      }
      const nextAttemptAt = now + Math.max(0, Math.floor(backoffMs));
      this.db.query(
        'UPDATE outbox SET status = \'pending\', next_attempt_at = ?, last_error = ? WHERE id = ?',
      ).run(nextAttemptAt, safeError, id);
      return { status: 'pending' as const, nextAttemptAt };
    })();
  }

  getNextOutboxDelayMs(
    now = Date.now(),
    options?: { readonly excludeKinds?: readonly string[] | undefined },
  ): number | null {
    if (this.closed) return null;
    const excludeKinds = options?.excludeKinds?.filter((k) => k.length > 0) ?? [];
    const row = excludeKinds.length === 0
      ? this.db.query<{ next_at: number | null }, []>(
          'SELECT MIN(next_attempt_at) AS next_at FROM outbox WHERE status = \'pending\'',
        ).get()
      : this.db.query<{ next_at: number | null }, string[]>(
          `SELECT MIN(next_attempt_at) AS next_at FROM outbox WHERE status = 'pending' AND kind NOT IN (${excludeKinds.map(() => '?').join(', ')})`,
        ).get(...excludeKinds);
    if (!row || row.next_at === null) return null;
    return Math.max(0, row.next_at - now);
  }

  listDeadLetterOutbox(limit = 50, secretValues?: readonly string[]): OutboxRow[] {
    const clamped = Math.max(1, Math.min(200, Math.floor(limit)));
    const redactionCtx = secretValues && secretValues.length > 0 ? { secretValues } : {};
    return this.db.query<
      {
        id: number;
        event_seq: number;
        kind: string;
        payload_json: string;
        session_id: string | null;
        replay_class: string | null;
        owner_epoch: number | null;
        attempts: number;
        max_attempts: number;
        next_attempt_at: number;
        last_error: string | null;
        dead_lettered_at: number | null;
      },
      [number]
    >('SELECT id, event_seq, kind, payload_json, session_id, replay_class, owner_epoch, attempts, max_attempts, next_attempt_at, last_error, dead_lettered_at FROM outbox WHERE status = \'dead_letter\' ORDER BY dead_lettered_at DESC, id DESC LIMIT ?')
      .all(clamped)
      .map((r) => ({
        id: r.id,
        eventSeq: r.event_seq,
        kind: r.kind,
        payload: redactValue(JSON.parse(r.payload_json), 'local', redactionCtx) as Record<string, unknown>,
        ...(r.session_id ? { sessionId: r.session_id } : {}),
        replayClass: normalizeReplayClass(r.replay_class),
        ...(r.owner_epoch !== null ? { ownerEpoch: r.owner_epoch } : {}),
        attempts: r.attempts,
        maxAttempts: r.max_attempts,
        nextAttemptAt: r.next_attempt_at,
        ...(r.last_error ? { lastError: redactLocalText(r.last_error, secretValues) } : {}),
        ...(r.dead_lettered_at !== null ? { deadLetteredAt: r.dead_lettered_at } : {}),
      }));
  }

  /** List `process_bound` outbox rows whose prior-epoch execution outcome is unknown after an unclean restart. */
  listUnknownOutboxRows(limit = 50, secretValues?: readonly string[]): OutboxRow[] {
    const clamped = Math.max(1, Math.min(200, Math.floor(limit)));
    const redactionCtx = secretValues && secretValues.length > 0 ? { secretValues } : {};
    return this.db.query<
      {
        id: number;
        event_seq: number;
        kind: string;
        payload_json: string;
        session_id: string | null;
        replay_class: string | null;
        owner_epoch: number | null;
        attempts: number;
        max_attempts: number;
        next_attempt_at: number;
        last_error: string | null;
        dead_lettered_at: number | null;
      },
      [number]
    >('SELECT id, event_seq, kind, payload_json, session_id, replay_class, owner_epoch, attempts, max_attempts, next_attempt_at, last_error, dead_lettered_at FROM outbox WHERE status = \'unknown\' ORDER BY id ASC LIMIT ?')
      .all(clamped)
      .map((r) => ({
        id: r.id,
        eventSeq: r.event_seq,
        kind: r.kind,
        payload: redactValue(JSON.parse(r.payload_json), 'local', redactionCtx) as Record<string, unknown>,
        ...(r.session_id ? { sessionId: r.session_id } : {}),
        replayClass: normalizeReplayClass(r.replay_class),
        ...(r.owner_epoch !== null ? { ownerEpoch: r.owner_epoch } : {}),
        attempts: r.attempts,
        maxAttempts: r.max_attempts,
        nextAttemptAt: r.next_attempt_at,
        ...(r.last_error ? { lastError: redactLocalText(r.last_error, secretValues) } : {}),
        ...(r.dead_lettered_at !== null ? { deadLetteredAt: r.dead_lettered_at } : {}),
      }));
  }

  /** Explicitly resolve an `'unknown'` outbox row by either re-queuing it or abandoning it permanently. */
  resolveUnknownOutboxRow(id: number, resolution: 'requeue' | 'abandon'): boolean {
    if (this.closed) return false;
    if (resolution === 'abandon') {
      const res = this.db.query(
        "UPDATE outbox SET status = 'abandoned', owner_epoch = NULL, payload_json = '{}', last_error = 'Abandoned after unknown daemon restart outcome' WHERE id = ? AND status = 'unknown'",
      ).run(id);
      if (res.changes > 0) {
        this.db.query(
          "DELETE FROM outbox WHERE status = 'abandoned' AND id NOT IN (SELECT id FROM outbox WHERE status = 'abandoned' ORDER BY id DESC LIMIT 200)",
        ).run();
      }
      return res.changes > 0;
    }
    return this.requeueOutboxRowFromStatus(id, 'unknown');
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
    return this.requeueOutboxRowFromStatus(id, 'dead_letter');
  }

  private requeueOutboxRowFromStatus(id: number, expectedStatus: 'dead_letter' | 'unknown'): boolean {
    if (this.closed) return false;
    let turnRestartInfo: { sessionId: string; turnId: string; userMessageId: string; assistantMessageId: string; driverId: SessionRecord['driverId'] } | null = null;
    const ok = this.db.transaction(() => {
      const row = this.db.query<{ kind: string; payload_json: string }, [number, string]>(
        'SELECT kind, payload_json FROM outbox WHERE id = ? AND status = ?',
      ).get(id, expectedStatus);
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
        // Refuse requeue if session was deleted, closed, or is busy running a different turn
        if (!sess || sess.status === 'closed' || (sess.active_turn_id !== null && sess.active_turn_id !== turnId)) {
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
        'UPDATE outbox SET status = \'pending\', attempts = 0, next_attempt_at = 0, owner_epoch = NULL, last_error = NULL, dead_lettered_at = NULL WHERE id = ? AND status = ?',
      ).run(id, expectedStatus);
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
    const serialized = JSON.stringify(response ?? null);
    // Bound entry size (64 KB) and total rows (512) so idempotency never causes unbounded SQLite growth,
    // and refuse persisting responses containing unredacted secrets or GoodVibes bearer tokens.
    if (Buffer.byteLength(serialized, 'utf8') > 64 * 1024) return;
    if (
      /\bgv(?:dev|cont|pair|tok|sess)?_[A-Za-z0-9_-]{8,}/.test(serialized)
      || redactLocalText(serialized) !== serialized
    ) {
      return;
    }
    const now = Date.now();
    this.db.transaction(() => {
      this.db.query('INSERT OR REPLACE INTO idempotency (key, method, response_json, created_at) VALUES (?, ?, ?, ?)')
        .run(key, method, serialized, now);
      this.db.query('DELETE FROM idempotency WHERE created_at < ?').run(now - 24 * 60 * 60 * 1000);
      this.db.query(
        'DELETE FROM idempotency WHERE rowid IN (SELECT rowid FROM idempotency ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET 512)',
      ).run();
    })();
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

  /** Cross-session search over session titles and FTS5-indexed message content (with fail-open substring fallback). */
  searchSessionsAndMessages(query: string, limit = 50): {
    readonly sessions: SessionRecord[];
    readonly messages: Array<{ readonly sessionId: string; readonly sessionTitle: string; readonly message: MessageRecord }>;
  } {
    this.flushStreamingDeltas();
    const clamped = Math.max(1, Math.min(200, Math.floor(Number.isFinite(limit) ? limit : 50)));
    const trimmed = query.trim();
    const needle = trimmed.toLowerCase();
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

    type SearchMsgRow = {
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
    };

    const runFallbackScan = (): SearchMsgRow[] => this.db.query<SearchMsgRow, [string, number]>(`
      SELECT m.*, s.title AS session_title
      FROM messages m
      JOIN sessions s ON s.id = m.session_id
      WHERE INSTR(LOWER(m.content), ?) > 0
      ORDER BY m.created_at DESC
      LIMIT ?
    `).all(needle, clamped);

    let msgRows: SearchMsgRow[] = [];
    const ftsQuery = buildFts5MatchQuery(trimmed);
    if (this.fts5Enabled && ftsQuery !== null) {
      try {
        msgRows = this.db.query<SearchMsgRow, [string, number]>(`
          SELECT m.*, s.title AS session_title
          FROM messages_fts
          JOIN messages m ON m.rowid = messages_fts.rowid AND m.id = messages_fts.message_id
          JOIN sessions s ON s.id = m.session_id
          WHERE messages_fts MATCH ?
          ORDER BY bm25(messages_fts) ASC, m.created_at DESC
          LIMIT ?
        `).all(ftsQuery, clamped);
        // Active in-flight streaming rows are intentionally excluded from messages_fts to avoid
        // per-delta FTS5 write amplification; inspect the tiny partial-indexed streaming set directly.
        if (msgRows.length < clamped) {
          const streamingRows = this.db.query<SearchMsgRow, []>(`
            SELECT m.*, s.title AS session_title
            FROM messages m
            JOIN sessions s ON s.id = m.session_id
            WHERE m.delivery_state = 'streaming'
            ORDER BY m.created_at DESC
          `).all();
          if (streamingRows.length > 0) {
            const tokens = needle.split(/\s+/).filter((tok) => /[\p{L}\p{N}]/u.test(tok));
            const seenIds = new Set(msgRows.map((r) => r.id));
            for (const row of streamingRows) {
              if (msgRows.length >= clamped) break;
              if (seenIds.has(row.id)) continue;
              const lower = row.content.toLowerCase();
              if (tokens.every((tok) => lower.includes(tok))) {
                msgRows.push(row);
                seenIds.add(row.id);
              }
            }
          }
        }
      } catch (err) {
        // Only permanently disable FTS5 and drop sync triggers on actual virtual-table
        // absence or structural corruption; query/syntax errors fall back for this single
        // query without mutating daemon or DB FTS5 state.
        if (isFts5StructuralCorruptionError(err)) {
          this.fts5Enabled = false;
          this.disableBrokenFts5Triggers();
        }
        msgRows = runFallbackScan();
      }
    } else {
      msgRows = runFallbackScan();
    }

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

  getQueuedAttachments(itemId: string): AttachmentRecord[] | undefined {
    const row = this.db.query<{ attachments_json: string | null }, [string]>(
      'SELECT attachments_json FROM queued_messages WHERE id = ?',
    ).get(itemId);
    if (!row?.attachments_json) return undefined;
    try {
      const parsed = JSON.parse(row.attachments_json) as unknown;
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed as AttachmentRecord[];
      }
    } catch {
      // ignore malformed attachments JSON
    }
    return undefined;
  }

  listQueued(sessionId: string): QueuedMessageWithAttachments[] {
    return this.db.query<
      { id: string; session_id: string; content: string; attachments_json: string | null; position: number; created_at: number },
      [string]
    >('SELECT id, session_id, content, attachments_json, position, created_at FROM queued_messages WHERE session_id = ? ORDER BY position ASC, created_at ASC')
      .all(sessionId)
      .map((r) => {
        let attachments: AttachmentRecord[] | undefined;
        if (r.attachments_json) {
          try {
            const parsed = JSON.parse(r.attachments_json) as unknown;
            if (Array.isArray(parsed) && parsed.length > 0) {
              attachments = parsed as AttachmentRecord[];
            }
          } catch {
            // ignore malformed JSON
          }
        }
        return {
          id: r.id,
          sessionId: r.session_id,
          content: r.content,
          ...(attachments ? { attachments } : {}),
          position: r.position,
          createdAt: r.created_at,
        };
      });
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

function inferOutboxSessionId(payload: Record<string, unknown>): string | undefined {
  const raw = payload['sessionId'];
  return typeof raw === 'string' && raw.length > 0 ? raw : undefined;
}

function normalizeReplayClass(raw: string | null | undefined): OutboxReplayClass {
  return raw === 'replay_safe' ? 'replay_safe' : 'process_bound';
}

const MAX_FTS5_QUERY_CHARS = 2048;
const MAX_FTS5_QUERY_TOKENS = 32;
const MAX_FTS5_TOKEN_CHARS = 128;

function stripLoneSurrogatesAndNul(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code === 0) continue;
    if (code >= 0xD800 && code <= 0xDBFF) {
      if (i + 1 < input.length) {
        const next = input.charCodeAt(i + 1);
        if (next >= 0xDC00 && next <= 0xDFFF) {
          out += input[i]! + input[i + 1]!;
          i += 1;
          continue;
        }
      }
      // Drop unpaired high surrogate so UTF-16 -> UTF-8 SQLite FTS5 binding never fails.
      continue;
    }
    if (code >= 0xDC00 && code <= 0xDFFF) {
      // Drop unpaired low surrogate.
      continue;
    }
    out += input[i]!;
  }
  return out;
}

function isFts5StructuralCorruptionError(err: unknown): boolean {
  const code = err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string'
    ? (err as { code: string }).code
    : '';
  const msg = err instanceof Error ? err.message : String(err);
  return (
    code === 'SQLITE_CORRUPT'
    || code === 'SQLITE_CORRUPT_VTAB'
    || code === 'SQLITE_NOTADB'
    || /no such table\s*:\s*messages_fts/i.test(msg)
    || /no such module\s*:\s*fts5/i.test(msg)
    || /vtable constructor failed/i.test(msg)
    || /database disk image is malformed/i.test(msg)
    || /malformed inverted index|corrupt/i.test(msg)
  );
}

/**
 * Safely split arbitrary user input into bounded token-based FTS5 prefix `MATCH` terms
 * (`"foo"* AND "bar"*`), neutralizing FTS5 operators (`AND`, `OR`, `NOT`, `NEAR`, `:`, `^`, `*`, `(`, `)`, `-`, `+`),
 * stripping NUL bytes and unpaired UTF-16 surrogates, enforcing bounded query/token limits to prevent
 * synchronous event-loop DoS, and returning `null` when the input contains no indexable unicode61
 * letter/number tokens or exceeds safe FTS5 bounds (allowing callers to fall back safely).
 */
export function buildFts5MatchQuery(rawQuery: string): string | null {
  const cleaned = stripLoneSurrogatesAndNul(rawQuery).trim();
  if (!cleaned || cleaned.length > MAX_FTS5_QUERY_CHARS) {
    return null;
  }
  const tokens = cleaned.split(/\s+/).filter((tok) => /[\p{L}\p{N}]/u.test(tok));
  if (tokens.length === 0 || tokens.length > MAX_FTS5_QUERY_TOKENS) {
    return null;
  }
  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const tok of tokens) {
    if (tok.length > MAX_FTS5_TOKEN_CHARS) {
      return null;
    }
    const key = tok.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(tok);
  }
  return deduped.map((tok) => `"${tok.replaceAll('"', '""')}"*`).join(' AND ');
}
