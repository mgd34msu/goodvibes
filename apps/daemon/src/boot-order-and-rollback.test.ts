import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineModule } from '@goodvibes/contracts';
import type { AgentDriver } from '@goodvibes/driver-core';
import { EventSink, SessionEngine } from '@goodvibes/kernel';
import { BootRollbackCoordinator, DEFAULT_BOOT_STABILITY_WINDOW_MS, writePreviousVersionSidecar } from './boot-rollback.ts';
import { DAEMON_VERSION } from './daemon-boot.ts';
import { startDaemon } from './server.ts';

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe('Boot-order outbox draining & delayed crash-rollback stability window', () => {
  test('SessionEngine deferOutboxDrain holds all outbox work until startOutboxDrain() and never dead-letters unregistered module kinds', async () => {
    const sink = new EventSink(':memory:');
    const engine = new SessionEngine(sink, undefined, { deferOutboxDrain: true });
    try {
      engine.configureOutboxWorker({ maxConcurrentEffects: 4, retryBaseMs: 0, retryMaxMs: 0 });
      expect(engine.isOutboxDrainDeferred()).toBe(true);

      const proj = engine.upsertProject({ name: 'boot-hold', path: '/tmp/boot-hold' });
      const sess = engine.createSession({ projectId: proj.id, title: 'Deferred Boot Session' });

      const executedTurns: string[] = [];
      let resolveTurn!: () => void;
      const turnDone = new Promise<void>((r) => { resolveTurn = r; });
      engine.setTurnExecutor(async (ctx) => {
        executedTurns.push(ctx.prompt);
        engine.settleTurnCompleted(ctx.session.id, ctx.turnId, ctx.assistantMessageId, 'done');
        resolveTurn();
      });

      const handledChannels: Array<Record<string, unknown>> = [];
      let resolveChannel!: () => void;
      const channelDone = new Promise<void>((r) => { resolveChannel = r; });
      engine.registerOutboxHandler('channels.outbound', async (row) => {
        handledChannels.push(row.payload);
        resolveChannel();
      }, { replayClass: 'replay_safe' });

      // Enqueue: (1) a turn, (2) a registered channel effect, and (3) a disabled-module effect with NO handler
      engine.sendMessage(sess.id, 'pending turn during boot');
      const channelEffectId = engine.enqueueOutboxEffect(
        'channels.outbound',
        { text: 'hello channel' },
        { replayClass: 'replay_safe' },
      );
      const disabledEffectId = engine.enqueueOutboxEffect(
        'disabled.module.effect',
        { text: 'keep pending while disabled' },
        { replayClass: 'replay_safe', maxAttempts: 2 },
      );

      // Even explicit drainOutbox() while deferred MUST NOT claim or run anything
      await engine.drainOutbox();
      await Promise.resolve();
      expect(executedTurns).toEqual([]);
      expect(handledChannels).toEqual([]);
      expect(sink.listDeadLetterOutbox()).toEqual([]);

      const rowsWhileDeferred = sink.db
        .query<{ id: number; kind: string; status: string; attempts: number }, []>(
          'SELECT id, kind, status, attempts FROM outbox ORDER BY id ASC',
        )
        .all();
      expect(rowsWhileDeferred.length).toBe(3);
      for (const r of rowsWhileDeferred) {
        expect(r.status).toBe('pending');
        expect(r.attempts).toBe(0);
      }

      // Lift boot hold -> registered turn & channel effect execute, while disabled-module effect stays pending (NOT DLQ!)
      await engine.startOutboxDrain();
      expect(engine.isOutboxDrainDeferred()).toBe(false);
      await turnDone;
      await channelDone;
      await engine.drainOutbox();
      await Promise.resolve();

      expect(executedTurns).toEqual(['pending turn during boot']);
      expect(handledChannels).toEqual([{ text: 'hello channel' }]);
      expect(sink.listDeadLetterOutbox()).toEqual([]);

      const remainingBeforeEnable = sink.db
        .query<{ id: number; kind: string; status: string; attempts: number }, []>(
          'SELECT id, kind, status, attempts FROM outbox ORDER BY id ASC',
        )
        .all();
      expect(remainingBeforeEnable).toEqual([
        { id: disabledEffectId, kind: 'disabled.module.effect', status: 'pending', attempts: 0 },
      ]);
      expect(remainingBeforeEnable.some((r) => r.id === channelEffectId)).toBe(false);

      // Once the disabled module is enabled later and registers its handler, its preserved row drains cleanly on attempt 1
      let resolveDisabledHandled!: (attempts: number) => void;
      const disabledHandled = new Promise<number>((r) => { resolveDisabledHandled = r; });
      engine.registerOutboxHandler('disabled.module.effect', async (row) => {
        resolveDisabledHandled(row.attempts);
      }, { replayClass: 'replay_safe' });
      expect(await disabledHandled).toBe(1);
      expect(sink.listDeadLetterOutbox()).toEqual([]);
    } finally {
      engine.dispose();
      sink.close();
    }
  });

  test('startDaemon holds recovered outbox turns and channel effects until opt-in modules finish loading, and preserves disabled module rows', async () => {
    const dir = makeTempDir('gv-boot-order-daemon-');
    const dbPath = join(dir, 'goodvibes.db');
    const wsDir = join(dir, 'ws');
    try {
      // Seed boot-1 database with a pending recovered turn, a replay_safe channel row, and a disabled module row
      const seedSink = new EventSink(dbPath, { dataDir: dir });
      const seedEngine = new SessionEngine(seedSink, undefined, { deferOutboxDrain: true });
      const proj = seedEngine.upsertProject({ name: 'BootOrderProj', path: wsDir });
      const sess = seedEngine.createSession({ projectId: proj.id, title: 'Boot Order Session', driverId: 'native' });
      seedSink.setSetting('modules.enabled', ['mod-boot-order-probe']);

      // Seed a pending `run_turn` outbox row (via sendMessage while drain is deferred) + a pending
      // replay_safe effect for the enabled module + a pending replay_safe effect for a disabled module
      seedEngine.sendMessage(sess.id, 'PENDING_BOOT_TURN');
      seedSink.db
        .query(
          `INSERT INTO outbox (event_seq, kind, payload_json, session_id, replay_class, status, attempts, next_attempt_at, max_attempts, created_at)
           VALUES (0, 'bootorder.channel.outbound', ?, ?, 'replay_safe', 'pending', 0, 0, 3, ?)`,
        )
        .run(JSON.stringify({ msg: 'after-modules-loaded' }), sess.id, Date.now());
      const disabledRowId = Number(
        seedSink.db
          .query(
            `INSERT INTO outbox (event_seq, kind, payload_json, session_id, replay_class, status, attempts, next_attempt_at, max_attempts, created_at)
             VALUES (0, 'disabled.channel.outbound', ?, ?, 'replay_safe', 'pending', 0, 0, 2, ?)`,
          )
          .run(JSON.stringify({ msg: 'must-stay-pending' }), sess.id, Date.now()).lastInsertRowid,
      );
      seedEngine.dispose();
      seedSink.close();

      let optInModuleFinished = false;
      let turnSawModuleLoaded = false;
      let channelSawModuleLoaded = false;
      let resolveTurnRan!: () => void;
      const turnRan = new Promise<void>((r) => { resolveTurnRan = r; });
      let resolveChannelRan!: (payload: unknown) => void;
      const channelRan = new Promise<unknown>((r) => { resolveChannelRan = r; });

      const stubDriver: AgentDriver = {
        id: 'native',
        displayName: 'BootOrder Stub Native',
        capabilities: { streaming: true, tools: false, steer: false, rollback: false, usageProbe: false },
        async probeStatus() {
          return {
            id: 'native',
            displayName: 'BootOrder Stub Native',
            installed: true,
            authenticated: true,
            models: ['test/model'],
            capabilities: this.capabilities,
          };
        },
        async startSession(opts) {
          return {
            driverId: 'native',
            sessionId: opts.sessionId,
            async sendTurn() {
              turnSawModuleLoaded = optInModuleFinished;
              resolveTurnRan();
              return { content: 'boot-order-ok', cancelled: false };
            },
            async interrupt() {},
            async stop() {},
          };
        },
      };

      const probeModule = defineModule({
        manifest: {
          id: 'mod-boot-order-probe',
          name: 'Boot Order Probe',
          version: '1.0.0',
          kind: 'tool-pack',
          description: 'Verifies outbox rows wait for opt-in module setup completion',
          capabilities: [],
        },
        async setup(ctx) {
          // Yield several microtask turns to simulate async opt-in module initialization
          await Promise.resolve();
          await Promise.resolve();
          ctx.registerOutboxHandler?.(
            'bootorder.channel.outbound',
            async (payload) => {
              channelSawModuleLoaded = optInModuleFinished;
              resolveChannelRan(payload);
            },
            { replayClass: 'replay_safe' },
          );
          // Even after registering the handler mid-setup, draining must remain held until setup finishes!
          await Promise.resolve();
          optInModuleFinished = true;
        },
      });

      const daemon = await startDaemon({
        host: '127.0.0.1',
        port: 0,
        dataDir: dir,
        dbPath,
        writeDiscoveryFile: false,
        managedPolicy: null,
        customDrivers: [stubDriver],
        optInCatalog: [{ manifest: probeModule.manifest, create: () => probeModule }],
      });
      try {
        await turnRan;
        const channelPayload = await channelRan;
        expect(turnSawModuleLoaded).toBe(true);
        expect(channelSawModuleLoaded).toBe(true);
        expect(channelPayload).toEqual({ msg: 'after-modules-loaded' });

        // Disabled module's pending outbox row MUST remain pending with 0 attempts and NEVER be dead-lettered
        expect(daemon.engine.listDeadLetterOutbox()).toEqual([]);
        const disabledRow = daemon.sink.db
          .query<{ id: number; status: string; attempts: number }, [number]>(
            'SELECT id, status, attempts FROM outbox WHERE id = ?',
          )
          .get(disabledRowId);
        expect(disabledRow).toEqual({ id: disabledRowId, status: 'pending', attempts: 0 });
      } finally {
        await daemon.stop();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('BootRollbackCoordinator delays healthy commit across stability window so post-boot crash loops trigger rollback, then clears once stable', async () => {
    const dir = makeTempDir('gv-stability-window-');
    try {
      const binPath = join(dir, 'goodvibes-daemon');
      writeFileSync(binPath, 'bad-4.3.0', 'utf8');
      writeFileSync(`${binPath}.previous`, 'good-4.2.0', 'utf8');
      writePreviousVersionSidecar(binPath, '4.2.0');

      let now = 1_700_000_000_000;
      const advanceNow = (): number => { now += 5_000; return now; };

      // 1. Default stability window is 30s
      const defaultCoord = new BootRollbackCoordinator({ dataDir: dir, currentVersion: '4.3.0' });
      expect(defaultCoord.getStabilityWindowMs()).toBe(DEFAULT_BOOT_STABILITY_WINDOW_MS);
      expect(defaultCoord.getStabilityWindowMs()).toBe(30_000);

      // 2. Simulate 3 boots that start successfully, schedule a long stability window, then crash
      //    BEFORE the stability window elapses (skipping graceful shutdown -> cancelPendingHealthyBootCommit only)
      for (let bootNum = 1; bootNum <= 3; bootNum += 1) {
        const coord = new BootRollbackCoordinator({
          dataDir: dir,
          currentVersion: '4.3.0',
          targets: [{ label: 'goodvibes-daemon', path: binPath }],
          stabilityWindowMs: 60_000,
          now: advanceNow,
        });
        expect((await coord.checkAndApplyRollbackOnly()).rolledBack).toBe(false);
        coord.recordBootAttempt();
        const cancelTimer = coord.scheduleHealthyBootCommit();
        // Before stability window completes, failedStartTimestamps retains all prior rapid crash attempts
        const marker = coord.readMarker();
        expect(marker.failedStartTimestamps.length).toBe(bootNum);
        expect(marker.lastStartedVersion).toBeUndefined();
        expect(coord.isBootHealthyCommitted()).toBe(false);
        // Simulate abrupt process death (timer never fires, handleGracefulShutdown never runs)
        cancelTimer();
      }

      // 3. Boot 4 detects 3 prior rapid post-boot crashes and automatically rolls back to 4.2.0!
      const boot4 = new BootRollbackCoordinator({
        dataDir: dir,
        currentVersion: '4.3.0',
        targets: [{ label: 'goodvibes-daemon', path: binPath }],
        stabilityWindowMs: 60_000,
        now: advanceNow,
      });
      const rollbackResult = await boot4.checkAndApplyRollbackOnly();
      expect(rollbackResult.rolledBack).toBe(true);
      if (rollbackResult.rolledBack) {
        expect(rollbackResult.rejectedVersion).toBe('4.3.0');
        expect(rollbackResult.restored).toEqual(['goodvibes-daemon']);
      }
      expect(readFileSync(binPath, 'utf8')).toBe('good-4.2.0');

      // 4. Once a build survives its stability window, failedStartTimestamps clears and lastStartedVersion commits
      const stableDir = makeTempDir('gv-stability-commit-');
      try {
        const stableCoord = new BootRollbackCoordinator({
          dataDir: stableDir,
          currentVersion: '4.4.0',
          stabilityWindowMs: 15,
          now: advanceNow,
        });
        stableCoord.recordBootAttempt();
        expect(stableCoord.readMarker().failedStartTimestamps.length).toBe(1);
        expect(stableCoord.readMarker().lastStartedVersion).toBeUndefined();

        let resolveCommitted!: () => void;
        const committed = new Promise<void>((r) => { resolveCommitted = r; });
        stableCoord.scheduleHealthyBootCommit(15, resolveCommitted);
        expect(stableCoord.isBootHealthyCommitted()).toBe(false);

        await committed;
        expect(stableCoord.isBootHealthyCommitted()).toBe(true);
        const afterStable = stableCoord.readMarker();
        expect(afterStable.failedStartTimestamps).toEqual([]);
        expect(afterStable.lastStartedVersion).toBe('4.4.0');
      } finally {
        rmSync(stableDir, { recursive: true, force: true });
      }

      // 5. Upgrade handover protection: recordPreviousVersion() during pending stability window
      //    MUST NOT be overwritten by subsequent graceful shutdown!
      const upgradeDir = makeTempDir('gv-stability-upgrade-');
      try {
        const upgCoord = new BootRollbackCoordinator({
          dataDir: upgradeDir,
          currentVersion: '4.2.3',
          stabilityWindowMs: 60_000,
          now: advanceNow,
        });
        upgCoord.recordBootAttempt();
        upgCoord.scheduleHealthyBootCommit();
        upgCoord.recordPreviousVersion('4.2.3', '4.3.0');
        upgCoord.handleGracefulShutdown();
        const markerAfterHandover = upgCoord.readMarker();
        expect(markerAfterHandover.version).toBe('4.3.0');
        expect(markerAfterHandover.previousVersion).toBe('4.2.3');
        expect(markerAfterHandover.failedStartTimestamps).toEqual([]);
      } finally {
        rmSync(upgradeDir, { recursive: true, force: true });
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('an ordinary end during the stability window is no failed start, and does not yet show that the version runs', async () => {
    const dir = makeTempDir('gv-daemon-stability-live-');
    try {
      const daemon = await startDaemon({
        host: '127.0.0.1',
        port: 0,
        dataDir: dir,
        writeDiscoveryFile: false,
        managedPolicy: null,
      });
      try {
        // Immediately after startDaemon() resolves, stability window is still active (NOT cleared yet!)
        expect(daemon.bootRollback.isBootHealthyCommitted()).toBe(false);
        const duringWindow = daemon.bootRollback.readMarker();
        expect(duringWindow.version).toBe(DAEMON_VERSION);
        expect(duringWindow.failedStartTimestamps.length).toBe(1);
        expect(duringWindow.lastStartedVersion).toBeUndefined();
      } finally {
        await daemon.stop();
      }

      // Otherwise the version before could not come back any more, should this one crash later
      expect(existsSync(join(dir, 'lifecycle.json'))).toBe(true);
      const afterGracefulStop = new BootRollbackCoordinator({
        dataDir: dir,
        currentVersion: DAEMON_VERSION,
      }).readMarker();
      expect(afterGracefulStop.failedStartTimestamps).toEqual([]);
      expect(afterGracefulStop.lastStartedVersion).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a module that ran before and does not start after it has changed the database brings the version before back with everything in it', () => {
    const dir = makeTempDir('gv-module-start-');
    const binPath = join(dir, 'goodvibes-daemon');
    // In a process of its own, as each start of the service is: one that has had the database open keeps it from being put back.
    const start = (moduleVersion: 1 | 2): string => Bun.spawnSync([process.execPath, '-e', `
      const { defineModule } = await import('@goodvibes/contracts');
      const { EventSink, runSchemaMigrations } = await import('@goodvibes/kernel');
      const { startDaemon } = await import(${JSON.stringify(join(import.meta.dir, 'server.ts'))});
      const dir = ${JSON.stringify(dir)};
      const updates = ['CREATE TABLE shelf (id INTEGER PRIMARY KEY)', 'ALTER TABLE shelf ADD COLUMN color TEXT']
        .map((sql, i) => ({ version: i + 1, name: 'shelf_v' + (i + 1), checksumSource: sql, up: (db) => db.exec(sql) }));
      const probe = defineModule({
        manifest: { id: 'mod-shelf', name: 'Shelf', version: '1.0.0', kind: 'tool-pack', description: 'Has a table of its own', capabilities: [] },
        setup() {
          const db = new (require('bun:sqlite').Database)(dir + '/goodvibes.db');
          runSchemaMigrations(db, 'mod-shelf', updates.slice(0, ${moduleVersion}));
          db.close();
          if (${moduleVersion} === 2) throw new TypeError('the shelf is not a function.');
        },
      });
      if (${moduleVersion} === 1) {
        const seed = new EventSink(dir + '/goodvibes.db', { dataDir: dir });
        seed.setSetting('modules.enabled', ['mod-shelf']);
        seed.close();
      }
      try {
        const daemon = await startDaemon({
          host: '127.0.0.1',
          port: 0,
          dataDir: dir,
          writeDiscoveryFile: false,
          managedPolicy: null,
          rollbackTargets: [{ label: 'goodvibes-daemon', path: ${JSON.stringify(binPath)} }],
          optInCatalog: [{ manifest: probe.manifest, create: () => probe }],
        });
        const project = daemon.engine.upsertProject({ name: 'Shelf', path: dir + '/ws' });
        daemon.engine.createSession({ projectId: project.id, title: 'From before', driverId: 'native' });
        await daemon.stop();
        console.log('ran');
      } catch (err) {
        console.log(err.name + ': ' + err.message);
      }
      process.exit(0);
    `], { cwd: import.meta.dir, stderr: 'ignore' }).stdout.toString().trim();
    try {
      expect(start(1)).toBe('ran');
      writeFileSync(binPath, 'the new version', 'utf8');
      writeFileSync(`${binPath}.previous`, 'the version before', 'utf8');
      writePreviousVersionSidecar(binPath, '1.0.0');
      const old = new BootRollbackCoordinator({ dataDir: dir, currentVersion: '1.0.0', dbPath: join(dir, 'goodvibes.db') });
      old.markBootHealthy();
      old.recordPreviousVersion('1.0.0', DAEMON_VERSION, ['mod-shelf']);

      const why = `BootRollbackTriggeredError: The module "Shelf" does not start in ${DAEMON_VERSION}: the shelf is not a function. 1.0.0`;
      expect(start(2)).toBe(`${why} comes back with the next start.`);
      expect(start(2)).toBe(`${why} is back. What was done since the update is still there.`);
      expect(readFileSync(binPath, 'utf8')).toBe('the version before');
      expect(readdirSync(dir).filter((file) => file.startsWith('goodvibes.db.from-'))).toEqual([]);
      const db = new Database(join(dir, 'goodvibes.db'));
      try {
        expect(db.query("SELECT MAX(version) FROM schema_migrations WHERE namespace = 'mod-shelf'").values()).toEqual([[1]]);
        expect(db.query('SELECT title FROM sessions').values()).toEqual([['From before']]);
      } finally {
        db.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
