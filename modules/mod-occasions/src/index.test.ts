import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import type { ModuleContext } from '@goodvibes/contracts';
import { createOccasionsModule, OccasionStore } from './index.ts';

describe('mod-occasions', () => {
  test('validates calendar dates and calculates upcoming occasions across year wrap', () => {
    const db = new Database(':memory:');
    try {
      const store = new OccasionStore(db);
      expect(() => store.save({ title: 'Bad', month: 2, day: 31 })).toThrow();
      store.save({ title: 'New Year', kind: 'holiday', month: 1, day: 1 });
      const up = store.upcoming(10, new Date('2026-12-28T00:00:00Z'));
      expect(up[0]?.title).toBe('New Year');
      expect(up[0]?.daysUntil).toBe(4);
    } finally {
      db.close();
    }
  });

  test('parses date-only and naive ISO datetimes consistently as UTC regardless of host timezone and bounds RPC schema lengths', async () => {
    const db = new Database(':memory:');
    const prevTz = process.env['TZ'];
    try {
      process.env['TZ'] = 'Europe/Berlin';
      const store = new OccasionStore(db);
      const plan = store.savePlan({
        title: 'Flight to Berlin',
        startIso: '2026-05-10',
        endIso: '2026-05-10T01:00',
      });
      expect(plan.startIso).toBe('2026-05-10T00:00:00.000Z');
      expect(plan.endIso).toBe('2026-05-10T01:00:00.000Z');

      // Explicit timezone offsets are still respected
      const offsetPlan = store.savePlan({
        title: 'Offset Flight',
        startIso: '2026-05-09T22:00:00Z',
        endIso: '2026-05-10T01:00+02:00',
      });
      expect(offsetPlan.endIso).toBe('2026-05-09T23:00:00.000Z');

      // RPC schemas enforce string max-length bounds
      const mod = createOccasionsModule(db);
      const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
      await mod.setup({
        registerRpc: (def) => {
          rpcs.set(def.method, async (p) => def.handler((def.inputSchema ? def.inputSchema.parse(p) : p) as never));
        },
      } as ModuleContext);
      try {
        await expect(
          rpcs.get('occasions.save')!({ title: 'A'.repeat(600), month: 5, day: 10 }),
        ).rejects.toThrow();
      } finally {
        await mod.dispose?.();
      }
    } finally {
      if (prevTz === undefined) delete process.env['TZ'];
      else process.env['TZ'] = prevTz;
      db.close();
    }
  });
});
