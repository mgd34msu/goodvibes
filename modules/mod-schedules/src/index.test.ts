import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import type { ModuleContext, ModuleToolRegistration } from '@goodvibes/contracts';
import { createSchedulesModule, cronMatchesDate, isValidCron, ScheduleStore } from './index.ts';

describe('mod-schedules', () => {
  test('validates 5-field cron, detects due jobs once per minute bucket, and toggles state', () => {
    expect(isValidCron('*/15 9-17 * * 1-5')).toBe(true);
    expect(isValidCron('invalid')).toBe(false);
    const t = new Date('2026-12-11T09:30:00Z'); // Friday
    expect(cronMatchesDate('*/15 9-17 * * 1-5', t)).toBe(true);

    const db = new Database(':memory:');
    try {
      const store = new ScheduleStore(db);
      const s = store.create({ name: 'Standup', cron: '30 9 * * *', prompt: 'Summarize PRs' });
      expect(store.findDue(t).map((x) => x.id)).toEqual([s.id]);
      store.markRun(s.id, t.getTime());
      expect(store.findDue(t).length).toBe(0);
      expect(store.setEnabled(s.id, false)).toBe(true);
      expect(store.delete(s.id)).toBe(true);
    } finally {
      db.close();
    }
  });

  test('redacts custom getExtraSecrets values across schedules, run notes, and tool activityLabel', async () => {
    const db = new Database(':memory:');
    const customSecret = ['corp', 'opaque', 'sched', 'secret', ['98765', '43210'].join('')].join('_');
    try {
      const store = new ScheduleStore(db, { getExtraSecrets: () => [customSecret] });
      const created = store.create({
        name: `Nightly ${customSecret}`,
        cron: '0 2 * * *',
        prompt: `Sync with ${customSecret}`,
      });
      expect(created.name).not.toContain(customSecret);
      expect(created.prompt).not.toContain(customSecret);

      const run = store.markRunRecord(created.id, Date.now(), 'dispatched', `Ran with ${customSecret}`);
      expect(run?.note).not.toContain(customSecret);
      store.updateRunStatus(run!.id, 'error', `Failed with ${customSecret}`);
      const runs = store.listRuns(created.id);
      expect(runs[0]?.note).not.toContain(customSecret);

      const tools = new Map<string, ModuleToolRegistration>();
      const mod = createSchedulesModule(db, { getExtraSecrets: () => [customSecret] });
      await mod.setup({
        registerRpc: () => {},
        registerTool: (tool) => { tools.set(tool.name, tool); },
        publishEvent: () => ({ seq: 0, eventId: 'e', ts: 0, event: { type: 'project.deleted', projectId: 'p' } }),
      } as ModuleContext);
      const label = tools.get('schedules_create')!.activityLabel?.({ name: `Job ${customSecret}` }) ?? '';
      expect(label).toContain('Creating schedule:');
      expect(label).not.toContain(customSecret);
      await mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('re-redacts persisted schedule names, prompts, and run notes against live extraSecrets on read (get, list, listRuns)', () => {
    const db = new Database(':memory:');
    try {
      let liveSecrets: string[] = [];
      const lateSecret = ['LATE', 'SCHED', 'VAULT', 'SECRET', '445566'].join('_');
      const store = new ScheduleStore(db, { getExtraSecrets: () => liveSecrets });

      // Persisted BEFORE secret was added to the vault
      const created = store.create({
        name: `Backup ${lateSecret}`,
        cron: '0 3 * * *',
        prompt: `Run backup using ${lateSecret}`,
      });
      store.markRunRecord(created.id, Date.now(), 'dispatched', `Note containing ${lateSecret}`);

      // Once secret is added to live vault, ALL read paths must redact it immediately
      liveSecrets = [lateSecret];
      const fetched = store.get(created.id);
      expect(fetched?.name).not.toContain(lateSecret);
      expect(fetched?.prompt).not.toContain(lateSecret);
      const listed = store.list();
      expect(listed[0]?.name).not.toContain(lateSecret);
      expect(listed[0]?.prompt).not.toContain(lateSecret);
      const runs = store.listRuns(created.id);
      expect(runs[0]?.note).not.toContain(lateSecret);
    } finally {
      db.close();
    }
  });
});
