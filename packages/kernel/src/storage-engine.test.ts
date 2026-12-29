import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EventEnvelope, WsServerFrame } from '@goodvibes/contracts';
import {
  computeMigrationChecksum,
  CORE_MIGRATIONS,
  EventSink,
  getSchemaVersion,
  KernelWsHub,
  listAppliedMigrations,
  ModuleRegistry,
  rebuildTableSafely,
  runSchemaMigrations,
  runStatements,
  SchemaMigrationChecksumError,
  SchemaMigrationIntegrityError,
  SchemaVersionAheadError,
  SessionEngine,
  type SchemaMigrationSpec,
} from './index.ts';

function createTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe('Storage Engine: migrations, WAL read worker, retention, and vacuum', () => {
  test('migrations: fresh DB, legacy v4 baseline adoption, checksum mismatch, forward-version guard, rebuildTableSafely & N-1 compatibility', () => {
    const dir = createTempDir('gv-p4-migrations-');
    try {
      const latestCoreVersion = CORE_MIGRATIONS[CORE_MIGRATIONS.length - 1]!.version;
      // 1. Fresh DB initializes core migrations in schema_migrations with deterministic SHA-256 checksum & INCREMENTAL auto_vacuum
      const freshPath = join(dir, 'fresh.db');
      const freshSink = new EventSink(freshPath);
      try {
        expect(getSchemaVersion(freshSink.db, 'core')).toBe(latestCoreVersion);
        const applied = listAppliedMigrations(freshSink.db, 'core');
        expect(applied.length).toBe(CORE_MIGRATIONS.length);
        expect(applied[0]?.name).toBe('core_v4_baseline');
        expect(applied[0]?.checksum).toBe(computeMigrationChecksum(CORE_MIGRATIONS[0]!.checksumSource));
        const av = freshSink.db.query<{ auto_vacuum: number }, []>('PRAGMA auto_vacuum').get()?.auto_vacuum;
        expect(av).toBe(2); // INCREMENTAL

        // Re-running core migrations is a clean no-op
        const rerun = freshSink.runMigrations('core', CORE_MIGRATIONS);
        expect(rerun.previousVersion).toBe(latestCoreVersion);
        expect(rerun.currentVersion).toBe(latestCoreVersion);
        expect(rerun.appliedVersions).toEqual([]);
        expect(rerun.adoptedBaseline).toBe(false);
      } finally {
        freshSink.close();
      }

      // 2. Legacy unversioned v4 / import-v3 DB adopts v1 baseline without failing ALTER TABLE ADD COLUMN
      const legacyPath = join(dir, 'legacy-v4.db');
      const rawLegacy = new Database(legacyPath);
      rawLegacy.exec(`
        CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT NOT NULL UNIQUE, default_branch TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
        CREATE TABLE sessions (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, driver_id TEXT NOT NULL, model TEXT, worktree_path TEXT, branch_name TEXT, status TEXT NOT NULL, active_turn_id TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
        CREATE TABLE messages (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, turn_id TEXT, role TEXT NOT NULL, content TEXT NOT NULL, driver_id TEXT, delivery_state TEXT NOT NULL, tools_json TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
        CREATE TABLE outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, event_seq INTEGER NOT NULL, kind TEXT NOT NULL, payload_json TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
        CREATE TABLE queued_messages (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, content TEXT NOT NULL, position INTEGER NOT NULL, created_at INTEGER NOT NULL);
        CREATE TABLE permission_rules (id TEXT PRIMARY KEY, scope TEXT NOT NULL, session_id TEXT, workspace_root TEXT, tool_name TEXT NOT NULL, action TEXT NOT NULL, created_at INTEGER NOT NULL);
      `);
      rawLegacy.query('INSERT INTO projects (id, name, path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
        .run('proj_legacy', 'Legacy', dir, 1000, 1000);
      rawLegacy.query('INSERT INTO sessions (id, project_id, title, driver_id, status, active_turn_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run('sess_legacy', 'proj_legacy', 'Imported Legacy Session', 'native', 'idle', null, 1000, 1000);
      rawLegacy.close();

      const adoptedSink = new EventSink(legacyPath);
      try {
        expect(getSchemaVersion(adoptedSink.db, 'core')).toBe(latestCoreVersion);
        expect(adoptedSink.getSession('sess_legacy')?.title).toBe('Imported Legacy Session');
        // Verify additive columns were cleanly added
        const sessCols = new Set(
          adoptedSink.db.query<{ name: string }, []>('PRAGMA table_info(sessions)').all().map((c) => c.name),
        );
        expect(sessCols.has('parent_session_id')).toBe(true);
        expect(sessCols.has('last_usage_json')).toBe(true);
        const msgCols = new Set(
          adoptedSink.db.query<{ name: string }, []>('PRAGMA table_info(messages)').all().map((c) => c.name),
        );
        expect(msgCols.has('thinking')).toBe(true);
        expect(msgCols.has('attachments_json')).toBe(true);
      } finally {
        adoptedSink.close();
      }

      // 3. Multi-step custom namespace, atomic rollback on failure, checksum verification & baseline adoption
      const modPath = join(dir, 'mod-mig.db');
      const modSink = new EventSink(modPath);
      try {
        const modMigrationsV1: readonly SchemaMigrationSpec[] = [
          {
            version: 1,
            name: 'init_widget',
            checksumSource: 'CREATE TABLE mod_widgets (id TEXT PRIMARY KEY, label TEXT NOT NULL);',
            up: (db) => {
              db.exec('CREATE TABLE IF NOT EXISTS mod_widgets (id TEXT PRIMARY KEY, label TEXT NOT NULL);');
            },
          },
        ];
        const res1 = modSink.runMigrations('mod_widget', modMigrationsV1);
        expect(res1.appliedVersions).toEqual([1]);
        expect(getSchemaVersion(modSink.db, 'mod_widget')).toBe(1);

        // Failing v2 rolls back atomically
        const failingV2: readonly SchemaMigrationSpec[] = [
          ...modMigrationsV1,
          {
            version: 2,
            name: 'broken_v2',
            checksumSource: 'ALTER TABLE mod_widgets ADD COLUMN broken TEXT;',
            up: (db) => {
              db.exec('INSERT INTO mod_widgets (id, label) VALUES (\'should_rollback\', \'bad\');');
              throw new Error('simulated migration crash');
            },
          },
        ];
        expect(() => modSink.runMigrations('mod_widget', failingV2)).toThrow('simulated migration crash');
        expect(getSchemaVersion(modSink.db, 'mod_widget')).toBe(1);
        const rowsAfterRollback = modSink.db.query<{ id: string }, []>('SELECT id FROM mod_widgets').all();
        expect(rowsAfterRollback).toEqual([]);

        // Tampered checksum fails closed by default
        const tamperedV1: readonly SchemaMigrationSpec[] = [
          {
            version: 1,
            name: 'init_widget',
            checksumSource: 'ALTERED CHECKSUM SOURCE',
            up: () => {},
          },
        ];
        expect(() => modSink.runMigrations('mod_widget', tamperedV1)).toThrow(SchemaMigrationChecksumError);

        // With allowBaselineChecksumAdoption=true, v1 baseline checksum can be adopted
        const adopted = modSink.runMigrations('mod_widget', tamperedV1, { allowBaselineChecksumAdoption: true });
        expect(adopted.adoptedBaseline).toBe(true);
        expect(listAppliedMigrations(modSink.db, 'mod_widget')[0]?.checksum).toBe(
          computeMigrationChecksum('ALTERED CHECKSUM SOURCE'),
        );

        // One that came into the list after a later one had run is made up for, once
        const step = (version: number): SchemaMigrationSpec => ({
          version,
          name: `step_${version}`,
          checksumSource: `step ${version}`,
          up: (db) => db.exec(`CREATE TABLE mod_late_${version} (id TEXT PRIMARY KEY);`),
        });
        modSink.runMigrations('mod_late', [step(1), step(3)]);
        expect(modSink.runMigrations('mod_late', [step(1), step(2), step(3)])).toMatchObject({ appliedVersions: [2], currentVersion: 3 });
        expect(modSink.runMigrations('mod_late', [step(1), step(2), step(3)]).appliedVersions).toEqual([]);

        // Forward-version guard fails closed when DB version > latestVersion
        modSink.db.query(
          'INSERT INTO schema_migrations (namespace, version, name, checksum, applied_at) VALUES (?, ?, ?, ?, ?)',
        ).run('mod_widget', 99, 'future_v99', 'deadbeef', Date.now());
        expect(() => modSink.runMigrations('mod_widget', tamperedV1)).toThrow(SchemaVersionAheadError);

        // 4. rebuildTableSafely preserves rows, handles foreign keys & triggers, and rolls back on FK violation
        modSink.db.exec(`
          CREATE TABLE parent_items (id TEXT PRIMARY KEY);
          CREATE TABLE child_items (
            id TEXT PRIMARY KEY,
            parent_id TEXT NOT NULL REFERENCES parent_items(id),
            note TEXT
          );
          CREATE TABLE child_audit (child_id TEXT NOT NULL);
          CREATE TRIGGER trg_child_ai AFTER INSERT ON child_items BEGIN
            INSERT INTO child_audit (child_id) VALUES (new.id);
          END;
          INSERT INTO parent_items (id) VALUES ('p1');
          INSERT INTO child_items (id, parent_id, note) VALUES ('c1', 'p1', 'ok');
        `);
        rebuildTableSafely(modSink.db, {
          tableName: 'child_items',
          tempTableName: 'child_items_new',
          dropTriggersSql: 'DROP TRIGGER IF EXISTS trg_child_ai;',
          createTempSql: `
            CREATE TABLE child_items_new (
              id TEXT PRIMARY KEY,
              parent_id TEXT NOT NULL REFERENCES parent_items(id),
              note TEXT NOT NULL DEFAULT '',
              extra INTEGER NOT NULL DEFAULT 7
            );
          `,
          copySql: "INSERT INTO child_items_new (id, parent_id, note, extra) SELECT id, parent_id, COALESCE(note, ''), 7 FROM child_items;",
          recreateTriggersSql: `
            CREATE TRIGGER trg_child_ai AFTER INSERT ON child_items BEGIN
              INSERT INTO child_audit (child_id) VALUES (new.id);
            END;
          `,
        });
        expect(modSink.db.query<{ foreign_keys: number }, []>('PRAGMA foreign_keys').get()?.foreign_keys).toBe(1);
        const rebuilt = modSink.db.query<{ id: string; extra: number }, []>('SELECT id, extra FROM child_items').all();
        expect(rebuilt).toEqual([{ id: 'c1', extra: 7 }]);
        // Trigger recreated and works
        modSink.db.query("INSERT INTO child_items (id, parent_id, note) VALUES ('c2', 'p1', 'second')").run();
        const auditRows = modSink.db.query<{ child_id: string }, []>('SELECT child_id FROM child_audit ORDER BY rowid ASC').all();
        expect(auditRows.map((r) => r.child_id)).toEqual(['c1', 'c2']);

        // FK check failure inside rebuildTableSafely rolls back cleanly
        expect(() =>
          rebuildTableSafely(modSink.db, {
            tableName: 'child_items',
            tempTableName: 'child_items_bad',
            dropTriggersSql: 'DROP TRIGGER IF EXISTS trg_child_ai;',
            createTempSql: `
              CREATE TABLE child_items_bad (
                id TEXT PRIMARY KEY,
                parent_id TEXT NOT NULL REFERENCES parent_items(id),
                note TEXT NOT NULL DEFAULT '',
                extra INTEGER NOT NULL DEFAULT 7
              );
            `,
            copySql: "INSERT INTO child_items_bad (id, parent_id, note, extra) VALUES ('c_orphan', 'missing_parent', 'oops', 1);",
            recreateTriggersSql: `
              CREATE TRIGGER trg_child_ai AFTER INSERT ON child_items BEGIN
                INSERT INTO child_audit (child_id) VALUES (new.id);
              END;
            `,
          }),
        ).toThrow(SchemaMigrationIntegrityError);
        // Original table rows remain intact after rollback
        const afterFailedRebuild = modSink.db.query<{ id: string }, []>('SELECT id FROM child_items ORDER BY id ASC').all();
        expect(afterFailedRebuild.map((r) => r.id)).toEqual(['c1', 'c2']);
      } finally {
        modSink.close();
      }

      // 5. Core forward-version fail-closed on EventSink open + N-1 reader compatibility
      const forwardPath = join(dir, 'forward.db');
      const initSink = new EventSink(forwardPath);
      const eng = new SessionEngine(initSink);
      const proj = eng.upsertProject({ name: 'compat', path: dir });
      const sess = eng.createSession({ projectId: proj.id, title: 'N-1 Reader Session' });
      eng.dispose();

      // N-1 reader queries core tables directly without touching schema_migrations
      const nMinus1Reader = new Database(forwardPath, { readonly: true });
      try {
        const readSess = nMinus1Reader.query<{ id: string; title: string }, [string]>(
          'SELECT id, title FROM sessions WHERE id = ?',
        ).get(sess.id);
        expect(readSess).toEqual({ id: sess.id, title: 'N-1 Reader Session' });
      } finally {
        nMinus1Reader.close();
      }

      // Simulate a future binary writing a schema version ahead of this binary
      initSink.db.query(
        'INSERT INTO schema_migrations (namespace, version, name, checksum, applied_at) VALUES (?, ?, ?, ?, ?)',
      ).run('core', latestCoreVersion + 1, 'core_v4_future', 'abc123', Date.now());
      initSink.close();

      expect(() => new EventSink(forwardPath)).toThrow(SchemaVersionAheadError);

      // Verify runSchemaMigrations directly rejects non-monotonic specs
      const memDb = new Database(':memory:');
      try {
        expect(() =>
          runSchemaMigrations(memDb, 'bad_order', [
            { version: 2, name: 'v2', checksumSource: 'v2', up: () => {} },
            { version: 1, name: 'v1', checksumSource: 'v1', up: () => {} },
          ]),
        ).toThrow(SchemaMigrationIntegrityError);
      } finally {
        memDb.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('read worker: WAL off-main-thread async reads with concurrent commits, delta flush, FTS5 corruption propagation, :memory: & DELETE fallbacks, and clean close', async () => {
    const dir = createTempDir('gv-p4-worker-');
    try {
      // 1. WAL-mode file-backed DB enables off-main-thread read worker
      const walPath = join(dir, 'wal-worker.db');
      const sink = new EventSink(walPath, { platform: 'linux', filesystemType: 'ext4' });
      try {
        expect(sink.journalMode).toBe('wal');
        expect(sink.isReadWorkerEnabled()).toBe(true);

        const engine = new SessionEngine(sink);
        const proj = engine.upsertProject({ name: 'worker-proj', path: dir });
        const sess = engine.createSession({ projectId: proj.id, title: 'Off-Thread Search Target' });

        // Commit initial messages
        sink.commit([
          {
            sessionId: sess.id,
            event: {
              type: 'message.upserted',
              message: {
                id: 'msg_w1',
                sessionId: sess.id,
                role: 'assistant',
                content: 'Quantum entanglement telemetry verified',
                deliveryState: 'sent',
                createdAt: 1000,
                updatedAt: 1000,
              },
            },
          },
        ]);

        // Start a streaming turn and buffer an unflushed streaming delta
        sink.commit([
          {
            sessionId: sess.id,
            event: {
              type: 'turn.started',
              sessionId: sess.id,
              turnId: 'turn_stream_1',
              userMessageId: 'msg_u1',
              assistantMessageId: 'msg_stream_1',
              driverId: 'native',
            },
          },
        ]);
        sink.emitStreamingDelta(
          {
            type: 'turn.delta',
            sessionId: sess.id,
            turnId: 'turn_stream_1',
            assistantMessageId: 'msg_stream_1',
            delta: 'StreamingPhotonMarker ',
          },
          sess.id,
        );

        // Async reads MUST flush buffered streaming deltas BEFORE dispatching to the worker
        const [searchRes, detailRes, snapRes, replayRes] = await Promise.all([
          sink.searchSessionsAndMessagesAsync('StreamingPhotonMarker', 10),
          sink.getSessionDetailAsync(sess.id),
          sink.getShellSnapshotAsync(),
          sink.readEventsSinceAsync(0, sess.id),
        ]);

        expect(searchRes.messages.some((m) => m.message.id === 'msg_stream_1')).toBe(true);
        expect(detailRes?.messages.find((m) => m.id === 'msg_stream_1')?.content).toContain('StreamingPhotonMarker');
        expect(snapRes.sessions.some((s) => s.id === sess.id)).toBe(true);
        expect(replayRes.gap).toBe(false);
        expect(replayRes.events.length).toBeGreaterThanOrEqual(3);

        // Concurrent commits alongside parallel async reads on the WAL worker
        const asyncReads = [
          sink.searchSessionsAndMessagesAsync('Quantum', 10),
          sink.getShellSnapshotAsync(),
          sink.getSessionDetailAsync(sess.id),
          sink.readEventsSinceAsync(1),
        ] as const;

        for (let i = 0; i < 20; i += 1) {
          sink.commit([
            {
              sessionId: sess.id,
              event: {
                type: 'message.upserted',
                message: {
                  id: `msg_concurrent_${i}`,
                  sessionId: sess.id,
                  role: 'user',
                  content: `Concurrent write payload #${i}`,
                  deliveryState: 'sent',
                  createdAt: 2000 + i,
                  updatedAt: 2000 + i,
                },
              },
            },
          ]);
        }

        const [qSearch, qSnap, qDetail, qReplay] = await Promise.all(asyncReads);
        expect(qSearch.messages.some((m) => m.message.id === 'msg_w1')).toBe(true);
        expect(qSnap.projects.some((p) => p.id === proj.id)).toBe(true);
        expect(qDetail?.session.id).toBe(sess.id);
        expect(qReplay.gap).toBe(false);

        // Worker FTS5 structural corruption propagates back to main thread and disables broken FTS5 triggers
        expect(sink.getDiagnostics().fts5Enabled).toBe(true);
        sink.db.exec('DROP TABLE messages_fts;');
        const fallbackSearch = await sink.searchSessionsAndMessagesAsync('Quantum', 10);
        expect(fallbackSearch.messages.some((m) => m.message.id === 'msg_w1')).toBe(true);
        expect(sink.getDiagnostics().fts5Enabled).toBe(false);
        // Subsequent writes succeed because main thread dropped broken FTS5 triggers
        sink.commit([
          {
            sessionId: sess.id,
            event: {
              type: 'message.upserted',
              message: {
                id: 'msg_after_corrupt',
                sessionId: sess.id,
                role: 'assistant',
                content: 'Post-corruption write succeeds',
                deliveryState: 'sent',
                createdAt: 5000,
                updatedAt: 5000,
              },
            },
          },
        ]);
        const postCorruptSearch = await sink.searchSessionsAndMessagesAsync('Post-corruption', 10);
        expect(postCorruptSearch.messages.some((m) => m.message.id === 'msg_after_corrupt')).toBe(true);
        engine.dispose();
      } finally {
        sink.close();
      }

      // 2. :memory: DB disables worker and falls back cleanly to main thread
      const memSink = new EventSink(':memory:');
      try {
        expect(memSink.isReadWorkerEnabled()).toBe(false);
        const eng = new SessionEngine(memSink);
        const proj = eng.upsertProject({ name: 'mem-proj', path: dir });
        const sess = eng.createSession({ projectId: proj.id, title: 'Memory Session' });
        memSink.commit([
          {
            sessionId: sess.id,
            event: {
              type: 'message.upserted',
              message: {
                id: 'msg_mem',
                sessionId: sess.id,
                role: 'user',
                content: 'In-memory fallback search works',
                deliveryState: 'sent',
                createdAt: 1000,
                updatedAt: 1000,
              },
            },
          },
        ]);
        const search = await memSink.searchSessionsAndMessagesAsync('fallback', 10);
        expect(search.messages.map((m) => m.message.id)).toEqual(['msg_mem']);
        const snap = await memSink.getShellSnapshotAsync();
        expect(snap.sessions.map((s) => s.id)).toEqual([sess.id]);
        const detail = await memSink.getSessionDetailAsync(sess.id);
        expect(detail?.messages.map((m) => m.id)).toEqual(['msg_mem']);
        const replay = await memSink.readEventsSinceAsync(0);
        expect(replay.gap).toBe(false);
        expect(replay.events.length).toBeGreaterThanOrEqual(3);
        eng.dispose();
      } finally {
        memSink.close();
      }

      // 3. DELETE-mode mount (e.g. Linux virtiofs) disables worker and falls back cleanly
      const delPath = join(dir, 'virtiofs-delete.db');
      const delSink = new EventSink(delPath, { platform: 'linux', filesystemType: 'virtiofs' });
      try {
        expect(delSink.journalMode).toBe('delete');
        expect(delSink.isReadWorkerEnabled()).toBe(false);
        const eng = new SessionEngine(delSink);
        const proj = eng.upsertProject({ name: 'del-proj', path: dir });
        const sess = eng.createSession({ projectId: proj.id, title: 'VirtioFS Session' });
        const snap = await delSink.getShellSnapshotAsync();
        expect(snap.sessions.map((s) => s.id)).toEqual([sess.id]);
        const search = await delSink.searchSessionsAndMessagesAsync('VirtioFS', 10);
        expect(search.sessions.map((s) => s.id)).toEqual([sess.id]);
        const detail = await delSink.getSessionDetailAsync(sess.id);
        expect(detail?.session.id).toBe(sess.id);
        const replay = await delSink.readEventsSinceAsync(0);
        expect(replay.gap).toBe(false);
        eng.dispose();
      } finally {
        delSink.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('KernelWsHub async subscribe race fix: concurrent commits interleaving during readEventsSinceAsync produce 0 missed and 0 duplicate events', async () => {
    const dir = createTempDir('gv-p4-ws-race-');
    const dbPath = join(dir, 'ws-race.db');
    const sink = new EventSink(dbPath, { platform: 'linux', filesystemType: 'ext4' });
    const registry = new ModuleRegistry(sink);
    const hub = new KernelWsHub(sink, registry);
    try {
      const engine = new SessionEngine(sink);
      const proj = engine.upsertProject({ name: 'ws-proj', path: dir });
      const sess = engine.createSession({ projectId: proj.id, title: 'Race Session' });

      // Commit initial baseline events
      const baselineSeq = sink.getCurrentSeq();
      for (let i = 1; i <= 5; i += 1) {
        sink.commit([
          {
            sessionId: sess.id,
            event: {
              type: 'message.upserted',
              message: {
                id: `msg_base_${i}`,
                sessionId: sess.id,
                role: 'user',
                content: `base-${i}`,
                deliveryState: 'sent',
                createdAt: 1000 + i,
                updatedAt: 1000 + i,
              },
            },
          },
        ]);
      }

      const receivedFrames: WsServerFrame[] = [];
      const client = hub.attach({
        send(frame) {
          receivedFrames.push(frame);
        },
      });

      // Start async replay from baselineSeq (hits off-main-thread WAL worker) WITHOUT awaiting immediately
      const subPromise = client.onMessage(
        JSON.stringify({ kind: 'subscribe', sinceSeq: baselineSeq, sessionId: sess.id }),
      );

      // Interleave 25 live commits synchronously while readEventsSinceAsync is in flight
      for (let i = 1; i <= 25; i += 1) {
        sink.commit([
          {
            sessionId: sess.id,
            event: {
              type: 'message.upserted',
              message: {
                id: `msg_race_${i}`,
                sessionId: sess.id,
                role: 'assistant',
                content: `race-${i}`,
                deliveryState: 'sent',
                createdAt: 2000 + i,
                updatedAt: 2000 + i,
              },
            },
          },
        ]);
      }

      await subPromise;

      // Commit 5 more post-subscribe live events
      for (let i = 1; i <= 5; i += 1) {
        sink.commit([
          {
            sessionId: sess.id,
            event: {
              type: 'message.upserted',
              message: {
                id: `msg_post_${i}`,
                sessionId: sess.id,
                role: 'user',
                content: `post-${i}`,
                deliveryState: 'sent',
                createdAt: 3000 + i,
                updatedAt: 3000 + i,
              },
            },
          },
        ]);
      }

      const endSeq = sink.getCurrentSeq();
      const deliveredEnvelopes: EventEnvelope[] = [];
      for (const f of receivedFrames) {
        if (f.kind === 'event') deliveredEnvelopes.push(f.envelope);
      }

      const deliveredSeqs = deliveredEnvelopes.map((e) => e.seq);
      const expectedSeqs: number[] = [];
      for (let seq = baselineSeq + 1; seq <= endSeq; seq += 1) {
        expectedSeqs.push(seq);
      }

      // Strictly monotonic, zero missed, zero duplicates!
      expect(deliveredSeqs).toEqual(expectedSeqs);
      expect(new Set(deliveredSeqs).size).toBe(expectedSeqs.length);

      // Also verify snapshot subscribe (sinceSeq: 0) with interleaved commits delivers every post-cursor commit without duplicates
      const snapFrames: WsServerFrame[] = [];
      const snapClient = hub.attach({
        send(frame) {
          snapFrames.push(frame);
        },
      });
      const snapSubPromise = snapClient.onMessage(
        JSON.stringify({ kind: 'subscribe', sinceSeq: 0, sessionId: sess.id }),
      );
      for (let i = 1; i <= 10; i += 1) {
        sink.commit([
          {
            sessionId: sess.id,
            event: {
              type: 'message.upserted',
              message: {
                id: `msg_snap_race_${i}`,
                sessionId: sess.id,
                role: 'assistant',
                content: `snap-race-${i}`,
                deliveryState: 'sent',
                createdAt: 4000 + i,
                updatedAt: 4000 + i,
              },
            },
          },
        ]);
      }
      await snapSubPromise;
      const finalSeq = sink.getCurrentSeq();
      const snapFrame = snapFrames.find((f) => f.kind === 'snapshot');
      expect(snapFrame?.kind).toBe('snapshot');
      if (snapFrame?.kind === 'snapshot') {
        const postSnapSeqs = snapFrames
          .filter((f): f is Extract<WsServerFrame, { kind: 'event' }> => f.kind === 'event')
          .map((f) => f.envelope.seq);
        const expectedPostSnap: number[] = [];
        for (let seq = snapFrame.snapshot.cursor + 1; seq <= finalSeq; seq += 1) {
          expectedPostSnap.push(seq);
        }
        expect(postSnapSeqs).toEqual(expectedPostSnap);
      }

      client.onClose();
      snapClient.onClose();
      engine.dispose();
    } finally {
      hub.dispose();
      sink.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('online incremental vacuum & idle checkpoint', () => {
    const dir = createTempDir('gv-p4-vacuum-');
    try {
      const walPath = join(dir, 'vacuum-wal.db');
      const sink = new EventSink(walPath, { platform: 'linux', filesystemType: 'ext4' });
      try {
        expect(sink.db.query<{ auto_vacuum: number }, []>('PRAGMA auto_vacuum').get()?.auto_vacuum).toBe(2);

        // Create and delete bulky rows to generate freelist pages
        const payload = 'x'.repeat(8192);
        sink.db.transaction(() => {
          for (let i = 0; i < 80; i += 1) {
            sink.db.query('INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)')
              .run(`bulk_${i}`, JSON.stringify(payload), Date.now());
          }
        })();
        sink.db.query("DELETE FROM settings WHERE key LIKE 'bulk_%'").run();

        const freelistBefore = sink.db.query<{ freelist_count: number }, []>('PRAGMA freelist_count').get()?.freelist_count ?? 0;
        expect(freelistBefore).toBeGreaterThan(0);

        const maint = sink.runIdleMaintenance({ maxVacuumPages: 64, checkpointMode: 'PASSIVE' });
        expect(maint.vacuumedPages).toBeGreaterThan(0);
        expect(maint.walCheckpointed).toBe(true);

        const freelistAfter = sink.db.query<{ freelist_count: number }, []>('PRAGMA freelist_count').get()?.freelist_count ?? 0;
        expect(freelistAfter).toBeLessThan(freelistBefore);

        const restartMaint = sink.runIdleMaintenance({ maxVacuumPages: 256, checkpointMode: 'RESTART' });
        expect(restartMaint.walCheckpointed).toBe(true);
      } finally {
        sink.close();
      }

      // DELETE-mode mount skips WAL checkpoint cleanly
      const delPath = join(dir, 'vacuum-delete.db');
      const delSink = new EventSink(delPath, { platform: 'linux', filesystemType: 'virtiofs' });
      try {
        expect(delSink.journalMode).toBe('delete');
        const maint = delSink.runIdleMaintenance({ maxVacuumPages: 32, checkpointMode: 'PASSIVE' });
        expect(maint.walCheckpointed).toBe(false);
      } finally {
        delSink.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('another program that opens and closes the database does not cut the service off from its log', () => {
    const dir = createTempDir('gv-second-program-');
    const path = join(dir, 'goodvibes.db');
    const inAnotherProgram = (): string => Bun.spawnSync([process.execPath, '-e', `
      const db = new (require('bun:sqlite').Database)(${JSON.stringify(path)});
      console.log(db.query("SELECT count(*) AS n FROM settings WHERE key LIKE 'kept_%'").get().n);
      db.close();
    `]).stdout.toString().trim();
    const sink = new EventSink(path);
    try {
      const save = sink.db.query("INSERT INTO settings (key, value_json, updated_at) VALUES (?, '1', 0)");
      save.run('kept_before');
      expect(inAnotherProgram()).toBe('1');
      save.run('kept_after');
      expect(inAnotherProgram()).toBe('2');
    } finally {
      sink.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('what reads first and writes then does not fail when another thread writes in between', () => {
    const dir = createTempDir('gv-second-writer-');
    const path = join(dir, 'goodvibes.db');
    const sink = new EventSink(path);
    const other = new Database(path);
    try {
      const count = sink.db.query<{ n: number }, []>("SELECT count(*) AS n FROM settings WHERE key = 'mine'");
      sink.db.transaction(() => {
        expect(count.get()?.n).toBe(0);
        try {
          other.exec("INSERT INTO settings (key, value_json, updated_at) VALUES ('theirs', '1', 0)");
        } catch { /* it can wait and try again */ }
        sink.db.exec("INSERT INTO settings (key, value_json, updated_at) VALUES ('mine', '1', 0)");
      })();
      expect(count.get()?.n).toBe(1);
    } finally {
      other.close();
      sink.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('event retention & archival: policy validation, cursor monotonicity on empty events, gap accuracy, chunked passes, active-turn exclusion & redacted .jsonl.gz archives', async () => {
    const dir = createTempDir('gv-p4-retention-');
    const outsideDir = createTempDir('gv-p4-outside-');
    try {
      const dbPath = join(dir, 'retention.db');
      const runtimeSecret = ['gv-runtime-secret', 'token', '9876543210'].join('-');
      const sink = new EventSink(dbPath, {
        platform: 'linux',
        filesystemType: 'ext4',
        dataDir: dir,
        secretValuesProvider: () => [runtimeSecret],
      });
      try {
        // Policy validation rejects invalid bounds & escaping archiveDir (lexical and symlink)
        expect(() => sink.setRetentionPolicy({ maxEvents: 999, archiveEnabled: false })).toThrow();
        expect(() => sink.setRetentionPolicy({ maxEvents: 5_000_001, archiveEnabled: false })).toThrow();
        expect(() => sink.setRetentionPolicy({ maxEvents: 1_000, maxAgeDays: 0, archiveEnabled: false })).toThrow();
        expect(() =>
          sink.setRetentionPolicy({
            maxEvents: 1_000,
            archiveEnabled: true,
            archiveDir: join(dir, 'archives', '..', 'escape'),
          }),
        ).toThrow();
        expect(() =>
          sink.setRetentionPolicy({
            maxEvents: 1_000,
            archiveEnabled: true,
            archiveDir: outsideDir,
          }),
        ).toThrow();

        // Symlink inside archives/ pointing outside must also be rejected
        const archivesRoot = join(dir, 'archives');
        sink.setRetentionPolicy({ maxEvents: 1_000, archiveEnabled: true });
        // Ensure archivesRoot exists before placing symlink inside it
        await sink.runEventRetentionPass();
        const escapeLink = join(archivesRoot, 'escape-link');
        if (!existsSync(archivesRoot)) {
          // create via a quick pass or mkdir
          const tempSink = new EventSink(join(archivesRoot, 'touch.db'));
          tempSink.close();
          rmSync(join(archivesRoot, 'touch.db'), { force: true });
        }
        symlinkSync(outsideDir, escapeLink);
        expect(() =>
          sink.setRetentionPolicy({
            maxEvents: 1_000,
            archiveEnabled: true,
            archiveDir: escapeLink,
          }),
        ).toThrow();
        rmSync(escapeLink, { force: true });

        // Set valid retention policy with age cutoff + archival enabled
        const activePolicy = sink.setRetentionPolicy({
          maxEvents: 1_000,
          maxAgeDays: 7,
          archiveEnabled: true,
          archiveDir: join(dir, 'archives', 'events'),
        });
        expect(activePolicy.archiveEnabled).toBe(true);

        const engine = new SessionEngine(sink);
        const proj = engine.upsertProject({ name: 'ret-proj', path: dir });
        const idleSess = engine.createSession({ projectId: proj.id, title: 'Idle Session' });
        const activeTurnSess = engine.createSession({ projectId: proj.id, title: 'Active Turn Session' });
        const streamingMsgSess = engine.createSession({ projectId: proj.id, title: 'Streaming Msg Session' });

        // Mark activeTurnSess as having an active turn (active_turn_id IS NOT NULL)
        sink.commit([
          {
            sessionId: activeTurnSess.id,
            event: {
              type: 'turn.started',
              sessionId: activeTurnSess.id,
              turnId: 'active_turn_1',
              userMessageId: 'u_act_1',
              assistantMessageId: 'a_act_1',
              driverId: 'native',
            },
          },
        ]);

        // Mark streamingMsgSess as idle session record but with a streaming message row
        sink.commit([
          {
            sessionId: streamingMsgSess.id,
            event: {
              type: 'message.upserted',
              message: {
                id: 'msg_still_streaming',
                sessionId: streamingMsgSess.id,
                role: 'assistant',
                content: 'Still streaming partial output',
                deliveryState: 'streaming',
                createdAt: 1000,
                updatedAt: 1000,
              },
            },
          },
        ]);

        // Commit an idle-session event containing a secret value + bearer auth header
        sink.commit([
          {
            sessionId: idleSess.id,
            event: {
              type: 'message.upserted',
              message: {
                id: 'msg_secret_holder',
                sessionId: idleSess.id,
                role: 'assistant',
                content: `Leaked ${runtimeSecret} and Authorization: Bearer supersecrettokenvalue12345`,
                deliveryState: 'sent',
                createdAt: 1000,
                updatedAt: 1000,
              },
            },
          },
        ]);

        // Backdate ALL events to 30 days ago
        const now = Date.now();
        const thirtyDaysAgo = now - 30 * 24 * 60 * 60 * 1000;
        sink.db.query('UPDATE events SET ts = ?').run(thirtyDaysAgo);

        const seqBeforePass = sink.getCurrentSeq();
        const pass1 = await sink.runEventRetentionPass({ nowMs: now });
        expect(pass1.prunedCount).toBeGreaterThan(0);
        expect(pass1.archivedCount).toBe(pass1.prunedCount);
        expect(pass1.skippedActiveTurnCount).toBeGreaterThanOrEqual(2);
        expect(pass1.archiveFile).toBeTruthy();
        // Contiguous retention invariant: archivedThroughSeq MUST stay strictly below the oldest active-turn event!
        const oldestActiveSeq = sink.db.query<{ m: number | null }, [string]>(
          'SELECT MIN(seq) AS m FROM events WHERE session_id = ?',
        ).get(activeTurnSess.id)?.m ?? 0;
        expect(oldestActiveSeq).toBeGreaterThan(0);
        expect(pass1.archivedThroughSeq).toBeLessThan(oldestActiveSeq);
        const activeReplay = sink.readEventsSince(oldestActiveSeq - 1, activeTurnSess.id);
        expect(activeReplay.gap).toBe(false);
        expect(activeReplay.events.some((e) => e.sessionId === activeTurnSess.id)).toBe(true);

        // Active turn & streaming message session events MUST still exist in `events`
        const activeEventsLeft = sink.db.query<{ cnt: number }, [string, string]>(
          'SELECT COUNT(*) AS cnt FROM events WHERE session_id IN (?, ?)',
        ).get(activeTurnSess.id, streamingMsgSess.id)?.cnt ?? 0;
        expect(activeEventsLeft).toBeGreaterThanOrEqual(2);

        // Verify .jsonl.gz archive exists, has 0600 mode (and 0700 dir), contains valid redacted JSONL, and excludes active-turn sessions
        const archivePath = pass1.archiveFile!;
        expect(existsSync(archivePath)).toBe(true);
        if (process.platform !== 'win32') {
          expect(statSync(archivePath).mode & 0o777).toBe(0o600);
          expect(statSync(join(dir, 'archives', 'events')).mode & 0o777).toBe(0o700);
        }
        const decompressed = Buffer.from(Bun.gunzipSync(readFileSync(archivePath))).toString('utf8');
        expect(decompressed).not.toContain(runtimeSecret);
        expect(decompressed).not.toContain('supersecrettokenvalue12345');
        const lines = decompressed.trim().split('\n').map((line) => JSON.parse(line) as { sessionId?: string });
        expect(lines.length).toBe(pass1.archivedCount);
        expect(lines.some((l) => l.sessionId === activeTurnSess.id)).toBe(false);
        expect(lines.some((l) => l.sessionId === streamingMsgSess.id)).toBe(false);

        // Complete the active turn & streaming message so ALL events can be emptied
        sink.commit([
          {
            sessionId: activeTurnSess.id,
            event: {
              type: 'turn.completed',
              sessionId: activeTurnSess.id,
              turnId: 'active_turn_1',
              assistantMessageId: 'a_act_1',
              content: 'done',
            },
          },
          {
            sessionId: streamingMsgSess.id,
            event: {
              type: 'message.upserted',
              message: {
                id: 'msg_still_streaming',
                sessionId: streamingMsgSess.id,
                role: 'assistant',
                content: 'finished',
                deliveryState: 'sent',
                createdAt: 1000,
                updatedAt: 2000,
              },
            },
          },
        ]);

        // A chat that begins to answer while its events are being archived keeps them all
        sink.db.query('UPDATE events SET ts = ?').run(thirtyDaysAgo);
        const eventCount = (): number => sink.db.query<{ cnt: number }, []>('SELECT COUNT(*) AS cnt FROM events').get()?.cnt ?? 0;
        const countBefore = eventCount();
        const overtaken = sink.runEventRetentionPass({ nowMs: now });
        const secondTurn = { sessionId: activeTurnSess.id, turnId: 'active_turn_2', assistantMessageId: 'a_act_2' };
        sink.commit([{ sessionId: activeTurnSess.id, event: { type: 'turn.started', ...secondTurn, userMessageId: 'u_act_2', driverId: 'native' } }]);
        expect(await overtaken).toMatchObject({ prunedCount: 0, archivedCount: 0 });
        expect(eventCount()).toBe(countBefore + 1);
        expect(readdirSync(join(dir, 'archives', 'events'))).toHaveLength(1);
        sink.commit([{ sessionId: activeTurnSess.id, event: { type: 'turn.completed', ...secondTurn, content: 'done' } }]);

        // Also test chunking: insert 1,150 events in a single batch and backdate everything
        const batch = Array.from({ length: 1_150 }, () => ({
          sessionId: idleSess.id,
          event: {
            type: 'settings.updated' as const,
            permissionMode: 'jev-decides' as const,
            defaultDriver: 'native' as const,
            providerDrivers: {},
          },
        }));
        sink.commit(batch);
        sink.db.query('UPDATE events SET ts = ?').run(thirtyDaysAgo);

        const highWaterSeq = sink.getCurrentSeq();
        expect(highWaterSeq).toBeGreaterThan(seqBeforePass + 1_100);

        // First chunked pass MUST prune at most 1,000 rows
        const chunk1 = await sink.runEventRetentionPass({ nowMs: now });
        expect(chunk1.prunedCount).toBe(1_000);

        // Drain remaining rows until events table is completely empty
        let safety = 0;
        while ((sink.db.query<{ cnt: number }, []>('SELECT COUNT(*) AS cnt FROM events').get()?.cnt ?? 0) > 0 && safety < 10) {
          await sink.runEventRetentionPass({ nowMs: now });
          safety += 1;
        }
        expect(sink.db.query<{ cnt: number }, []>('SELECT COUNT(*) AS cnt FROM events').get()?.cnt).toBe(0);

        // CRITICAL cursor monotonicity check: getCurrentSeq() MUST NOT regress to 0 when events is empty!
        expect(sink.getCurrentSeq()).toBe(highWaterSeq);
        expect(sink.getArchivedThroughSeq()).toBe(highWaterSeq);

        // readEventsSince (sync AND async worker) reports accurate gap when sinceSeq < archivedThroughSeq
        expect(sink.readEventsSince(0)).toMatchObject({ gap: true, events: [] });
        expect(sink.readEventsSince(highWaterSeq - 1)).toMatchObject({ gap: true, events: [] });
        expect(sink.readEventsSince(highWaterSeq)).toEqual({ gap: false, events: [], upTo: highWaterSeq });

        expect(await sink.readEventsSinceAsync(0)).toMatchObject({ gap: true, events: [] });
        expect(await sink.readEventsSinceAsync(highWaterSeq - 1)).toMatchObject({ gap: true, events: [] });
        expect(await sink.readEventsSinceAsync(highWaterSeq)).toEqual({ gap: false, events: [], upTo: highWaterSeq });

        engine.dispose();
      } finally {
        sink.close();
      }

      // Reopen DB with empty `events` table: cursor monotonicity & gap detection persist across restart!
      const reopened = new EventSink(dbPath, { platform: 'linux', filesystemType: 'ext4', dataDir: dir });
      try {
        expect(reopened.db.query<{ cnt: number }, []>('SELECT COUNT(*) AS cnt FROM events').get()?.cnt).toBe(0);
        expect(reopened.getCurrentSeq()).toBeGreaterThan(1_100);
        expect(reopened.getArchivedThroughSeq()).toBe(reopened.getCurrentSeq());
        expect(reopened.readEventsSince(0)).toMatchObject({ gap: true, events: [] });
        expect(reopened.readEventsSince(reopened.getCurrentSeq())).toMatchObject({ gap: false, events: [] });
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  test('runSchemaMigrations supports nested transactions via SAVEPOINT, fails closed on disableForeignKeys in tx, and scopes adoptedBaseline per namespace', () => {
    const dir = createTempDir('gv-mig-nested-');
    try {
      const sink = new EventSink(join(dir, 'nested.db'));
      try {
        // Fresh module namespace on an already-migrated core DB MUST report adoptedBaseline === false
        const modMigs: SchemaMigrationSpec[] = [
          {
            version: 1,
            name: 'mod_demo_v1',
            checksumSource: 'CREATE TABLE IF NOT EXISTS mod_demo_items (id TEXT PRIMARY KEY);',
            up: (db) => {
              db.exec('CREATE TABLE IF NOT EXISTS mod_demo_items (id TEXT PRIMARY KEY);');
            },
          },
        ];
        const firstRun = runSchemaMigrations(sink.db, 'mod_demo', modMigs);
        expect(firstRun.adoptedBaseline).toBe(false);
        expect(firstRun.appliedVersions).toEqual([1]);

        // Running migrations inside an existing transaction uses SAVEPOINT cleanly
        const modMigsV2: SchemaMigrationSpec[] = [
          ...modMigs,
          {
            version: 2,
            name: 'mod_demo_v2',
            checksumSource: 'ALTER TABLE mod_demo_items ADD COLUMN note TEXT;',
            up: (db) => {
              db.exec('ALTER TABLE mod_demo_items ADD COLUMN note TEXT;');
            },
          },
        ];
        sink.db.exec('BEGIN IMMEDIATE;');
        try {
          const nestedRes = runSchemaMigrations(sink.db, 'mod_demo', modMigsV2);
          expect(nestedRes.appliedVersions).toEqual([2]);
          sink.db.exec('COMMIT;');
        } catch (err) {
          sink.db.exec('ROLLBACK;');
          throw err;
        }
        expect(getSchemaVersion(sink.db, 'mod_demo')).toBe(2);

        // disableForeignKeys=true inside an active transaction MUST fail closed
        const fkMig: SchemaMigrationSpec[] = [
          ...modMigsV2,
          {
            version: 3,
            name: 'mod_demo_v3_fk',
            checksumSource: 'SELECT 1;',
            disableForeignKeys: true,
            up: () => {},
          },
        ];
        sink.db.exec('BEGIN IMMEDIATE;');
        try {
          expect(() => runSchemaMigrations(sink.db, 'mod_demo', fkMig)).toThrow(SchemaMigrationIntegrityError);
        } finally {
          sink.db.exec('ROLLBACK;');
        }
      } finally {
        sink.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('an update of which a statement in the middle fails leaves nothing behind and says which one it was', () => {
    const db = new Database(':memory:');
    try {
      const update = (version: number, sql: string): SchemaMigrationSpec =>
        ({ version, name: `demo_v${version}`, checksumSource: sql, up: (to) => runStatements(to, sql) });
      const updates = [
        update(1, `
          -- both; of them
          CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL);
          CREATE TABLE log (line TEXT); /* what; was written */
          CREATE TRIGGER noted AFTER INSERT ON notes BEGIN
            INSERT INTO log VALUES ('a; ' || new.body);
            INSERT INTO log SELECT CASE WHEN new.id > 1 THEN 'later;' ELSE 'first' END;
          END;
          INSERT INTO notes VALUES (1, 'it''s; "one"');;
        `),
        update(2, `
          ALTER TABLE log RENAME TO old_log;
          INSERT INTO notes SELECT 1, 'kept private';
          DROP TABLE old_log;
        `),
      ];
      runSchemaMigrations(db, 'demo', updates.slice(0, 1));
      const isAsBefore = (): void => {
        expect(db.query('SELECT line FROM log').values()).toEqual([['a; it\'s; "one"'], ['first']]);
        expect(getSchemaVersion(db, 'demo')).toBe(1);
        expect(db.inTransaction).toBe(false);
      };
      isAsBefore();
      expect(() => runSchemaMigrations(db, 'demo', updates)).toThrow(
        'The database update demo 2 (demo_v2) failed: UNIQUE constraint failed: notes.id (in INSERT INTO notes)',
      );
      isAsBefore();
    } finally {
      db.close();
    }
  });

  test('WAL read worker snapshot consistency, closed-sink async guards, and closeAsync WAL truncation', async () => {
    const dir = createTempDir('gv-wal-worker-hardening-');
    try {
      const dbPath = join(dir, 'wal.db');
      const sink = new EventSink(dbPath, { platform: 'linux', filesystemType: 'ext4', dataDir: dir });
      try {
        const now = Date.now();
        sink.commit([
          { event: { type: 'project.upserted', project: { id: 'p_wal', name: 'WAL', path: dir, createdAt: now, updatedAt: now } } },
          {
            sessionId: 's_wal',
            event: {
              type: 'session.created',
              session: {
                id: 's_wal',
                projectId: 'p_wal',
                title: 'WAL Snapshot Consistency',
                driverId: 'native',
                status: 'idle',
                activeTurnId: null,
                createdAt: now,
                updatedAt: now,
              },
            },
          },
        ]);

        // Rapid concurrent writes alongside worker reads MUST preserve snapshot consistency
        const checks: Array<Promise<void>> = [];
        for (let i = 0; i < 20; i += 1) {
          sink.commit([
            {
              sessionId: 's_wal',
              event: {
                type: 'message.upserted',
                message: {
                  id: `m_wal_${i}`,
                  sessionId: 's_wal',
                  role: 'user',
                  content: `wal msg ${i}`,
                  deliveryState: 'sent',
                  createdAt: now + i,
                  updatedAt: now + i,
                },
              },
            },
          ]);
          checks.push(
            sink.getShellSnapshotAsync().then((snap) => {
              expect(snap.cursor).toBeGreaterThanOrEqual(2);
              expect(snap.sessions.some((s) => s.id === 's_wal')).toBe(true);
            }),
            sink.getSessionDetailAsync('s_wal').then((detail) => {
              expect(detail).toBeDefined();
              expect(detail!.cursor).toBeGreaterThanOrEqual(detail!.messages.length + 2);
            }),
          );
        }
        await Promise.all(checks);
      } finally {
        await sink.closeAsync();
      }

      // Calling ANY *Async method after closeAsync() MUST throw 'EventSink is closed'
      await expect(sink.getShellSnapshotAsync()).rejects.toThrow('EventSink is closed');
      await expect(sink.getSessionDetailAsync('s_wal')).rejects.toThrow('EventSink is closed');
      await expect(sink.readEventsSinceAsync(0)).rejects.toThrow('EventSink is closed');
      await expect(sink.searchSessionsAndMessagesAsync('wal')).rejects.toThrow('EventSink is closed');

      // WAL file must be truncated to 0 bytes (or removed) after closeAsync
      const walPath = `${dbPath}-wal`;
      if (existsSync(walPath)) {
        expect(statSync(walPath).size).toBe(0);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
