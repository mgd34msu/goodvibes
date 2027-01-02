import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageRecordSchema } from '@goodvibes/contracts';
import { EventSink } from './event-sink.ts';
import { HomeLockBusyError } from './home-lock.ts';
import { salvageGoodVibesHomeDatabase } from './salvage.ts';

const tempDirs: string[] = [];

function makePrivateTempDir(prefix = 'gv-salvage-test-'): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  chmodSync(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('salvageGoodVibesHomeDatabase', () => {
  test('fails closed with HomeLockBusyError when a live writer holds owner.writer.sqlite', async () => {
    const dir = makePrivateTempDir();
    const sink = new EventSink(join(dir, 'goodvibes.db'));
    sink.close();

    // Simulate a live daemon holding the kernel single-writer SQLite lock
    const lockDb = new Database(join(dir, 'owner.writer.sqlite'));
    lockDb.exec('PRAGMA journal_mode = MEMORY;');
    lockDb.exec('BEGIN IMMEDIATE;');
    writeFileSync(
      join(dir, 'owner.json'),
      JSON.stringify({ pid: 999_999, claimedAt: 1_700_000_000_000 }),
      { mode: 0o600 },
    );

    try {
      let caught: unknown;
      try {
        await salvageGoodVibesHomeDatabase(dir);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(HomeLockBusyError);
      if (caught instanceof HomeLockBusyError) {
        expect(caught.holderPid).toBe(999_999);
      }
    } finally {
      try { lockDb.exec('ROLLBACK;'); } catch { /* ignore */ }
      lockDb.close();
    }
  });

  test('fails closed when goodvibes.db or a WAL sidecar is a symlink', async () => {
    const dir = makePrivateTempDir();
    const outsideDir = makePrivateTempDir('gv-salvage-outside-');
    const outsideDb = join(outsideDir, 'real.db');
    const sink = new EventSink(outsideDb);
    sink.close();

    symlinkSync(outsideDb, join(dir, 'goodvibes.db'));
    await expect(salvageGoodVibesHomeDatabase(dir)).rejects.toThrow(/symlink/i);

    // Also reject symlinked -wal sidecar
    const dir2 = makePrivateTempDir();
    const sink2 = new EventSink(join(dir2, 'goodvibes.db'));
    sink2.close();
    const fakeWal = join(outsideDir, 'fake-wal');
    writeFileSync(fakeWal, 'wal-bytes');
    rmSync(join(dir2, 'goodvibes.db-wal'), { force: true });
    symlinkSync(fakeWal, join(dir2, 'goodvibes.db-wal'));
    await expect(salvageGoodVibesHomeDatabase(dir2)).rejects.toThrow(/symlink/i);
  });

  test('non-destructively salvages core + daemon_* + mcp_servers + mod_* tables, enforces all durability invariants, and rebuilds FTS5', async () => {
    const dir = makePrivateTempDir();
    const dbPath = join(dir, 'goodvibes.db');
    const sink = new EventSink(dbPath);
    const db = sink.db;

    // Seed core tables
    const now = 1_750_000_000_000;
    db.query(
      'INSERT INTO projects (id, name, path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run('proj_1', 'Demo Project', '/tmp/demo', now, now);

    db.query(`
      INSERT INTO sessions (id, project_id, title, driver_id, status, active_turn_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run('sess_run', 'proj_1', 'Active Session', 'native', 'running', 'turn_live_1', now, now);
    db.query(`
      INSERT INTO sessions (id, project_id, title, driver_id, status, active_turn_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run('sess_wait', 'proj_1', 'Waiting Session', 'native', 'waiting_approval', 'turn_wait_2', now, now);
    db.query(`
      INSERT INTO sessions (id, project_id, title, driver_id, status, active_turn_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run('sess_idle', 'proj_1', 'Idle Session', 'native', 'idle', null, now, now);

    // Messages: one settled, one stuck streaming
    db.query(`
      INSERT INTO messages (id, session_id, turn_id, role, content, delivery_state, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run('msg_1', 'sess_idle', 't1', 'assistant', 'Quantum telemetry calibration complete', 'settled', now, now);
    db.query(`
      INSERT INTO messages (id, session_id, turn_id, role, content, delivery_state, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run('msg_2', 'sess_run', 'turn_live_1', 'assistant', 'Partial streaming orbital guidance', 'streaming', now, now);

    // Approvals: one pending, one already approved
    db.query(`
      INSERT INTO approvals (id, session_id, turn_id, call_id, tool_name, risk_class, summary, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('app_pending', 'sess_wait', 'turn_wait_2', 'call_1', 'bash', 'exec', 'Run deploy', 'pending', now);
    db.query(`
      INSERT INTO approvals (id, session_id, turn_id, call_id, tool_name, risk_class, summary, status, created_at, resolved_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run('app_done', 'sess_idle', 't1', 'call_2', 'read_file', 'read', 'Read README', 'approved', now, now);

    // Events with high sequence + pruning to verify sqlite_sequence never regresses
    db.query(
      'INSERT INTO events (seq, event_id, ts, session_id, type, payload_json) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(120, 'evt_120', now, 'sess_idle', 'session.updated', '{}');
    db.query('UPDATE sqlite_sequence SET seq = 250 WHERE name = ?').run('events');

    // Outbox covering every status & replay_class; owner_epoch 42 > prior runtime_epoch (1)
    db.query(
      "INSERT OR REPLACE INTO runtime_meta (key, value_int, updated_at) VALUES ('runtime_epoch', 5, ?)",
    ).run(now);
    db.query(
      "INSERT OR REPLACE INTO runtime_meta (key, value_int, updated_at) VALUES ('messages_fts_backfilled', 1, ?)",
    ).run(now);

    const insertOutbox = db.query(`
      INSERT INTO outbox (id, event_seq, kind, payload_json, session_id, replay_class, owner_epoch, status, attempts, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insertOutbox.run(10, 120, 'send_email', '{"to":"a@b"}', 'sess_run', 'process_bound', 42, 'running', 1, now);
    insertOutbox.run(11, 120, 'charge_card', '{"amt":5}', 'sess_run', 'process_bound', null, 'pending', 0, now);
    insertOutbox.run(12, 120, 'webhook', '{}', 'sess_run', 'process_bound', 12, 'unknown', 1, now);
    insertOutbox.run(13, 120, 'reindex', '{}', 'sess_idle', 'replay_safe', 18, 'running', 1, now);
    insertOutbox.run(14, 120, 'notify_ui', '{}', 'sess_idle', 'replay_safe', null, 'pending', 0, now);
    insertOutbox.run(15, 120, 'finished_job', '{}', 'sess_idle', 'process_bound', 3, 'done', 1, now);
    insertOutbox.run(16, 120, 'abandoned_job', '{}', 'sess_idle', 'replay_safe', 3, 'abandoned', 3, now);

    // Non-core tables: daemon_*, mcp_servers, schema_migrations, mod_memories + FTS, mod_knowledge_nodes + FTS, fake vec0 shadow tables
    db.exec(`
      CREATE TABLE daemon_principals (id TEXT PRIMARY KEY, name TEXT NOT NULL);
      INSERT INTO daemon_principals (id, name) VALUES ('p1', 'Owner');

      CREATE TABLE mcp_servers (id TEXT PRIMARY KEY, name TEXT NOT NULL);
      INSERT INTO mcp_servers (id, name) VALUES ('mcp1', 'LocalDocs');

      INSERT OR IGNORE INTO schema_migrations (namespace, version, name, checksum, applied_at)
      VALUES ('mod_demo', 7, 'demo_init', 'abc123', ${now});

      CREATE TABLE mod_memories (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        tags_json TEXT NOT NULL
      );
      INSERT INTO mod_memories (id, title, content, tags_json)
      VALUES ('mem_1', 'Nebula Protocol', 'Always verify cryptographic checksums before promotion', '["security"]');

      CREATE TABLE mod_knowledge_nodes (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        slug TEXT NOT NULL
      );
      INSERT INTO mod_knowledge_nodes (id, title, body, slug)
      VALUES ('kn_1', 'Helios Architecture', 'Single writer WAL spine with deterministic recovery', 'helios-arch');

      -- Simulate vec0 shadow tables that must NOT be copied into the salvaged DB
      CREATE TABLE mod_memory_vec0_chunks (chunk_id INTEGER PRIMARY KEY, data BLOB);
      INSERT INTO mod_memory_vec0_chunks (chunk_id, data) VALUES (1, X'deadbeef');
      CREATE TABLE mod_knowledge_vec0_rowids (rowid_id INTEGER PRIMARY KEY);
      INSERT INTO mod_knowledge_vec0_rowids (rowid_id) VALUES (1);
    `);

    // Deliberately drop messages_fts before closing to simulate FTS loss/corruption
    db.exec('DROP TABLE messages_fts;');
    sink.close();

    const originalBytes = readFileSync(dbPath);
    const salvageTs = 1_760_000_000_123;
    const report = await salvageGoodVibesHomeDatabase(dir, { now: salvageTs });

    expect(report.integrityCheck).toBe('ok');
    expect(report.foreignKeyViolations).toBe(0);
    expect(report.corruptBackupPath).toBe(join(dir, `goodvibes.db.corrupt.${salvageTs}`));
    expect(existsSync(report.corruptBackupPath)).toBe(true);
    // Original corrupt DB preserved non-destructively byte-for-byte
    expect(readFileSync(report.corruptBackupPath).equals(originalBytes)).toBe(true);

    // Permissions on salvaged DB are 0600 on POSIX
    if (process.platform !== 'win32') {
      expect(statSync(dbPath).mode & 0o777).toBe(0o600);
    }

    // Epoch strictly > MAX(max(outbox.owner_epoch)=42, priorEpoch=5, 1) -> 43
    expect(report.priorRuntimeEpoch).toBe(5);
    expect(report.newRuntimeEpoch).toBe(43);

    // Sequences restored >= prior sqlite_sequence
    expect(report.restoredSequences['events']).toBeGreaterThanOrEqual(250);
    expect(report.restoredSequences['outbox']).toBeGreaterThanOrEqual(16);

    // Outbox counts
    expect(report.outboxDropped).toBe(2);
    expect(report.outboxQuarantined).toBe(3);
    expect(report.outboxRequeued).toBe(2);

    // Settled sessions, messages, approvals
    expect(report.settledSessions).toBe(2);
    expect(report.settledMessages).toBe(1);
    expect(report.settledApprovals).toBe(1);

    // Rebuilt FTS5 tables and skipped vec0 shadows
    expect(report.rebuiltFtsTables).toContain('messages_fts');
    expect(report.rebuiltFtsTables).toContain('mod_memories_fts');
    expect(report.rebuiltFtsTables).toContain('mod_knowledge_fts');
    expect(report.skippedVirtualOrShadowTables).toContain('mod_memory_vec0_chunks');
    expect(report.skippedVirtualOrShadowTables).toContain('mod_knowledge_vec0_rowids');

    // Inspect salvaged database directly
    const salvaged = new Database(dbPath);
    try {
      expect(
        salvaged.query<{ integrity_check: string }, []>('PRAGMA integrity_check').all(),
      ).toEqual([{ integrity_check: 'ok' }]);
      expect(
        salvaged.query<{ auto_vacuum: number }, []>('PRAGMA auto_vacuum').get()?.auto_vacuum,
      ).toBe(2);

      // Core + daemon_* + mcp_servers + schema_migrations + mod_* preserved
      expect(salvaged.query<{ name: string }, []>('SELECT name FROM daemon_principals WHERE id = \'p1\'').get()?.name).toBe('Owner');
      expect(salvaged.query<{ name: string }, []>('SELECT name FROM mcp_servers WHERE id = \'mcp1\'').get()?.name).toBe('LocalDocs');
      expect(
        salvaged.query<{ version: number }, []>("SELECT version FROM schema_migrations WHERE namespace = 'mod_demo'").get()?.version,
      ).toBe(7);

      // vec0 shadow tables omitted
      const vecTables = salvaged
        .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE name LIKE '%_vec0%'")
        .all();
      expect(vecTables).toEqual([]);

      // runtime_epoch & messages_fts_backfilled marker (marked complete after rebuild so next boot skips redundant backfill)
      expect(
        salvaged.query<{ value_int: number }, []>("SELECT value_int FROM runtime_meta WHERE key = 'runtime_epoch'").get()?.value_int,
      ).toBe(43);
      expect(
        salvaged.query<{ value_int: number }, []>("SELECT value_int FROM runtime_meta WHERE key = 'messages_fts_backfilled'").get()?.value_int,
      ).toBe(1);

      // Outbox quarantine verification
      const outboxRows = salvaged
        .query<{ id: number; status: string; replay_class: string; owner_epoch: number | null; last_error: string | null }, []>(
          'SELECT id, status, replay_class, owner_epoch, last_error FROM outbox ORDER BY id ASC',
        )
        .all();
      expect(outboxRows.map((r) => r.id)).toEqual([10, 11, 12, 13, 14]);
      for (const id of [10, 11, 12]) {
        const row = outboxRows.find((r) => r.id === id);
        expect(row?.status).toBe('unknown');
        expect(row?.owner_epoch).toBeNull();
        expect(row?.last_error).toBe('It was held back when the database was repaired, so it is not known whether it went through.');
      }
      for (const id of [13, 14]) {
        const row = outboxRows.find((r) => r.id === id);
        expect(row?.status).toBe('pending');
        expect(row?.owner_epoch).toBeNull();
      }

      // Sessions, messages, approvals settled
      expect(
        salvaged.query<{ status: string; active_turn_id: string | null }, [string]>('SELECT status, active_turn_id FROM sessions WHERE id = ?').get('sess_run'),
      ).toEqual({ status: 'idle', active_turn_id: null });
      expect(
        salvaged.query<{ status: string }, [string]>('SELECT status FROM sessions WHERE id = ?').get('sess_wait')?.status,
      ).toBe('idle');
      expect(
        salvaged.query<{ delivery_state: string }, [string]>('SELECT delivery_state FROM messages WHERE id = ?').get('msg_2')?.delivery_state,
      ).toBe('cancelled');
      expect(
        salvaged.query<{ status: string }, [string]>('SELECT status FROM approvals WHERE id = ?').get('app_pending')?.status,
      ).toBe('denied');
      expect(
        salvaged.query<{ status: string }, [string]>('SELECT status FROM approvals WHERE id = ?').get('app_done')?.status,
      ).toBe('approved');

      // FTS5 search works immediately on messages_fts, mod_memories_fts, mod_knowledge_fts!
      const msgHits = salvaged
        .query<{ message_id: string }, [string]>('SELECT message_id FROM messages_fts WHERE messages_fts MATCH ?')
        .all('Quantum');
      expect(msgHits.map((r) => r.message_id)).toEqual(['msg_1']);
      const interruptedHit = salvaged
        .query<{ message_id: string }, [string]>('SELECT message_id FROM messages_fts WHERE messages_fts MATCH ?')
        .all('orbital');
      expect(interruptedHit.map((r) => r.message_id)).toEqual(['msg_2']);

      const memHits = salvaged
        .query<{ id: string }, [string]>(
          'SELECT m.id FROM mod_memories_fts f JOIN mod_memories m ON m.rowid = f.rowid WHERE mod_memories_fts MATCH ?',
        )
        .all('cryptographic');
      expect(memHits.map((r) => r.id)).toEqual(['mem_1']);

      const knHits = salvaged
        .query<{ id: string }, [string]>(
          'SELECT k.id FROM mod_knowledge_fts f JOIN mod_knowledge_nodes k ON k.rowid = f.rowid WHERE mod_knowledge_fts MATCH ?',
        )
        .all('deterministic');
      expect(knHits.map((r) => r.id)).toEqual(['kn_1']);

      // Monotonicity check: inserting a new event produces seq > 250
      salvaged
        .query('INSERT INTO events (event_id, ts, session_id, type, payload_json) VALUES (?, ?, ?, ?, ?)')
        .run('evt_after_salvage', now + 1, 'sess_idle', 'session.updated', '{}');
      const newSeq = salvaged
        .query<{ seq: number }, [string]>('SELECT seq FROM events WHERE event_id = ?')
        .get('evt_after_salvage')?.seq;
      expect(newSeq).toBe(251);
    } finally {
      salvaged.close();
    }
  });

  test('salvages surviving rows from a database with corrupted pages and supports decisions.db', async () => {
    const dir = makePrivateTempDir();
    const decisionsPath = join(dir, 'decisions.db');
    const ddb = new Database(decisionsPath);
    ddb.exec(`
      PRAGMA page_size = 4096;
      PRAGMA journal_mode = DELETE;
      CREATE TABLE decisions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tool_name TEXT NOT NULL,
        action TEXT NOT NULL,
        payload TEXT NOT NULL
      );
      CREATE INDEX idx_decisions_tool ON decisions(tool_name, payload);
    `);
    const ins = ddb.query('INSERT INTO decisions (tool_name, action, payload) VALUES (?, ?, ?)');
    for (let i = 1; i <= 80; i += 1) {
      ins.run(`tool_${i % 5}`, 'allow', `entry-${i}-${'x'.repeat(200)}`);
    }
    ddb.close();

    // Corrupt the last page (secondary index page) so PRAGMA integrity_check FAILS before salvage
    const raw = readFileSync(decisionsPath);
    expect(raw.byteLength).toBeGreaterThanOrEqual(4096 * 3);
    const corrupted = Buffer.from(raw);
    const lastPageOffset = corrupted.byteLength - 4096;
    // Corrupt the B-tree header & cell area of the last page so PRAGMA integrity_check fails
    corrupted.fill(0xaa, lastPageOffset, lastPageOffset + 4096);
    writeFileSync(decisionsPath, corrupted, { mode: 0o600 });

    const preCheckDb = new Database(decisionsPath, { readonly: true });
    let preFailed = false;
    try {
      const preIntegrity = preCheckDb
        .query<{ integrity_check: string }, []>('PRAGMA integrity_check')
        .all()
        .map((r) => r.integrity_check);
      preFailed = preIntegrity.length !== 1 || preIntegrity[0] !== 'ok';
    } catch {
      preFailed = true;
    } finally {
      preCheckDb.close();
    }
    expect(preFailed).toBe(true);

    const report = await salvageGoodVibesHomeDatabase(dir, { dbName: 'decisions.db', now: 1_760_000_000_999 });
    expect(report.dbName).toBe('decisions.db');
    expect(report.integrityCheck).toBe('ok');
    expect(report.totalRowsCopied).toBeGreaterThan(0);
    expect(existsSync(join(dir, 'decisions.db.corrupt.1760000000999'))).toBe(true);

    const postDb = new Database(decisionsPath, { readonly: true });
    try {
      expect(postDb.query<{ integrity_check: string }, []>('PRAGMA integrity_check').all()).toEqual([
        { integrity_check: 'ok' },
      ]);
      expect(postDb.query<{ auto_vacuum: number }, []>('PRAGMA auto_vacuum').get()?.auto_vacuum).toBe(2);
      const count = postDb.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM decisions').get()?.c ?? 0;
      expect(count).toBeGreaterThan(0);
    } finally {
      postDb.close();
    }
  });

  test('salvages empty events table without sqlite_sequence regression, settles fleet_nodes/suspended turns, quarantines unknown replay_class, and produces schema-valid messages', async () => {
    const dir = makePrivateTempDir();
    const dbPath = join(dir, 'goodvibes.db');
    const sink = new EventSink(dbPath);
    const now = 1_760_000_100_000;
    try {
      sink.commit([
        { event: { type: 'project.upserted', project: { id: 'p_empty', name: 'EmptyEvents', path: dir, createdAt: now, updatedAt: now } } },
        {
          sessionId: 'sess_susp_stale',
          event: {
            type: 'session.created',
            session: {
              id: 'sess_susp_stale',
              projectId: 'p_empty',
              title: 'Suspended with stale turn',
              driverId: 'native',
              status: 'suspended',
              activeTurnId: 'turn_stale',
              createdAt: now,
              updatedAt: now,
            },
          },
        },
        {
          sessionId: 'sess_susp_stale',
          event: {
            type: 'message.upserted',
            message: {
              id: 'msg_stream_valid',
              sessionId: 'sess_susp_stale',
              role: 'assistant',
              content: 'partial output',
              deliveryState: 'streaming',
              createdAt: now,
              updatedAt: now,
            },
          },
        },
        {
          sessionId: 'sess_susp_stale',
          event: {
            type: 'fleet.upserted',
            node: {
              id: 'fleet_fg',
              sessionId: 'sess_susp_stale',
              kind: 'session',
              label: 'Foreground turn',
              status: 'running',
              isBackgroundService: false,
              updatedAt: now,
            },
          },
        },
        {
          event: {
            type: 'fleet.upserted',
            node: {
              id: 'fleet_bg',
              kind: 'background-service',
              label: 'Background svc',
              status: 'running',
              isBackgroundService: true,
              updatedAt: now,
            },
          },
        },
      ]);
      // Simulate retention emptying `events` completely while runtime_meta tracks seq 500
      sink.db.exec('DELETE FROM events;');
      sink.db.query("INSERT OR REPLACE INTO runtime_meta (key, value_int, updated_at) VALUES ('last_event_seq', 500, ?)").run(now);
      sink.db.query("INSERT OR REPLACE INTO runtime_meta (key, value_int, updated_at) VALUES ('archived_through_seq', 500, ?)").run(now);
      // Insert an outbox row with an unrecognized replay_class
      sink.db.query(
        "INSERT INTO outbox (event_seq, kind, payload_json, replay_class, status, attempts, next_attempt_at, max_attempts, created_at) VALUES (500, 'weird_effect', '{}', 'corrupt_class', 'running', 0, 0, 3, ?)",
      ).run(now);
    } finally {
      sink.close();
    }

    const report = await salvageGoodVibesHomeDatabase(dir, { now: now + 5000 });
    expect(report.restoredSequences['events']).toBe(500);
    expect(report.settledFleetNodes).toBe(1);
    expect(report.outboxQuarantined).toBe(1);

    // Reopen with EventSink: next committed event MUST get seq === 501 (not 1!) and every salvaged message MUST parse cleanly via MessageRecordSchema
    const reopened = new EventSink(dbPath);
    try {
      const msgs = reopened.listMessages('sess_susp_stale');
      expect(msgs).toHaveLength(1);
      const parsedMsg = MessageRecordSchema.parse(msgs[0]);
      expect(parsedMsg.deliveryState).toBe('cancelled');

      const suspSess = reopened.getSession('sess_susp_stale');
      expect(suspSess?.status).toBe('suspended');
      expect(suspSess?.activeTurnId).toBeNull();

      const fleet = reopened.listFleetNodes();
      expect(fleet.find((f) => f.id === 'fleet_fg')?.status).toBe('idle');
      expect(fleet.find((f) => f.id === 'fleet_bg')?.status).toBe('running');

      const outbox = reopened.db.query<{ status: string }, []>("SELECT status FROM outbox WHERE kind = 'weird_effect'").get();
      expect(outbox?.status).toBe('unknown');

      const env = reopened.commit([
        { event: { type: 'fleet.removed', nodeId: 'fleet_fg' } },
      ])[0]!;
      expect(env.seq).toBe(501);
    } finally {
      reopened.close();
    }
  });

  test('saves every row outside two damaged pages, one of them the last, and counts exactly what is lost', async () => {
    const dir = makePrivateTempDir();
    const decisionsPath = join(dir, 'decisions.db');
    const ddb = new Database(decisionsPath);
    ddb.exec(`
      PRAGMA page_size = 4096;
      PRAGMA journal_mode = DELETE;
      CREATE TABLE kv_items (
        id TEXT PRIMARY KEY,
        payload TEXT NOT NULL
      );
    `);
    const ins = ddb.query('INSERT INTO kv_items (id, payload) VALUES (?, ?)');
    for (let i = 1; i <= 750; i += 1) {
      ins.run(`item_${String(i).padStart(4, '0')}`, `row-${i}-${'v'.repeat(280)}`);
    }
    ddb.close();

    const damaged = readFileSync(decisionsPath);
    const lost = new Set<number>();
    for (const row of ['row-120-', 'row-750-']) {
      const start = Math.floor(damaged.indexOf(row) / 4096) * 4096;
      for (const [, i] of damaged.subarray(start, start + 4096).toString('latin1').matchAll(/row-(\d+)-/g)) lost.add(Number(i));
      damaged.fill(0xff, start, start + 4096);
    }
    writeFileSync(decisionsPath, damaged, { mode: 0o600 });

    const report = await salvageGoodVibesHomeDatabase(dir, { dbName: 'decisions.db', now: 1_760_000_200_000 });
    expect(report.integrityCheck).toBe('ok');
    expect(report.tables).toEqual([{ table: 'kv_items', rowsCopied: 750 - lost.size, rowsFailed: lost.size, isLossKnown: true }]);

    const postDb = new Database(decisionsPath, { readonly: true });
    try {
      const ids = postDb.query<{ id: string }, []>('SELECT id FROM kv_items ORDER BY id').all().map(({ id }) => id);
      const expected = Array.from({ length: 750 }, (_, k) => k + 1).filter((i) => !lost.has(i)).map((i) => `item_${String(i).padStart(4, '0')}`);
      expect(ids).toEqual(expected);
    } finally {
      postDb.close();
    }
  });

  test('a database without its end, and without the rows that say which changes it has had, is saved and opens again', async () => {
    const dir = makePrivateTempDir();
    const dbPath = join(dir, 'goodvibes.db');
    const sink = new EventSink(dbPath);
    const count = sink.db.query<{ readonly n: number }, []>('SELECT COUNT(*) AS n FROM projects');
    const add = sink.db.query('INSERT INTO projects (id, name, path, created_at, updated_at) VALUES (?, ?, ?, 1, 1)');
    for (let i = 0; i < 300; i += 1) add.run(`p${i}`, `Project ${i}`, `/work/${i}/${'x'.repeat(100)}`);
    expect(count.get()?.n).toBe(300);
    sink.close();

    const damaged = readFileSync(dbPath);
    const change = Math.floor(damaged.indexOf('core_v4_projects_without_branch') / 4096) * 4096;
    damaged.fill(0x5a, change, change + 4096);
    writeFileSync(dbPath, damaged.subarray(0, -4096), { mode: 0o600 });

    const report = await salvageGoodVibesHomeDatabase(dir);
    expect(report.tables.find(({ table }) => table === 'schema_migrations')).toMatchObject({ rowsFailed: 0 });
    const again = new EventSink(dbPath);
    try {
      expect(again.allProjects().length).toBeGreaterThan(200);
    } finally {
      again.close();
    }
  });
});
