import { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type {
  ApprovalRecord,
  CheckpointRecord,
  DriverId,
  DriverStatusRecord,
  EventEnvelope,
  FleetNodeRecord,
  MessageRecord,
  PermissionMode,
  PreviewTargetRecord,
  ProjectRecord,
  QueuedMessageRecord,
  SessionDetailSnapshot,
  SessionEvent,
  SessionRecord,
  ShellSnapshot,
  ToolActivitySummary,
} from '@goodvibes/contracts';

export interface OutboxEffectInput {
  readonly kind: string;
  readonly payload: Record<string, unknown>;
}

export interface OutboxRow {
  readonly id: number;
  readonly eventSeq: number;
  readonly kind: string;
  readonly payload: Record<string, unknown>;
  readonly attempts: number;
}

export type EventSubscriber = (envelope: EventEnvelope) => void;

const MAX_RETAINED_EVENTS = 25_000;

export class EventSink {
  readonly db: Database;
  private readonly subscribers = new Set<EventSubscriber>();
  private previewTargets: PreviewTargetRecord[] = [];
  private driverStatuses: DriverStatusRecord[] = [];

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new Database(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.initSchema();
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
        key TEXT PRIMARY KEY,
        method TEXT NOT NULL,
        response_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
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
        title TEXT NOT NULL,
        driver_id TEXT NOT NULL,
        model TEXT,
        worktree_path TEXT,
        branch_name TEXT,
        status TEXT NOT NULL,
        active_turn_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        turn_id TEXT,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        driver_id TEXT,
        delivery_state TEXT NOT NULL,
        tools_json TEXT,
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
    `);
  }

  close(): void {
    this.db.close();
  }

  subscribe(fn: EventSubscriber): () => void {
    this.subscribers.add(fn);
    return () => {
      this.subscribers.delete(fn);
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
   * Atomically commit a batch of domain events, apply their materialized projections,
   * and enqueue outbox side effects in a single SQLite transaction.
   */
  commit(
    entries: ReadonlyArray<{ readonly event: SessionEvent; readonly sessionId?: string | undefined }>,
    effects: ReadonlyArray<OutboxEffectInput> = [],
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
          'INSERT INTO outbox (event_seq, kind, payload_json, status, attempts, created_at) VALUES (?, ?, ?, \'pending\', 0, ?)',
        );
        for (const eff of effects) {
          insertOutbox.run(lastSeq, eff.kind, JSON.stringify(eff.payload), now);
        }
      }

      // Bounded replay window retention
      if (lastSeq > MAX_RETAINED_EVENTS && lastSeq % 500 === 0) {
        this.db.query('DELETE FROM events WHERE seq <= ?').run(lastSeq - MAX_RETAINED_EVENTS);
      }
    });

    tx();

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
          INSERT INTO sessions (id, project_id, title, driver_id, model, worktree_path, branch_name, status, active_turn_id, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            title = excluded.title,
            driver_id = excluded.driver_id,
            model = excluded.model,
            worktree_path = excluded.worktree_path,
            branch_name = excluded.branch_name,
            status = excluded.status,
            active_turn_id = excluded.active_turn_id,
            updated_at = excluded.updated_at
        `).run(
          s.id, s.projectId, s.title, s.driverId, s.model ?? null, s.worktreePath ?? null,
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
        break;
      case 'message.upserted': {
        const m = event.message;
        this.db.query(`
          INSERT INTO messages (id, session_id, turn_id, role, content, driver_id, delivery_state, tools_json, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            content = excluded.content,
            delivery_state = excluded.delivery_state,
            tools_json = excluded.tools_json,
            updated_at = excluded.updated_at
        `).run(
          m.id, m.sessionId, m.turnId ?? null, m.role, m.content, m.driverId ?? null,
          m.deliveryState, m.tools ? JSON.stringify(m.tools) : null, m.createdAt, m.updatedAt,
        );
        break;
      }
      case 'queue.enqueued': {
        const q = event.item;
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
        this.db.query('UPDATE messages SET content = content || ?, updated_at = ? WHERE id = ?')
          .run(event.delta, now, event.assistantMessageId);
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
        this.db.query('UPDATE messages SET content = CASE WHEN content = \'\' THEN ? ELSE content END, delivery_state = \'failed\', updated_at = ? WHERE id = ?')
          .run(event.error, now, event.assistantMessageId);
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
          this.db.query('UPDATE sessions SET status = CASE WHEN active_turn_id IS NOT NULL THEN \'running\' ELSE \'idle\' END, updated_at = ? WHERE id = ?')
            .run(now, a.sessionId);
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

  claimPendingOutbox(limit = 16): OutboxRow[] {
    const rows = this.db.query<
      { id: number; event_seq: number; kind: string; payload_json: string; attempts: number },
      [number]
    >('SELECT id, event_seq, kind, payload_json, attempts FROM outbox WHERE status = \'pending\' ORDER BY id ASC LIMIT ?')
      .all(limit);
    const mark = this.db.query('UPDATE outbox SET status = \'running\', attempts = attempts + 1 WHERE id = ?');
    for (const r of rows) mark.run(r.id);
    return rows.map((r) => ({
      id: r.id,
      eventSeq: r.event_seq,
      kind: r.kind,
      payload: JSON.parse(r.payload_json) as Record<string, unknown>,
      attempts: r.attempts + 1,
    }));
  }

  markOutboxDone(id: number): void {
    this.db.query('UPDATE outbox SET status = \'done\' WHERE id = ?').run(id);
  }

  markOutboxFailed(id: number): void {
    this.db.query('UPDATE outbox SET status = \'failed\' WHERE id = ?').run(id);
  }

  getIdempotentResponse(key: string): unknown | undefined {
    const row = this.db.query<{ response_json: string }, [string]>(
      'SELECT response_json FROM idempotency WHERE key = ?',
    ).get(key);
    return row ? (JSON.parse(row.response_json) as unknown) : undefined;
  }

  saveIdempotentResponse(key: string, method: string, response: unknown): void {
    this.db.query('INSERT OR REPLACE INTO idempotency (key, method, response_json, created_at) VALUES (?, ?, ?, ?)')
      .run(key, method, JSON.stringify(response), Date.now());
  }

  // -------------------------------------------------------------------------
  // Settings
  // -------------------------------------------------------------------------

  getSetting<T>(key: string, fallback: T): T {
    const row = this.db.query<{ value_json: string }, [string]>('SELECT value_json FROM settings WHERE key = ?').get(key);
    return row ? (JSON.parse(row.value_json) as T) : fallback;
  }

  setSetting(key: string, value: unknown): void {
    this.db.query('INSERT OR REPLACE INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)')
      .run(key, JSON.stringify(value), Date.now());
  }

  // -------------------------------------------------------------------------
  // Queries & Snapshots
  // -------------------------------------------------------------------------

  readEventsSince(sinceSeq: number, sessionId?: string): { readonly gap: boolean; readonly events: EventEnvelope[] } {
    const current = this.getCurrentSeq();
    if (sinceSeq > current) {
      return { gap: true, events: [] };
    }
    const oldest = this.getOldestRetainedSeq();
    if (oldest > 1 && sinceSeq > 0 && sinceSeq < oldest - 1) {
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
        id: string; project_id: string; title: string; driver_id: string; model: string | null;
        worktree_path: string | null; branch_name: string | null; status: string;
        active_turn_id: string | null; created_at: number; updated_at: number;
      },
      []
    >('SELECT * FROM sessions ORDER BY updated_at DESC').all().map(rowToSession);
  }

  getSession(id: string): SessionRecord | undefined {
    const row = this.db.query<
      {
        id: string; project_id: string; title: string; driver_id: string; model: string | null;
        worktree_path: string | null; branch_name: string | null; status: string;
        active_turn_id: string | null; created_at: number; updated_at: number;
      },
      [string]
    >('SELECT * FROM sessions WHERE id = ?').get(id);
    return row ? rowToSession(row) : undefined;
  }

  listMessages(sessionId: string): MessageRecord[] {
    return this.db.query<
      {
        id: string; session_id: string; turn_id: string | null; role: string; content: string;
        driver_id: string | null; delivery_state: string; tools_json: string | null;
        created_at: number; updated_at: number;
      },
      [string]
    >('SELECT * FROM messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC').all(sessionId).map((r) => ({
      id: r.id,
      sessionId: r.session_id,
      ...(r.turn_id ? { turnId: r.turn_id } : {}),
      role: r.role as MessageRecord['role'],
      content: r.content,
      ...(r.driver_id ? { driverId: r.driver_id as DriverId } : {}),
      deliveryState: r.delivery_state as MessageRecord['deliveryState'],
      ...(r.tools_json ? { tools: JSON.parse(r.tools_json) as ToolActivitySummary[] } : {}),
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

  getShellSnapshot(): ShellSnapshot {
    return {
      cursor: this.getCurrentSeq(),
      permissionMode: this.getSetting<PermissionMode>('permissions.mode', 'jev-decides'),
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
  id: string; project_id: string; title: string; driver_id: string; model: string | null;
  worktree_path: string | null; branch_name: string | null; status: string;
  active_turn_id: string | null; created_at: number; updated_at: number;
}): SessionRecord {
  return {
    id: r.id,
    projectId: r.project_id,
    title: r.title,
    driverId: r.driver_id as DriverId,
    ...(r.model ? { model: r.model } : {}),
    ...(r.worktree_path ? { worktreePath: r.worktree_path } : {}),
    ...(r.branch_name ? { branchName: r.branch_name } : {}),
    status: r.status as SessionRecord['status'],
    activeTurnId: r.active_turn_id,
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
