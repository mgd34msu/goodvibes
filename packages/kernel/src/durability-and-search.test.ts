import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AttachmentRecord } from '@goodvibes/contracts';
import {
  buildFts5MatchQuery,
  detectFilesystemTypeForPath,
  EventSink,
  isWalUnsafeFilesystem,
  parseProcMountInfo,
  SessionEngine,
  SqliteReadWorkerClient,
  TableReads,
  type OutboxRow,
} from './index.ts';

function createTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

const SAMPLE_MOUNTINFO = [
  '32 2 0:29 /@ / rw,relatime shared:1 - btrfs /dev/mapper/root rw,compress=zstd:3',
  '50 32 8:1 / /home rw,relatime shared:10 - ext4 /dev/sda1 rw',
  '61 32 0:42 / /mnt/vm-share rw,relatime - virtiofs hostshare rw',
  '62 32 0:43 / /mnt/plan9 rw,relatime - 9p2000 share9p rw',
  '63 32 0:44 / /mnt/nfs-data rw,relatime - nfs4 10.0.0.1:/export rw',
  '64 32 0:45 / /mnt/win-cifs rw,relatime - cifs //srv/share rw',
  '65 32 0:46 / /mnt/smb-dir rw,relatime - smb3 //srv/smb rw',
  '66 32 0:47 / /mnt/remote\\040ssh rw,relatime - fuse.sshfs user@host:/dir rw',
  '67 32 0:48 / /mnt/mac-vol rw,relatime - apfs /dev/disk1s1 rw',
  '68 61 8:2 / /mnt/vm-share/local-ext4 rw,relatime - ext4 /dev/sdb1 rw',
].join('\n');

describe('Section 10 kernel durability, outbox fencing, attachments, tree forks & FTS5 search', () => {
  test('/proc/self/mountinfo parser detects unsafe VM/network filesystems and refuses WAL for fresh DBs without live-downgrading existing WAL DBs', () => {
    const entries = parseProcMountInfo(SAMPLE_MOUNTINFO);
    expect(entries.length).toBe(10);
    expect(entries.find((e) => e.mountPoint === '/mnt/remote ssh')?.fsType).toBe('fuse.sshfs');

    // Deepest-prefix mountpoint matching
    expect(detectFilesystemTypeForPath('/var/lib/goodvibes/v4/goodvibes.db', { mountInfoContent: SAMPLE_MOUNTINFO, skipRealpath: true })).toBe('btrfs');
    expect(detectFilesystemTypeForPath('/home/alice/.goodvibes/v4/goodvibes.db', { mountInfoContent: SAMPLE_MOUNTINFO, skipRealpath: true })).toBe('ext4');
    expect(detectFilesystemTypeForPath('/mnt/vm-share/goodvibes.db', { mountInfoContent: SAMPLE_MOUNTINFO, skipRealpath: true })).toBe('virtiofs');
    expect(detectFilesystemTypeForPath('/mnt/vm-share/local-ext4/goodvibes.db', { mountInfoContent: SAMPLE_MOUNTINFO, skipRealpath: true })).toBe('ext4');
    expect(detectFilesystemTypeForPath('/mnt/plan9/sub/goodvibes.db', { mountInfoContent: SAMPLE_MOUNTINFO, skipRealpath: true })).toBe('9p2000');
    expect(detectFilesystemTypeForPath('/mnt/nfs-data/goodvibes.db', { mountInfoContent: SAMPLE_MOUNTINFO, skipRealpath: true })).toBe('nfs4');
    expect(detectFilesystemTypeForPath('/mnt/win-cifs/goodvibes.db', { mountInfoContent: SAMPLE_MOUNTINFO, skipRealpath: true })).toBe('cifs');
    expect(detectFilesystemTypeForPath('/mnt/smb-dir/goodvibes.db', { mountInfoContent: SAMPLE_MOUNTINFO, skipRealpath: true })).toBe('smb3');
    expect(detectFilesystemTypeForPath('/mnt/remote ssh/goodvibes.db', { mountInfoContent: SAMPLE_MOUNTINFO, skipRealpath: true })).toBe('fuse.sshfs');
    expect(detectFilesystemTypeForPath('/mnt/mac-vol/goodvibes.db', { mountInfoContent: SAMPLE_MOUNTINFO, skipRealpath: true })).toBe('apfs');

    // Unsafe filesystem classification
    for (const unsafe of ['virtiofs', '9p', '9p2000', 'nfs', 'nfs4', 'cifs', 'smb', 'smb3', 'sshfs', 'fuse.sshfs']) {
      expect(isWalUnsafeFilesystem(unsafe)).toBe(true);
    }
    for (const safe of ['ext4', 'btrfs', 'xfs', 'apfs', 'tmpfs', 'zfs', null, undefined]) {
      expect(isWalUnsafeFilesystem(safe)).toBe(false);
    }

    const dir = createTempDir('gv-durability-fs-');
    try {
      // Fresh DB on Linux + virtiofs/nfs/9p uses DELETE journal mode
      for (const fsType of ['virtiofs', 'nfs4', '9p', 'cifs', 'smb3', 'fuse.sshfs']) {
        const dbPath = join(dir, `fresh-${fsType.replace(/[^a-z0-9]/gi, '_')}.db`);
        const sink = new EventSink(dbPath, { platform: 'linux', filesystemType: fsType });
        try {
          expect(sink.journalMode).toBe('delete');
          expect(sink.synchronousMode).toBe('FULL');
          expect(sink.getDiagnostics().journalMode).toBe('delete');
          expect(sink.getDiagnostics().synchronousMode).toBe('FULL');
          expect(sink.getDiagnostics().filesystemType).toBe(fsType);
          expect(sink.getDiagnostics().integrityWarning).toBeNull();
          const syncRow = sink.db.query<{ synchronous: number }, []>('PRAGMA synchronous').get();
          expect(syncRow?.synchronous).toBe(2); // FULL
          expect(existsSync(`${dbPath}-wal`)).toBe(false);
        } finally {
          sink.close();
        }
      }

      // Fresh DB on Linux + ext4 / btrfs / apfs uses WAL journal mode
      for (const fsType of ['ext4', 'btrfs', 'apfs']) {
        const dbPath = join(dir, `safe-${fsType}.db`);
        const sink = new EventSink(dbPath, { platform: 'linux', filesystemType: fsType });
        try {
          expect(sink.journalMode).toBe('wal');
          expect(sink.synchronousMode).toBe('NORMAL');
          expect(sink.getDiagnostics().journalMode).toBe('wal');
          expect(sink.getDiagnostics().synchronousMode).toBe('NORMAL');
          expect(sink.getDiagnostics().checkpointFullfsync).toBe(false);
          expect(sink.getDiagnostics().integrityWarning).toBeNull();
          const syncRow = sink.db.query<{ synchronous: number }, []>('PRAGMA synchronous').get();
          expect(syncRow?.synchronous).toBe(1); // NORMAL
          sink.setSetting('wal_check', 'persisted');
        } finally {
          sink.close();
        }
        // WAL checkpoint(TRUNCATE) on close leaves -wal absent or 0 bytes
        const walFile = `${dbPath}-wal`;
        expect(!existsSync(walFile) || Bun.file(walFile).size === 0).toBe(true);
      }

      // Already-existing WAL DB is NOT live-downgraded when later opened on virtiofs
      const existingWalPath = join(dir, 'existing-wal.db');
      const walSink1 = new EventSink(existingWalPath, { platform: 'linux', filesystemType: 'ext4' });
      expect(walSink1.journalMode).toBe('wal');
      walSink1.setSetting('marker', 'wal-created');
      walSink1.close();

      const walSink2 = new EventSink(existingWalPath, { platform: 'linux', filesystemType: 'virtiofs' });
      try {
        expect(walSink2.journalMode).toBe('wal');
        expect(walSink2.getSetting('marker', '')).toBe('wal-created');
      } finally {
        walSink2.close();
      }

      // macOS enables PRAGMA checkpoint_fullfsync = ON alongside WAL
      const darwinPath = join(dir, 'darwin-wal.db');
      const darwinSink = new EventSink(darwinPath, { platform: 'darwin', filesystemType: 'apfs' });
      try {
        expect(darwinSink.journalMode).toBe('wal');
        expect(darwinSink.getDiagnostics().checkpointFullfsync).toBe(true);
        const pragma = darwinSink.db.query<{ checkpoint_fullfsync: number }, []>('PRAGMA checkpoint_fullfsync').get();
        expect(pragma?.checkpoint_fullfsync).toBe(1);
      } finally {
        darwinSink.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a message stored before the database is looked at is not taken for damage', async () => {
    const dir = createTempDir('gv-durability-check-');
    const dbPath = join(dir, 'written.db');
    const sink = new EventSink(dbPath);
    const thread = new SqliteReadWorkerClient(dbPath);
    try {
      const engine = new SessionEngine(sink);
      const session = engine.createSession({ projectId: engine.upsertProject({ name: 'p', path: dir }).id, title: 't' });
      sink.appendMessage({ id: 'before', sessionId: session.id, role: 'user', content: 'one', deliveryState: 'sent' });
      await thread.tornTexts();
      sink.appendMessage({ id: 'since', sessionId: session.id, role: 'user', content: 'two', deliveryState: 'sent' });
      expect(await thread.quickCheck()).toBe('ok');
      engine.dispose();
    } finally {
      thread.close();
      sink.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('runtime_epoch increments monotonically; REPLAY_SAFE requeues while PROCESS_BOUND fences to unknown with requeue/abandon resolution', async () => {
    const dir = createTempDir('gv-durability-epoch-');
    const dbPath = join(dir, 'epoch.db');
    try {
      // Boot 1 (epoch 1): claim both a replay_safe effect and two process_bound effects (one custom, one run_turn), then simulate crash
      const sink1 = new EventSink(dbPath);
      expect(sink1.getRuntimeEpoch()).toBe(1);
      const engine1 = new SessionEngine(sink1);
      const proj = engine1.upsertProject({ name: 'epoch-proj', path: dir });
      const sess = engine1.createSession({ projectId: proj.id, title: 'Crash Session' });

      const started = engine1.sendMessage(sess.id, 'Run side effect');
      expect(started.turnId).toBeTruthy();

      const replaySafeId = sink1.enqueueOutboxEffect({
        kind: 'index.refresh',
        sessionId: sess.id,
        replayClass: 'replay_safe',
        payload: { sessionId: sess.id, tag: 'safe-1' },
      });
      const processBoundCustomId = sink1.enqueueOutboxEffect({
        kind: 'webhook.notify',
        sessionId: sess.id,
        replayClass: 'process_bound',
        payload: { sessionId: sess.id, tag: 'bound-1' },
      });

      // Claim all 3 rows in epoch 1 so they are left in `status = 'running', owner_epoch = 1`
      const claimed = sink1.claimPendingOutbox(10);
      expect(claimed.length).toBe(3);
      for (const row of claimed) {
        expect(row.ownerEpoch).toBe(1);
      }
      const turnRow = claimed.find((r) => r.kind === 'run_turn')!;
      expect(turnRow.replayClass).toBe('process_bound');
      expect(turnRow.sessionId).toBe(sess.id);

      engine1.dispose();
      sink1.close();

      // Boot 2 (epoch 2): recoverInterruptedWork requeues replay_safe and fences process_bound to unknown
      const sink2 = new EventSink(dbPath);
      expect(sink2.getRuntimeEpoch()).toBe(2);
      const engine2 = new SessionEngine(sink2);
      try {
        const recovery = sink2.recoverInterruptedWork();
        expect(recovery.recoveredSessions).toBe(1);
        expect(recovery.requeuedOutbox).toBe(1);
        expect(recovery.unknownOutbox).toBe(2);
        expect(recovery.recoveredOutbox).toBe(3);

        // replay_safe row is back in pending (not in unknown)
        const unknownRows = engine2.listUnknownOutboxRows();
        expect(unknownRows.map((r) => r.id).sort((a, b) => a - b)).toEqual(
          [processBoundCustomId, turnRow.id].sort((a, b) => a - b),
        );
        expect(unknownRows.some((r) => r.id === replaySafeId)).toBe(false);

        // Claiming pending yields ONLY the replay_safe row with ownerEpoch === 2
        const reclaimed = sink2.claimPendingOutbox(10);
        expect(reclaimed.map((r) => r.id)).toEqual([replaySafeId]);
        expect(reclaimed[0]?.ownerEpoch).toBe(2);

        // Current-epoch running row is fenced and NOT touched by a second recoverInterruptedWork call
        const recoverySameEpoch = sink2.recoverInterruptedWork();
        expect(recoverySameEpoch.recoveredOutbox).toBe(0);
        sink2.markOutboxDone(replaySafeId);

        // Resolve custom process_bound row via 'abandon'
        expect(engine2.resolveUnknownOutboxRow(processBoundCustomId, 'abandon')).toBe(true);
        expect(engine2.resolveUnknownOutboxRow(processBoundCustomId, 'abandon')).toBe(false);
        expect(engine2.listUnknownOutboxRows().map((r) => r.id)).toEqual([turnRow.id]);
        expect(sink2.listDeadLetterOutbox().length).toBe(0);

        // Resolve run_turn row via 'requeue' — re-arms session and executes the turn!
        let replayedPrompt = '';
        let resolveTurnDone!: () => void;
        const turnDone = new Promise<void>((r) => { resolveTurnDone = r; });
        engine2.setTurnExecutor(async (ctx) => {
          replayedPrompt = ctx.prompt;
          engine2.settleTurnCompleted(ctx.session.id, ctx.turnId, ctx.assistantMessageId, 'replayed-after-unknown');
          resolveTurnDone();
        });
        expect(engine2.resolveUnknownOutboxRow(turnRow.id, 'requeue')).toBe(true);
        await turnDone;
        expect(replayedPrompt).toBe('Run side effect');
        expect(engine2.listUnknownOutboxRows().length).toBe(0);
        expect(sink2.listMessages(sess.id).some((m) => m.content === 'replayed-after-unknown')).toBe(true);
      } finally {
        engine2.dispose();
        sink2.close();
      }

      // Boot 3 (epoch 3): verify epoch keeps incrementing
      const sink3 = new EventSink(dbPath);
      try {
        expect(sink3.getRuntimeEpoch()).toBe(3);
      } finally {
        sink3.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('extensible outbox handlers execute, retry/dead-letter unregistered kinds, and session.deleted cleans up via indexed session_id', async () => {
    const sink = new EventSink(':memory:');
    const engine = new SessionEngine(sink);
    try {
      engine.configureOutboxWorker({ maxConcurrentEffects: 4, retryBaseMs: 0, retryMaxMs: 0 });
      const proj = engine.upsertProject({ name: 'ext-outbox', path: '/tmp/ext-outbox' });
      const sess = engine.createSession({ projectId: proj.id, title: 'Outbox Session' });

      // Cannot override built-in run_turn
      expect(() => engine.registerOutboxHandler('run_turn', async () => {})).toThrow(/built-in/i);

      // Custom handler executes cleanly without needing a turnExecutor
      const handled: OutboxRow[] = [];
      let resolveHandled!: () => void;
      const handledDone = new Promise<void>((r) => { resolveHandled = r; });
      const disposeHandler = engine.registerOutboxHandler(
        'audit.emit',
        async (row) => {
          handled.push(row);
          resolveHandled();
        },
        { replayClass: 'replay_safe' },
      );

      const effectId = engine.enqueueOutboxEffect(
        'audit.emit',
        { action: 'deployed', sessionId: sess.id },
        { sessionId: sess.id },
      );
      await handledDone;
      expect(handled.length).toBe(1);
      expect(handled[0]?.id).toBe(effectId);
      expect(handled[0]?.replayClass).toBe('replay_safe');
      expect(handled[0]?.sessionId).toBe(sess.id);
      expect(handled[0]?.payload).toEqual({ action: 'deployed', sessionId: sess.id });

      // Unregister handler -> subsequent effect retries and dead-letters clearly
      disposeHandler();
      expect(engine.unregisterOutboxHandler('audit.emit')).toBe(false);
      const missingId = engine.enqueueOutboxEffect('unregistered.effect', { foo: 1 }, { maxAttempts: 2 });

      // Drain microtasks deterministically until dead-lettered (retryBaseMs: 0)
      for (let i = 0; i < 20 && sink.listDeadLetterOutbox().length === 0; i += 1) {
        await Promise.resolve();
      }
      const dlq = sink.listDeadLetterOutbox();
      expect(dlq.length).toBe(1);
      expect(dlq[0]?.id).toBe(missingId);
      expect(dlq[0]?.attempts).toBe(2);
      expect(dlq[0]?.lastError).toContain('No outbox handler registered for kind "unregistered.effect"');

      // session.deleted cleans up pending, dead_letter, and unknown rows via indexed session_id AND legacy payload_json
      const sessToDelete = engine.createSession({ projectId: proj.id, title: 'Delete Outbox Cleanup' });
      const keepSess = engine.createSession({ projectId: proj.id, title: 'Keep Outbox' });

      // Indexed row (payload does NOT contain sessionId, only session_id column does!)
      const indexedRowId = sink.enqueueOutboxEffect({
        kind: 'custom.cleanup',
        sessionId: sessToDelete.id,
        payload: { opaque: true },
      });
      // Legacy row with NULL session_id and sessionId in payload_json
      const legacyRowId = Number(
        sink.db.query(
          "INSERT INTO outbox (event_seq, kind, payload_json, session_id, replay_class, status, attempts, next_attempt_at, max_attempts, created_at) VALUES (0, 'legacy.op', ?, NULL, 'process_bound', 'pending', 0, 0, 3, ?)",
        ).run(JSON.stringify({ sessionId: sessToDelete.id }), Date.now()).lastInsertRowid,
      );
      // Unknown row belonging to deleted session
      const unknownRowId = Number(
        sink.db.query(
          "INSERT INTO outbox (event_seq, kind, payload_json, session_id, replay_class, status, attempts, next_attempt_at, max_attempts, created_at) VALUES (0, 'run_turn', '{}', ?, 'process_bound', 'unknown', 1, 0, 3, ?)",
        ).run(sessToDelete.id, Date.now()).lastInsertRowid,
      );
      // Unrelated session's row must survive
      const unrelatedRowId = sink.enqueueOutboxEffect({
        kind: 'custom.keep',
        sessionId: keepSess.id,
        payload: { keep: true },
      });

      engine.deleteSession(sessToDelete.id);

      const remainingIds = sink.db.query<{ id: number }, []>('SELECT id FROM outbox').all().map((r) => r.id);
      expect(remainingIds).not.toContain(indexedRowId);
      expect(remainingIds).not.toContain(legacyRowId);
      expect(remainingIds).not.toContain(unknownRowId);
      expect(remainingIds).toContain(unrelatedRowId);
    } finally {
      engine.dispose();
      sink.close();
    }
  });

  test('queued_messages attachments persist across EventSink + SessionEngine close/reopen restart and hydrate on dequeue', async () => {
    const dir = createTempDir('gv-durability-queue-att-');
    const dbPath = join(dir, 'queue-att.db');
    const att1: AttachmentRecord = {
      id: 'att-img-1',
      name: 'diagram.png',
      mimeType: 'image/png',
      sizeBytes: 128,
      dataBase64: 'iVBORw0KGgo=',
    };
    const att2: AttachmentRecord = {
      id: 'att-log-2',
      name: 'trace.log',
      mimeType: 'text/plain',
      sizeBytes: 64,
      path: '/tmp/trace.log',
    };
    try {
      // Boot 1: start Turn 1, then enqueue Turn 2 with attachments while running
      const sink1 = new EventSink(dbPath);
      const engine1 = new SessionEngine(sink1);
      const proj = engine1.upsertProject({ name: 'att-proj', path: dir });
      const sess = engine1.createSession({ projectId: proj.id, title: 'Attachment Restart Session' });

      const t1 = engine1.sendMessage(sess.id, 'First turn');
      expect(t1.queued).toBe(false);
      // Mark Turn 1's run_turn outbox row as claimed in-flight under Boot 1's epoch so Boot 2's
      // recoverInterruptedWork() treats it as an interrupted executing turn (not an unstarted pending turn).
      sink1.db.query("UPDATE outbox SET status = 'running', owner_epoch = ? WHERE kind = 'run_turn' AND session_id = ?")
        .run(sink1.getDiagnostics().runtimeEpoch, sess.id);

      const q2 = engine1.sendMessage(sess.id, 'Queued follow-up with files', { attachments: [att1, att2] });
      expect(q2.queued).toBe(true);
      expect(sink1.listQueued(sess.id)[0]?.attachments).toEqual([att1, att2]);
      expect(sink1.getQueuedAttachments(q2.messageId)).toEqual([att1, att2]);
      // queue.enqueued event in WAL/WS stream carries attachment metadata
      const enqueuedEnv = sink1.readEventsSince(0, sess.id).events.find((e) => e.event.type === 'queue.enqueued');
      expect(enqueuedEnv?.event.type === 'queue.enqueued' ? enqueuedEnv.event.item.attachments : undefined).toEqual([att1, att2]);

      // Close completely — simulating full daemon restart (any in-memory Map would be wiped!)
      engine1.dispose();
      sink1.close();

      // Boot 2: reopen DB, recover interrupted turn, verify attachments survived & hydrate when dequeued
      const sink2 = new EventSink(dbPath);
      sink2.recoverInterruptedWork();
      const engine2 = new SessionEngine(sink2);
      try {
        const queuedAfterRestart = sink2.listQueued(sess.id);
        expect(queuedAfterRestart.length).toBe(1);
        expect(queuedAfterRestart[0]?.id).toBe(q2.messageId);
        expect(queuedAfterRestart[0]?.content).toBe('Queued follow-up with files');
        expect(queuedAfterRestart[0]?.attachments).toEqual([att1, att2]);

        let deliveredAttachments: readonly AttachmentRecord[] | undefined;
        let resolveDequeued!: () => void;
        const dequeuedDone = new Promise<void>((r) => { resolveDequeued = r; });
        engine2.setTurnExecutor(async (ctx) => {
          deliveredAttachments = ctx.attachments;
          engine2.settleTurnCompleted(ctx.session.id, ctx.turnId, ctx.assistantMessageId, 'Processed attachments');
          resolveDequeued();
        });

        expect(engine2.drainSessionQueue(sess.id)).toBe(true);
        await dequeuedDone;

        expect(deliveredAttachments).toEqual([att1, att2]);
        const userMsg = sink2.listMessages(sess.id).find((m) => m.id === q2.messageId);
        expect(userMsg?.attachments).toEqual([att1, att2]);
        expect(sink2.listQueued(sess.id).length).toBe(0);
      } finally {
        engine2.dispose();
        sink2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('multi-level forkSession preserves true ancestor tree lineage (A -> B -> C) and supports worktreePath/branchName overrides', async () => {
    const sink = new EventSink(':memory:');
    const engine = new SessionEngine(sink);
    try {
      const proj = engine.upsertProject({ name: 'tree-proj', path: '/tmp/tree-proj' });
      const sessA = engine.createSession({
        projectId: proj.id,
        title: 'Root A',
        worktreePath: '/tmp/wt-a',
        branchName: 'main',
      });
      const sessB = await engine.forkSession(sessA.id, { title: 'Fork B' });
      expect(sessB.parentSessionId).toBe(sessA.id);
      // Inherits worktree/branch when not overridden
      expect(sessB.worktreePath).toBe('/tmp/wt-a');
      expect(sessB.branchName).toBe('main');

      // Fork-of-fork preserves C.parentSessionId === B.id (NOT flattened to A.id!)
      const sessC = await engine.forkSession(sessB.id, {
        title: 'Fork C',
        worktreePath: '/tmp/wt-c-isolated',
        branchName: 'feat/fork-c',
      });
      expect(sessC.parentSessionId).toBe(sessB.id);
      expect(sessC.parentSessionId).not.toBe(sessA.id);
      expect(sessC.worktreePath).toBe('/tmp/wt-c-isolated');
      expect(sessC.branchName).toBe('feat/fork-c');

      // Verify persisted in SQLite
      const reloadedC = sink.getSession(sessC.id);
      expect(reloadedC?.parentSessionId).toBe(sessB.id);
      expect(reloadedC?.worktreePath).toBe('/tmp/wt-c-isolated');
      expect(reloadedC?.branchName).toBe('feat/fork-c');
    } finally {
      engine.dispose();
      sink.close();
    }
  });

  test('FTS5 searchSessionsAndMessages handles multi-word tokens, bm25 ranking, zero streaming write amplification, punctuation, quotes, updates, deletes, legacy backfill, and fail-open corruption fallback', async () => {
    expect(buildFts5MatchQuery('hello world')).toBe('"hello"* AND "world"*');
    expect(buildFts5MatchQuery('say "hi" OR NOT (x:y)')).toBe('"say"* AND """hi"""* AND "OR"* AND "NOT"* AND "(x:y)"*');
    expect(buildFts5MatchQuery('foo --- bar')).toBe('"foo"* AND "bar"*');
    expect(buildFts5MatchQuery('---')).toBeNull();
    expect(buildFts5MatchQuery('   ')).toBeNull();

    const dir = createTempDir('gv-durability-fts5-');
    const dbPath = join(dir, 'fts5.db');
    try {
      // 1. Pre-FTS5 legacy database upgrade backfill
      const legacyDb = new Database(dbPath);
      legacyDb.exec(`
        CREATE TABLE sessions (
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
        CREATE TABLE messages (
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
        CREATE TABLE outbox (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          event_seq INTEGER NOT NULL,
          kind TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          attempts INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL
        );
        CREATE TABLE queued_messages (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          content TEXT NOT NULL,
          position INTEGER NOT NULL,
          created_at INTEGER NOT NULL
        );
      `);
      legacyDb.query(
        "INSERT INTO sessions (id, project_id, title, driver_id, status, active_turn_id, created_at, updated_at) VALUES ('s-legacy', 'p1', 'Legacy Auth Migration', 'native', 'idle', NULL, 100, 100)",
      ).run();
      legacyDb.query(
        "INSERT INTO messages (id, session_id, role, content, delivery_state, created_at, updated_at) VALUES ('m-legacy', 's-legacy', 'assistant', 'Backfilled legacy telemetry token', 'sent', 100, 100)",
      ).run();
      legacyDb.close();

      // Opening EventSink runs additive migrations; the one-time FTS5 backfill runs beside it, and searches find everything before it is done
      const sink = new EventSink(dbPath);
      const engine = new SessionEngine(sink);
      try {
        expect(sink.searchSessionsAndMessages('telemetry').messages.map((m) => m.message.id)).toEqual(['m-legacy']);
        await sink.fillSearchIndex();
        expect(sink.getDiagnostics().fts5Enabled).toBe(true);
        const backfillHit = sink.searchSessionsAndMessages('telemetry');
        expect(backfillHit.messages.map((m) => m.message.id)).toEqual(['m-legacy']);

        // 2. Insert new messages with punctuation, quotes, and FTS5 operator words
        const proj = engine.upsertProject({ name: 'search-proj', path: dir });
        const sess = engine.createSession({ projectId: proj.id, title: 'Parser Error Investigation' });
        const msgId = 'm-punct-1';
        sink.commit([{
          sessionId: sess.id,
          event: {
            type: 'message.upserted',
            message: {
              id: msgId,
              sessionId: sess.id,
              role: 'assistant',
              content: 'Error: foo/bar (baz) said "hello world" OR NOT -flag:123 ===',
              deliveryState: 'sent',
              createdAt: 200,
              updatedAt: 200,
            },
          },
        }]);

        // Title + content combined search
        const titleHit = sink.searchSessionsAndMessages('Investigation');
        expect(titleHit.sessions.map((s) => s.id)).toContain(sess.id);

        // Phrase + punctuation + quotes + operators all match safely without FTS5 syntax errors
        expect(sink.searchSessionsAndMessages('Error: foo/bar').messages.map((m) => m.message.id)).toEqual([msgId]);
        expect(sink.searchSessionsAndMessages('"hello world"').messages.map((m) => m.message.id)).toEqual([msgId]);
        expect(sink.searchSessionsAndMessages('OR NOT').messages.map((m) => m.message.id)).toEqual([msgId]);
        expect(sink.searchSessionsAndMessages('-flag:123').messages.map((m) => m.message.id)).toEqual([msgId]);
        expect(sink.searchSessionsAndMessages('(baz)').messages.map((m) => m.message.id)).toEqual([msgId]);
        // Pure punctuation query falls back cleanly without throwing
        expect(sink.searchSessionsAndMessages('===').messages.map((m) => m.message.id)).toEqual([msgId]);

        // 2b. Non-contiguous multi-word FTS5 query + BM25 relevance ranking (higher relevance beats newer weaker hit)
        sink.commit([
          {
            sessionId: sess.id,
            event: {
              type: 'message.upserted',
              message: {
                id: 'm-bm25-strong',
                sessionId: sess.id,
                role: 'assistant',
                content: 'nebula nebula nebula bridge across distant pulsar pulsar',
                deliveryState: 'sent',
                createdAt: 210,
                updatedAt: 210,
              },
            },
          },
          {
            sessionId: sess.id,
            event: {
              type: 'message.upserted',
              message: {
                id: 'm-bm25-weak-newer',
                sessionId: sess.id,
                role: 'assistant',
                content: 'nebula mentioned once with many filler words alpha beta gamma delta epsilon zeta eta theta iota kappa pulsar',
                deliveryState: 'sent',
                createdAt: 220,
                updatedAt: 220,
              },
            },
          },
        ]);
        const rankedHits = sink.searchSessionsAndMessages('nebula pulsar').messages.map((m) => m.message.id);
        expect(rankedHits).toEqual(['m-bm25-strong', 'm-bm25-weak-newer']);

        // 2c. Streaming deltas MUST NOT index into messages_fts until turn settlement (eliminating 50ms write amplification),
        //     AND genuine zero-hit FTS5 queries MUST NOT fall back to full-table INSTR scan!
        const streamTurn = engine.sendMessage(sess.id, 'Start streaming turn');
        expect(streamTurn.queued).toBe(false);
        const streamAsst = sink.listMessages(sess.id).find((m) => m.turnId === streamTurn.turnId && m.role === 'assistant')!;
        sink.emitStreamingDelta({
          type: 'turn.delta',
          sessionId: sess.id,
          turnId: streamTurn.turnId!,
          assistantMessageId: streamAsst.id,
          delta: 'streaming_only_quasar_token ',
        });
        sink.flushStreamingDeltas();
        sink.emitStreamingDelta({
          type: 'turn.delta',
          sessionId: sess.id,
          turnId: streamTurn.turnId!,
          assistantMessageId: streamAsst.id,
          delta: 'more_streaming_text',
        });
        sink.flushStreamingDeltas();
        const ftsWhileStreaming = sink.db.query<{ c: number }, [string]>(
          'SELECT COUNT(*) AS c FROM messages_fts WHERE message_id = ?',
        ).get(streamAsst.id)?.c ?? -1;
        expect(ftsWhileStreaming).toBe(0);

        // Once settled, trg_messages_fts_au indexes the final settled message once!
        engine.settleTurnCompleted(
          sess.id,
          streamTurn.turnId!,
          streamAsst.id,
          'settled_quasar_token final answer',
        );
        const ftsAfterSettle = sink.db.query<{ c: number }, [string]>(
          'SELECT COUNT(*) AS c FROM messages_fts WHERE message_id = ?',
        ).get(streamAsst.id)?.c ?? -1;
        expect(ftsAfterSettle).toBe(1);
        expect(sink.searchSessionsAndMessages('settled_quasar_token answer').messages.map((m) => m.message.id)).toEqual([streamAsst.id]);
        // Genuine zero-hit FTS5 query (mid-token substring 'uasa' inside 'quasar' which INSTR would match)
        // MUST NOT fall back to full-table INSTR scan when FTS5 is healthy!
        expect(sink.searchSessionsAndMessages('uasa').messages).toEqual([]);

        // 3. UPDATE sync trigger: updating content updates FTS5 index
        sink.commit([{
          sessionId: sess.id,
          event: {
            type: 'message.upserted',
            message: {
              id: msgId,
              sessionId: sess.id,
              role: 'assistant',
              content: 'Updated quantum checksum verified',
              deliveryState: 'sent',
              createdAt: 200,
              updatedAt: 250,
            },
          },
        }]);
        expect(sink.searchSessionsAndMessages('foo/bar').messages.length).toBe(0);
        expect(sink.searchSessionsAndMessages('quantum checksum').messages.map((m) => m.message.id)).toEqual([msgId]);

        // 4. DELETE sync trigger: deleting session removes FTS5 entries
        const tempSess = engine.createSession({ projectId: proj.id, title: 'Ephemeral' });
        sink.commit([{
          sessionId: tempSess.id,
          event: {
            type: 'message.upserted',
            message: {
              id: 'm-ephemeral',
              sessionId: tempSess.id,
              role: 'user',
              content: 'Unique ephemeral xylophone phrase',
              deliveryState: 'sent',
              createdAt: 300,
              updatedAt: 300,
            },
          },
        }]);
        expect(sink.searchSessionsAndMessages('xylophone').messages.length).toBe(1);
        engine.deleteSession(tempSess.id);
        expect(sink.searchSessionsAndMessages('xylophone').messages.length).toBe(0);

        // 5. Fail-open corruption handling: drop messages_fts and verify search + subsequent writes still succeed
        sink.db.exec('DROP TABLE messages_fts');
        const fallbackRes = sink.searchSessionsAndMessages('quantum checksum');
        expect(fallbackRes.messages.map((m) => m.message.id)).toEqual([msgId]);
        expect(sink.getDiagnostics().fts5Enabled).toBe(false);

        // Writes continue fail-open after broken triggers are disabled
        sink.commit([{
          sessionId: sess.id,
          event: {
            type: 'message.upserted',
            message: {
              id: 'm-after-corrupt',
              sessionId: sess.id,
              role: 'user',
              content: 'Message written after FTS5 fallback',
              deliveryState: 'sent',
              createdAt: 400,
              updatedAt: 400,
            },
          },
        }]);
        expect(sink.searchSessionsAndMessages('after FTS5 fallback').messages.map((m) => m.message.id)).toEqual(['m-after-corrupt']);
      } finally {
        engine.dispose();
        sink.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a module gets the same rows from its table whether it is small and read here or large and read in a thread', async () => {
    const dir = createTempDir('goodvibes-table-reads-');
    const sink = new EventSink(join(dir, 'state.db'));
    try {
      sink.db.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, text TEXT, size REAL)');
      const reads = new TableReads(sink.db, 'notes', (sql, params, signal) => sink.readApart(sql, params, signal));
      const add = sink.db.query(`
        WITH RECURSIVE n(i) AS (SELECT ? UNION ALL SELECT i + 1 FROM n WHERE i < ?)
        INSERT INTO notes SELECT i, 'line ' || i || char(10) || '"ü日' || printf('%.*c', i % 300, 'x'), nullif(i % 3, 0) / 2.0 FROM n`);
      const sql = 'SELECT * FROM notes WHERE id > ? ORDER BY id DESC';
      for (const [from, to] of [[1, 100], [101, 6_000]] as const) {
        add.run(from, to);
        expect([...await reads.rows(sql, [2])]).toEqual(sink.db.query(sql).all(2));
        expect([...await reads.rows(sql, [to])]).toEqual([]);
        expect(sink.isReadWorkerRunning()).toBe(to > 100);
      }
      expect(await reads.rows('SELECT * FROM nowhere', []).catch(String)).toContain('nowhere');
      expect(await reads.rows(sql, [2], AbortSignal.abort()).catch(String)).toContain('AbortError');
    } finally {
      await sink.closeAsync();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
