import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import type { ModuleContext, ModuleToolRegistration } from '@goodvibes/contracts';
import { OccasionStore, createOccasionsModule } from './index.ts';

describe('mod-occasions', () => {
  test('suppresses owner own birthday, respects per-year acks, and tracks gift history + travel plans', () => {
    const db = new Database(':memory:');
    const store = new OccasionStore(db, { getOwnerNames: () => ['Jordan', 'Jordy'] });

    const own = store.save({ title: "Jordan's Birthday", kind: 'birthday', month: 5, day: 10 });
    expect(own.subjectAttribution).toBe('owner');

    const mom = store.save({ title: "Mom's Birthday", kind: 'birthday', month: 5, day: 12, recipientName: 'Mom', actionKind: 'gift-giving' });
    const holiday = store.save({ title: 'Tax Day', kind: 'holiday', month: 5, day: 11, actionKind: 'neither' });

    const from = new Date('2026-05-05T00:00:00Z');
    const due = store.sweepDue(14, from);
    // Only Mom's birthday is due (own birthday + actionKind=neither suppressed)
    expect(due.map((d) => d.id)).toEqual([mom.id]);
    expect(due.some((d) => d.id === own.id || d.id === holiday.id)).toBe(false);

    // Record gift + ack for 2026 -> no longer due in 2026, still due in 2027!
    const gift = store.recordGift({ occasionId: mom.id, year: 2026, item: 'Espresso Grinder', priceUsd: 89.99 });
    expect(store.listGifts(mom.id).map((g) => g.id)).toEqual([gift.id]);
    store.acknowledge(mom.id, 2026, 'Ordered gift');
    expect(store.sweepDue(14, from)).toEqual([]);
    expect(store.sweepDue(14, new Date('2027-05-05T00:00:00Z')).map((d) => d.id)).toEqual([mom.id]);

    // Travel / ambient plans
    const plan = store.savePlan({ title: 'Kyoto Trip', startIso: '2026-10-01', endIso: '2026-10-10', destination: 'Kyoto' });
    expect(store.listPlans().map((p) => p.id)).toEqual([plan.id]);
    expect(store.deletePlan(plan.id)).toBe(true);
    expect(store.listPlans()).toEqual([]);
    db.close();
  });

  test('9///P3: classifyOccasion batteries, Feb 29 leap-year handling, owner-name word boundaries, validation, edit, and cadence stages', async () => {
    const db = new Database(':memory:');
    let subjectCalls = 0;
    let interestCalls = 0;
    const fakePort = {
      ask: async (req: { questions: Record<string, unknown> }) => {
        if ('subject' in req.questions) {
          subjectCalls += 1;
          return { answers: { subject: { type: 'choice', choice: 'other', confidence: 0.95, probabilities: { owner: 0.02, other: 0.95, unattributed: 0.03 } } }, recordAction: () => {} };
        }
        interestCalls += 1;
        return { answers: { action_kind: { type: 'choice', choice: 'gift-giving', confidence: 0.95, probabilities: { 'gift-giving': 0.95, 'remember-only': 0.03, neither: 0.02 } } }, recordAction: () => {} };
      },
    };

    const store = new OccasionStore(db, {
      getOwnerNames: () => ['Al'],
      judgmentPort: () => fakePort as never,
    });

    // P3-2: Owner-name boundary collision: owner "Al" MUST NOT suppress "Alice's Birthday", while "Al's Birthday" IS owner!
    const alice = store.save({ title: "Alice's Birthday", kind: 'birthday', month: 6, day: 15 });
    expect(alice.subjectAttribution).toBe('unattributed');
    const alOwn = store.save({ title: "Al's Birthday", kind: 'birthday', month: 6, day: 16 });
    expect(alOwn.subjectAttribution).toBe('owner');
    // A title that only mentions the owner is somebody else's date, and must get its reminder
    for (const title of ["Al's wife's birthday", "Al and Maria's anniversary", "Al Brown's birthday"]) {
      expect(store.save({ title, kind: 'birthday', month: 7, day: 1 }).subjectAttribution).toBe('unattributed');
    }

    // P3-2: Feb 29 leap-year validation & non-leap-year Feb 28 fallback
    expect(() => store.save({ title: 'Impossible Leap', month: 2, day: 29, year: 2026 })).toThrow(/non-leap year/i);
    const leap = store.save({ title: 'Leap Friend Birthday', kind: 'birthday', month: 2, day: 29, year: 2024 });
    const upcomingNonLeap = store.upcoming(10, new Date('2026-02-25T00:00:00Z'));
    const leapMatch = upcomingNonLeap.find((o) => o.id === leap.id);
    expect(leapMatch?.daysUntil).toBe(3); // Observed Feb 28 in non-leap year 2026!

    // P1-9 #7: saveClassified / classifyOccasion invokes both occasionSubjectBattery and occasionInterestBattery
    const classified = await store.saveClassified({ title: 'Partner Anniversary', month: 9, day: 20 });
    expect(subjectCalls).toBe(1);
    expect(interestCalls).toBe(1);
    expect(classified.subjectAttribution).toBe('other');
    expect(classified.actionKind).toBe('gift-giving');

    // P2-4: edit() and cadence stages
    const edited = store.edit(alice.id, { title: "Alice's 30th Birthday", day: 14 });
    expect(edited.title).toBe("Alice's 30th Birthday");
    expect(edited.day).toBe(14);
    const dueStages = store.sweepDue(14, new Date('2026-06-08T00:00:00Z'));
    const aliceDue = dueStages.find((d) => d.id === alice.id);
    expect(aliceDue?.cadenceStage).toBe('order_gift'); // 6 days out -> order_gift

    // P2-3: acknowledge, recordGift validate occasionId exists; savePlan validates ISO timestamps & ordering
    expect(() => store.acknowledge('occ_missing', 2026)).toThrow(/Unknown occasion/i);
    expect(() => store.recordGift({ occasionId: 'occ_missing', year: 2026, item: 'Mug' })).toThrow(/Unknown occasion/i);
    expect(() => store.savePlan({ title: 'Bad Start', startIso: 'not-a-date' })).toThrow(/Invalid plan startIso/i);
    expect(() => store.savePlan({ title: 'Reversed', startIso: '2026-10-10', endIso: '2026-10-01' })).toThrow(/cannot precede/i);

    db.close();
  });

  test('a new title judges again whose date it is, unless the user said it', async () => {
    const db = new Database(':memory:');
    try {
      let answers = true;
      let asked = 0;
      const port = {
        ask: async () => {
          asked += 1;
          if (!answers) throw new Error('no answer');
          return { answers: { subject: { type: 'choice', choice: 'owner', confidence: 0.95, probabilities: { owner: 0.95, other: 0.03, unattributed: 0.02 } } }, recordAction: () => {} };
        },
      };
      let hasModel = false;
      const store = new OccasionStore(db, { getOwnerNames: () => ['Dan'], judgmentPort: () => (hasModel ? port as never : undefined) });
      const due = () => store.sweepDue(14, new Date('2026-06-08T00:00:00Z')).map((d) => d.title);
      const date = { kind: 'birthday', month: 6, day: 14 } as const;

      const own = store.save({ title: "Dan's birthday", ...date });
      expect(due()).toEqual([]);
      await store.editClassified(own.id, { title: "Dan's wife's birthday" });
      expect(due()).toEqual(["Dan's wife's birthday"]);
      await store.editClassified(own.id, { title: "Dan's birthday" });
      expect(due()).toEqual([]);

      // What the user said stays, both ways
      await store.editClassified(own.id, { title: 'The big day', subjectAttribution: 'owner' });
      await store.editClassified(own.id, { title: 'The very big day' });
      const friend = store.save({ title: "Dan's birthday", subjectAttribution: 'other', ...date });
      await store.editClassified(friend.id, { title: "Dan's 40th birthday" });
      expect(due()).toEqual(["Dan's 40th birthday"]);
      expect(store.delete(friend.id)).toBe(true);

      // The decision model is asked about a new title only, and the title decides where the model gives no answer
      hasModel = true;
      const surprise = store.save({ title: "Maria's party", ...date });
      await store.editClassified(surprise.id, { title: "Maria's party", notes: 'at eight' });
      await store.editClassified(own.id, { title: 'The biggest day' });
      expect(asked).toBe(0);
      expect(due()).toEqual(["Maria's party"]);
      await store.editClassified(surprise.id, { title: 'My party' });
      expect(asked).toBe(1);
      expect(due()).toEqual([]);
      answers = false;
      await store.editClassified(surprise.id, { title: "Maria's party" });
      expect(due()).toEqual(["Maria's party"]);
    } finally {
      db.close();
    }
  });

  test('saveClassified preserves kind-based defaults when judgmentPort abstains', async () => {
    const db = new Database(':memory:');
    try {
      const abstainingPort = {
        ask: async (req: { questions: Record<string, unknown> }) => {
          if ('subject' in req.questions) {
            return {
              answers: { subject: { type: 'choice', choices: { owner: 0.34, other: 0.33, unattributed: 0.33 } } },
              recordAction: () => {},
            };
          }
          return {
            answers: { action_kind: { type: 'choice', choices: { 'gift-giving': 0.34, 'remember-only': 0.33, neither: 0.33 } } },
            recordAction: () => {},
          };
        },
      };
      const store = new OccasionStore(db, { judgmentPort: () => abstainingPort as never });

      const bday = await store.saveClassified({ title: 'Sam Birthday', kind: 'birthday', month: 5, day: 12 });
      expect(bday.actionKind).toBe('gift-giving');

      const anniv = await store.saveClassified({ title: 'Wedding Anniversary', kind: 'anniversary', month: 8, day: 20 });
      expect(anniv.actionKind).toBe('gift-giving');

      const holiday = await store.saveClassified({ title: 'Labor Day', kind: 'holiday', month: 9, day: 7 });
      expect(holiday.actionKind).toBe('neither');

      const other = await store.saveClassified({ title: 'Tax Filing Deadline', kind: 'other', month: 4, day: 15 });
      expect(other.actionKind).toBe('remember-only');
    } finally {
      db.close();
    }
  });

  test('Audit #4: saveClassified redacts Bearer tokens before invoking judgmentPort', async () => {
    const db = new Database(':memory:');
    try {
      const capturedPrompts: string[] = [];
      const recordingPort = {
        ask: async (req: { questions: Record<string, unknown> }) => {
          capturedPrompts.push(JSON.stringify(req));
          if ('subject' in req.questions) {
            return {
              answers: { subject: { type: 'choice', choice: 'other', confidence: 0.96, probabilities: { owner: 0.02, other: 0.96, unattributed: 0.02 } } },
              recordAction: () => {},
            };
          }
          return {
            answers: { action_kind: { type: 'choice', choice: 'gift-giving', confidence: 0.96, probabilities: { 'gift-giving': 0.96, 'remember-only': 0.02, neither: 0.02 } } },
            recordAction: () => {},
          };
        },
      };
      const store = new OccasionStore(db, {
        getOwnerNames: () => ['Jordan'],
        judgmentPort: () => recordingPort as never,
      });

      const saved = await store.saveClassified({
        title: 'Partner Anniversary Bearer tok_occ_title_12345',
        notes: 'Reservation auth Bearer tok_occ_note_67890',
        month: 9,
        day: 20,
      });
      expect(saved.subjectAttribution).toBe('other');
      expect(saved.actionKind).toBe('gift-giving');
      expect(capturedPrompts.length).toBe(2);
      const joined = capturedPrompts.join('\n');
      expect(joined).not.toContain('tok_occ_title_12345');
      expect(joined).not.toContain('tok_occ_note_67890');
      expect(joined).toContain('[REDACTED_TOKEN]');
    } finally {
      db.close();
    }
  });

  test('sweepDue omits occasions whose resolved cadenceStage is none', () => {
    const db = new Database(':memory:');
    try {
      const store = new OccasionStore(db);
      const from = new Date('2026-06-01T00:00:00Z');
      // 10 days out, remember-only -> cadenceStage 'none' -> MUST be omitted by sweepDue(14)
      const rememberFar = store.save({ title: 'Team Lunch', kind: 'other', month: 6, day: 11, actionKind: 'remember-only' });
      // 2 days out, remember-only -> cadenceStage 'heads_up' -> MUST be included
      const rememberNear = store.save({ title: 'Dentist Reminder', kind: 'other', month: 6, day: 3, actionKind: 'remember-only' });
      // 10 days out, gift-giving -> cadenceStage 'plan_gift' -> MUST be included
      const giftPlan = store.save({ title: 'Friend Birthday', kind: 'birthday', month: 6, day: 11, actionKind: 'gift-giving' });
      // 20 days out, gift-giving -> cadenceStage 'none' -> MUST be omitted by sweepDue(30)
      const giftTooFar = store.save({ title: 'Cousin Birthday', kind: 'birthday', month: 6, day: 21, actionKind: 'gift-giving' });

      const due14 = store.sweepDue(14, from);
      expect(due14.every((d) => d.cadenceStage !== 'none')).toBe(true);
      expect(due14.map((d) => d.id)).toEqual([rememberNear.id, giftPlan.id]);
      expect(due14.some((d) => d.id === rememberFar.id)).toBe(false);

      const due30 = store.sweepDue(30, from);
      expect(due30.every((d) => d.cadenceStage !== 'none')).toBe(true);
      expect(due30.some((d) => d.id === giftTooFar.id)).toBe(false);
    } finally {
      db.close();
    }
  });

  test('getExtraSecrets redacts custom vault secrets across RPCs/tool, and unknown sessionIds are refused', async () => {
    const db = new Database(':memory:');
    const customSecret = 'UNPREFIXED_OCCASION_VAULT_SECRET_R26';
    const capturedPrompts: string[] = [];
    const spyPort = {
      ask: async (req: { questions: Record<string, unknown> }) => {
        capturedPrompts.push(JSON.stringify(req));
        if ('subject' in req.questions) {
          return {
            answers: { subject: { type: 'choice', choice: 'other', confidence: 0.95, probabilities: { owner: 0.02, other: 0.95, unattributed: 0.03 } } },
            recordAction: () => {},
          };
        }
        return {
          answers: { action_kind: { type: 'choice', choice: 'gift-giving', confidence: 0.95, probabilities: { 'gift-giving': 0.95, 'remember-only': 0.03, neither: 0.02 } } },
          recordAction: () => {},
        };
      },
    };
    try {
      const rpcs = new Map<string, (params: unknown) => Promise<unknown>>();
      const tools = new Map<string, ModuleToolRegistration>();
      const mod = createOccasionsModule(db, {
        getOwnerNames: () => ['Jordan'],
        isKnownSession: (sid) => sid === 'sess-clean',
        judgmentPort: () => spyPort as never,
        getExtraSecrets: () => [customSecret],
      });
      const mockCtx: ModuleContext = {
        registerRpc: (spec) => { rpcs.set(spec.method, async (p) => spec.handler(spec.inputSchema.parse(p))); },
        registerTool: (tool) => { tools.set(tool.name, tool); },
        publishEvent: () => ({ seq: 0, eventId: 'e', ts: 0, event: { type: 'project.deleted', projectId: 'p' } }),
      };
      await mod.setup(mockCtx);

      // Clean session can save via tool & RPCs, and custom vault secret is redacted from DB & judgmentPort prompts
      const saveTool = tools.get('occasions_save')!;
      const toolRes = await saveTool.execute(
        { title: `Mom Birthday ${customSecret}`, kind: 'birthday', month: 7, day: 4, notes: `Note ${customSecret}` },
        { cwd: '/tmp', workspaceRoot: '/tmp', sessionId: 'sess-clean' },
      );
      expect(toolRes.output).not.toContain(customSecret);
      expect(toolRes.output).toContain('[REDACTED]');
      expect(capturedPrompts.length).toBe(2);
      expect(capturedPrompts.join('\n')).not.toContain(customSecret);

      const saved = (await rpcs.get('occasions.save')!({
        title: `Partner Anniversary ${customSecret}`,
        kind: 'anniversary',
        month: 8,
        day: 12,
        notes: `Secret ${customSecret}`,
        recipientName: `Alex ${customSecret}`,
        sessionId: 'sess-clean',
      })) as { id: string; title: string; notes?: string; recipientName?: string };
      expect(saved.title).not.toContain(customSecret);
      expect(saved.notes).not.toContain(customSecret);
      expect(saved.recipientName).not.toContain(customSecret);

      const edited = (await rpcs.get('occasions.edit')!({
        id: saved.id,
        notes: `Updated ${customSecret}`,
        sessionId: 'sess-clean',
      })) as { notes?: string };
      expect(edited.notes).not.toContain(customSecret);

      const gift = (await rpcs.get('occasions.gifts.add')!({
        occasionId: saved.id,
        year: 2026,
        item: `Watch ${customSecret}`,
        notes: `Receipt ${customSecret}`,
        sessionId: 'sess-clean',
      })) as { item: string; notes?: string };
      expect(gift.item).not.toContain(customSecret);
      expect(gift.notes).not.toContain(customSecret);

      const plan = (await rpcs.get('occasions.plans.save')!({
        title: `Trip ${customSecret}`,
        startIso: '2026-10-01',
        destination: `Tokyo ${customSecret}`,
        notes: `Hotel ${customSecret}`,
        sessionId: 'sess-clean',
      })) as { id: string; title: string; destination?: string; notes?: string };
      expect(plan.title).not.toContain(customSecret);
      expect(plan.destination).not.toContain(customSecret);
      expect(plan.notes).not.toContain(customSecret);

      // Fabricated/unknown sessionId is refused
      await expect(
        rpcs.get('occasions.save')!({ title: 'Forged Session', month: 1, day: 1, sessionId: 'sess-forged-clean' }),
      ).rejects.toThrow(/unknown or closed sessionId/i);
      await expect(
        rpcs.get('occasions.delete')!({ id: saved.id, sessionId: 'sess-forged-clean' }),
      ).rejects.toThrow(/unknown or closed sessionId/i);

      // Known session can ack, delete plan, and delete occasion
      await rpcs.get('occasions.ack')!({ occasionId: saved.id, year: 2026, note: `Ack ${customSecret}`, sessionId: 'sess-clean' });
      const ackRow = db.query<{ note: string | null }, [string]>('SELECT note FROM mod_occasion_acks WHERE occasion_id = ?').get(saved.id);
      expect(ackRow?.note ?? '').not.toContain(customSecret);
      expect(await rpcs.get('occasions.plans.delete')!({ id: plan.id, sessionId: 'sess-clean' })).toEqual({ deleted: true });
      expect(await rpcs.get('occasions.delete')!({ id: saved.id, sessionId: 'sess-clean' })).toEqual({ deleted: true });

      await mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('occasions_upcoming tool refuses non-owner sessions fail-closed while owner sessions succeed', async () => {
    const db = new Database(':memory:');
    const tools = new Map<string, ModuleToolRegistration>();
    const mod = createOccasionsModule(db, {
      isNonOwnerSession: (sid) => sid === 'sess-peer-non-owner',
    });
    try {
      await mod.setup({
        registerRpc: () => {},
        registerTool: (t) => { tools.set(t.name, t); },
        publishEvent: () => ({ seq: 0, eventId: 'e', ts: 0, event: { type: 'project.deleted', projectId: 'p' } }),
      });

      const store = new OccasionStore(db);
      const target = new Date(Date.now() + 2 * 86_400_000);
      store.save({
        title: 'Private Family Anniversary R28',
        kind: 'anniversary',
        month: target.getUTCMonth() + 1,
        day: target.getUTCDate(),
        actionKind: 'gift-giving',
        subjectAttribution: 'other',
      });

      const upcomingTool = tools.get('occasions_upcoming')!;
      const denied = await upcomingTool.execute(
        { withinDays: 14 },
        { cwd: '.', workspaceRoot: '.', sessionId: 'sess-peer-non-owner' },
      );
      expect(denied.isError).toBe(true);
      expect(denied.output).toBe('Refused occasions_upcoming: non-owner / peer-exposed session cannot read private owner data.');
      expect(denied.output).not.toContain('Private Family Anniversary R28');

      // Positive control: owner session sees upcoming occasion
      const ok = await upcomingTool.execute(
        { withinDays: 14 },
        { cwd: '.', workspaceRoot: '.', sessionId: 'sess-owner' },
      );
      expect(ok.isError).toBeUndefined();
      expect(ok.output).toContain('Private Family Anniversary R28');

      // Sibling check: occasions_save also refuses non-owner sessions cleanly with isError: true
      const saveTool = tools.get('occasions_save')!;
      const deniedSave = await saveTool.execute(
        { title: 'Injected Occasion', month: 6, day: 15 },
        { cwd: '.', workspaceRoot: '.', sessionId: 'sess-peer-non-owner' },
      );
      expect(deniedSave.isError).toBe(true);
      expect(deniedSave.output).toMatch(/Refused occasions_save/);

      const okSave = await saveTool.execute(
        { title: 'Owner Team Offsite', month: 6, day: 15 },
        { cwd: '.', workspaceRoot: '.', sessionId: 'sess-owner' },
      );
      expect(okSave.isError).toBeUndefined();
      expect(okSave.output).toContain('Owner Team Offsite');

      await mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('occasions_save activityLabel redacts custom getExtraSecrets values', async () => {
    const db = new Database(':memory:');
    const extraSecret = 'custom_occasion_secret_r32_667788';
    const toolLabels = new Map<string, (input: unknown) => string>();
    const mod = createOccasionsModule(db, {
      getExtraSecrets: () => [extraSecret],
    });
    try {
      await mod.setup({
        registerRpc: () => {},
        registerTool: (t) => {
          toolLabels.set(t.name, (i) => t.activityLabel?.(i) ?? '');
        },
        publishEvent: () => ({ seq: 0, eventId: 'e', ts: 0, event: { type: 'project.deleted', projectId: 'p' } }),
      });

      const label = toolLabels.get('occasions_save')!({ title: `Party ${extraSecret}` });
      expect(label).toContain('Saving occasion');
      expect(label).not.toContain(extraSecret);

      await mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('all occasions.* RPCs require admin riskClass, OccasionStore & RPCs refuse isNonOwnerSession, and ticker option cleans up on dispose', async () => {
    const db = new Database(':memory:');
    const rpcRisks = new Map<string, string>();
    const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
    const mod = createOccasionsModule(db, {
      isNonOwnerSession: (sid) => sid === 'sess-peer-r33',
      tickerIntervalMs: 60_000,
      onDue: () => {},
    });
    try {
      await mod.setup({
        registerRpc: (spec) => {
          rpcRisks.set(spec.method, spec.riskClass);
          rpcs.set(spec.method, async (p) => spec.handler((spec.inputSchema ? spec.inputSchema.parse(p) : p) as never));
        },
        registerTool: () => {},
        publishEvent: () => ({ seq: 0, eventId: 'e', ts: 0, event: { type: 'project.deleted', projectId: 'p' } }),
      });

      expect(rpcRisks.size).toBe(13);
      for (const [method, risk] of rpcRisks) {
        expect(risk, `${method} must require admin`).toBe('admin');
      }

      // Direct OccasionStore enforces isNonOwnerSession
      const directStore = new OccasionStore(db, {
        isNonOwnerSession: (sid) => sid === 'sess-peer-r33',
      });
      expect(() => directStore.save({ title: 'Injected', month: 5, day: 1, sessionId: 'sess-peer-r33' })).toThrow(/non-owner session/i);

      // Seed an owner occasion and plan
      const saved = (await rpcs.get('occasions.save')!({
        title: 'Partner Birthday R33',
        kind: 'birthday',
        month: 7,
        day: 14,
        sessionId: 'sess-owner-r33',
      })) as { id: string };
      const plan = (await rpcs.get('occasions.plans.save')!({
        title: 'Summer Trip',
        startIso: '2026-07-10T00:00:00Z',
        sessionId: 'sess-owner-r33',
      })) as { id: string };

      // Non-owner sessionId refused on read and write RPCs
      await expect(rpcs.get('occasions.save')!({ title: 'X', month: 1, day: 1, sessionId: 'sess-peer-r33' })).rejects.toThrow(/non-owner/i);
      await expect(rpcs.get('occasions.edit')!({ id: saved.id, title: 'Y', sessionId: 'sess-peer-r33' })).rejects.toThrow(/non-owner/i);
      await expect(rpcs.get('occasions.classify')!({ title: 'X', sessionId: 'sess-peer-r33' })).rejects.toThrow(/non-owner/i);
      await expect(rpcs.get('occasions.list')!({ sessionId: 'sess-peer-r33' })).rejects.toThrow(/non-owner/i);
      await expect(rpcs.get('occasions.upcoming')!({ sessionId: 'sess-peer-r33' })).rejects.toThrow(/non-owner/i);
      await expect(rpcs.get('occasions.sweepDue')!({ sessionId: 'sess-peer-r33' })).rejects.toThrow(/non-owner/i);
      await expect(rpcs.get('occasions.ack')!({ occasionId: saved.id, year: 2026, sessionId: 'sess-peer-r33' })).rejects.toThrow(/non-owner/i);
      await expect(rpcs.get('occasions.gifts.add')!({ occasionId: saved.id, year: 2026, item: 'Watch', sessionId: 'sess-peer-r33' })).rejects.toThrow(/non-owner/i);
      await expect(rpcs.get('occasions.gifts.list')!({ occasionId: saved.id, sessionId: 'sess-peer-r33' })).rejects.toThrow(/non-owner/i);
      await expect(rpcs.get('occasions.plans.save')!({ title: 'X', startIso: '2026-08-01T00:00:00Z', sessionId: 'sess-peer-r33' })).rejects.toThrow(/non-owner/i);
      await expect(rpcs.get('occasions.plans.list')!({ sessionId: 'sess-peer-r33' })).rejects.toThrow(/non-owner/i);
      await expect(rpcs.get('occasions.plans.delete')!({ id: plan.id, sessionId: 'sess-peer-r33' })).rejects.toThrow(/non-owner/i);
      await expect(rpcs.get('occasions.delete')!({ id: saved.id, sessionId: 'sess-peer-r33' })).rejects.toThrow(/non-owner/i);

      // Owner session succeeds
      const listed = (await rpcs.get('occasions.list')!({ sessionId: 'sess-owner-r33' })) as { occasions: Array<{ id: string }> };
      expect(listed.occasions.some((o) => o.id === saved.id)).toBe(true);

      await mod.dispose?.();
    } finally {
      db.close();
    }
  });
});
