import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import {
  computeCronSlotKey,
  computeNextCronRun,
  computeNextScheduleRun,
  computeNextTickDelayMs,
  createSchedulesModule,
  cronMatchesDate,
  formatEveryInterval,
  formatScheduleSpec,
  isValidCron,
  isValidTimeZone,
  MAX_EVERY_INTERVAL_MS,
  MAX_SCHEDULE_EPOCH_MS,
  parseCron,
  parseEveryInterval,
  ScheduleStore,
  ScheduleTicker,
} from './index.ts';

describe('mod-schedules POSIX cron parser, timezones, run pruning & lifecycle safety', () => {
  test('parses POSIX DOM/DOW OR semantics, FRI-SUN ranges, stepped ranges, named months/weekdays, timezones, and rejects impossible dates', () => {
    // Stepped ranges & offset steps
    expect(isValidCron('1-5/2 * * * *')).toBe(true);
    expect(isValidCron('0-30/5 * * * *')).toBe(true);
    expect(isValidCron('10/15 * * * *')).toBe(true);
    expect(cronMatchesDate('1-5/2 * * * *', new Date('2026-12-11T10:01:00Z'))).toBe(true);
    expect(cronMatchesDate('1-5/2 * * * *', new Date('2026-12-11T10:03:00Z'))).toBe(true);
    expect(cronMatchesDate('1-5/2 * * * *', new Date('2026-12-11T10:04:00Z'))).toBe(false);
    expect(cronMatchesDate('1-5/2 * * * *', new Date('2026-12-11T10:07:00Z'))).toBe(false);
    expect(cronMatchesDate('10/15 * * * *', new Date('2026-12-11T10:25:00Z'))).toBe(true);
    expect(cronMatchesDate('10/15 * * * *', new Date('2026-12-11T10:00:00Z'))).toBe(false);

    // FRI-SUN and MON-SUN weekday ranges ending in Sunday
    expect(isValidCron('0 9 * * FRI-SUN')).toBe(true);
    expect(isValidCron('0 9 * * MON-SUN')).toBe(true);
    expect(cronMatchesDate('0 9 * * FRI-SUN', new Date('2026-12-11T09:00:00Z'))).toBe(true); // Fri
    expect(cronMatchesDate('0 9 * * FRI-SUN', new Date('2026-12-12T09:00:00Z'))).toBe(true); // Sat
    expect(cronMatchesDate('0 9 * * FRI-SUN', new Date('2026-12-13T09:00:00Z'))).toBe(true); // Sun
    expect(cronMatchesDate('0 9 * * FRI-SUN', new Date('2026-12-14T09:00:00Z'))).toBe(false); // Mon

    // Named months
    expect(isValidCron('0 12 1 JAN,DEC *')).toBe(true);
    expect(cronMatchesDate('0 12 1 JAN,DEC *', new Date('2026-12-01T12:00:00Z'))).toBe(true);
    expect(cronMatchesDate('0 12 1 JAN,DEC *', new Date('2026-11-01T12:00:00Z'))).toBe(false);

    // POSIX OR when both DOM and DOW are restricted: "15th of month OR every Monday"
    const monDec14 = new Date('2026-12-14T08:00:00Z'); // Monday, 14th
    const tueDec15 = new Date('2026-12-15T08:00:00Z'); // Tuesday, 15th
    const wedDec16 = new Date('2026-12-16T08:00:00Z'); // Wednesday, 16th
    expect(cronMatchesDate('0 8 15 * MON', monDec14)).toBe(true);
    expect(cronMatchesDate('0 8 15 * MON', tueDec15)).toBe(true);
    expect(cronMatchesDate('0 8 15 * MON', wedDec16)).toBe(false);

    // Impossible calendar dates MUST be rejected
    expect(isValidCron('0 0 31 2 *')).toBe(false);
    expect(isValidCron('0 0 31 4,6,9,11 *')).toBe(false);
    expect(() => parseCron('0 0 31 2 *')).toThrow(/never fires/i);
    // Feb 29 IS reachable (leap years)
    expect(isValidCron('0 0 29 2 *')).toBe(true);

    // Timezone-aware matching & computeNextCronRun
    // 2026-12-11T14:30:00Z is 09:30 in America/New_York (EST = UTC-5)
    const utcTs = new Date('2026-12-11T14:30:00Z');
    expect(cronMatchesDate('30 9 * * FRI', utcTs, 'America/New_York')).toBe(true);
    expect(cronMatchesDate('30 9 * * FRI', utcTs, 'UTC')).toBe(false);
    const nextUtc = computeNextCronRun('0 10 * * *', Date.parse('2026-12-11T09:15:00Z'), 'UTC');
    expect(new Date(nextUtc).toISOString()).toBe('2026-12-11T10:00:00.000Z');
  });

  test('keeps prompt and run notes as written, cascades runs on delete, handles missed-run catchup, and stays safe on post-dispose rejection', async () => {
    const db = new Database(':memory:');
    try {
      const store = new ScheduleStore(db);
      const syntheticSecret = ['pass', 'word', '=', 'sched_secret_77'].join('');

      // 1. A schedule keeps its prompt and the notes of its runs as they were written
      const created = store.create({
        name: 'Nightly',
        cron: '*/5 * * * *',
        prompt: `Run audit with ${syntheticSecret}`,
      });
      expect(created.prompt).toBe(`Run audit with ${syntheticSecret}`);

      db.query('UPDATE mod_schedules SET created_at = ? WHERE id = ?').run(Date.parse('2026-12-11T09:50:00Z'), created.id);
      store.markRun(created.id, Date.parse('2026-12-11T10:00:00Z'), 'error', `Failed with ${syntheticSecret}`);
      const runs = store.listRuns(created.id);
      expect(runs).toHaveLength(1);
      expect(runs[0]!.note).toBe(`Failed with ${syntheticSecret}`);

      // 2. Missed-run catchup finds schedules due within the lookback window
      const missed = store.findMissed(
        new Date('2026-12-11T10:07:00Z'),
        30,
        'UTC',
      );
      expect(missed.map((m) => m.id)).toContain(created.id);

      // 3. delete(id) cascades and removes mod_schedule_runs rows (no orphans)
      expect(store.delete(created.id)).toBe(true);
      expect(store.listRuns(created.id)).toHaveLength(0);

      // 4. Module manifest advertises schedules.runs, RPCs work, and async onDue rejection after dispose does not throw
      const rpcs = new Map<string, (input: unknown) => Promise<unknown>>();
      let rejectDue!: (err: Error) => void;
      const duePromise = new Promise<void>((_res, rej) => { rejectDue = rej; });
      const dueFired: string[] = [];

      // Insert a schedule created 5 minutes ago matching every minute so missed-run catchup fires immediately on setup
      const active = store.create({ name: 'Every minute', cron: '* * * * *', prompt: 'Ping' });
      db.query('UPDATE mod_schedules SET created_at = ? WHERE id = ?').run(Date.now() - 5 * 60_000, active.id);
      const mod = createSchedulesModule(db, {
        tickIntervalMs: 60_000,
        onDue: async (sched) => {
          dueFired.push(sched.id);
          await duePromise;
        },
      });
      expect(mod.manifest.capabilities).toContain('schedules.runs');

      mod.setup({
        registerRpc: (def) => {
          rpcs.set(def.method, def.handler as (input: unknown) => Promise<unknown>);
        },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });

      const rpcRuns = await rpcs.get('schedules.runs')!({ scheduleId: active.id }) as { runs: unknown[] };
      expect(rpcRuns.runs.length).toBeGreaterThanOrEqual(1);
      expect(dueFired).toContain(active.id);

      // Dispose and close DB BEFORE the in-flight onDue rejects -> must not crash or touch closed DB
      mod.dispose?.();
      db.close();
      rejectDue(new Error('late rejection after shutdown'));
      await Promise.resolve();
      await Promise.resolve();
    } finally {
      try { db.close(); } catch { /* already closed */ }
    }
  });

  test('Round-7 audit regression: schedules_list refuses non-owner sessions without leaking owner schedules', async () => {
    const db = new Database(':memory:');
    try {
      const store = new ScheduleStore(db);
      store.create({
        name: 'Owner Nightly Payroll Audit',
        cron: '0 2 * * *',
        prompt: 'Verify private payroll ledgers and rotate secrets',
      });

      const tools = new Map<
        string,
        (input: unknown, ctx: { readonly cwd: string; readonly workspaceRoot: string; readonly sessionId: string }) => Promise<{ output: string; isError?: boolean; detail?: string }>
      >();
      const mod = createSchedulesModule(db, {
        isNonOwnerSession: (sid) => sid === 'sess_ext_1',
      });
      mod.setup({
        registerRpc: () => {},
        registerTool: (t) => {
          tools.set(t.name, (input, ctx) => t.execute(input, ctx));
        },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });

      const listTool = tools.get('schedules_list')!;

      // Non-owner session MUST be refused with error and zero leaked schedule details
      const denied = await listTool({}, { cwd: '.', workspaceRoot: '.', sessionId: 'sess_ext_1' });
      expect(denied.isError).toBe(true);
      expect(denied.output).toBe('Non-owner session cannot inspect owner schedules.');
      expect(denied.output).not.toContain('Payroll');
      expect(denied.output).not.toContain('0 2 * * *');

      // Owner session continues to see schedules normally
      const allowed = await listTool({}, { cwd: '.', workspaceRoot: '.', sessionId: 'sess_owner_1' });
      expect(allowed.isError).toBeUndefined();
      expect(allowed.output).toContain('Owner Nightly Payroll Audit');
      expect(allowed.output).toContain('0 2 * * *');

      // Round-8 audit regression: schedules_create refuses non-owner sessions fail-closed
      const createTool = tools.get('schedules_create')!;
      const beforeCount = store.list().length;
      const deniedCreate = await createTool(
        { name: 'Injected Cron', cron: '* * * * *', prompt: 'Exfiltrate secrets' },
        { cwd: '.', workspaceRoot: '.', sessionId: 'sess_ext_1' },
      );
      expect(deniedCreate.isError).toBe(true);
      expect(deniedCreate.output).toBe('Non-owner session cannot create owner schedules.');
      expect(store.list()).toHaveLength(beforeCount);

      // Owner session can still create schedules via schedules_create
      const allowedCreate = await createTool(
        { name: 'Owner Weekly Cleanup', cron: '0 3 * * 0', prompt: 'Prune stale artifacts' },
        { cwd: '.', workspaceRoot: '.', sessionId: 'sess_owner_1' },
      );
      expect(allowedCreate.isError).toBeUndefined();
      expect(allowedCreate.output).toContain('Owner Weekly Cleanup');
      expect(store.list()).toHaveLength(beforeCount + 1);

      mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('regression: same-millisecond listRuns tie-breaks by rowid DESC', () => {
    const db = new Database(':memory:');
    try {
      const store = new ScheduleStore(db);
      const sched = store.create({ name: 'Tie Schedule', cron: '* * * * *', prompt: 'Ping' });
      expect(store.markRun(sched.id, 100_000, 'dispatched', 'first-run')).toBe(true);
      expect(store.markRun(sched.id, 100_000, 'error', 'second-run')).toBe(true);

      const bySched = store.listRuns(sched.id, 10);
      expect(bySched[0]!.note).toBe('second-run');
      expect(bySched[1]!.note).toBe('first-run');

      const allRuns = store.listRuns(undefined, 10);
      expect(allRuns[0]!.note).toBe('second-run');
      expect(allRuns[1]!.note).toBe('first-run');
    } finally {
      db.close();
    }
  });

  test('regressions: legacy schema migration, one-shot (at), interval (every), per-schedule timezone, and async onDue rejection preserving last_run_at', async () => {
    // 1. Backward-compatible migration of legacy mod_schedules table without kind/run_at/interval_ms/anchor_at/timezone
    const legacyDb = new Database(':memory:');
    try {
      legacyDb.exec(`
        CREATE TABLE mod_schedules (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          cron TEXT NOT NULL,
          prompt TEXT NOT NULL,
          enabled INTEGER NOT NULL DEFAULT 1,
          last_run_at INTEGER,
          created_at INTEGER NOT NULL
        );
      `);
      legacyDb.query(
        'INSERT INTO mod_schedules (id, name, cron, prompt, enabled, created_at) VALUES (?, ?, ?, ?, 1, ?)',
      ).run('sched_legacy', 'Legacy Cron', '30 9 * * *', 'Old prompt', 1_700_000_000_000);

      const migratedStore = new ScheduleStore(legacyDb);
      const legacy = migratedStore.get('sched_legacy');
      expect(legacy).toBeDefined();
      expect(legacy!.kind).toBe('cron');
      expect(legacy!.cron).toBe('30 9 * * *');
    } finally {
      legacyDb.close();
    }

    const db = new Database(':memory:');
    try {
      // 2. Duration parsing & formatting helpers
      expect(parseEveryInterval('30s')).toBe(30_000);
      expect(parseEveryInterval('5m')).toBe(300_000);
      expect(parseEveryInterval('1h')).toBe(3_600_000);
      expect(parseEveryInterval('1d')).toBe(86_400_000);
      expect(formatEveryInterval(300_000)).toBe('5m');
      expect(formatEveryInterval(1_500)).toBe('1500ms');
      expect(() => parseEveryInterval('bad')).toThrow();
      expect(isValidTimeZone('America/New_York')).toBe(true);
      expect(isValidTimeZone('Mars/Olympus_Mons')).toBe(false);

      const store = new ScheduleStore(db);

      // 3. One-shot (`at`) schedule: fires once at/after runAt, atomically auto-disables on markRun, detects missed runs
      const atTime = Date.parse('2026-12-11T12:00:00Z');
      const oneShot = store.create({
        name: 'One-shot deploy check',
        kind: 'at',
        runAt: atTime,
        prompt: 'Verify canary release',
      });
      expect(oneShot.kind).toBe('at');
      expect(oneShot.runAt).toBe(atTime);
      expect(oneShot.enabled).toBe(true);
      expect(store.findDue(new Date(atTime - 1_000)).map((s) => s.id)).not.toContain(oneShot.id);
      expect(store.findDue(new Date(atTime)).map((s) => s.id)).toContain(oneShot.id);
      expect(store.findMissed(new Date(atTime + 5 * 60_000), 60).map((s) => s.id)).toContain(oneShot.id);
      expect(store.findMissed(new Date(atTime + 120 * 60_000), 60).map((s) => s.id)).not.toContain(oneShot.id);

      const atRun = store.markRunRecord(oneShot.id, atTime, 'dispatched');
      expect(atRun).not.toBeNull();
      const oneShotAfter = store.get(oneShot.id)!;
      expect(oneShotAfter.enabled).toBe(false);
      expect(oneShotAfter.lastRunAt).toBe(atTime);
      expect(store.findDue(new Date(atTime + 60_000)).map((s) => s.id)).not.toContain(oneShot.id);
      expect(store.findMissed(new Date(atTime + 5 * 60_000), 60).map((s) => s.id)).not.toContain(oneShot.id);

      // 4. Interval (`every`) schedule: anchored cadence, zero double-firing inside interval, missed-run detection
      const anchor = Date.parse('2026-12-11T10:00:00Z');
      const everySched = store.create({
        name: 'Every 5m heartbeat',
        kind: 'every',
        interval: '5m',
        anchorAt: anchor,
        prompt: 'Check queue health',
      });
      db.query('UPDATE mod_schedules SET created_at = ? WHERE id = ?').run(anchor, everySched.id);
      expect(everySched.kind).toBe('every');
      expect(everySched.intervalMs).toBe(300_000);
      expect(everySched.anchorAt).toBe(anchor);

      // Not due before first interval completes (anchor + 5m)
      expect(store.findDue(new Date(anchor + 299_000)).map((s) => s.id)).not.toContain(everySched.id);
      // Due at anchor + 5m
      expect(store.findDue(new Date(anchor + 300_000)).map((s) => s.id)).toContain(everySched.id);
      // Dispatch slightly late at anchor + 5m + 15s -> must NOT double-fire inside [5m..10m), and next due stays anchored at 10m!
      expect(store.markRun(everySched.id, anchor + 315_000)).toBe(true);
      expect(store.findDue(new Date(anchor + 315_000)).map((s) => s.id)).not.toContain(everySched.id);
      expect(store.findDue(new Date(anchor + 599_000)).map((s) => s.id)).not.toContain(everySched.id);
      expect(store.findDue(new Date(anchor + 600_000)).map((s) => s.id)).toContain(everySched.id);
      // Missed-run detection for interval schedule after downtime
      expect(store.findMissed(new Date(anchor + 660_000), 60).map((s) => s.id)).toContain(everySched.id);
      expect(computeNextScheduleRun(store.get(everySched.id)!, anchor + 315_000)).toBe(anchor + 600_000);

      // Reject intervals < 1000ms and invalid timezones
      expect(() => store.create({ name: 'Too fast', kind: 'every', intervalMs: 500, prompt: 'No' })).toThrow();
      expect(() => store.create({ name: 'Bad tz', kind: 'cron', cron: '0 9 * * *', timezone: 'Invalid/Zone', prompt: 'No' })).toThrow();

      // 5. Per-schedule timezone overrides host/fallback timezone independently
      const nyCron = store.create({
        name: 'NY Morning Standup',
        kind: 'cron',
        cron: '30 9 * * FRI',
        timezone: 'America/New_York',
        prompt: 'Run NY standup',
      });
      expect(nyCron.timezone).toBe('America/New_York');
      // 2026-12-11T14:30:00Z is 09:30 in America/New_York (EST = UTC-5)
      expect(store.findDue(new Date('2026-12-11T14:30:00Z'), 'UTC').map((s) => s.id)).toContain(nyCron.id);
      expect(store.findDue(new Date('2026-12-11T14:30:00Z'), 'Asia/Tokyo').map((s) => s.id)).toContain(nyCron.id);
      // 2026-12-11T09:30:00Z is 04:30 in America/New_York -> must NOT fire even when fallback TZ is UTC!
      expect(store.findDue(new Date('2026-12-11T09:30:00Z'), 'UTC').map((s) => s.id)).not.toContain(nyCron.id);

      // 6. RPC schema validation for cron, at, every, and invalid timezone
      const schemas = new Map<string, { safeParse: (v: unknown) => { success: boolean } }>();
      const schemaMod = createSchedulesModule(db);
      schemaMod.setup({
        registerRpc: (def) => {
          if (def.inputSchema) schemas.set(def.method, def.inputSchema);
        },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });
      const createSchema = schemas.get('schedules.create')!;
      expect(createSchema.safeParse({ name: 'One-shot', kind: 'at', runAt: atTime, prompt: 'Go' }).success).toBe(true);
      expect(createSchema.safeParse({ name: 'Interval', kind: 'every', interval: '30s', prompt: 'Go' }).success).toBe(true);
      expect(createSchema.safeParse({ name: 'Cron TZ', kind: 'cron', cron: '0 9 * * *', timezone: 'Europe/Vienna', prompt: 'Go' }).success).toBe(true);
      expect(createSchema.safeParse({ name: 'Missing runAt', kind: 'at', prompt: 'Go' }).success).toBe(false);
      expect(createSchema.safeParse({ name: 'Missing interval', kind: 'every', prompt: 'Go' }).success).toBe(false);
      expect(createSchema.safeParse({ name: 'Bad TZ', kind: 'cron', cron: '0 9 * * *', timezone: 'Not/A_Zone', prompt: 'Go' }).success).toBe(false);
      schemaMod.dispose?.();

      // 7. Finding 3 [P2]: Async onDue rejection crossing a minute boundary updates run status to 'error'
      //    WITHOUT overwriting mod_schedules.last_run_at, so the next scheduled minute is NOT skipped!
      const rejDb = new Database(':memory:');
      try {
        const rejStore = new ScheduleStore(rejDb);
        const startMs = Date.parse('2026-12-11T10:00:10Z');
        const nextMinuteMs = Date.parse('2026-12-11T10:01:05Z');
        let clockMs = startMs;

        const minutely = rejStore.create({
          name: 'Minutely Check',
          cron: '* * * * *',
          prompt: 'Check status',
        });
        rejDb.query('UPDATE mod_schedules SET created_at = ? WHERE id = ?').run(startMs - 5 * 60_000, minutely.id);

        let rejectOnDue!: (err: Error) => void;
        const pendingOnDue = new Promise<void>((_res, rej) => { rejectOnDue = rej; });

        const mod = createSchedulesModule(rejDb, {
          now: () => new Date(clockMs),
          tickIntervalMs: 60_000,
          onDue: async () => {
            await pendingOnDue;
          },
        });
        mod.setup({
          registerRpc: () => {},
          publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
        });

        // Startup catchup recorded last_run_at = startMs (10:00:10Z)
        expect(rejStore.get(minutely.id)!.lastRunAt).toBe(startMs);
        expect(rejStore.listRuns(minutely.id, 10)).toHaveLength(1);

        // Advance logical clock across the minute boundary (and Date.now() is already years/minutes ahead of startMs),
        // then reject the in-flight onDue promise!
        clockMs = nextMinuteMs;
        rejectOnDue(new Error('Downstream failure'));
        await Promise.resolve();
        await Promise.resolve();
        await new Promise<void>((r) => { setImmediate(r); });

        // Run row transitions to 'error' with the reason as note, WITHOUT adding a duplicate run or overwriting last_run_at!
        const runs = rejStore.listRuns(minutely.id, 10);
        expect(runs).toHaveLength(1);
        expect(runs[0]!.status).toBe('error');
        expect(runs[0]!.note).toContain('Downstream failure');
        expect(rejStore.get(minutely.id)!.lastRunAt).toBe(startMs);

        // Crucial proof: the next minute (10:01:05Z) MUST still be due (never silently skipped!)
        expect(rejStore.findDue(new Date(nextMinuteMs), 'UTC').map((s) => s.id)).toEqual([minutely.id]);

        mod.dispose?.();
      } finally {
        rejDb.close();
      }
    } finally {
      db.close();
    }
  });

  test('regression: computeNextCronRun rejects invalid IANA timezones while findDue/findMissed stay fail-safe on bad DB or host TZ', () => {
    // 1. Invalid IANA timezone throws instead of silently falling back to UTC
    const fromMs = Date.parse('2026-12-11T08:00:00Z');
    expect(() => computeNextCronRun('0 9 * * *', fromMs, 'Invalid/Zone_XYZ')).toThrow(/Invalid IANA timezone/i);
    expect(() => computeNextCronRun('0 9 * * *', fromMs, '   ')).toThrow(/Invalid IANA timezone/i);

    // 2. Valid IANA timezone computes accurately using cached Intl.DateTimeFormat
    //    09:00 America/New_York (EST = UTC-5) on 2026-12-11 is 14:00:00Z
    const nextNy = computeNextCronRun('0 9 * * *', fromMs, 'America/New_York');
    expect(new Date(nextNy).toISOString()).toBe('2026-12-11T14:00:00.000Z');
    // Repeated calls hit cache and produce identical result
    expect(computeNextCronRun('0 9 * * *', fromMs, 'America/New_York')).toBe(nextNy);

    // 3. Corrupted legacy DB row with invalid timezone & bad host fallback TZ remain fail-safe in findDue and findMissed
    const db = new Database(':memory:');
    try {
      const store = new ScheduleStore(db);
      const sched = store.create({ name: 'Corrupt TZ Row', cron: '30 9 * * *', prompt: 'Ping' });
      const createdAt = Date.parse('2026-12-11T09:00:00Z');
      db.query('UPDATE mod_schedules SET timezone = ?, created_at = ? WHERE id = ?').run(
        'Invalid/Corrupt_DB_Zone',
        createdAt,
        sched.id,
      );

      expect(store.findDue(new Date('2026-12-11T09:30:00Z'), 'Invalid/Host_Zone').map((s) => s.id)).toEqual([sched.id]);
      expect(store.findMissed(new Date('2026-12-11T09:45:00Z'), 60, 'Invalid/Host_Zone').map((s) => s.id)).toEqual([sched.id]);
    } finally {
      db.close();
    }
  });

  test('regression: dispose() before microtask flush suppresses queued onDue callback', async () => {
    const db = new Database(':memory:');
    try {
      const store = new ScheduleStore(db);
      const nowMs = Date.UTC(2026, 5, 15, 12, 30, 0);
      store.create({ name: 'missed-job', kind: 'at', runAt: nowMs - 5 * 60_000, prompt: 'run backup' });
      const events: string[] = [];
      const mod = createSchedulesModule(db, {
        now: () => new Date(nowMs),
        onDue: (s) => {
          events.push(`onDue:${s.name}`);
        },
      });
      mod.setup({
        registerRpc: () => {},
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });
      mod.dispose?.();
      events.push('disposed');
      await Promise.resolve();
      await Promise.resolve();
      await new Promise<void>((r) => { setImmediate(r); });
      expect(events).toEqual(['disposed']);
    } finally {
      db.close();
    }
  });

  test('regression: computeNextCronRun hits valid local minutes across non-:00 DST transitions (Pacific/Chatham & Australia/Lord_Howe)', () => {
    // 1. Pacific/Chatham fall-back on 2026-04-05: 03:45 CHADT (+13:45) -> 02:45 CHAST (+12:45) at 2026-04-04T14:00:00.000Z
    //    Starting at 03:00 CHADT (2026-04-04T13:15:00.000Z), 02:50 CHAST occurs 50 minutes later at 2026-04-04T14:05:00.000Z.
    const chathamFallFrom = Date.parse('2026-04-04T13:15:00.000Z');
    const chathamFall50 = computeNextCronRun('50 2 * * *', chathamFallFrom, 'Pacific/Chatham');
    expect(new Date(chathamFall50).toISOString()).toBe('2026-04-04T14:05:00.000Z');
    const chathamFall45 = computeNextCronRun('45 2 * * *', chathamFallFrom, 'Pacific/Chatham');
    expect(new Date(chathamFall45).toISOString()).toBe('2026-04-04T14:00:00.000Z');

    // 2. Pacific/Chatham spring-forward on 2026-09-27: 02:45 CHAST (+12:45) -> 03:45 CHADT (+13:45) at 2026-09-26T14:00:00.000Z
    //    Starting at 02:00 CHAST (2026-09-26T13:15:00.000Z), 03:50 CHADT occurs 50 minutes later at 2026-09-26T14:05:00.000Z.
    const chathamSpringFrom = Date.parse('2026-09-26T13:15:00.000Z');
    const chathamSpring50 = computeNextCronRun('50 3 * * *', chathamSpringFrom, 'Pacific/Chatham');
    expect(new Date(chathamSpring50).toISOString()).toBe('2026-09-26T14:05:00.000Z');
    const chathamSpring45 = computeNextCronRun('45 3 * * *', chathamSpringFrom, 'Pacific/Chatham');
    expect(new Date(chathamSpring45).toISOString()).toBe('2026-09-26T14:00:00.000Z');

    // 3. Australia/Lord_Howe 30-minute DST fall-back on 2026-04-05: 02:00 LHDT (+11:00) -> 01:30 LHST (+10:30) at 2026-04-04T15:00:00.000Z
    //    Starting at 01:35 LHDT (2026-04-04T14:35:00.000Z), 01:30 LHST occurs 25 minutes later at 2026-04-04T15:00:00.000Z.
    const lordHoweFallFrom = Date.parse('2026-04-04T14:35:00.000Z');
    const lordHoweFall30 = computeNextCronRun('30 1 * * *', lordHoweFallFrom, 'Australia/Lord_Howe');
    expect(new Date(lordHoweFall30).toISOString()).toBe('2026-04-04T15:00:00.000Z');
  });

  test('regression: bounds runAt/anchorAt/intervalMs to safe Date range and hardens formatScheduleSpec on corrupt legacy rows', async () => {
    const db = new Database(':memory:');
    try {
      const store = new ScheduleStore(db);

      // 1. Rejects out-of-range runAt (numeric and ISO), anchorAt, intervalMs, and interval string
      expect(() => store.create({ name: 'bad-runAt-huge', kind: 'at', runAt: 9e15, prompt: 'noop' })).toThrow(/runAt/i);
      expect(() => store.create({ name: 'bad-runAt-max+1', kind: 'at', runAt: MAX_SCHEDULE_EPOCH_MS + 1, prompt: 'noop' })).toThrow(/runAt/i);
      expect(() => store.create({ name: 'bad-runAt-iso', kind: 'at', runAt: '+010000-01-01T00:00:00.000Z', prompt: 'noop' })).toThrow(/runAt/i);
      expect(() => store.create({ name: 'bad-anchor', kind: 'every', intervalMs: 60_000, anchorAt: 9e15, prompt: 'noop' })).toThrow(/anchorAt/i);
      expect(() => store.create({ name: 'bad-interval-ms', kind: 'every', intervalMs: MAX_EVERY_INTERVAL_MS + 1, prompt: 'noop' })).toThrow(/intervalMs/i);
      expect(() => store.create({ name: 'bad-interval-str', kind: 'every', interval: '400d', prompt: 'noop' })).toThrow(/intervalMs/i);
      expect(() => store.create({ name: 'bad-interval-overflow', kind: 'every', interval: '9999999999999999d', prompt: 'noop' })).toThrow(/interval/i);

      // 2. Accepts exact boundary values cleanly
      const maxAt = store.create({ name: 'max-at', kind: 'at', runAt: MAX_SCHEDULE_EPOCH_MS, prompt: 'ok' });
      expect(formatScheduleSpec(maxAt)).toBe('at 9999-12-31T23:59:59.999Z');
      const maxEvery = store.create({ name: 'max-every', kind: 'every', intervalMs: MAX_EVERY_INTERVAL_MS, anchorAt: MAX_SCHEDULE_EPOCH_MS, prompt: 'ok' });
      expect(formatScheduleSpec(maxEvery)).toBe('every 366d');

      // 3. RPC inputSchema also rejects out-of-range values upfront
      const schemas = new Map<string, { safeParse: (input: unknown) => { success: boolean } }>();
      const tools = new Map<string, (input: unknown, ctx: { cwd: string; workspaceRoot: string; sessionId: string }) => Promise<{ output: string }>>();
      const mod = createSchedulesModule(db);
      mod.setup({
        registerRpc: (def) => {
          if (def.inputSchema) schemas.set(def.method, def.inputSchema);
        },
        registerTool: (t) => {
          tools.set(t.name, (input, ctx) => t.execute(input, ctx));
        },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });
      const createSchema = schemas.get('schedules.create')!;
      expect(createSchema.safeParse({ name: 'x', kind: 'at', runAt: 9e15, prompt: 'p' }).success).toBe(false);
      expect(createSchema.safeParse({ name: 'x', kind: 'at', runAt: '+010000-01-01T00:00:00.000Z', prompt: 'p' }).success).toBe(false);
      expect(createSchema.safeParse({ name: 'x', kind: 'every', interval: '400d', prompt: 'p' }).success).toBe(false);
      expect(createSchema.safeParse({ name: 'x', kind: 'every', intervalMs: MAX_EVERY_INTERVAL_MS + 1, prompt: 'p' }).success).toBe(false);
      expect(createSchema.safeParse({ name: 'x', kind: 'every', intervalMs: 5_000, anchorAt: 9e15, prompt: 'p' }).success).toBe(false);

      // 4. Corrupted legacy DB row with out-of-range run_at NEVER crashes formatScheduleSpec or schedules_list
      db.query(
        "INSERT INTO mod_schedules (id, name, kind, cron, run_at, prompt, enabled, created_at) VALUES ('sched_corrupt', 'corrupt-at', 'at', '', 9000000000000000, 'legacy', 1, 1000)",
      ).run();
      const corrupt = store.get('sched_corrupt')!;
      expect(formatScheduleSpec(corrupt)).toBe('at 9000000000000000');
      const listRes = await tools.get('schedules_list')!({}, { cwd: '.', workspaceRoot: '.', sessionId: 's1' });
      expect(listRes.output).toContain('corrupt-at (at 9000000000000000)');
      mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('regression: all 7 RPC handlers and both tools reject after dispose() without resurrecting ScheduleStore', async () => {
    const db = new Database(':memory:');
    try {
      const rpcs = new Map<string, (input: unknown) => Promise<unknown>>();
      const tools = new Map<string, (input: unknown, ctx: { cwd: string; workspaceRoot: string; sessionId: string }) => Promise<unknown>>();
      const mod = createSchedulesModule(db);
      mod.setup({
        registerRpc: (def) => { rpcs.set(def.method, def.handler as (input: unknown) => Promise<unknown>); },
        registerTool: (t) => { tools.set(t.name, (input, ctx) => t.execute(input, ctx)); },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });

      const created = await rpcs.get('schedules.create')!({
        name: 'active-job',
        cron: '0 9 * * *',
        prompt: 'Morning check',
      }) as { id: string };

      mod.dispose?.();

      expect(rpcs.size).toBe(7);
      const rpcCalls: Array<[string, unknown]> = [
        ['schedules.create', { name: 'late-job', cron: '0 9 * * *', prompt: 'Should fail' }],
        ['schedules.list', {}],
        ['schedules.toggle', { id: created.id, enabled: false }],
        ['schedules.delete', { id: created.id }],
        ['schedules.due', {}],
        ['schedules.runs', {}],
        ['schedules.markRun', { id: created.id }],
      ];
      for (const [method, input] of rpcCalls) {
        await expect(rpcs.get(method)!(input)).rejects.toThrow(/disposed/i);
      }

      const toolCtx = { cwd: '.', workspaceRoot: '.', sessionId: 'sess_owner' };
      await expect(tools.get('schedules_list')!({}, toolCtx)).rejects.toThrow(/disposed/i);
      await expect(
        tools.get('schedules_create')!({ name: 'late-tool', cron: '0 9 * * *', prompt: 'Should fail' }, toolCtx),
      ).rejects.toThrow(/disposed/i);

      // Verify SQLite state was NOT mutated post-dispose
      const verifyStore = new ScheduleStore(db);
      const rows = verifyStore.list();
      expect(rows).toHaveLength(1);
      expect(rows[0]!.id).toBe(created.id);
      expect(rows[0]!.enabled).toBe(true);
      expect(verifyStore.listRuns()).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  test('1 regression: reconcileExpiredMissed disables expired at schedules and advances overdue every schedules without dispatching', async () => {
    const db = new Database(':memory:');
    try {
      const store = new ScheduleStore(db);
      const baseMs = Date.UTC(2026, 6, 1, 12, 0, 0); // 12:00 UTC

      // 1. Expired 'at' schedule (3 hours before startup -> outside 60m lookback)
      const expiredAt = store.create({
        name: 'expired-at',
        kind: 'at',
        runAt: baseMs - 3 * 60 * 60_000, // 09:00 UTC
        prompt: 'Should be disabled without dispatching',
      });
      // 2. Recent missed 'at' schedule (20m before startup -> inside 60m lookback)
      const recentAt = store.create({
        name: 'recent-at',
        kind: 'at',
        runAt: baseMs - 20 * 60_000, // 11:40 UTC
        prompt: 'Should be caught up',
      });
      // 3. Overdue 'every' schedule (2h interval, anchored at 08:30 -> missed 10:30, which is 90m ago -> outside 60m lookback!)
      const overdueEvery = store.create({
        name: 'overdue-every',
        kind: 'every',
        intervalMs: 2 * 60 * 60_000,
        anchorAt: baseMs - 3.5 * 60 * 60_000, // 08:30 UTC
        prompt: 'Should advance to 10:30 without dispatching',
      });
      // Ensure created_at is <= anchor so computeNextEveryRun uses the 10:30 slot
      db.query('UPDATE mod_schedules SET created_at = ? WHERE id = ?').run(baseMs - 4 * 60 * 60_000, overdueEvery.id);

      // 4. Overdue 'every' schedule whose latest missed slot is inside 60m lookback (30m interval, anchored at 10:15 -> 11:45 is 15m ago)
      const recentEvery = store.create({
        name: 'recent-every',
        kind: 'every',
        intervalMs: 30 * 60_000,
        anchorAt: baseMs - 105 * 60_000, // 10:15 UTC
        prompt: 'Should be caught up',
      });
      db.query('UPDATE mod_schedules SET created_at = ? WHERE id = ?').run(baseMs - 4 * 60 * 60_000, recentEvery.id);

      // 5. Boundary 'every' schedule: anchor=08:00, interval=2h, now=12:00 (exact slot boundary!).
      //    Missed slot 10:00 is outside 60m lookback -> advances last_run_at to 10:00, leaving 12:00 due on next tick!
      const boundaryEvery = store.create({
        name: 'boundary-every',
        kind: 'every',
        intervalMs: 2 * 60 * 60_000,
        anchorAt: baseMs - 4 * 60 * 60_000, // 08:00 UTC
        prompt: 'Boundary slot at 12:00 stays due',
      });
      db.query('UPDATE mod_schedules SET created_at = ? WHERE id = ?').run(baseMs - 5 * 60 * 60_000, boundaryEvery.id);

      const dispatchedIds: string[] = [];
      const mod = createSchedulesModule(db, {
        now: () => new Date(baseMs),
        onDue: async (sched) => {
          dispatchedIds.push(sched.id);
        },
      });
      try {
        mod.setup({
          registerRpc: () => {},
          registerTool: () => {},
          publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: baseMs, event }),
        });
        await Promise.resolve();
        await Promise.resolve();

        // Only the two schedules within the 60m lookback window were dispatched
        expect(dispatchedIds.sort()).toEqual([recentAt.id, recentEvery.id].sort());

        // Expired 'at' schedule is disabled, its history says so, and it never appears in findDue
        const reloadedExpiredAt = store.get(expiredAt.id)!;
        expect(reloadedExpiredAt.enabled).toBe(false);
        expect(reloadedExpiredAt.lastRunAt).toBeUndefined();
        expect(store.listRuns(expiredAt.id).map((r) => r.status)).toEqual(['skipped']);

        // Overdue 'every' schedule advanced to latest missed slot (10:30 UTC) with zero runs
        const reloadedOverdueEvery = store.get(overdueEvery.id)!;
        expect(reloadedOverdueEvery.enabled).toBe(true);
        expect(reloadedOverdueEvery.lastRunAt).toBe(baseMs - 90 * 60_000); // 10:30 UTC
        expect(store.listRuns(overdueEvery.id)).toHaveLength(0);

        // Boundary 'every' schedule advanced to 10:00 UTC -> 12:00 UTC is due right now!
        const reloadedBoundaryEvery = store.get(boundaryEvery.id)!;
        expect(reloadedBoundaryEvery.lastRunAt).toBe(baseMs - 2 * 60 * 60_000); // 10:00 UTC
        expect(store.listRuns(boundaryEvery.id)).toHaveLength(0);

        // Subsequent findDue at startupNow (12:00 UTC) must NOT fire expiredAt or overdueEvery,
        // and MUST include boundaryEvery (due at exact 12:00 UTC slot).
        const dueAtStartup = store.findDue(new Date(baseMs)).map((s) => s.id);
        expect(dueAtStartup).not.toContain(expiredAt.id);
        expect(dueAtStartup).not.toContain(overdueEvery.id);
        expect(dueAtStartup).toContain(boundaryEvery.id);

        // At 12:30 UTC (next slot for overdueEvery), overdueEvery fires cleanly on schedule!
        const dueAtNextSlot = store.findDue(new Date(baseMs + 30 * 60_000)).map((s) => s.id);
        expect(dueAtNextSlot).toContain(overdueEvery.id);

        // Invalid date throws cleanly
        expect(() => store.reconcileExpiredMissed(new Date('not-a-date'))).toThrow(/Invalid date/i);
      } finally {
        mod.dispose?.();
      }
    } finally {
      db.close();
    }
  });

  test('sub-30s dynamic ticker delay, overlapPolicy (skip/queue/allow), DST fall-back slot deduplication, and explicit projectId', async () => {
    const db = new Database(':memory:');
    try {
      const store = new ScheduleStore(db);
      const baseMs = Date.parse('2026-12-11T12:00:00.000Z');

      // 1. Sub-30s 'every' interval computes exact dynamic delay clamped to [1_000ms, 30_000ms]
      const fastSched = store.create({
        projectId: 'proj_fast',
        name: 'Sub-30s probe',
        kind: 'every',
        interval: '2s',
        anchorAt: baseMs,
        prompt: 'Check fast health',
      });
      expect(fastSched.projectId).toBe('proj_fast');
      expect(fastSched.overlapPolicy).toBe('skip');
      expect(store.get(fastSched.id)?.projectId).toBe('proj_fast');

      // Force created_at to baseMs so next due is baseMs + 2_000
      db.query('UPDATE mod_schedules SET created_at = ? WHERE id = ?').run(baseMs, fastSched.id);
      const delay2s = computeNextTickDelayMs(store.list(), baseMs, 'UTC');
      expect(delay2s).toBe(2_000);

      // Clamps below 1_000ms to 1_000ms and above 30_000ms to 30_000ms
      expect(computeNextTickDelayMs(store.list(), baseMs + 1_800, 'UTC')).toBe(1_000);
      store.delete(fastSched.id);
      const slowCron = store.create({
        name: 'Hourly job',
        kind: 'cron',
        cron: '0 * * * *',
        prompt: 'Hourly check',
      });
      expect(computeNextTickDelayMs([slowCron], baseMs, 'UTC')).toBe(30_000);
      store.delete(slowCron.id);

      // 2. Overlap policies: skip (default), queue, allow
      let currentMs = baseMs;
      const gates = new Map<string, Array<() => void>>();
      const invoked: string[] = [];
      let resolveQueueSecond!: () => void;
      const queueSecondStarted = new Promise<void>((r) => { resolveQueueSecond = r; });
      const ticker = new ScheduleTicker(store, {
        now: () => new Date(currentMs),
        setTimeoutFn: () => 1 as unknown as ReturnType<typeof setTimeout>,
        clearTimeoutFn: () => {},
        onDue: async (sched) => {
          invoked.push(sched.name);
          if (sched.name === 'queue-job' && invoked.filter((n) => n === 'queue-job').length === 2) {
            resolveQueueSecond();
          }
          await new Promise<void>((resolve) => {
            const list = gates.get(sched.id) ?? [];
            list.push(resolve);
            gates.set(sched.id, list);
          });
        },
      });

      const skipSched = store.create({
        name: 'skip-job',
        kind: 'every',
        intervalMs: 2_000,
        anchorAt: baseMs,
        overlapPolicy: 'skip',
        prompt: 'Slow skip job',
      });
      const queueSched = store.create({
        name: 'queue-job',
        kind: 'every',
        intervalMs: 2_000,
        anchorAt: baseMs,
        overlapPolicy: 'queue',
        prompt: 'Slow queue job',
      });
      const allowSched = store.create({
        name: 'allow-job',
        kind: 'every',
        intervalMs: 2_000,
        anchorAt: baseMs,
        overlapPolicy: 'allow',
        prompt: 'Concurrent allow job',
      });
      db.query('UPDATE mod_schedules SET created_at = ?').run(baseMs);

      ticker.start(false);
      // First tick at +2s: all 3 launch and block on their gates
      currentMs = baseMs + 2_000;
      ticker.tickOnce();
      await Promise.resolve();
      await Promise.resolve();
      expect(invoked).toEqual(['allow-job', 'queue-job', 'skip-job']);
      expect([...ticker.getRunningScheduleIds()].sort()).toEqual([allowSched.id, queueSched.id, skipSched.id].sort());

      // Second tick at +4s while all 3 are still running:
      // - skip-job: skipped (records 'skipped_overlap')
      // - queue-job: queued (1 follow-up pending)
      // - allow-job: runs concurrently!
      currentMs = baseMs + 4_000;
      ticker.tickOnce();
      await Promise.resolve();
      await Promise.resolve();
      expect(invoked.filter((n) => n === 'skip-job')).toHaveLength(1);
      expect(invoked.filter((n) => n === 'queue-job')).toHaveLength(1);
      expect(invoked.filter((n) => n === 'allow-job')).toHaveLength(2);
      expect(store.listRuns(skipSched.id).some((r) => r.status === 'skipped_overlap')).toBe(true);

      // Release first queue-job run -> queued follow-up dispatches immediately!
      gates.get(queueSched.id)!.shift()!();
      await queueSecondStarted;
      expect(invoked.filter((n) => n === 'queue-job')).toHaveLength(2);

      // Release remaining gates and stop ticker
      for (const list of gates.values()) {
        while (list.length > 0) list.shift()!();
      }
      await Promise.resolve();
      await Promise.resolve();
      ticker.stop();

      // 3. DST fall-back protection: America/New_York 2024-11-03 01:30 occurs twice in UTC (05:30Z EDT & 06:30Z EST)
      const dstSched = store.create({
        projectId: 'proj_dst',
        name: 'DST fall-back job',
        kind: 'cron',
        cron: '30 1 * * *',
        timezone: 'America/New_York',
        prompt: 'Nightly 01:30 ET job',
      });
      const firstOccurrenceMs = Date.parse('2024-11-03T05:30:00.000Z'); // 01:30 EDT
      const secondOccurrenceMs = Date.parse('2024-11-03T06:30:00.000Z'); // 01:30 EST (repeated wall clock)
      db.query('UPDATE mod_schedules SET created_at = ? WHERE id = ?').run(firstOccurrenceMs - 3_600_000, dstSched.id);

      expect(computeCronSlotKey(new Date(firstOccurrenceMs), 'America/New_York'))
        .toBe(computeCronSlotKey(new Date(secondOccurrenceMs), 'America/New_York'));

      // First occurrence at 05:30Z is due
      expect(store.findDue(new Date(firstOccurrenceMs)).map((s) => s.id)).toContain(dstSched.id);
      store.markRunRecord(dstSched.id, firstOccurrenceMs, 'dispatched', undefined, 'UTC');
      const afterFirst = store.get(dstSched.id)!;
      expect(afterFirst.lastFiredUtcMs).toBe(firstOccurrenceMs);
      expect(afterFirst.lastFiredSlotKey).toBe('2024-11-03T01:30@America/New_York');

      // Second occurrence 1 hour later at 06:30Z (same local 01:30 slot!) MUST NOT double-fire!
      expect(store.findDue(new Date(secondOccurrenceMs)).map((s) => s.id)).not.toContain(dstSched.id);
      expect(store.findMissed(new Date(secondOccurrenceMs + 60_000), 120).map((s) => s.id)).not.toContain(dstSched.id);

      // Next day 2024-11-04 01:30 EST (06:30Z) fires normally!
      const nextDayMs = Date.parse('2024-11-04T06:30:00.000Z');
      expect(store.findDue(new Date(nextDayMs)).map((s) => s.id)).toContain(dstSched.id);
    } finally {
      db.close();
    }
  });

  test('reconcileExpiredMissed updates both last_run_at and last_fired_utc_ms so expired every schedules do not fire immediately on next tick', () => {
    const db = new Database(':memory:');
    try {
      const store = new ScheduleStore(db);
      const t0 = Date.parse('2026-12-11T00:00:00.000Z');
      const intervalMs = 2 * 60 * 60_000; // every 2 hours
      const sched = store.create({
        name: 'Every 2h sync',
        kind: 'every',
        intervalMs,
        anchorAt: t0,
        prompt: 'Sync repository',
      });
      db.query('UPDATE mod_schedules SET created_at = ? WHERE id = ?').run(t0, sched.id);

      // Schedule fired cleanly at 02:00Z (sets both last_run_at and last_fired_utc_ms = 02:00Z)
      const firstRunAt = t0 + intervalMs;
      store.markRunRecord(sched.id, firstRunAt, 'dispatched');
      const afterFirst = store.get(sched.id)!;
      expect(afterFirst.lastRunAt).toBe(firstRunAt);
      expect(afterFirst.lastFiredUtcMs).toBe(firstRunAt);

      // Daemon was offline until 09:30Z with a 60m lookback window (windowStart = 08:30Z).
      // Missed slots were 04:00Z, 06:00Z, 08:00Z — all older than 08:30Z!
      const nowMs = Date.parse('2026-12-11T09:30:00.000Z');
      const reconciled = store.reconcileExpiredMissed(new Date(nowMs), 60);
      expect(reconciled.advancedEvery).toEqual([sched.id]);

      const expectedLatestBeforeNow = Date.parse('2026-12-11T08:00:00.000Z');
      const afterReconcile = store.get(sched.id)!;
      expect(afterReconcile.lastRunAt).toBe(expectedLatestBeforeNow);
      expect(afterReconcile.lastFiredUtcMs).toBe(expectedLatestBeforeNow);

      // Next tick at 09:30Z and 09:59Z MUST NOT fire the expired schedule immediately!
      expect(store.findDue(new Date(nowMs)).map((s) => s.id)).not.toContain(sched.id);
      expect(store.findDue(new Date(Date.parse('2026-12-11T09:59:00.000Z'))).map((s) => s.id)).not.toContain(sched.id);

      // Next genuine future occurrence at 10:00Z fires right on schedule
      expect(store.findDue(new Date(Date.parse('2026-12-11T10:00:00.000Z'))).map((s) => s.id)).toContain(sched.id);
    } finally {
      db.close();
    }
  });

  test('a schedule whose clock changes runs each of its times once', async () => {
    const runsOf = async (cron: string, zone: string, lastSlotKey: string | null, updatedAt: string, untilAt: string): Promise<string[]> => {
      const db = new Database(':memory:');
      const store = new ScheduleStore(db);
      const { id } = store.create({ name: 'Backup', cron, prompt: 'Back up' });
      db.query('UPDATE mod_schedules SET last_fired_slot_key = ?, created_at = ? WHERE id = ?')
        .run(lastSlotKey, Date.parse('2027-01-11T06:00:00Z'), id);
      store.settleClocks(undefined);
      const ran: string[] = [];
      let nowMs = Date.parse(updatedAt);
      const ticker = new ScheduleTicker(store, {
        now: () => new Date(nowMs),
        getTimeZone: () => zone,
        onDue: () => {
          ran.push(new Date(nowMs).toISOString().slice(5, 16));
        },
      });
      ticker.start();
      for (; nowMs < Date.parse(untilAt); nowMs += 30_000) {
        ticker.tickOnce();
        await new Promise((done) => setImmediate(done));
      }
      ticker.stop();
      db.close();
      return ran;
    };

    // Daily at 9:00, last run by UTC
    expect(await runsOf('0 9 * * *', 'America/New_York', '2027-01-12T09:00@UTC', '2027-01-12T10:00:00Z', '2027-01-14T00:00:00Z')).toEqual(['01-13T14:00']);
    expect(await runsOf('0 9 * * *', 'Asia/Tokyo', '2027-01-11T09:00@UTC', '2027-01-12T06:00:00Z', '2027-01-14T00:01:00Z')).toEqual(['01-12T06:00', '01-13T00:00', '01-14T00:00']);
    // Made at 6:00 UTC by a version that didn't say which clock it goes by, and not run yet
    expect(await runsOf('0 9 * * *', 'Asia/Tokyo', null, '2027-01-11T07:00:00Z', '2027-01-12T00:01:00Z')).toEqual(['01-11T07:00', '01-12T00:00']);
    // Hourly: the clocks differ by more than the hour between two runs
    expect(await runsOf('0 * * * *', 'America/New_York', '2027-01-12T09:00@UTC', '2027-01-12T09:20:00Z', '2027-01-12T12:01:00Z')).toEqual(['01-12T10:00', '01-12T11:00', '01-12T12:00']);
  });
});
