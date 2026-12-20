import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EventEnvelope, ModuleContext } from '@goodvibes/contracts';
import {
  EventSink,
  getSchemaVersion,
  ModuleRegistry,
  readArchivedThroughSeqFromDb,
  readCurrentSeqFromDb,
} from '@goodvibes/kernel';
import { setupTriggerBusSubscriber } from './bus-subscriber.ts';
import { createTriggersModule } from './index.ts';

function checkpointEvent(id: string, sessionId: string, createdAt: number) {
  return {
    type: 'checkpoint.created' as const,
    checkpoint: {
      id,
      sessionId,
      refName: `refs/goodvibes/${id}`,
      commitSha: 'abcdef123456',
      label: `Checkpoint ${id}`,
      createdAt,
    },
  };
}

describe('WL-P4-C1-BR2: mod-triggers bus cursor monotonicity across event archival', () => {
  test('mod_triggers_bus_cursors.last_seq stays strictly monotonic when EventSink archives/empties events', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-triggers-cursor-retention-'));
    const dbPath = join(dir, 'goodvibes.db');
    const sink = new EventSink(dbPath, {
      platform: 'linux',
      filesystemType: 'ext4',
      dataDir: dir,
    });

    try {
      const seenSeqs: number[] = [];
      const registry = new ModuleRegistry(sink);
      await registry.register(
        createTriggersModule(sink.db, undefined, {
          busCursorDb: sink.db,
          onBusEvent: (env) => {
            seenSeqs.push(env.seq);
          },
        }),
      );

      expect(getSchemaVersion(sink.db, 'mod-triggers')).toBe(1);

      const oldTs = Date.now() - 10 * 24 * 60 * 60 * 1000;
      const appended = sink.commit([
        { event: checkpointEvent('cp-1', 'sess-arch-1', oldTs), sessionId: 'sess-arch-1' },
        { event: checkpointEvent('cp-2', 'sess-arch-1', oldTs), sessionId: 'sess-arch-1' },
        { event: checkpointEvent('cp-3', 'sess-arch-1', oldTs), sessionId: 'sess-arch-1' },
        { event: checkpointEvent('cp-4', 'sess-arch-1', oldTs), sessionId: 'sess-arch-1' },
        { event: checkpointEvent('cp-5', 'sess-arch-1', oldTs), sessionId: 'sess-arch-1' },
      ]);
      expect(appended).toHaveLength(5);
      const highWaterSeq = appended[appended.length - 1]!.seq;
      expect(highWaterSeq).toBe(5);
      expect(seenSeqs).toEqual([1, 2, 3, 4, 5]);

      const readCursorSeq = (): number | undefined =>
        sink.db
          .query<{ last_seq: number }, []>("SELECT last_seq FROM mod_triggers_bus_cursors WHERE key = 'last_seen'")
          .get()?.last_seq;

      expect(readCursorSeq()).toBe(highWaterSeq);

      // Backdate event timestamps so retention pass archives & deletes ALL rows from events
      sink.db.query('UPDATE events SET ts = ?').run(oldTs);
      sink.setRetentionPolicy({
        maxEvents: 1_000,
        maxAgeDays: 1,
        archiveEnabled: true,
      });

      const pass = sink.runEventRetentionPass({ nowMs: Date.now() });
      expect(pass.prunedCount).toBe(5);
      expect(pass.archivedCount).toBe(5);
      expect(pass.archivedThroughSeq).toBe(highWaterSeq);

      const remainingEvents = sink.db.query<{ cnt: number }, []>('SELECT COUNT(*) AS cnt FROM events').get()?.cnt;
      expect(remainingEvents).toBe(0);
      expect(readArchivedThroughSeqFromDb(sink.db)).toBe(highWaterSeq);
      expect(readCurrentSeqFromDb(sink.db)).toBe(highWaterSeq);

      // Cursor remains strictly at high-water seq even when events table is empty
      expect(readCursorSeq()).toBe(highWaterSeq);

      // Simulate daemon/module restart after archival
      await registry.unregister('mod-triggers');
      const seenAfterRestart: number[] = [];
      await registry.register(
        createTriggersModule(sink.db, undefined, {
          busCursorDb: sink.db,
          onBusEvent: (env) => {
            seenAfterRestart.push(env.seq);
          },
        }),
      );
      expect(readCursorSeq()).toBe(highWaterSeq);

      // Replaying stale/archived event sequences must NOT re-fire or regress last_seq
      let replayHandler: ((envelope: EventEnvelope) => void) | undefined;
      const replayedSeen: number[] = [];
      const replayCtx: ModuleContext = {
        registerRpc: () => {},
        publishEvent: (event, sessionId) =>
          sink.commit([{ event, ...(sessionId !== undefined ? { sessionId } : {}) }])[0]!,
        subscribeEvents: (handler) => {
          replayHandler = handler;
          return () => {
            replayHandler = undefined;
          };
        },
        getStorageNamespace: () => ({
          moduleId: 'mod-triggers',
          tablePrefix: 'mod_triggers_',
          tableName: (suffix) => `mod_triggers_${suffix}`,
          ownedTables: () => ['mod_triggers_bus_cursors'],
          registerOwnedTables: (tables) => tables,
        }),
      };
      const unsubReplay = setupTriggerBusSubscriber(replayCtx, sink.db, (env) => {
        replayedSeen.push(env.seq);
      });
      try {
        for (const staleEnv of appended) {
          replayHandler?.(staleEnv);
        }
        expect(replayedSeen).toEqual([]);
        expect(readCursorSeq()).toBe(highWaterSeq);

        // Fresh event after events was emptied gets seq > highWaterSeq, fires once, and advances cursor monotonically
        const [fresh] = sink.commit([
          { event: checkpointEvent('cp-6', 'sess-arch-2', Date.now()), sessionId: 'sess-arch-2' },
        ]);
        expect(fresh!.seq).toBeGreaterThan(highWaterSeq);
        expect(seenAfterRestart).toEqual([fresh!.seq]);
        expect(readCursorSeq()).toBe(fresh!.seq);

        // Re-delivering old seq after advancing must still be ignored
        replayHandler?.(appended[0]!);
        expect(replayedSeen).toEqual([]);
        expect(readCursorSeq()).toBe(fresh!.seq);
      } finally {
        unsubReplay();
      }

      await registry.unregister('mod-triggers');
    } finally {
      sink.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
