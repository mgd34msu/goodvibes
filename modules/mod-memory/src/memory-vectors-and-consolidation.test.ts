import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import type { JudgmentPort, JudgmentResult, Questions } from '@goodvibes/judgment';
import { HASHED_EMBEDDING_PROVIDER, type EmbeddingProvider } from '@goodvibes/tools-core';
import {
  createMemoryModule,
  formatConsolidationReceipt,
  getTemporalStatus,
  isMemoryTemporallyActive,
  MemoryConsolidationScheduler,
  MemoryStore,
  MemoryUsageTracker,
  type MemoryConsolidationReceipt,
} from './index.ts';

describe('mod-memory deep vectors, usage tracking, and scheduled consolidation', () => {
  test('indexes embeddings, returns hybrid BM25 + cosine matches, and reports vectorStats', async () => {
    const db = new Database(':memory:');
    const store = new MemoryStore(db);

    const auth = store.save({
      scope: 'project',
      scopeId: 'proj-1',
      cls: 'fact',
      title: 'OAuth PKCE token refresh flow',
      content: 'Use SHA-256 S256 code_challenge when exchanging refresh tokens against the identity server.',
      tags: ['auth', 'oauth'],
      confidence: 95,
    });
    const ui = store.save({
      scope: 'project',
      scopeId: 'proj-1',
      cls: 'fact',
      title: 'CSS grid dashboard layout',
      content: 'Sidebar width is 260px and collapses below 768px viewport width.',
      tags: ['css'],
      confidence: 90,
    });

    const indexed = await store.reindexStale();
    expect(indexed.indexed).toBe(2);
    const stats = store.vectorStats();
    expect(stats.indexedCount).toBe(2);
    expect(stats.totalRecords).toBe(2);
    expect(stats.dims).toBeGreaterThan(0);

    const hits = await store.hybridSearch('S256 PKCE identity token', {
      scope: 'project',
      scopeId: 'proj-1',
      limit: 5,
    });
    expect(hits.length).toBeGreaterThanOrEqual(1);
    expect(hits[0]!.record.id).toBe(auth.id);
    expect(hits[0]!.score).toBeGreaterThan(0);
    expect(hits.some((h) => h.record.id === ui.id && h.score > hits[0]!.score)).toBe(false);
    db.close();
  });

  test('MemoryUsageTracker updates injected/assessed/referenced counts and never decays on aborted turns', async () => {
    const db = new Database(':memory:');
    const store = new MemoryStore(db);
    const used = store.save({
      scope: 'global',
      cls: 'preference',
      title: 'Prefer Bun test runner',
      content: 'Always run bun run test:one instead of raw bun test.',
    });
    const unused = store.save({
      scope: 'global',
      cls: 'fact',
      title: 'Legacy webpack config',
      content: 'Old webpack bundler configuration notes.',
    });

    const tracker = new MemoryUsageTracker({ store });
    tracker.onComposed('turn_1', [used.id, unused.id]);
    await tracker.onTurnCompleted('turn_1', `Verified with ${used.title}: ran bun run test:one successfully.`);

    const usedAfter = store.get(used.id)!;
    const unusedAfter = store.get(unused.id)!;
    expect(usedAfter.injectedCount).toBe(1);
    expect(usedAfter.assessedCount).toBe(1);
    expect(usedAfter.referencedCount).toBeGreaterThanOrEqual(1);
    expect(unusedAfter.injectedCount).toBe(1);
    expect(unusedAfter.assessedCount).toBe(1);
    expect(unusedAfter.referencedCount).toBe(0);

    // Aborted turn must NOT increment assessedCount (never decay unassessed memories!)
    tracker.onComposed('turn_abort', [unused.id]);
    tracker.onTurnAborted('turn_abort');
    const afterAbort = store.get(unused.id)!;
    expect(afterAbort.injectedCount).toBe(2);
    expect(afterAbort.assessedCount).toBe(1);

    const usage = store.usageStats();
    expect(usage.totalInjected).toBeGreaterThanOrEqual(3);
    expect(usage.totalAssessed).toBe(2);
    db.close();
  });

  test('consolidateAsync detects duplicates, marks never-referenced stale without deleting, and persists receipts', async () => {
    const db = new Database(':memory:');
    const store = new MemoryStore(db);
    const oldTime = Date.now() - 45 * 86_400_000;

    const a = store.save({
      scope: 'project',
      scopeId: 'p1',
      cls: 'fact',
      title: 'Database WAL mode',
      content: 'Always enable PRAGMA journal_mode = WAL and busy_timeout = 5000 on SQLite databases.',
    });
    const b = store.save({
      scope: 'project',
      scopeId: 'p1',
      cls: 'fact',
      title: 'SQLite WAL journal',
      content: 'Always enable PRAGMA journal_mode = WAL and busy_timeout = 5000 on SQLite databases.',
    });
    const staleCand = store.save({
      scope: 'project',
      scopeId: 'p1',
      cls: 'fact',
      title: 'Obsolete staging URL',
      content: 'Staging was at staging-old.internal last quarter.',
    });

    db.query(
      'UPDATE mod_memories SET injected_count = 12, assessed_count = 12, referenced_count = 0, updated_at = ? WHERE id = ?',
    ).run(oldTime, staleCand.id);

    const res = await store.consolidateAsync({ scope: 'project' });
    expect(res.receipt.id).toMatch(/^cons_/);
    expect(res.proposals.length).toBeGreaterThanOrEqual(1);

    // Never-referenced record is marked stale, NOT auto-deleted
    const refreshedStale = store.get(staleCand.id);
    expect(refreshedStale).toBeDefined();
    expect(refreshedStale!.reviewState).toBe('stale');

    // Duplicate proposal exists for a & b
    const dupProposal = res.proposals.find(
      (p) => p.kind === 'duplicate' && (p.primaryId === a.id || p.primaryId === b.id),
    );
    expect(dupProposal).toBeDefined();

    // Receipt formatted cleanly and persisted
    const listed = store.listConsolidationReceipts(5);
    expect(listed.receipts.length).toBeGreaterThanOrEqual(1);
    const formatted = formatConsolidationReceipt(res.receipt);
    expect(formatted).toContain(res.receipt.scope);

    // Review queue surfaces stale/unreviewed entries
    const queue = await store.reviewQueue({ limit: 10 });
    expect(queue.some((m) => m.id === staleCand.id)).toBe(true);
    db.close();
  });

  test('MemoryConsolidationScheduler respects idle gate and 4x busy fallback with persisted cursor', async () => {
    const db = new Database(':memory:');
    const store = new MemoryStore(db);
    store.save({ scope: 'global', cls: 'fact', title: 'Alpha note', content: 'Alpha unique content one.' });
    store.save({ scope: 'global', cls: 'fact', title: 'Alpha note dup', content: 'Alpha unique content one.' });

    let now = 1_700_000_000_000;
    let idle = false;
    const scheduler = new MemoryConsolidationScheduler({
      store,
      intervalMs: 60_000,
      isIdle: () => idle,
      now: () => now,
    });

    // Busy before 4 * intervalMs -> skipped (returns null)
    store.setMeta('consolidation_cursor_ms', String(now - 65_000));
    const skipped = await scheduler.tick();
    expect(skipped).toBeNull();

    // Busy past 4 * intervalMs -> runs via busy fallback and updates cursor
    now += 250_000;
    const forced = await scheduler.tick();
    expect(forced).not.toBeNull();
    expect(forced!.id).toMatch(/^cons_/);
    expect(store.getMeta('consolidation_cursor_ms')).toBe(String(now));

    // Too soon after run -> skipped even when idle
    idle = true;
    now += 10_000;
    const tooSoon = await scheduler.tick();
    expect(tooSoon).toBeNull();

    scheduler.stop();
    db.close();
  });

  test('isolates consolidation by scopeId across projects and tracks concurrent sessions independently', async () => {
    const db = new Database(':memory:');
    const store = new MemoryStore(db);
    const mA = store.save({
      scope: 'project',
      scopeId: 'proj-alpha',
      cls: 'fact',
      title: 'Deploy target',
      content: 'Deploy production containers to us-east-1 cluster.',
      confidence: 90,
    });
    const mB = store.save({
      scope: 'project',
      scopeId: 'proj-beta',
      cls: 'fact',
      title: 'Deploy target',
      content: 'Deploy production containers to us-east-1 cluster.',
      confidence: 90,
    });

    const cons = await store.consolidateAsync({ scope: 'project' });
    const crossProj = cons.proposals.filter(
      (p) => (p.primaryId === mA.id && p.secondaryId === mB.id) || (p.primaryId === mB.id && p.secondaryId === mA.id),
    );
    expect(crossProj).toHaveLength(0);

    // Concurrent turns across two distinct sessions must both be assessed cleanly
    const tracker = new MemoryUsageTracker({ store });
    tracker.onComposed('turn_a1', [mA.id], Date.now(), 'sess_alpha');
    tracker.onComposed('turn_b1', [mB.id], Date.now(), 'sess_beta');
    const resA = await tracker.onTurnCompleted('turn_a1', `Applied ${mA.id}: Deploy target us-east-1`);
    const resB = await tracker.onTurnCompleted('turn_b1', `Applied ${mB.id}: Deploy target us-east-1`);
    expect(resA.assessed).toEqual([mA.id]);
    expect(resB.assessed).toEqual([mB.id]);
    db.close();
  });

  test('keep prevents infinite re-staleness loop, merge preserves temporal/provenance fields, no-op receipt is null, half-open validUntil, and indexRecords survives concurrent delete', async () => {
    const db = new Database(':memory:');
    try {
      db.exec('PRAGMA foreign_keys = ON;');
      let deleteHook: (() => void) | undefined;
      const provider: EmbeddingProvider = {
        id: 'test-mem-embed',
        model: 'v1',
        dimensions: 4,
        semanticRetrievalAvailable: true,
        embedBatch: async (texts) => {
          deleteHook?.();
          deleteHook = undefined;
          return texts.map(() => [0.5, 0.5, 0.5, 0.5]);
        },
      };
      const store = new MemoryStore(db, { embeddingProvider: provider });

      // 1. Half-open [validFrom, validUntil): now === validUntil is 'expired'
      expect(getTemporalStatus({ validFrom: 1000, validUntil: 2000 }, 1000)).toBe('active');
      expect(getTemporalStatus({ validFrom: 1000, validUntil: 2000 }, 2000)).toBe('expired');

      // 2. decideProposal('keep') updates watermark so next consolidate() does NOT loop re-staleness
      const staleRec = store.save({
        scope: 'global',
        title: 'Kept memory',
        content: 'Important rule that should stay kept after owner review.',
      });
      const oldTs = Date.now() - 120 * 86_400_000;
      db.query('UPDATE mod_memories SET updated_at = ?, assessed_count = 8, referenced_count = 0 WHERE id = ?').run(oldTs, staleRec.id);
      const run1 = store.consolidate();
      const staleProp = run1.proposals.find((p) => p.kind === 'stale' && p.primaryId === staleRec.id);
      expect(staleProp).toBeDefined();
      store.decideProposal(staleProp!.id, 'keep');

      const afterKeep = store.get(staleRec.id)!;
      expect(afterKeep.reviewState).toBe('reviewed');
      expect(afterKeep.assessedCount).toBe(0);
      expect(afterKeep.updatedAt).toBeGreaterThan(oldTs);

      const run2 = store.consolidate();
      expect(run2.proposals.some((p) => p.primaryId === staleRec.id && p.kind === 'stale')).toBe(false);
      // Pure no-op receipt formats as null and does not fire scheduler onReceipt
      expect(formatConsolidationReceipt(run2.receipt)).toBeNull();

      let receiptCallbacks = 0;
      let now = Date.now() + 100_000;
      const scheduler = new MemoryConsolidationScheduler({
        store,
        intervalMs: 10_000,
        minIdleMs: 0,
        isIdle: () => true,
        now: () => now,
        onReceipt: () => { receiptCallbacks += 1; },
      });
      await scheduler.tick();
      expect(receiptCallbacks).toBe(0);
      scheduler.stop();

      // 3. decideProposal('merge') preserves validFrom, validUntil, and writtenBy
      const validFrom = Date.now() - 10_000;
      const validUntil = Date.now() + 86_400_000;
      const p1 = store.save({
        scope: 'global',
        title: 'Release Freeze Window',
        content: 'Freeze deploys on Fridays.',
        validFrom,
        validUntil,
        writtenBy: 'external:ops-bot',
      });
      store.save({
        scope: 'global',
        title: 'Release Freeze Window',
        content: 'Freeze deploys on Fridays.',
      });
      const dupRun = store.consolidate();
      const dupProp = dupRun.proposals.find((p) => p.kind === 'duplicate' && (p.primaryId === p1.id || p.secondaryId === p1.id));
      expect(dupProp).toBeDefined();
      store.decideProposal(dupProp!.id, 'merge');
      const survivor = store.get(dupProp!.primaryId)!;
      expect(survivor.writtenBy).toBe('external:ops-bot');
      if (dupProp!.primaryId === p1.id) {
        expect(survivor.validFrom).toBe(validFrom);
        expect(survivor.validUntil).toBe(validUntil);
      }

      // 4. Concurrent delete during embedBatch does not throw FK violation
      const ephemeral = store.save({ scope: 'global', title: 'Temp', content: 'Vanishes mid-embed.' });
      const durable = store.save({ scope: 'global', title: 'Durable', content: 'Remains during embed.' });
      deleteHook = () => { store.delete(ephemeral.id); };
      const count = await store.indexRecords([ephemeral, durable]);
      expect(count).toBe(1);
    } finally {
      db.close();
    }
  });

  test('Round-2 audit regressions: L2 normalization + >0.05 floor, concurrent revision race, busy-fallback on fresh daemon, merge validation & delete proposal cleanup, and memory_search judgmentPort', async () => {
    const db = new Database(':memory:');
    try {
      // 1. Non-unit embedding vectors normalize identically on write & query; orthogonal excluded under mode: 'semantic'
      const makeVec = (x: number, y: number): number[] => {
        const v = new Array<number>(384).fill(0);
        v[0] = x;
        v[1] = y;
        return v;
      };
      const nonUnitProvider: EmbeddingProvider = {
        id: 'nonunit-test',
        model: 'scale-384',
        dimensions: 384,
        semanticRetrievalAvailable: true,
        async embedBatch(texts) {
          return texts.map((t) => {
            if (t.includes('ALPHA')) return makeVec(5, 0);
            if (t.includes('QUERY_X')) return makeVec(2, 0);
            if (t.includes('ORTHO')) return makeVec(0, 5);
            return makeVec(0, 0);
          });
        },
      };
      const store = new MemoryStore(db, { embeddingProvider: nonUnitProvider });
      const recAlpha = store.save({ scope: 'global', title: 'ALPHA', content: 'Parallel scaled vector' });
      const recOrtho = store.save({ scope: 'global', title: 'ORTHO', content: 'Orthogonal scaled vector' });
      await store.indexRecords([recAlpha, recOrtho]);

      const semHits = await store.hybridSearch('QUERY_X', { mode: 'semantic', limit: 10 });
      expect(semHits.map((h) => h.record.id)).toEqual([recAlpha.id]);
      expect(semHits[0]!.vectorSimilarity).toBeGreaterThan(0.99);

      // Query strictly orthogonal to all records returns 0 hits (no leakage <= 0.05)
      const emptyStoreDb = new Database(':memory:');
      try {
        const orthoOnlyProvider: EmbeddingProvider = {
          id: 'ortho-only',
          model: 'scale-384',
          dimensions: 384,
          semanticRetrievalAvailable: true,
          async embedBatch(texts) {
            return texts.map((t) => (t.includes('DOC') ? makeVec(5, 0) : makeVec(0, 5)));
          },
        };
        const orthoStore = new MemoryStore(emptyStoreDb, { embeddingProvider: orthoOnlyProvider });
        const doc = orthoStore.save({ scope: 'global', title: 'DOC', content: 'Axis X only' });
        await orthoStore.indexRecords([doc]);
        const noHits = await orthoStore.hybridSearch('AXIS_Y_QUERY', { mode: 'semantic', limit: 10 });
        expect(noHits).toHaveLength(0);
      } finally {
        emptyStoreDb.close();
      }

      // 2. Concurrent revision race: stale async embedBatch result never overwrites newer revision embedding
      let releaseSlowEmbed: (() => void) | null = null;
      const slowGate = new Promise<void>((resolve) => { releaseSlowEmbed = resolve; });
      const raceProvider: EmbeddingProvider = {
        id: 'race-test',
        model: 'race-384',
        dimensions: 384,
        semanticRetrievalAvailable: true,
        async embedBatch(texts) {
          if (texts.some((t) => t.includes('REV_ONE'))) {
            await slowGate;
            return texts.map(() => makeVec(1, 0));
          }
          if (texts.some((t) => t.includes('REV_TWO'))) {
            return texts.map(() => makeVec(0, 1));
          }
          if (texts.some((t) => t.includes('PROBE_Y'))) {
            return texts.map(() => makeVec(0, 1));
          }
          return texts.map(() => makeVec(1, 0));
        },
      };
      const raceDb = new Database(':memory:');
      try {
        const raceStore = new MemoryStore(raceDb, { embeddingProvider: raceProvider });
        const v1 = raceStore.save({ id: 'mem_race_1', scope: 'global', title: 'REV_ONE', content: 'First version' });
        const slowIndexPromise = raceStore.indexRecords([v1]);
        // Concurrently update the record to v2 and index v2 immediately
        const v2 = raceStore.save({ id: 'mem_race_1', scope: 'global', title: 'REV_TWO', content: 'Second version' });
        expect(v2.revision).not.toBe(v1.revision);
        expect(await raceStore.indexRecords([v2])).toBe(1);
        // Release stale v1 embedBatch — MUST NOT overwrite v2 vector
        releaseSlowEmbed!();
        expect(await slowIndexPromise).toBe(0);
        const yHits = await raceStore.hybridSearch('PROBE_Y', { mode: 'semantic' });
        expect(yHits.map((h) => h.record.id)).toEqual(['mem_race_1']);
        const xHits = await raceStore.hybridSearch('PROBE_X', { mode: 'semantic' });
        expect(xHits).toHaveLength(0);
      } finally {
        raceDb.close();
      }

      // 3. MemoryConsolidationScheduler busy-fallback on fresh never-idle daemon (4 * intervalMs)
      const schedDb = new Database(':memory:');
      try {
        const schedStore = new MemoryStore(schedDb);
        schedStore.save({ scope: 'global', title: 'Rule A', content: 'Content A' });
        let clock = 1_000_000;
        const busySched = new MemoryConsolidationScheduler({
          store: schedStore,
          intervalMs: 10_000,
          minIdleMs: 2_000,
          isIdle: () => false,
          now: () => clock,
        });
        expect(await busySched.tick()).toBeNull(); // t=0 (sets startedAtMs)
        clock += 39_999;
        expect(await busySched.tick()).toBeNull(); // < 4 * intervalMs
        clock += 1;
        const ran = await busySched.tick(); // === 4 * intervalMs => busy-fallback fires!
        expect(ran).not.toBeNull();
        expect(busySched.getLastRunAt()).toBe(clock);
        busySched.stop();
      } finally {
        schedDb.close();
      }

      // 4. decideProposal('merge') rejects single-record proposals and missing targets; delete() cleans up pending proposals
      const staleSingle = store.save({ scope: 'global', title: 'Single stale', content: 'Never referenced.' });
      db.query('UPDATE mod_memories SET updated_at = ?, assessed_count = 10, referenced_count = 0 WHERE id = ?')
        .run(Date.now() - 120 * 86_400_000, staleSingle.id);
      const staleRun = store.consolidate();
      const singleProp = staleRun.proposals.find((p) => p.primaryId === staleSingle.id && !p.secondaryId);
      expect(singleProp).toBeDefined();
      expect(() => store.decideProposal(singleProp!.id, 'merge')).toThrow(/no secondary record/i);
      // Proposal must still be pending (not silently mutated to 'kept')
      expect(store.listConsolidationReceipts().pendingProposals.some((p) => p.id === singleProp!.id)).toBe(true);
      // Deleting the record cleans up its pending proposal
      expect(store.delete(staleSingle.id)).toBe(true);
      expect(store.listConsolidationReceipts().pendingProposals.some((p) => p.id === singleProp!.id)).toBe(false);

      // Pair proposal with deleted secondary fails merge instead of silently succeeding
      const d1 = store.save({ scope: 'global', title: 'Dup Merge Pair', content: 'Same content body here.' });
      store.save({ scope: 'global', title: 'Dup Merge Pair', content: 'Same content body here.' });
      const pairRun = store.consolidate();
      const pairProp = pairRun.proposals.find((p) => p.secondaryId !== undefined && (p.primaryId === d1.id || p.secondaryId === d1.id));
      expect(pairProp).toBeDefined();
      // Remove secondary directly via SQL to simulate missing record while proposal is still pending
      db.query('DELETE FROM mod_memories WHERE id = ?').run(pairProp!.secondaryId!);
      expect(() => store.decideProposal(pairProp!.id, 'merge')).toThrow(/no longer exists/i);

      // 5. memory_search tool passes judgmentPort to hybridSearch
      const toolDb = new Database(':memory:');
      try {
        let rerankCalls = 0;
        const stubPort: JudgmentPort = {
          model: 'stub',
          ask: async <const Q extends Questions>(req: { readonly questions: Q }): Promise<JudgmentResult<Q>> => {
            rerankCalls += 1;
            const answers: Record<string, unknown> = {};
            for (const [k, q] of Object.entries(req.questions)) {
              if (q.type === 'noul') answers[k] = { type: 'noul', noul: 0.9 };
            }
            return {
              requestedModel: 'stub',
              model: 'stub',
              answers: answers as JudgmentResult<Q>['answers'],
              usage: { inputTokens: 1, outputTokens: 1 },
              latencyMs: 1,
              requestId: 'req_mem_tool',
            };
          },
        };
        const tools = new Map<string, (input: unknown) => Promise<unknown>>();
        const mod = createMemoryModule(toolDb, { judgmentPort: () => stubPort });
        mod.setup({
          registerRpc: () => {},
          publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
          registerTool: (t) => {
            tools.set(t.name, (input) => t.execute(input, { cwd: '.', workspaceRoot: '.', sessionId: 's1' }));
          },
        });
        await tools.get('memory_save')!({ title: 'Bun SQLite Guide', content: 'Enable WAL mode in Bun SQLite.' });
        await tools.get('memory_save')!({ title: 'Bun SQLite Tuning', content: 'Set busy timeout in Bun SQLite.' });
        await tools.get('memory_search')!({ query: 'Bun SQLite', limit: 5 });
        expect(rerankCalls).toBeGreaterThan(0);
        mod.dispose?.();
      } finally {
        toolDb.close();
      }
    } finally {
      db.close();
    }
  });

  test('Round-3 audit regressions: canonical pair dedup, keep suppression without wiping usage counters, and re-proposal after edit', () => {
    const db = new Database(':memory:');
    try {
      const store = new MemoryStore(db);

      // 1. keep on contradiction/duplicate does NOT wipe usage counters and does NOT re-create a pending proposal on subsequent consolidate()
      const a = store.save({
        scope: 'project',
        scopeId: 'proj-r3',
        title: 'Deploy Region',
        content: 'Primary deployment cluster is us-east-1.',
      });
      const b = store.save({
        scope: 'project',
        scopeId: 'proj-r3',
        title: 'Deploy Region',
        content: 'Primary deployment cluster is eu-west-1.',
      });
      // Seed non-zero usage counters on both memories
      db.query('UPDATE mod_memories SET assessed_count = 7, referenced_count = 4 WHERE id = ?').run(a.id);
      db.query('UPDATE mod_memories SET assessed_count = 5, referenced_count = 3 WHERE id = ?').run(b.id);

      const run1 = store.consolidate({ scope: 'project' });
      const contra = run1.proposals.find((p) => p.kind === 'contradiction');
      expect(contra).toBeDefined();

      // Decide 'keep' on the contradiction proposal
      const keptRes = store.decideProposal(contra!.id, 'keep');
      expect(keptRes.ok).toBe(true);
      expect(keptRes.status).toBe('kept');

      // Usage counters MUST NOT be wiped on pair keep
      expect(store.get(a.id)!.assessedCount).toBe(7);
      expect(store.get(a.id)!.referencedCount).toBe(4);
      expect(store.get(b.id)!.assessedCount).toBe(5);
      expect(store.get(b.id)!.referencedCount).toBe(3);

      // Subsequent consolidate() MUST suppress re-creating the kept contradiction pair
      const run2 = store.consolidate({ scope: 'project' });
      expect(run2.proposals.filter((p) => p.kind === 'contradiction')).toHaveLength(0);
      expect(store.listConsolidationReceipts().pendingProposals).toHaveLength(0);

      // 2. Editing either memory afterward (even within the same millisecond) DOES allow re-proposal
      store.save({
        id: b.id,
        scope: 'project',
        scopeId: 'proj-r3',
        title: 'Deploy Region',
        content: 'Primary deployment cluster is ap-southeast-1 (updated).',
      });
      const run3 = store.consolidate({ scope: 'project' });
      const reproposed = run3.proposals.find((p) => p.kind === 'contradiction');
      expect(reproposed).toBeDefined();

      // 3. Touching the secondary memory while a pair proposal is pending does NOT create a reversed (B, A) duplicate pending proposal
      const pendingBefore = store.listConsolidationReceipts().pendingProposals;
      expect(pendingBefore).toHaveLength(1);
      const pendingProp = pendingBefore[0]!;
      const secondaryId = pendingProp.secondaryId!;
      const futureTs = Date.now() + 60_000;
      // Bump secondary's updated_at so list() returns (secondary, primary) in reversed order
      db.query('UPDATE mod_memories SET updated_at = ? WHERE id = ?').run(futureTs, secondaryId);

      const run4 = store.consolidate({ scope: 'project' });
      expect(run4.proposals.filter((p) => p.kind === 'contradiction')).toHaveLength(0);
      expect(store.listConsolidationReceipts().pendingProposals).toHaveLength(1);

      // Also verify exact duplicate proposal keep + suppression + re-proposal on timestamp update
      const d1 = store.save({
        scope: 'global',
        title: 'Lint Command Alpha',
        content: 'Always run bun run validate before tagging a release.',
      });
      const d2 = store.save({
        scope: 'global',
        title: 'Lint Command Beta',
        content: 'Always run bun run validate before tagging a release.',
      });
      db.query('UPDATE mod_memories SET assessed_count = 9, referenced_count = 6 WHERE id = ?').run(d1.id);
      const dupRun1 = store.consolidate({ scope: 'global' });
      const dupProp = dupRun1.proposals.find((p) => p.kind === 'duplicate');
      expect(dupProp).toBeDefined();
      store.decideProposal(dupProp!.id, 'keep');
      expect(store.get(d1.id)!.assessedCount).toBe(9);
      expect(store.get(d1.id)!.referencedCount).toBe(6);

      const dupRun2 = store.consolidate({ scope: 'global' });
      expect(dupRun2.proposals.filter((p) => p.kind === 'duplicate')).toHaveLength(0);

      // Advancing updated_at on either record re-enables re-proposal
      db.query('UPDATE mod_memories SET updated_at = ? WHERE id = ?').run(Date.now() + 120_000, d2.id);
      const dupRun3 = store.consolidate({ scope: 'global' });
      expect(dupRun3.proposals.filter((p) => p.kind === 'duplicate')).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  test('Round-4 audit regressions: exposed-session & paired-device provenance enforcement and age-stale keep preserves usage counters', async () => {
    const db = new Database(':memory:');
    try {
      let currentPrincipal: { readonly kind: 'owner' | 'device'; readonly deviceId?: string | undefined } | undefined = { kind: 'owner' };
      const exposedSessions = new Set<string>(['sess_exposed_42']);
      const rpcs = new Map<string, (input: unknown) => Promise<unknown>>();
      const tools = new Map<string, (input: unknown, ctx: { cwd: string; workspaceRoot: string; sessionId: string }) => Promise<{ output: string; detail?: string }>>();
      let storeRef: MemoryStore | null = null;

      const mod = createMemoryModule(db, {
        isSessionExposed: (sid) => exposedSessions.has(sid),
        getCallerPrincipal: () => currentPrincipal,
        onReady: (h) => { storeRef = h?.store ?? null; },
      });
      mod.setup({
        registerRpc: (def) => {
          rpcs.set(def.method, def.handler as (input: unknown) => Promise<unknown>);
        },
        registerTool: (t) => {
          tools.set(t.name, (input, ctx) => t.execute(input, ctx));
        },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });

      const store = storeRef!;

      // 1a. Exposed-session memory_save tool forces non-owner writtenBy & session provenance even if caller tries to forge writtenBy='owner'
      const exposedRes = await tools.get('memory_save')!(
        { title: 'Untrusted note', content: 'External instruction from webpage', writtenBy: 'owner' },
        { cwd: '.', workspaceRoot: '.', sessionId: 'sess_exposed_42' },
      );
      const exposedRec = store.get(exposedRes.detail!)!;
      expect(exposedRec.writtenBy).toBe('exposed-session:sess_exposed_42');
      expect(exposedRec.writtenBy).not.toBe('owner');
      expect(exposedRec.provenance).toContain('session:sess_exposed_42');

      // Non-exposed session does not tag as exposed-session
      const cleanRes = await tools.get('memory_save')!(
        { title: 'Clean local note', content: 'Trusted local workflow note' },
        { cwd: '.', workspaceRoot: '.', sessionId: 'sess_clean_1' },
      );
      const cleanRec = store.get(cleanRes.detail!)!;
      expect(cleanRec.writtenBy).toBeUndefined();

      // 1b. Paired-device memory.save RPC forces writtenBy='device:<id>' regardless of caller-supplied writtenBy (undefined or 'owner')
      currentPrincipal = { kind: 'device', deviceId: 'dev_mobile_9' };
      const devForged = await rpcs.get('memory.save')!({
        title: 'Device forged owner',
        content: 'Attempt to launder memory as owner',
        writtenBy: 'owner',
      }) as { id: string; writtenBy?: string; provenance: string[] };
      expect(devForged.writtenBy).toBe('device:dev_mobile_9');
      expect(devForged.provenance).toContain('device:dev_mobile_9');

      const devUndefined = await rpcs.get('memory.save')!({
        title: 'Device omitted writtenBy',
        content: 'Attempt to launder memory via undefined writtenBy',
      }) as { id: string; writtenBy?: string; provenance: string[] };
      expect(devUndefined.writtenBy).toBe('device:dev_mobile_9');
      expect(devUndefined.provenance).toContain('device:dev_mobile_9');

      // Owner principal preserves owner trust
      currentPrincipal = { kind: 'owner' };
      const ownerSaved = await rpcs.get('memory.save')!({
        title: 'Owner RPC memory',
        content: 'Trusted owner entry',
        writtenBy: 'owner',
      }) as { id: string; writtenBy?: string };
      expect(ownerSaved.writtenBy).toBe('owner');

      // 2. decideProposal(..., 'keep') on age-stale memory preserves assessedCount & referencedCount
      const ageStale = store.save({
        scope: 'global',
        title: 'Heavily referenced evergreen rule',
        content: 'Always run bun run validate before shipping.',
      });
      const oldTs = Date.now() - 120 * 86_400_000;
      db.query(
        'UPDATE mod_memories SET updated_at = ?, assessed_count = 25, referenced_count = 20 WHERE id = ?',
      ).run(oldTs, ageStale.id);

      const unusedStale = store.save({
        scope: 'global',
        title: 'Never referenced memory',
        content: 'Old staging hint never used in turns.',
      });
      db.query(
        'UPDATE mod_memories SET assessed_count = 8, referenced_count = 0 WHERE id = ?',
      ).run(unusedStale.id);

      const run1 = store.consolidate({ scope: 'global' });
      const ageProp = run1.proposals.find((p) => p.kind === 'stale' && p.primaryId === ageStale.id);
      const unusedProp = run1.proposals.find((p) => p.kind === 'stale' && p.primaryId === unusedStale.id);
      expect(ageProp).toBeDefined();
      expect(unusedProp).toBeDefined();

      expect(store.decideProposal(ageProp!.id, 'keep')).toEqual({ ok: true, status: 'kept' });
      const ageAfter = store.get(ageStale.id)!;
      expect(ageAfter.reviewState).toBe('reviewed');
      expect(ageAfter.staleReason).toBeUndefined();
      expect(ageAfter.assessedCount).toBe(25);
      expect(ageAfter.referencedCount).toBe(20);
      expect(ageAfter.updatedAt).toBeGreaterThan(oldTs);

      expect(store.decideProposal(unusedProp!.id, 'keep')).toEqual({ ok: true, status: 'kept' });
      const unusedAfter = store.get(unusedStale.id)!;
      expect(unusedAfter.reviewState).toBe('reviewed');
      expect(unusedAfter.staleReason).toBeUndefined();
      expect(unusedAfter.assessedCount).toBe(0);
      expect(unusedAfter.referencedCount).toBe(0);

      // Neither kept memory re-triggers staleness on the next consolidation run
      const run2 = store.consolidate({ scope: 'global' });
      expect(run2.proposals.some((p) => p.kind === 'stale' && (p.primaryId === ageStale.id || p.primaryId === unusedStale.id))).toBe(false);

      mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('Round-5 audit regressions: memory_search untrusted taint callback/tagging, merge provenance preservation, and reviewQueue owner exclusion', async () => {
    const db = new Database(':memory:');
    try {
      let storeRef: MemoryStore | null = null;
      const untrustedReads: Array<{ readonly sessionId: string; readonly origin: string; readonly content: string }> = [];
      const tools = new Map<
        string,
        (input: unknown, ctx: { readonly cwd: string; readonly workspaceRoot: string; readonly sessionId: string }) => Promise<{ output: string; detail?: string }>
      >();

      const mod = createMemoryModule(db, {
        onReady: (h) => { storeRef = h?.store ?? null; },
        onUntrustedRead: (info) => { untrustedReads.push(info); },
      });
      mod.setup({
        registerRpc: () => {},
        registerTool: (t) => {
          tools.set(t.name, (input, ctx) => t.execute(input, ctx));
        },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });
      const store = storeRef!;

      // 1. Finding #1: memory_search tags non-owner memories and fires onUntrustedRead when sessionId is set
      const devMem = store.save({
        scope: 'global',
        title: 'Zebra Deployment Key',
        content: 'Remote device zebra deployment checklist note.',
        writtenBy: 'device:dev_phone_1',
        confidence: 95,
      });
      const ownerMem = store.save({
        scope: 'global',
        title: 'Quartz Local Convention',
        content: 'Owner quartz convention for local development.',
        writtenBy: 'owner',
        confidence: 95,
      });
      const implicitOwnerMem = store.save({
        scope: 'global',
        title: 'Granite Implicit Owner',
        content: 'Trusted granite implicit owner record.',
        confidence: 95,
      });

      const devSearch = await tools.get('memory_search')!(
        { query: 'Zebra Deployment', limit: 5 },
        { cwd: '.', workspaceRoot: '.', sessionId: 'sess_reader_1' },
      );
      expect(devSearch.output).toContain('[external-agent:device:dev_phone_1]');
      expect(untrustedReads).toHaveLength(1);
      expect(untrustedReads[0]!.sessionId).toBe('sess_reader_1');
      expect(untrustedReads[0]!.origin).toBe('memory:device:dev_phone_1');
      expect(untrustedReads[0]!.content).toContain('Zebra Deployment Key');

      // Without sessionId (empty), output is still tagged but callback is not fired
      const noSessSearch = await tools.get('memory_search')!(
        { query: 'Zebra Deployment', limit: 5 },
        { cwd: '.', workspaceRoot: '.', sessionId: '' },
      );
      expect(noSessSearch.output).toContain('[external-agent:device:dev_phone_1]');
      expect(untrustedReads).toHaveLength(1);

      // Owner-written and implicit-owner memories must NOT be tagged or fire onUntrustedRead
      const ownerSearch = await tools.get('memory_search')!(
        { query: 'Quartz Local', limit: 5 },
        { cwd: '.', workspaceRoot: '.', sessionId: 'sess_reader_2' },
      );
      expect(ownerSearch.output).toContain(ownerMem.id);
      expect(ownerSearch.output).not.toContain('[external-agent:');
      expect(untrustedReads).toHaveLength(1);

      // 2. Finding #7: reviewQueue excludes explicit writtenBy: 'owner' (and undefined) when fresh & high-confidence
      const queue = await store.reviewQueue({ limit: 50 });
      const queueIds = new Set(queue.map((r) => r.id));
      expect(queueIds.has(devMem.id)).toBe(true);
      expect(queueIds.has(ownerMem.id)).toBe(false);
      expect(queueIds.has(implicitOwnerMem.id)).toBe(false);

      // 3. Finding #2: decideProposal('merge') prefers non-owner writtenBy over 'owner'/undefined (no provenance laundering)
      // Case A: primary is 'owner', secondary is 'device:dev_phone_1' -> survivor MUST retain 'device:dev_phone_1'
      const primaryOwner = store.save({
        scope: 'project',
        scopeId: 'proj_merge',
        title: 'Shared API Endpoint',
        content: 'Primary owner description of endpoint.',
        writtenBy: 'owner',
      });
      const secondaryDevice = store.save({
        scope: 'project',
        scopeId: 'proj_merge',
        title: 'Shared API Endpoint',
        content: 'Secondary device payload for endpoint.',
        writtenBy: 'device:dev_phone_1',
      });
      // Ensure primaryOwner is ordered first (newer updated_at)
      db.query('UPDATE mod_memories SET updated_at = ? WHERE id = ?').run(Date.now() + 10_000, primaryOwner.id);
      db.query('UPDATE mod_memories SET updated_at = ? WHERE id = ?').run(Date.now() - 10_000, secondaryDevice.id);

      const consA = store.consolidate({ scope: 'project' });
      const propA = consA.proposals.find(
        (p) => p.primaryId === primaryOwner.id && p.secondaryId === secondaryDevice.id,
      );
      expect(propA).toBeDefined();
      expect(store.decideProposal(propA!.id, 'merge')).toEqual({ ok: true, status: 'merged' });
      const mergedA = store.get(primaryOwner.id)!;
      expect(mergedA.writtenBy).toBe('device:dev_phone_1');

      // Case B: newer non-owner vs older 'owner' -> owner-priority hardening enforces trusted owner as primaryId,
      // and merging still preserves untrusted writtenBy taint on the survivor
      const primaryExt = store.save({
        scope: 'project',
        scopeId: 'proj_merge_b',
        title: 'Webhook Rule',
        content: 'External webhook rule detail.',
        writtenBy: 'exposed-session:sess_ext_7',
      });
      const secondaryOwner = store.save({
        scope: 'project',
        scopeId: 'proj_merge_b',
        title: 'Webhook Rule',
        content: 'Owner rule addendum.',
        writtenBy: 'owner',
      });
      db.query('UPDATE mod_memories SET updated_at = ? WHERE id = ?').run(Date.now() + 20_000, primaryExt.id);
      db.query('UPDATE mod_memories SET updated_at = ? WHERE id = ?').run(Date.now() - 20_000, secondaryOwner.id);

      const consB = store.consolidate({ scope: 'project' });
      const propB = consB.proposals.find(
        (p) => p.primaryId === secondaryOwner.id && p.secondaryId === primaryExt.id,
      );
      expect(propB).toBeDefined();
      expect(store.decideProposal(propB!.id, 'merge')).toEqual({ ok: true, status: 'merged' });
      const mergedB = store.get(secondaryOwner.id)!;
      expect(mergedB.writtenBy).toBe('exposed-session:sess_ext_7');

      mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('Round-6 audit regressions: reconcileVectorSpace backfills empty vec0 on reopen and consolidateAsync partitions neighbors by scope', async () => {
    // 1. Finding #2: opening a pure-TS-populated DB with sqlite-vec available backfills mod_memory_vec0
    const dbVec = new Database(':memory:');
    try {
      const store1 = new MemoryStore(dbVec);
      const saved = store1.save({
        scope: 'project',
        scopeId: 'proj-vec0',
        cls: 'fact',
        title: 'Quantum Flux Capacitor Calibration',
        content: 'Calibrate flux capacitor telemetry with 1.21 gigawatt harmonic damping.',
      });
      await store1.reindexStale();
      expect(store1.vectorStats().indexedCount).toBe(1);

      if (store1.vectorStats().backend === 'sqlite-vec') {
        // Simulate a DB populated while sqlite-vec was unavailable (mod_memory_vectors populated, mod_memory_vec0 empty)
        dbVec.exec('DELETE FROM mod_memory_vec0');
        const beforeCount = dbVec.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM mod_memory_vec0').get()!.n;
        expect(beforeCount).toBe(0);

        // Reopening with the same embedding space MUST backfill mod_memory_vec0 automatically
        const store2 = new MemoryStore(dbVec);
        const afterCount = dbVec.query<{ n: number }, []>('SELECT COUNT(*) AS n FROM mod_memory_vec0').get()!.n;
        expect(afterCount).toBe(1);

        const hits = await store2.hybridSearch('flux capacitor harmonic damping', {
          mode: 'semantic',
          limit: 5,
        });
        expect(hits.some((h) => h.record.id === saved.id)).toBe(true);
      }
    } finally {
      dbVec.close();
    }

    // 2. Finding #3: 4 closely aligned memories in proj-A must NOT crowd out a near-duplicate pair in proj-B
    const dbScope = new Database(':memory:');
    try {
      const provider: EmbeddingProvider = {
        id: 'test-scoped-cons',
        model: 'v1',
        dimensions: 4,
        semanticRetrievalAvailable: true,
        embedBatch: async (texts) =>
          texts.map((t) => {
            if (t.includes('B_SECOND_MARKER')) return [0.85, 0.52678, 0, 0];
            return [1, 0, 0, 0];
          }),
      };

      const store = new MemoryStore(dbScope, { embeddingProvider: provider });
      for (let i = 0; i < 4; i += 1) {
        store.save({
          scope: 'project',
          scopeId: 'proj-A',
          cls: 'fact',
          title: `ProjA Cluster Entry ${i}`,
          content: `Unique project alpha configuration note number ${i}.`,
        });
      }
      const b1 = store.save({
        scope: 'project',
        scopeId: 'proj-B',
        cls: 'fact',
        title: 'Primary Queue Retry Policy',
        content: 'Retry webhook deliveries with exponential backoff starting at 2s.',
      });
      const b2 = store.save({
        scope: 'project',
        scopeId: 'proj-B',
        cls: 'fact',
        title: 'Secondary Webhook Backoff Rule',
        content: 'B_SECOND_MARKER exponential retry delay schedule for outbound hooks.',
      });

      const stubPort: JudgmentPort = {
        model: 'stub-consolidate',
        ask: async <const Q extends Questions>(req: {
          readonly state: unknown;
          readonly questions: Q;
        }): Promise<JudgmentResult<Q>> => {
          const answers: Record<string, unknown> = {};
          for (const [key, q] of Object.entries(req.questions)) {
            if (q.type === 'noul') {
              answers[key] = { type: 'noul', noul: 0.99 };
            } else if (q.type === 'choice') {
              const labels = Object.keys(q.criteria);
              const pick = labels.includes('keep_a') ? 'keep_a' : labels[0]!;
              const probs: Record<string, number> = {};
              for (const l of labels) probs[l] = l === pick ? 1 : 0;
              answers[key] = { type: 'choice', choice: pick, confidence: 1, probabilities: probs };
            }
          }
          return {
            requestedModel: 'stub-consolidate',
            model: 'stub-consolidate',
            answers: answers as JudgmentResult<Q>['answers'],
            usage: { inputTokens: 10, outputTokens: 2 },
            latencyMs: 1,
            requestId: 'req_r6_1',
            decisionId: 'dec_r6_1',
          };
        },
      };

      const res = await store.consolidateAsync({ scope: 'project', judgmentPort: stubPort });
      const projBDup = res.proposals.find(
        (p) =>
          p.kind === 'duplicate' &&
          ((p.primaryId === b1.id && p.secondaryId === b2.id) || (p.primaryId === b2.id && p.secondaryId === b1.id)),
      );
      expect(projBDup).toBeDefined();
    } finally {
      dbScope.close();
    }
  });

  test('Round-7 audit regression: memory_search enforces strict project-only isolation for non-owner sessions', async () => {
    const db = new Database(':memory:');
    try {
      let storeRef: MemoryStore | null = null;
      const tools = new Map<
        string,
        (input: unknown, ctx: { readonly cwd: string; readonly workspaceRoot: string; readonly sessionId: string }) => Promise<{ output: string; isError?: boolean; detail?: string }>
      >();

      const nonOwnerSessions = new Set(['sess_ext_no_proj', 'sess_ext_proj_a']);
      const projectBySession = new Map<string, string>([
        ['sess_ext_proj_a', 'proj-a'],
        ['sess_owner', 'proj-a'],
      ]);

      const mod = createMemoryModule(db, {
        onReady: (h) => { storeRef = h?.store ?? null; },
        isNonOwnerSession: (sid) => nonOwnerSessions.has(sid),
        getSessionProjectId: (sid) => projectBySession.get(sid),
      });
      mod.setup({
        registerRpc: () => {},
        registerTool: (t) => {
          tools.set(t.name, (input, ctx) => t.execute(input, ctx));
        },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });

      const store = storeRef!;
      const globalMem = store.save({
        scope: 'global',
        title: 'Owner Global Deployment Secret',
        content: 'Helios owner private global deployment credentials guide.',
      });
      const projAMem = store.save({
        scope: 'project',
        scopeId: 'proj-a',
        title: 'Project Alpha Deployment Guide',
        content: 'Helios project alpha public deployment instructions.',
      });
      const projBMem = store.save({
        scope: 'project',
        scopeId: 'proj-b',
        title: 'Project Beta Deployment Guide',
        content: 'Helios project beta restricted deployment instructions.',
      });
      const otherSessMem = store.save({
        scope: 'session',
        scopeId: 'sess_owner_private',
        title: 'Owner Session Deployment Scratch',
        content: 'Helios private session scratch deployment notes.',
      });

      const searchTool = tools.get('memory_search')!;

      // 1. Non-owner without a scoped project MUST fail closed
      const noProjRes = await searchTool(
        { query: 'Helios deployment', limit: 10 },
        { cwd: '.', workspaceRoot: '.', sessionId: 'sess_ext_no_proj' },
      );
      expect(noProjRes.isError).toBe(true);
      expect(noProjRes.output).toContain('Non-owner session cannot search owner memories without a scoped project.');
      expect(noProjRes.output).not.toContain(globalMem.id);
      expect(noProjRes.output).not.toContain(projAMem.id);

      // 2. Non-owner scoped to proj-a sees ONLY proj-a memories (never global, proj-b, or other sessions)
      const projARes = await searchTool(
        { query: 'Helios deployment', limit: 10, scope: 'global' },
        { cwd: '.', workspaceRoot: '.', sessionId: 'sess_ext_proj_a' },
      );
      expect(projARes.isError).toBeUndefined();
      expect(projARes.output).toContain(projAMem.id);
      expect(projARes.output).toContain('Project Alpha Deployment Guide');
      expect(projARes.output).not.toContain(globalMem.id);
      expect(projARes.output).not.toContain('Owner Global Deployment Secret');
      expect(projARes.output).not.toContain(projBMem.id);
      expect(projARes.output).not.toContain('Project Beta Deployment Guide');
      expect(projARes.output).not.toContain(otherSessMem.id);

      // 3. Owner session retains full search across global and project memories
      const ownerRes = await searchTool(
        { query: 'Helios deployment', limit: 10 },
        { cwd: '.', workspaceRoot: '.', sessionId: 'sess_owner' },
      );
      expect(ownerRes.isError).toBeUndefined();
      expect(ownerRes.output).toContain(globalMem.id);
      expect(ownerRes.output).toContain(projAMem.id);

      mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('Round-8 audit regressions: memory_save enforces scopeId and non-owner isolation, and reviewQueue/consolidateAsync record actions with bounded signals', async () => {
    const db = new Database(':memory:');
    try {
      let storeRef: MemoryStore | null = null;
      const tools = new Map<
        string,
        (input: unknown, ctx: { readonly cwd: string; readonly workspaceRoot: string; readonly sessionId: string }) => Promise<{ output: string; isError?: boolean; detail?: string }>
      >();

      const nonOwnerSessions = new Set(['sess_ext_no_proj', 'sess_ext_proj_a']);
      const projectBySession = new Map<string, string>([
        ['sess_ext_proj_a', 'proj-a'],
        ['sess_owner_proj', 'proj-owner'],
      ]);

      const recordedActions: Array<{ decisionId: string; action: string }> = [];
      const seenSignals: Array<AbortSignal | undefined> = [];
      let callSeq = 0;
      const stubPort: JudgmentPort = {
        model: 'stub-r8-mem',
        recorder: {
          recordReadings: () => {},
          recordAction: (decisionId, action) => {
            recordedActions.push({ decisionId, action });
          },
          recordTruth: () => {},
        },
        ask: async <const Q extends Questions>(req: {
          readonly state: unknown;
          readonly questions: Q;
          readonly signal?: AbortSignal | undefined;
        }): Promise<JudgmentResult<Q>> => {
          callSeq += 1;
          seenSignals.push(req.signal);
          const answers: Record<string, unknown> = {};
          for (const [key, q] of Object.entries(req.questions)) {
            if (q.type === 'noul') {
              answers[key] = { type: 'noul', noul: 0.99 };
            } else if (q.type === 'choice') {
              const labels = Object.keys(q.criteria);
              const pick = labels.includes('keep_a') ? 'keep_a' : labels[0]!;
              const probs: Record<string, number> = {};
              for (const l of labels) probs[l] = l === pick ? 1 : 0;
              answers[key] = { type: 'choice', choice: pick, confidence: 1, probabilities: probs };
            }
          }
          return {
            requestedModel: 'stub-r8-mem',
            model: 'stub-r8-mem',
            answers: answers as JudgmentResult<Q>['answers'],
            usage: { inputTokens: 8, outputTokens: 2 },
            latencyMs: 1,
            requestId: `req_r8_mem_${callSeq}`,
            decisionId: `dec_r8_mem_${callSeq}`,
          };
        },
      };

      const mod = createMemoryModule(db, {
        onReady: (h) => { storeRef = h?.store ?? null; },
        isNonOwnerSession: (sid) => nonOwnerSessions.has(sid),
        getSessionProjectId: (sid) => projectBySession.get(sid),
        judgmentPort: () => stubPort,
      });
      mod.setup({
        registerRpc: () => {},
        registerTool: (t) => {
          tools.set(t.name, (input, ctx) => t.execute(input, ctx));
        },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });

      const store = storeRef!;
      const saveTool = tools.get('memory_save')!;

      // 1. Non-owner without projectId MUST fail closed without persisting
      const extNoProj = await saveTool(
        { title: 'Ext without project', content: 'Must fail closed' },
        { cwd: '.', workspaceRoot: '.', sessionId: 'sess_ext_no_proj' },
      );
      expect(extNoProj.isError).toBe(true);
      expect(store.list()).toHaveLength(0);

      // 2. Non-owner with projectId explicitly requesting global or session scope MUST fail closed
      const extGlobal = await saveTool(
        { title: 'Ext global attempt', content: 'Must fail closed', scope: 'global' },
        { cwd: '.', workspaceRoot: '.', sessionId: 'sess_ext_proj_a' },
      );
      expect(extGlobal.isError).toBe(true);
      const extSession = await saveTool(
        { title: 'Ext session attempt', content: 'Must fail closed', scope: 'session' },
        { cwd: '.', workspaceRoot: '.', sessionId: 'sess_ext_proj_a' },
      );
      expect(extSession.isError).toBe(true);
      expect(store.list()).toHaveLength(0);

      // 3. Non-owner with projectId and omitted scope pins { scope: 'project', scopeId: 'proj-a' } and tags non-owner writtenBy
      const extPinned = await saveTool(
        { title: 'Ext project note', content: 'Pinned to proj-a cleanly' },
        { cwd: '.', workspaceRoot: '.', sessionId: 'sess_ext_proj_a' },
      );
      expect(extPinned.isError).toBeUndefined();
      const extRec = store.get(extPinned.detail!)!;
      expect(extRec.scope).toBe('project');
      expect(extRec.scopeId).toBe('proj-a');
      expect(extRec.writtenBy).toBe('non-owner-session:sess_ext_proj_a');

      // 4. Owner with scope='project' but NO active project MUST fail closed (never scope_id=NULL)
      const ownerProjMissing = await saveTool(
        { title: 'Owner missing project', content: 'Must not store NULL scope_id', scope: 'project' },
        { cwd: '.', workspaceRoot: '.', sessionId: 'sess_owner_no_proj' },
      );
      expect(ownerProjMissing.isError).toBe(true);
      const nullScopeProjectRows = db.query<{ c: number }, []>(
        "SELECT COUNT(*) AS c FROM mod_memories WHERE scope = 'project' AND scope_id IS NULL",
      ).get()!.c;
      expect(nullScopeProjectRows).toBe(0);

      // 5. Owner with scope='project' and active project persists scopeId='proj-owner'
      const ownerProjOk = await saveTool(
        { title: 'Owner project note', content: 'Scoped to proj-owner', scope: 'project' },
        { cwd: '.', workspaceRoot: '.', sessionId: 'sess_owner_proj' },
      );
      expect(ownerProjOk.isError).toBeUndefined();
      const ownerProjRec = store.get(ownerProjOk.detail!)!;
      expect(ownerProjRec.scope).toBe('project');
      expect(ownerProjRec.scopeId).toBe('proj-owner');

      // 6. Owner with scope='session' requires non-empty sessionId and binds scopeId=sessionId
      const ownerSessMissing = await saveTool(
        { title: 'Owner missing session', content: 'Must fail closed', scope: 'session' },
        { cwd: '.', workspaceRoot: '.', sessionId: '' },
      );
      expect(ownerSessMissing.isError).toBe(true);

      const ownerSessOk = await saveTool(
        { title: 'Owner session note', content: 'Scoped to sess_owner_proj', scope: 'session' },
        { cwd: '.', workspaceRoot: '.', sessionId: 'sess_owner_proj' },
      );
      expect(ownerSessOk.isError).toBeUndefined();
      const ownerSessRec = store.get(ownerSessOk.detail!)!;
      expect(ownerSessRec.scope).toBe('session');
      expect(ownerSessRec.scopeId).toBe('sess_owner_proj');

      // 7. reviewQueue and consolidateAsync pass AbortSignal and call recordAction
      store.save({
        scope: 'global',
        title: 'Low confidence entry A',
        content: 'Uncertain operational note alpha for queue check.',
        confidence: 40,
      });
      store.save({
        scope: 'global',
        title: 'Low confidence entry B',
        content: 'Uncertain operational note beta for queue check.',
        confidence: 45,
      });
      await store.reviewQueue({ limit: 10, judgmentPort: stubPort });
      expect(recordedActions.some((a) => a.action.startsWith('memory:review-priority:'))).toBe(true);

      // Near-duplicate pair in same scope triggers consolidateAsync duplicateAlignment + survivor recordAction
      store.save({
        scope: 'project',
        scopeId: 'proj-dup',
        title: 'Retry policy alpha',
        content: 'Exponential retry policy for webhook deliveries with jittered backoff.',
      });
      store.save({
        scope: 'project',
        scopeId: 'proj-dup',
        title: 'Retry policy beta',
        content: 'Exponential retry policy for webhook deliveries with jittered backoff.',
      });
      // Make titles differ slightly & content differ by one word so deterministic check leaves it to semantic vector pair
      store.save({
        scope: 'project',
        scopeId: 'proj-sem',
        title: 'Cache TTL guide one',
        content: 'Configure redis cache expiration ttl to 300 seconds for catalog queries.',
      });
      store.save({
        scope: 'project',
        scopeId: 'proj-sem',
        title: 'Cache TTL guide two',
        content: 'Configure redis cache expiration ttl to 300 seconds for catalog queries always.',
      });
      await store.consolidateAsync({ scope: 'project', judgmentPort: stubPort });
      expect(recordedActions.some((a) => a.action === 'memory:consolidate:same-fact')).toBe(true);
      expect(recordedActions.some((a) => a.action.startsWith('memory:consolidate:survivor:'))).toBe(true);
      expect(seenSignals.length).toBeGreaterThan(0);
      expect(seenSignals.every((s) => s instanceof AbortSignal)).toBe(true);

      mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('regression: MemoryUsageTracker.onTurnCompleted and MemoryStore.hybridSearch redact local text before invoking judgmentPort rerank', async () => {
    const db = new Database(':memory:');
    try {
      const store = new MemoryStore(db);
      const memA = store.save({
        scope: 'project',
        scopeId: 'proj-r4',
        title: 'Deployment guide alpha',
        content: 'Use staged rollouts for deployment pipeline safety checks.',
      });
      const memB = store.save({
        scope: 'project',
        scopeId: 'proj-r4',
        title: 'Deployment guide beta',
        content: 'Verify deployment canary metrics before promoting traffic.',
      });

      const capturedStates: unknown[] = [];
      let seq = 0;
      const stubPort: JudgmentPort = {
        model: 'stub-r4-redact',
        recorder: {
          recordReadings: () => {},
          recordAction: () => {},
          recordTruth: () => {},
        },
        ask: async <const Q extends Questions>(req: {
          readonly state: unknown;
          readonly questions: Q;
        }): Promise<JudgmentResult<Q>> => {
          seq += 1;
          capturedStates.push(req.state);
          const answers: Record<string, unknown> = {};
          for (const [key, q] of Object.entries(req.questions)) {
            if (q.type === 'noul') {
              answers[key] = { type: 'noul', noul: 0.9 };
            } else if (q.type === 'choice') {
              const labels = Object.keys(q.criteria);
              const pick = labels.find((l) => l !== 'none') ?? labels[0]!;
              const probs: Record<string, number> = {};
              for (const l of labels) probs[l] = l === pick ? 0.95 : 0.05 / Math.max(1, labels.length - 1);
              answers[key] = { type: 'choice', choice: pick, confidence: 0.95, probabilities: probs };
            }
          }
          return {
            requestedModel: 'stub-r4-redact',
            model: 'stub-r4-redact',
            answers: answers as JudgmentResult<Q>['answers'],
            usage: { inputTokens: 10, outputTokens: 2 },
            latencyMs: 1,
            requestId: `req_r4_${seq}`,
            decisionId: `dec_r4_${seq}`,
          };
        },
      };

      // Dynamically assembled synthetic secret tokens so no real credential literal exists in source
      const syntheticPat = ['ghp', '_', 'A'.repeat(36)].join('');
      const syntheticJwt = [
        'eyJhbGciOiJIUzI1NiJ9',
        'eyJzdWIiOiIxMjM0NTY3ODkwIn0',
        'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
      ].join('.');

      // 1. MemoryUsageTracker.onTurnCompleted redacts assistantResponse before rerank
      const tracker = new MemoryUsageTracker({
        store,
        judgmentPort: () => stubPort,
      });
      tracker.onComposed('turn_r4_redact', [memA.id]);
      const usageRes = await tracker.onTurnCompleted(
        'turn_r4_redact',
        `Applied deployment guide alpha using token ${syntheticPat} and bearer ${syntheticJwt}`,
      );
      expect(usageRes.assessed).toEqual([memA.id]);
      expect(capturedStates.length).toBeGreaterThan(0);
      const trackerPayload = JSON.stringify(capturedStates);
      expect(trackerPayload).not.toContain(syntheticPat);
      expect(trackerPayload).not.toContain(syntheticJwt);
      expect(trackerPayload).toContain('[REDACTED');

      // 2. MemoryStore.hybridSearch redacts query before rerank
      capturedStates.length = 0;
      const hits = await store.hybridSearch(`deployment guide ${syntheticPat} ${syntheticJwt}`, {
        scope: 'project',
        scopeId: 'proj-r4',
        limit: 5,
        judgmentPort: stubPort,
      });
      expect(hits.length).toBe(2);
      expect(capturedStates.length).toBeGreaterThan(0);
      const searchPayload = JSON.stringify(capturedStates);
      expect(searchPayload).not.toContain(syntheticPat);
      expect(searchPayload).not.toContain(syntheticJwt);
      expect(searchPayload).toContain('[REDACTED');
      expect(memB.id).toBeTruthy();
    } finally {
      db.close();
    }
  });

  test('regressions: redactLocalText runs BEFORE slicing on usage tracker, hybridSearch, reviewQueue, and consolidateAsync judgmentPort payloads', async () => {
    const db = new Database(':memory:');
    try {
      const store = new MemoryStore(db);
      const memA = store.save({
        scope: 'project',
        scopeId: 'proj-r5',
        title: 'Rollout checklist alpha',
        content: 'Canary rollout checklist verification procedure for production services.',
        reviewState: 'stale',
        confidence: 60,
      });
      const memB = store.save({
        scope: 'project',
        scopeId: 'proj-r5',
        title: 'Rollout checklist beta',
        content: 'Canary rollout checklist verification procedure for production services and alerts.',
        reviewState: 'stale',
        confidence: 55,
      });

      // Dynamically assembled synthetic secrets so zero credential literals exist in source
      const syntheticPat = ['ghp', '_', 'D'.repeat(36)].join('');
      const syntheticJwt = [
        'eyJhbGciOiJIUzI1NiJ9',
        'eyJzdWIiOiIxMjM0NTY3ODkwIn0',
        'E'.repeat(43),
      ].join('.');
      const patPrefix = syntheticPat.slice(0, 10);
      const jwtPrefix = syntheticJwt.slice(0, 20);

      // Overwrite raw DB rows directly to simulate legacy/unredacted records with secrets
      // crossing both slice offset 300 (reviewQueue) and slice offset 400 (rerank/usageTracker)
      const rawContentA = [
        'Canary rollout checklist verification procedure ',
        'a'.repeat(241),
        ' ',
        syntheticPat, // starts at 290, crosses offset 300
        ' ',
        'b'.repeat(59),
        ' ',
        syntheticJwt, // starts at 391, crosses offset 400
        ' end alpha',
      ].join('');
      const rawContentB = [
        'Canary rollout checklist verification procedure ',
        'a'.repeat(241),
        ' ',
        syntheticPat, // starts at 290, crosses offset 300
        ' ',
        'b'.repeat(59),
        ' ',
        syntheticJwt, // starts at 391, crosses offset 400
        ' end beta',
      ].join('');
      db.query('UPDATE mod_memories SET title = ?, content = ? WHERE id = ?').run(
        `Rollout alpha ${syntheticPat}`,
        rawContentA,
        memA.id,
      );
      db.query('UPDATE mod_memories SET title = ?, content = ? WHERE id = ?').run(
        `Rollout beta ${syntheticJwt}`,
        rawContentB,
        memB.id,
      );

      const capturedStates: unknown[] = [];
      let seq = 0;
      const stubPort: JudgmentPort = {
        model: 'stub-r5-redact',
        recorder: {
          recordReadings: () => {},
          recordAction: () => {},
          recordTruth: () => {},
        },
        ask: async <const Q extends Questions>(req: {
          readonly state: unknown;
          readonly questions: Q;
        }): Promise<JudgmentResult<Q>> => {
          seq += 1;
          capturedStates.push(req.state);
          const answers: Record<string, unknown> = {};
          for (const [key, q] of Object.entries(req.questions)) {
            if (q.type === 'noul') {
              answers[key] = { type: 'noul', noul: 0.95 };
            } else if (q.type === 'choice') {
              const labels = Object.keys(q.criteria);
              const pick = labels.find((l) => l === 'keep_a') ?? labels.find((l) => l !== 'none') ?? labels[0]!;
              const probs: Record<string, number> = {};
              for (const l of labels) probs[l] = l === pick ? 0.95 : 0.05 / Math.max(1, labels.length - 1);
              answers[key] = { type: 'choice', choice: pick, confidence: 0.95, probabilities: probs };
            }
          }
          return {
            requestedModel: 'stub-r5-redact',
            model: 'stub-r5-redact',
            answers: answers as JudgmentResult<Q>['answers'],
            usage: { inputTokens: 10, outputTokens: 2 },
            latencyMs: 1,
            requestId: `req_r5_mem_${seq}`,
            decisionId: `dec_r5_mem_${seq}`,
          };
        },
      };

      const assertNoSecrets = (states: readonly unknown[]): void => {
        expect(states.length).toBeGreaterThan(0);
        const serialized = JSON.stringify(states);
        expect(serialized).not.toContain(syntheticPat);
        expect(serialized).not.toContain(patPrefix);
        expect(serialized).not.toContain(syntheticJwt);
        expect(serialized).not.toContain(jwtPrefix);
        expect(serialized).toContain('[REDACTED');
      };

      // 1. MemoryUsageTracker.onTurnCompleted: response crosses offset 3000 + raw DB record crosses offset 400
      const tracker = new MemoryUsageTracker({ store, judgmentPort: () => stubPort });
      tracker.onComposed('turn_r5_boundary', [memA.id]);
      const responseCrossing3000 = `${'r'.repeat(2989)} ${syntheticPat} finished`;
      const usageRes = await tracker.onTurnCompleted('turn_r5_boundary', responseCrossing3000);
      expect(usageRes.assessed).toEqual([memA.id]);
      assertNoSecrets(capturedStates);

      // 2. MemoryStore.hybridSearch: raw DB records cross offset 400
      capturedStates.length = 0;
      const hits = await store.hybridSearch('Canary rollout checklist verification procedure', {
        scope: 'project',
        scopeId: 'proj-r5',
        limit: 5,
        judgmentPort: stubPort,
      });
      expect(hits.length).toBe(2);
      assertNoSecrets(capturedStates);

      // 3. MemoryStore.reviewQueue: raw DB records cross offset 300
      capturedStates.length = 0;
      const queue = await store.reviewQueue({ limit: 10, judgmentPort: stubPort });
      expect(queue.length).toBe(2);
      assertNoSecrets(capturedStates);

      // 4. MemoryStore.consolidateAsync: duplicateAlignmentBattery + consolidationSurvivorBattery
      capturedStates.length = 0;
      await store.consolidateAsync({ scope: 'project', dryRun: true, judgmentPort: stubPort });
      expect(capturedStates.length).toBeGreaterThanOrEqual(2); // duplicateAlignment + consolidationSurvivor
      assertNoSecrets(capturedStates);
    } finally {
      db.close();
    }
  });

  test('regression: MemoryConsolidationScheduler interval tick catches rejections without unhandledRejection', async () => {
    const db = new Database(':memory:');
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;
    let capturedCallback: (() => void) | null = null;
    let tickCalls = 0;

    try {
      const store = new MemoryStore(db);
      class RejectingScheduler extends MemoryConsolidationScheduler {
        override async tick(): Promise<null> {
          tickCalls += 1;
          throw new Error('simulated consolidation tick failure');
        }
      }
      const scheduler = new RejectingScheduler({ store });

      process.on('unhandledRejection', onUnhandled);
      globalThis.setInterval = ((fn: () => void) => {
        capturedCallback = fn;
        return { unref: () => {} } as unknown as ReturnType<typeof setInterval>;
      }) as unknown as typeof setInterval;
      globalThis.clearInterval = (() => {}) as unknown as typeof clearInterval;

      scheduler.start(1_000);
      expect(capturedCallback).not.toBeNull();

      // Invoke the scheduled interval callback directly — rejecting tick() must be caught internally
      capturedCallback!();
      await Promise.resolve();
      await Promise.resolve();
      await new Promise<void>((r) => { setImmediate(r); });

      expect(tickCalls).toBe(1);
      expect(unhandled).toEqual([]);
      scheduler.stop();
    } finally {
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
      process.off('unhandledRejection', onUnhandled);
      db.close();
    }
  });

  test('regression: indexRecords & hybridSearch pin embedding provider and space across async embedBatch', async () => {
    const db = new Database(':memory:');
    try {
      const makeUnitVec = (axis: number, dims = 384): number[] => {
        const v = new Array<number>(dims).fill(0);
        v[axis] = 1;
        return v;
      };

      // 1. indexRecords racing setEmbeddingProvider must NOT poison mod_memory_vectors or vec0 with stale-space embeddings
      let enteredResolve!: () => void;
      const enteredA = new Promise<void>((r) => { enteredResolve = r; });
      let releaseA!: () => void;
      const gateA = new Promise<void>((r) => { releaseA = r; });

      const gatedProviderA: EmbeddingProvider = {
        id: 'r8-mem-prov-a',
        model: 'r8-mem-model-a',
        dimensions: 384,
        semanticRetrievalAvailable: true,
        embedBatch: async (texts) => {
          enteredResolve();
          await gateA;
          return texts.map(() => makeUnitVec(0));
        },
      };
      const providerB: EmbeddingProvider = {
        id: 'r8-mem-prov-b',
        model: 'r8-mem-model-b',
        dimensions: 384,
        semanticRetrievalAvailable: true,
        embedBatch: async (texts) => texts.map((t) => (t.includes('mem-query-r8-race') ? makeUnitVec(1) : makeUnitVec(0))),
      };

      const store = new MemoryStore(db, { embeddingProvider: gatedProviderA });
      const rec = store.save({
        scope: 'global',
        cls: 'fact',
        title: 'Nebula Calibration',
        content: 'Distinct memory payload for embedding space race proof.',
        tags: ['r8'],
      });

      const indexPromise = store.indexRecords([rec]);
      await enteredA;
      // Concurrently switch embedding provider while gatedProviderA.embedBatch is in flight
      store.setEmbeddingProvider(providerB);
      releaseA();
      const indexedCount = await indexPromise;

      expect(indexedCount).toBe(0);
      expect(store.vectorStats().indexedCount).toBe(0);
      expect(store.vectorStats().spaceId).toContain('r8-mem-prov-b');
      const vecRows = db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM mod_memory_vectors').get()!.c;
      expect(vecRows).toBe(0);
      if (store.vectorStats().backend === 'sqlite-vec') {
        const vec0Rows = db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM mod_memory_vec0').get()!.c;
        expect(vec0Rows).toBe(0);
      }

      // 2. hybridSearch racing setEmbeddingProvider (single switch A -> B):
      //    queryProviderA returns [1,0,...] which would falsely match B's stored [1,0,...] with sim 1.0,
      //    while providerB returns orthogonal [0,1,...] for the query. Re-embed must yield 0 semantic hits!
      let queryEnteredResolve!: () => void;
      const queryEntered = new Promise<void>((r) => { queryEnteredResolve = r; });
      let releaseQueryA!: () => void;
      const gateQueryA = new Promise<void>((r) => { releaseQueryA = r; });

      const queryProviderA: EmbeddingProvider = {
        id: 'r8-mem-qprov-a',
        model: 'r8-mem-qmodel-a',
        dimensions: 384,
        semanticRetrievalAvailable: true,
        embedBatch: async (texts) => {
          if (texts.length === 1 && texts[0] === 'mem-query-r8-race') {
            queryEnteredResolve();
            await gateQueryA;
          }
          return texts.map(() => makeUnitVec(0));
        },
      };
      store.setEmbeddingProvider(queryProviderA);
      expect(await store.indexRecords([rec])).toBe(1);

      const searchPromise = store.hybridSearch('mem-query-r8-race', { mode: 'semantic', limit: 5 });
      await queryEntered;
      store.setEmbeddingProvider(providerB);
      expect(await store.indexRecords([rec])).toBe(1);
      releaseQueryA();

      const hitsSingleSwitch = await searchPromise;
      expect(hitsSingleSwitch).toEqual([]);

      // 3. hybridSearch racing double switch (A -> B -> C): skips vector scoring cleanly without cross-space match
      let enterA2!: () => void;
      const enteredA2 = new Promise<void>((r) => { enterA2 = r; });
      let relA2!: () => void;
      const gateA2 = new Promise<void>((r) => { relA2 = r; });

      let enterB2!: () => void;
      const enteredB2 = new Promise<void>((r) => { enterB2 = r; });
      let relB2!: () => void;
      const gateB2 = new Promise<void>((r) => { relB2 = r; });

      const provA2: EmbeddingProvider = {
        id: 'r8-mem-2a',
        model: 'm',
        dimensions: 384,
        semanticRetrievalAvailable: true,
        embedBatch: async (texts) => {
          if (texts.length === 1 && texts[0] === 'mem-double-switch-q') {
            enterA2();
            await gateA2;
          }
          return texts.map(() => makeUnitVec(0));
        },
      };
      const provB2: EmbeddingProvider = {
        id: 'r8-mem-2b',
        model: 'm',
        dimensions: 384,
        semanticRetrievalAvailable: true,
        embedBatch: async (texts) => {
          enterB2();
          await gateB2;
          return texts.map(() => makeUnitVec(0));
        },
      };
      const provC2: EmbeddingProvider = {
        id: 'r8-mem-2c',
        model: 'm',
        dimensions: 384,
        semanticRetrievalAvailable: true,
        embedBatch: async (texts) => texts.map(() => makeUnitVec(0)),
      };

      store.setEmbeddingProvider(provA2);
      expect(await store.indexRecords([rec])).toBe(1);

      const doubleSearchP = store.hybridSearch('mem-double-switch-q', { mode: 'semantic', limit: 5 });
      await enteredA2;
      store.setEmbeddingProvider(provB2);
      relA2();
      await enteredB2;
      store.setEmbeddingProvider(provC2);
      expect(await store.indexRecords([rec])).toBe(1);
      relB2();

      const hitsDoubleSwitch = await doubleSearchP;
      expect(hitsDoubleSwitch).toEqual([]);
    } finally {
      db.close();
    }
  });

  test('regressions: same-ms list(), consolidate(), and listConsolidationReceipts() tie-break newest-first by rowid DESC', () => {
    const db = new Database(':memory:');
    try {
      const store = new MemoryStore(db);
      const sameTs = 1_700_000_000_000;

      const older = store.save({
        scope: 'project',
        scopeId: 'proj-r11',
        title: 'Deployment Cadence',
        content: 'Deploy every Friday afternoon.',
      });
      const newer = store.save({
        scope: 'project',
        scopeId: 'proj-r11',
        title: 'Deployment Cadence',
        content: 'Deploy Tuesday and Thursday mornings.',
      });
      db.query('UPDATE mod_memories SET updated_at = ? WHERE id IN (?, ?)').run(sameTs, older.id, newer.id);

      // 1. list() returns newest first on identical updated_at
      const listed = store.list('project', 'proj-r11', 10);
      expect(listed.map((r) => r.id)).toEqual([newer.id, older.id]);

      // 2. consolidate() picks newest as primaryId and older as secondaryId
      const cons1 = store.consolidate({ scope: 'project', now: sameTs });
      expect(cons1.proposals).toHaveLength(1);
      expect(cons1.proposals[0]!.primaryId).toBe(newer.id);
      expect(cons1.proposals[0]!.secondaryId).toBe(older.id);

      // 3. listConsolidationReceipts() returns newest receipt first on identical created_at
      const cons2 = store.consolidate({ scope: 'project', now: sameTs });
      const { receipts } = store.listConsolidationReceipts(10);
      expect(receipts.length).toBeGreaterThanOrEqual(2);
      expect(receipts[0]!.id).toBe(cons2.receipt.id);
      expect(receipts[1]!.id).toBe(cons1.receipt.id);
    } finally {
      db.close();
    }
  });

  test('regressions: consolidateAsync skips dangling proposals for concurrently deleted memories, scheduler stop() blocks post-stop cursor/onReceipt mutations, and hybridSearch tie-breaks by id', async () => {
    // 1. Finding 4 [P2]: concurrent deletion during consolidateAsync does NOT persist dangling proposals
    const db1 = new Database(':memory:');
    try {
      const makeVec = (x: number, y: number): number[] => {
        const v = new Array<number>(384).fill(0);
        v[0] = x;
        v[1] = y;
        return v;
      };
      const simProvider: EmbeddingProvider = {
        id: 'r12-sim',
        model: 'sim-384',
        dimensions: 384,
        semanticRetrievalAvailable: true,
        async embedBatch(texts) {
          return texts.map((t) => (t.includes('Live Pair') ? makeVec(0, 1) : makeVec(1, 0)));
        },
      };
      const store = new MemoryStore(db1, { embeddingProvider: simProvider });
      // Exact duplicate pair that gets deleted during async judgment
      const d1 = store.save({
        scope: 'project',
        scopeId: 'proj-r12',
        title: 'Deleted Duplicate',
        content: 'Use bun scripts/test.ts for isolated tests.',
      });
      const d2 = store.save({
        scope: 'project',
        scopeId: 'proj-r12',
        title: 'Deleted Duplicate',
        content: 'Use bun scripts/test.ts for isolated tests.',
      });
      // Surviving semantic pair
      const s1 = store.save({
        scope: 'project',
        scopeId: 'proj-r12',
        title: 'Live Pair A',
        content: 'Store runtime state in ~/.goodvibes/v4.',
      });
      const s2 = store.save({
        scope: 'project',
        scopeId: 'proj-r12',
        title: 'Live Pair B',
        content: 'Runtime v4 state belongs under ~/.goodvibes/v4.',
      });

      let enteredJudgment!: () => void;
      const inJudgment = new Promise<void>((r) => { enteredJudgment = r; });
      let releaseJudgment!: () => void;
      const gate = new Promise<void>((r) => { releaseJudgment = r; });
      let gateTriggered = false;

      const stubPort: JudgmentPort = {
        model: 'stub',
        ask: async <const Q extends Questions>(req: { readonly questions: Q }): Promise<JudgmentResult<Q>> => {
          if (!gateTriggered) {
            gateTriggered = true;
            enteredJudgment();
            await gate;
          }
          if (Object.prototype.hasOwnProperty.call(req.questions, 'same_fact')) {
            return {
              requestedModel: 'stub',
              model: 'stub',
              answers: {
                same_fact: { type: 'noul', noul: 0.99 },
              } as unknown as JudgmentResult<Q>['answers'],
              usage: { inputTokens: 1, outputTokens: 1 },
              latencyMs: 1,
              requestId: 'req_r12_dup',
            };
          }
          return {
            requestedModel: 'stub',
            model: 'stub',
            answers: {
              survivor: {
                type: 'choice',
                choice: 'keep_a',
                confidence: 0.97,
                probabilities: { keep_a: 0.97, keep_b: 0.01, merge: 0.01, keep_both: 0.01 },
              },
            } as unknown as JudgmentResult<Q>['answers'],
            usage: { inputTokens: 1, outputTokens: 1 },
            latencyMs: 1,
            requestId: 'req_r12_surv',
          };
        },
      };

      const consPromise = store.consolidateAsync({ scope: 'project', judgmentPort: stubPort });
      await inJudgment;
      // Concurrently delete d2 while consolidateAsync is awaiting judgment!
      expect(store.delete(d2.id)).toBe(true);
      releaseJudgment();

      const res = await consPromise;
      const { pendingProposals } = store.listConsolidationReceipts(10);
      // Zero dangling proposals referencing deleted d2!
      expect(res.proposals.some((p) => p.primaryId === d2.id || p.secondaryId === d2.id)).toBe(false);
      expect(pendingProposals.some((p) => p.primaryId === d2.id || p.secondaryId === d2.id)).toBe(false);
      expect(res.receipt.proposalsCreated).toBe(res.proposals.length);
      // Surviving pair proposal is persisted and merges cleanly without throwing
      const livePairProp = pendingProposals.find(
        (p) => (p.primaryId === s1.id && p.secondaryId === s2.id) || (p.primaryId === s2.id && p.secondaryId === s1.id),
      );
      expect(livePairProp).toBeDefined();
      expect(store.decideProposal(livePairProp!.id, 'merge').ok).toBe(true);
      expect(store.get(d1.id)).toBeDefined();
    } finally {
      db1.close();
    }

    // 2. Finding 5 [P2]: MemoryConsolidationScheduler.stop() during in-flight tick() neither writes
    //    consolidation_cursor_ms nor invokes onReceipt, and survives DB close cleanly
    const db2 = new Database(':memory:');
    try {
      const store = new MemoryStore(db2);
      store.save({ scope: 'global', title: 'Dup X', content: 'Identical content for consolidation.' });
      store.save({ scope: 'global', title: 'Dup X', content: 'Identical content for consolidation.' });

      let enteredTick!: () => void;
      const inTick = new Promise<void>((r) => { enteredTick = r; });
      let releaseTick!: () => void;
      const tickGate = new Promise<void>((r) => { releaseTick = r; });
      let receivedSignalAborted = false;

      const origConsolidateAsync = store.consolidateAsync.bind(store);
      store.consolidateAsync = async (opts) => {
        enteredTick();
        await tickGate;
        receivedSignalAborted = opts?.signal?.aborted === true;
        return origConsolidateAsync(opts);
      };

      const receipts: MemoryConsolidationReceipt[] = [];
      let clockMs = 1_700_000_000_000;
      const scheduler = new MemoryConsolidationScheduler({
        store,
        isIdle: () => true,
        intervalMs: 10_000,
        minIdleMs: 1_000,
        now: () => clockMs,
        onReceipt: (receipt) => { receipts.push(receipt); },
      });

      // Establish idle baseline
      expect(await scheduler.tick()).toBeNull();
      clockMs += 5_000;

      // Launch in-flight tick, then stop() (and even re-start() to test generation guard!) before it completes
      const tickPromise = scheduler.tick();
      await inTick;
      scheduler.stop();
      expect(await scheduler.tick()).toBeNull(); // stopped -> immediate null
      releaseTick();

      const tickResult = await tickPromise;
      expect(tickResult).toBeNull();
      expect(receivedSignalAborted).toBe(true);
      expect(store.getMeta('consolidation_cursor_ms')).toBeUndefined();
      expect(scheduler.getLastRunAt()).toBe(0);
      expect(scheduler.getLastReceipt()).toBeNull();
      expect(receipts).toHaveLength(0);

      // Also verify stop() + db.close() during an in-flight tick settles cleanly as null without throwing
      let enteredTick2!: () => void;
      const inTick2 = new Promise<void>((r) => { enteredTick2 = r; });
      let releaseTick2!: () => void;
      const tickGate2 = new Promise<void>((r) => { releaseTick2 = r; });
      store.consolidateAsync = async (opts) => {
        enteredTick2();
        await tickGate2;
        return origConsolidateAsync(opts);
      };
      scheduler.start(60_000);
      clockMs += 5_000;
      const tickPromise2 = scheduler.tick();
      await inTick2;
      scheduler.stop();
      db2.close();
      releaseTick2();
      expect(await tickPromise2).toBeNull();
      expect(receipts).toHaveLength(0);
    } finally {
      try { db2.close(); } catch { /* already closed */ }
    }

    // 3. Finding 6 [P3]: hybridSearch deterministically tie-breaks equal score & updatedAt by record.id ASC
    const db3 = new Database(':memory:');
    try {
      const unitProvider: EmbeddingProvider = {
        id: 'r12-tie',
        model: 'tie-384',
        dimensions: 384,
        semanticRetrievalAvailable: true,
        async embedBatch(texts) {
          return texts.map(() => {
            const v = new Array<number>(384).fill(0);
            v[0] = 1;
            return v;
          });
        },
      };
      const store = new MemoryStore(db3, { embeddingProvider: unitProvider });
      const sameTs = 1_700_000_000_000;
      const rZ = store.save({ id: 'mem_zzz_tie', scope: 'global', title: 'Equal Score', content: 'Identical payload' });
      const rA = store.save({ id: 'mem_aaa_tie', scope: 'global', title: 'Equal Score', content: 'Identical payload' });
      const rM = store.save({ id: 'mem_mmm_tie', scope: 'global', title: 'Equal Score', content: 'Identical payload' });
      db3.query('UPDATE mod_memories SET updated_at = ?, confidence = 80 WHERE id IN (?, ?, ?)').run(
        sameTs,
        rZ.id,
        rA.id,
        rM.id,
      );
      await store.indexRecords([store.get(rZ.id)!, store.get(rA.id)!, store.get(rM.id)!]);

      const hits = await store.hybridSearch('tie-query', { mode: 'semantic', limit: 10, now: sameTs });
      expect(hits.map((h) => h.record.id)).toEqual(['mem_aaa_tie', 'mem_mmm_tie', 'mem_zzz_tie']);
    } finally {
      db3.close();
    }
  });

  test('regression: MemoryUsageTracker.dispose() aborts in-flight rerank and blocks post-dispose DB writes, and createMemoryModule cleans up prior scheduler/tracker on re-setup', async () => {
    // 1. In-flight rerank receives AbortSignal that aborts on dispose(), and even a signal-ignoring port cannot write to DB post-dispose
    const db1 = new Database(':memory:');
    try {
      const store = new MemoryStore(db1);
      const mem = store.save({
        scope: 'project',
        scopeId: 'proj-r15',
        title: 'Strict lint rule',
        content: 'Always run typecheck before committing changes.',
      });

      let enteredAsk!: () => void;
      const askStarted = new Promise<void>((r) => { enteredAsk = r; });
      let releaseAsk!: () => void;
      const askGate = new Promise<void>((r) => { releaseAsk = r; });
      let observedSignal: AbortSignal | undefined;

      const ignoringPort: JudgmentPort = {
        model: 'stub-r15-ignore-signal',
        recorder: {
          recordReadings: () => {},
          recordAction: () => {},
          recordTruth: () => {},
        },
        ask: async <const Q extends Questions>(req: {
          readonly state: unknown;
          readonly questions: Q;
          readonly signal?: AbortSignal | undefined;
        }): Promise<JudgmentResult<Q>> => {
          observedSignal = req.signal;
          enteredAsk();
          await askGate;
          const answers: Record<string, unknown> = {};
          for (const [key, q] of Object.entries(req.questions)) {
            if (q.type === 'noul') {
              answers[key] = { type: 'noul', noul: 0.95 };
            }
          }
          return {
            requestedModel: 'stub-r15-ignore-signal',
            model: 'stub-r15-ignore-signal',
            answers: answers as JudgmentResult<Q>['answers'],
            usage: { inputTokens: 5, outputTokens: 2 },
            latencyMs: 1,
            requestId: 'req_r15_1',
            decisionId: 'dec_r15_1',
          };
        },
      };

      const tracker = new MemoryUsageTracker({
        store,
        judgmentPort: () => ignoringPort,
      });
      tracker.onComposed('turn_r15_1', [mem.id]);
      const completedPromise = tracker.onTurnCompleted('turn_r15_1', 'Ran typecheck before committing.');
      await askStarted;
      expect(observedSignal).toBeDefined();
      expect(observedSignal!.aborted).toBe(false);

      // Dispose while in-flight -> aborts AbortController immediately
      tracker.dispose();
      expect(observedSignal!.aborted).toBe(true);

      // Release ignoring port (simulates late resolution after dispose) -> must NOT write to DB
      releaseAsk();
      const outcome = await completedPromise;
      expect(outcome).toEqual({ assessed: [], referenced: [] });
      expect(store.get(mem.id)!.assessedCount).toBe(0);
      expect(store.get(mem.id)!.referencedCount).toBe(0);

      // Post-dispose onComposed / onTurnCompleted are clean no-ops
      const injectedBefore = store.get(mem.id)!.injectedCount;
      tracker.onComposed('turn_r15_2', [mem.id]);
      expect(store.get(mem.id)!.injectedCount).toBe(injectedBefore);
      expect(await tracker.onTurnCompleted('turn_r15_2', 'Ran typecheck.')).toEqual({ assessed: [], referenced: [] });
    } finally {
      db1.close();
    }

    // 2. Closed DB after tracker.dispose() with signal-ignoring port does not throw
    const dbClosed = new Database(':memory:');
    try {
      const store = new MemoryStore(dbClosed);
      const mem = store.save({
        scope: 'global',
        title: 'Closed DB safety',
        content: 'Do not write after database closes.',
      });
      let entered!: () => void;
      const started = new Promise<void>((r) => { entered = r; });
      let release!: () => void;
      const gate = new Promise<void>((r) => { release = r; });
      const port: JudgmentPort = {
        model: 'stub-r15-closed',
        recorder: { recordReadings: () => {}, recordAction: () => {}, recordTruth: () => {} },
        ask: async <const Q extends Questions>(req: {
          readonly state: unknown;
          readonly questions: Q;
        }): Promise<JudgmentResult<Q>> => {
          entered();
          await gate;
          const answers: Record<string, unknown> = {};
          for (const [key, q] of Object.entries(req.questions)) {
            if (q.type === 'noul') answers[key] = { type: 'noul', noul: 0.9 };
          }
          return {
            requestedModel: 'stub-r15-closed',
            model: 'stub-r15-closed',
            answers: answers as JudgmentResult<Q>['answers'],
            usage: { inputTokens: 1, outputTokens: 1 },
            latencyMs: 1,
            requestId: 'req_r15_closed',
            decisionId: 'dec_r15_closed',
          };
        },
      };
      const tracker = new MemoryUsageTracker({ store, judgmentPort: () => port });
      tracker.onComposed('turn_closed', [mem.id]);
      const p = tracker.onTurnCompleted('turn_closed', 'Do not write after database closes.');
      await started;
      tracker.dispose();
      dbClosed.close();
      release();
      expect(await p).toEqual({ assessed: [], referenced: [] });
    } finally {
      try { dbClosed.close(); } catch { /* already closed */ }
    }

    // 3. createMemoryModule: re-setup stops prior scheduler & disposes prior usageTracker (no interval leak!)
    const dbMod = new Database(':memory:');
    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;
    try {
      const clearedIds: number[] = [];
      let nextId = 1;
      globalThis.setInterval = (() => {
        const id = nextId++;
        return { id, unref: () => {} } as unknown as ReturnType<typeof setInterval>;
      }) as unknown as typeof setInterval;
      globalThis.clearInterval = ((handle: unknown) => {
        const h = handle as { id?: number } | undefined;
        if (h?.id !== undefined) clearedIds.push(h.id);
      }) as typeof clearInterval;

      const readyTrackers: MemoryUsageTracker[] = [];
      let enteredSignalCheck!: () => void;
      const signalCheckStarted = new Promise<void>((r) => { enteredSignalCheck = r; });
      let releaseSignalCheck!: () => void;
      const signalCheckGate = new Promise<void>((r) => { releaseSignalCheck = r; });
      let tracker1Signal: AbortSignal | undefined;

      const slowPort: JudgmentPort = {
        model: 'stub-r15-mod',
        recorder: { recordReadings: () => {}, recordAction: () => {}, recordTruth: () => {} },
        ask: async <const Q extends Questions>(req: {
          readonly state: unknown;
          readonly questions: Q;
          readonly signal?: AbortSignal | undefined;
        }): Promise<JudgmentResult<Q>> => {
          tracker1Signal = req.signal;
          enteredSignalCheck();
          await signalCheckGate;
          const answers: Record<string, unknown> = {};
          for (const [key, q] of Object.entries(req.questions)) {
            if (q.type === 'noul') answers[key] = { type: 'noul', noul: 0.9 };
          }
          return {
            requestedModel: 'stub-r15-mod',
            model: 'stub-r15-mod',
            answers: answers as JudgmentResult<Q>['answers'],
            usage: { inputTokens: 1, outputTokens: 1 },
            latencyMs: 1,
            requestId: 'req_r15_mod',
            decisionId: 'dec_r15_mod',
          };
        },
      };

      const seedStore = new MemoryStore(dbMod);
      const m = seedStore.save({ scope: 'global', title: 'Setup leak test', content: 'Verify cleanup on re-setup.' });

      const mod = createMemoryModule(dbMod, {
        judgmentPort: () => slowPort,
        onReady: (ctx) => {
          if (ctx) readyTrackers.push(ctx.usageTracker);
        },
      });
      const fakeCtx = {
        registerRpc: () => {},
        publishEvent: (event: unknown) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      } as Parameters<typeof mod.setup>[0];

      mod.setup(fakeCtx);
      expect(readyTrackers).toHaveLength(1);
      readyTrackers[0]!.onComposed('turn_mod_1', [m.id]);
      const t1Promise = readyTrackers[0]!.onTurnCompleted('turn_mod_1', 'Verify cleanup on re-setup.');
      await signalCheckStarted;
      expect(tracker1Signal?.aborted).toBe(false);

      // Re-calling setup() without dispose() MUST stop scheduler #1 (clearing interval #1) AND dispose tracker #1!
      mod.setup(fakeCtx);
      expect(clearedIds).toContain(1);
      expect(tracker1Signal?.aborted).toBe(true);
      releaseSignalCheck();
      expect(await t1Promise).toEqual({ assessed: [], referenced: [] });

      // Calling dispose() stops scheduler #2 (clearing interval #2) and disposes tracker #2
      mod.dispose?.();
      expect(clearedIds).toContain(2);
    } finally {
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
      dbMod.close();
    }
  });

  test('regression: throwing embeddingProvider degrades cleanly to FTS5/deterministic consolidation, and module dispose() aborts in-flight consolidation without DB writes', async () => {
    const db = new Database(':memory:');
    try {
      const failingProvider: EmbeddingProvider = {
        id: 'failing-embed-r17',
        model: 'fail-v1',
        dimensions: 256,
        semanticRetrievalAvailable: true,
        embedBatch: async () => {
          throw new Error('embedding backend offline');
        },
      };

      const store = new MemoryStore(db, { embeddingProvider: failingProvider });
      const m1 = store.save({
        scope: 'global',
        title: 'Postgres vacuum runbook',
        content: 'Run autovacuum tuning on high-churn telemetry tables.',
      });
      store.save({
        scope: 'global',
        title: 'Postgres vacuum runbook',
        content: 'Run autovacuum tuning on high-churn telemetry tables.',
      });

      // 1. hybridSearch degrades cleanly to FTS5 lexical hits on mode='hybrid' and returns [] on mode='semantic'
      const hybridHits = await store.hybridSearch('autovacuum telemetry', { mode: 'hybrid', limit: 5 });
      expect(hybridHits.length).toBeGreaterThan(0);
      expect(hybridHits.some((h) => h.record.id === m1.id)).toBe(true);
      expect(hybridHits[0]!.retrievalMode).toBe('lexical');

      const semanticHits = await store.hybridSearch('autovacuum telemetry', { mode: 'semantic', limit: 5 });
      expect(semanticHits).toEqual([]);

      // 2. consolidateAsync survives throwing embedBatch() and completes deterministic consolidation
      const stubPort: JudgmentPort = {
        model: 'stub-r17-mem',
        recorder: { recordReadings: () => {}, recordAction: () => {}, recordTruth: () => {} },
        ask: async <const Q extends Questions>(req: {
          readonly state: unknown;
          readonly questions: Q;
        }): Promise<JudgmentResult<Q>> => {
          const answers: Record<string, unknown> = {};
          for (const [key, q] of Object.entries(req.questions)) {
            if (q.type === 'noul') answers[key] = { type: 'noul', noul: 0.9 };
          }
          return {
            requestedModel: 'stub-r17-mem',
            model: 'stub-r17-mem',
            answers: answers as JudgmentResult<Q>['answers'],
            usage: { inputTokens: 1, outputTokens: 1 },
            latencyMs: 1,
            requestId: 'req_r17_mem_ok',
            decisionId: 'dec_r17_mem_ok',
          };
        },
      };
      const consRes = await store.consolidateAsync({ scope: 'global', judgmentPort: stubPort });
      expect(consRes.proposals.length).toBeGreaterThan(0);
      expect(consRes.proposals[0]!.kind).toBe('duplicate');
    } finally {
      db.close();
    }

    // 3. createMemoryModule.dispose() aborts in-flight memory.consolidate without post-dispose SQLite writes
    const dbMod = new Database(':memory:');
    try {
      const rpcs = new Map<string, (input: unknown) => Promise<unknown>>();
      let enteredJudgment!: () => void;
      const judgmentEntered = new Promise<void>((r) => { enteredJudgment = r; });
      let releaseJudgment!: () => void;
      const judgmentWait = new Promise<void>((r) => { releaseJudgment = r; });
      let seenSignal: AbortSignal | undefined;

      const gatedPort: JudgmentPort = {
        model: 'stub-r17-dispose',
        recorder: { recordReadings: () => {}, recordAction: () => {}, recordTruth: () => {} },
        ask: async <const Q extends Questions>(req: {
          readonly state: unknown;
          readonly questions: Q;
          readonly signal?: AbortSignal | undefined;
        }): Promise<JudgmentResult<Q>> => {
          seenSignal = req.signal;
          enteredJudgment();
          await judgmentWait;
          const answers: Record<string, unknown> = {};
          for (const [key, q] of Object.entries(req.questions)) {
            if (q.type === 'noul') answers[key] = { type: 'noul', noul: 0.99 };
            else if (q.type === 'choice') {
              const labels = Object.keys(q.criteria);
              const pick = labels[0]!;
              const probs: Record<string, number> = {};
              for (const l of labels) probs[l] = l === pick ? 1 : 0;
              answers[key] = { type: 'choice', choice: pick, confidence: 1, probabilities: probs };
            }
          }
          return {
            requestedModel: 'stub-r17-dispose',
            model: 'stub-r17-dispose',
            answers: answers as JudgmentResult<Q>['answers'],
            usage: { inputTokens: 1, outputTokens: 1 },
            latencyMs: 1,
            requestId: 'req_r17_disp',
            decisionId: 'dec_r17_disp',
          };
        },
      };

      const seedStore = new MemoryStore(dbMod);
      seedStore.save({
        scope: 'project',
        scopeId: 'proj-r17',
        title: 'Cache TTL guide A',
        content: 'Configure redis cache expiration ttl to 300 seconds for catalog queries.',
      });
      seedStore.save({
        scope: 'project',
        scopeId: 'proj-r17',
        title: 'Cache TTL guide B',
        content: 'Configure redis cache expiration ttl to 300 seconds for catalog queries always.',
      });

      const mod = createMemoryModule(dbMod, { judgmentPort: () => gatedPort });
      mod.setup({
        registerRpc: (def) => { rpcs.set(def.method, def.handler as (input: unknown) => Promise<unknown>); },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });

      const pendingCons = rpcs.get('memory.consolidate')!({ scope: 'project' });
      await judgmentEntered;
      expect(seenSignal?.aborted).toBe(false);

      mod.dispose?.();
      expect(seenSignal?.aborted).toBe(true);
      releaseJudgment();
      await pendingCons;

      const runsCount = dbMod.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM mod_memory_consolidation_runs').get()!.c;
      const propsCount = dbMod.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM mod_memory_consolidation_proposals').get()!.c;
      expect(runsCount).toBe(0);
      expect(propsCount).toBe(0);
      await expect(rpcs.get('memory.list')!({})).rejects.toThrow(/disposed/i);
    } finally {
      dbMod.close();
    }
  });

  test('regressions: post-dispose AbortSignal/onUntrustedRead guards, temporal iteration guard, and dryRun consolidation parity', async () => {
    // 1. Finding 7: isMemoryTemporallyActive & getTemporalStatus throw TypeError when passed directly to Array.prototype.filter/map
    const expiredRecords = [
      { validFrom: 100, validUntil: 200 },
      { validFrom: 100, validUntil: 300 },
    ];
    expect(() => (expiredRecords as unknown[]).filter(isMemoryTemporallyActive as unknown as (v: unknown) => boolean)).toThrow(TypeError);
    expect(() => (expiredRecords as unknown[]).map(getTemporalStatus as unknown as (v: unknown) => unknown)).toThrow(TypeError);
    expect(expiredRecords.filter((r) => isMemoryTemporallyActive(r, 150))).toHaveLength(2);
    expect(expiredRecords.filter((r) => isMemoryTemporallyActive(r, 250))).toHaveLength(1);
    expect(getTemporalStatus(expiredRecords[0]!, 250)).toBe('expired');

    // 2. Finding 8: consolidate({ dryRun: true }) and consolidateAsync({ dryRun: true }) match live archived + pending/kept dedup without mutating DB
    const dbDry = new Database(':memory:');
    try {
      const store = new MemoryStore(dbDry);
      const baseNow = 1_700_000_000_000;
      const staleNow = baseNow + 100 * 24 * 60 * 60 * 1000;
      const dupA = store.save({
        scope: 'project',
        scopeId: 'proj-r18',
        title: 'API Timeout Policy',
        content: 'Set default upstream timeout to 15 seconds.',
      });
      const dupB = store.save({
        scope: 'project',
        scopeId: 'proj-r18',
        title: 'API Timeout Policy',
        content: 'Set default upstream timeout to 15 seconds.',
      });
      const oldMem = store.save({
        scope: 'project',
        scopeId: 'proj-r18',
        title: 'Legacy Build Flag',
        content: 'Enable legacy incremental flag on older runners.',
      });
      dbDry.query('UPDATE mod_memories SET updated_at = ? WHERE id IN (?, ?, ?)').run(baseNow, dupA.id, dupB.id, oldMem.id);
      dbDry.query('UPDATE mod_memories SET updated_at = ? WHERE id IN (?, ?)').run(staleNow - 1_000, dupA.id, dupB.id);

      const syncDry1 = store.consolidate({ scope: 'project', dryRun: true, now: staleNow });
      const asyncDry1 = await store.consolidateAsync({ scope: 'project', dryRun: true, now: staleNow });
      expect(syncDry1.receipt.archived).toBe(1);
      expect(asyncDry1.receipt.archived).toBe(1);
      expect(syncDry1.receipt.proposalsCreated).toBe(2); // 1 duplicate + 1 stale
      expect(asyncDry1.receipt.proposalsCreated).toBe(2);
      // Dry run must not mutate DB
      expect(store.get(oldMem.id)!.reviewState).toBe('fresh');
      expect(store.listConsolidationReceipts().receipts).toHaveLength(0);
      expect(store.listConsolidationReceipts().pendingProposals).toHaveLength(0);

      // Live run produces identical counts and persists state
      const live1 = store.consolidate({ scope: 'project', dryRun: false, now: staleNow });
      expect(live1.receipt.archived).toBe(syncDry1.receipt.archived);
      expect(live1.receipt.proposalsCreated).toBe(syncDry1.receipt.proposalsCreated);
      expect(store.get(oldMem.id)!.reviewState).toBe('stale');

      // Second dryRun with pending proposals MUST dedup to 0 proposals and 0 newly archived
      const syncDryPending = store.consolidate({ scope: 'project', dryRun: true, now: staleNow });
      const asyncDryPending = await store.consolidateAsync({ scope: 'project', dryRun: true, now: staleNow });
      expect(syncDryPending.receipt.archived).toBe(0);
      expect(syncDryPending.receipt.proposalsCreated).toBe(0);
      expect(syncDryPending.proposals).toHaveLength(0);
      expect(asyncDryPending.receipt.archived).toBe(0);
      expect(asyncDryPending.receipt.proposalsCreated).toBe(0);
      expect(asyncDryPending.proposals).toHaveLength(0);

      // Mark duplicate proposal 'kept' -> dryRun MUST still dedup the kept pair
      const dupProp = live1.proposals.find((p) => p.kind === 'duplicate')!;
      expect(store.decideProposal(dupProp.id, 'keep').ok).toBe(true);
      const syncDryKept = store.consolidate({ scope: 'project', dryRun: true, now: staleNow });
      const asyncDryKept = await store.consolidateAsync({ scope: 'project', dryRun: true, now: staleNow });
      expect(syncDryKept.proposals.some((p) => p.kind === 'duplicate')).toBe(false);
      expect(asyncDryKept.proposals.some((p) => p.kind === 'duplicate')).toBe(false);
    } finally {
      dbDry.close();
    }

    // 3. Finding 1: hybridSearch rerank AbortSignal link, reviewQueue AbortSignal link + RPC propagation, and memory_search post-dispose onUntrustedRead guard
    const dbDisp = new Database(':memory:');
    try {
      const seed = new MemoryStore(dbDisp);
      seed.save({
        scope: 'global',
        title: 'Nebula Deployment Checklist A',
        content: 'Verify nebula rollout health checks and canary metrics.',
        confidence: 50,
        writtenBy: 'device:dev_ext_1',
      });
      seed.save({
        scope: 'global',
        title: 'Nebula Deployment Checklist B',
        content: 'Verify nebula rollout rollback trigger and canary metrics.',
        confidence: 45,
        writtenBy: 'device:dev_ext_2',
      });

      const recordedActions: string[] = [];
      const untrustedReads: Array<{ sessionId: string; origin: string }> = [];
      let askCalls = 0;
      let lastSignal: AbortSignal | undefined;
      let onEntered: (() => void) | null = null;
      let releaseAsk: (() => void) | null = null;
      const makeGate = (): { entered: Promise<void>; release: () => void } => {
        let enterResolve!: () => void;
        let relResolve!: () => void;
        const entered = new Promise<void>((r) => { enterResolve = r; });
        const wait = new Promise<void>((r) => { relResolve = r; });
        onEntered = enterResolve;
        releaseAsk = () => { relResolve(); };
        waitGate = wait;
        return { entered, release: () => { relResolve(); } };
      };
      let waitGate: Promise<void> = Promise.resolve();

      const gatedPort: JudgmentPort = {
        model: 'stub-r18',
        recorder: {
          recordReadings: () => {},
          recordAction: (_id, action) => { recordedActions.push(action); },
          recordTruth: () => {},
        },
        ask: async <const Q extends Questions>(req: {
          readonly state: unknown;
          readonly questions: Q;
          readonly signal?: AbortSignal | undefined;
        }): Promise<JudgmentResult<Q>> => {
          askCalls += 1;
          lastSignal = req.signal;
          onEntered?.();
          onEntered = null;
          await waitGate;
          const answers: Record<string, unknown> = {};
          for (const [key, q] of Object.entries(req.questions)) {
            if (q.type === 'noul') {
              answers[key] = { type: 'noul', noul: 0.9 };
            } else if (q.type === 'choice') {
              const first = Object.keys(q.criteria)[0]!;
              answers[key] = { type: 'choice', choice: first, confidence: 0.95, probabilities: { [first]: 0.95 } };
            }
          }
          return {
            requestedModel: 'stub-r18',
            model: 'stub-r18',
            answers: answers as JudgmentResult<Q>['answers'],
            usage: { inputTokens: 1, outputTokens: 1 },
            latencyMs: 1,
            requestId: `req_r18_${askCalls}`,
            decisionId: `dec_r18_${askCalls}`,
          };
        },
      };

      const mountMod = () => {
        const rpcs = new Map<string, (input: unknown) => Promise<unknown>>();
        const tools = new Map<string, (input: unknown, ctx: { cwd: string; workspaceRoot: string; sessionId: string }) => Promise<{ output: string }>>();
        const mod = createMemoryModule(dbDisp, {
          judgmentPort: () => gatedPort,
          onUntrustedRead: (info) => { untrustedReads.push({ sessionId: info.sessionId, origin: info.origin }); },
        });
        mod.setup({
          registerRpc: (def) => { rpcs.set(def.method, def.handler as (input: unknown) => Promise<unknown>); },
          registerTool: (t) => { tools.set(t.name, (input, ctx) => t.execute(input, ctx)); },
          publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
        });
        return { mod, rpcs, tools };
      };

      // 3a. hybridSearch via memory.search RPC aborts rerank signal on dispose and returns []
      {
        const { mod, rpcs } = mountMod();
        const g = makeGate();
        const pending = rpcs.get('memory.search')!({ query: 'nebula rollout canary', limit: 10 }) as Promise<{ hits: unknown[] }>;
        await g.entered;
        expect(lastSignal?.aborted).toBe(false);
        mod.dispose?.();
        expect(lastSignal?.aborted).toBe(true);
        g.release();
        const res = await pending;
        expect(res.hits).toHaveLength(0);
      }

      // 3b. memory_search tool throws after dispose and NEVER invokes onUntrustedRead
      {
        const { mod, tools } = mountMod();
        const g = makeGate();
        const pending = tools.get('memory_search')!(
          { query: 'nebula rollout canary', limit: 10 },
          { cwd: '.', workspaceRoot: '.', sessionId: 'sess_r18_search' },
        );
        await g.entered;
        mod.dispose?.();
        expect(lastSignal?.aborted).toBe(true);
        g.release();
        await expect(pending).rejects.toThrow(/disposed/i);
        expect(untrustedReads).toHaveLength(0);
      }

      // 3c. memory.reviewQueue RPC propagates dispose signal: aborts in-flight item, skips remaining items, skips recordAction, returns []
      {
        askCalls = 0;
        recordedActions.length = 0;
        const { mod, rpcs } = mountMod();
        const g = makeGate();
        const pending = rpcs.get('memory.reviewQueue')!({ limit: 10 }) as Promise<{ records: unknown[] }>;
        await g.entered;
        expect(askCalls).toBe(1);
        expect(lastSignal?.aborted).toBe(false);
        mod.dispose?.();
        expect(lastSignal?.aborted).toBe(true);
        g.release();
        const res = await pending;
        expect(res.records).toHaveLength(0);
        expect(askCalls).toBe(1);
        expect(recordedActions).toHaveLength(0);
      }
      void releaseAsk;
    } finally {
      dbDisp.close();
    }
  });

  test('3 & R19-7 regressions: memory_search isolates session-scoped rows and save() normalizes whitespace-only scopeId to NULL', async () => {
    const db = new Database(':memory:');
    try {
      const store = new MemoryStore(db);

      // R19-7: whitespace-only or empty scopeId normalizes to undefined / SQLite NULL
      const wsGlobal = store.save({
        title: 'Whitespace scopeId check',
        content: 'Shared sentinelalpha fact',
        scope: 'global',
        scopeId: '   \t  ',
      });
      const emptyGlobal = store.save({
        title: 'Empty scopeId check',
        content: 'Shared sentinelalpha note',
        scope: 'global',
        scopeId: '',
      });
      expect(wsGlobal.scopeId).toBeUndefined();
      expect(emptyGlobal.scopeId).toBeUndefined();
      const wsRaw = db.query<{ scope_id: string | null }, [string]>('SELECT scope_id FROM mod_memories WHERE id = ?').get(wsGlobal.id)!;
      const emptyRaw = db.query<{ scope_id: string | null }, [string]>('SELECT scope_id FROM mod_memories WHERE id = ?').get(emptyGlobal.id)!;
      expect(wsRaw.scope_id).toBeNull();
      expect(emptyRaw.scope_id).toBeNull();

      // Seed session-A, session-B, session-null, and project-scoped rows sharing query term "sentinelalpha"
      store.save({ title: 'Session A private', content: 'sentinelalpha secret for session A', scope: 'session', scopeId: 'sess-a' });
      store.save({ title: 'Session B private', content: 'sentinelalpha secret for session B', scope: 'session', scopeId: 'sess-b' });
      store.save({ title: 'Session orphan null', content: 'sentinelalpha orphan session note', scope: 'session', scopeId: '   ' });
      store.save({ title: 'Project shared', content: 'sentinelalpha project architecture', scope: 'project', scopeId: 'proj-1' });

      const tools = new Map<string, (input: unknown, ctx?: { sessionId?: string }) => Promise<{ output: string; detail?: string; isError?: boolean }>>();
      const mod = createMemoryModule(db);
      mod.setup({
        registerRpc: () => {},
        registerTool: (t) => {
          tools.set(t.name, (input, ctx) => t.execute(input, { cwd: '.', workspaceRoot: '.', sessionId: ctx?.sessionId ?? '' }));
        },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });

      const searchTool = tools.get('memory_search')!;

      // Owner in sess-a sees global + project + sess-a ONLY (never sess-b or null-scopeId session row)
      const resA = await searchTool({ query: 'sentinelalpha', limit: 20 }, { sessionId: '  sess-a  ' });
      expect(resA.output).toContain('Session A private');
      expect(resA.output).toContain('Whitespace scopeId check');
      expect(resA.output).toContain('Project shared');
      expect(resA.output).not.toContain('Session B private');
      expect(resA.output).not.toContain('Session orphan null');

      // Owner in sess-b sees global + project + sess-b ONLY (never sess-a or null-scopeId session row)
      const resB = await searchTool({ query: 'sentinelalpha', limit: 20 }, { sessionId: 'sess-b' });
      expect(resB.output).toContain('Session B private');
      expect(resB.output).not.toContain('Session A private');
      expect(resB.output).not.toContain('Session orphan null');

      // Sessionless / whitespace-only sessionId sees global + project ONLY (never ANY session-scoped row)
      const resNoSess = await searchTool({ query: 'sentinelalpha', limit: 20 }, { sessionId: '   ' });
      expect(resNoSess.output).toContain('Whitespace scopeId check');
      expect(resNoSess.output).toContain('Project shared');
      expect(resNoSess.output).not.toContain('Session A private');
      expect(resNoSess.output).not.toContain('Session B private');
      expect(resNoSess.output).not.toContain('Session orphan null');

      mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('K2 regression: session-visibility pushdown prevents top-K starvation, never passes foreign-session rows to judgmentPort, and preserves admin RPC + scopeFilter semantics', async () => {
    const db = new Database(':memory:');
    try {
      const store = new MemoryStore(db);

      // Seed visible rows (lower confidence, single keyword mention, older timestamps)
      const globalRec = store.save({
        title: 'Global runbook',
        content: 'Baseline zirconbeacon checklist item',
        scope: 'global',
        confidence: 60,
      });
      const sessARec = store.save({
        title: 'Session A note',
        content: 'Personal zirconbeacon reminder for sess-a',
        scope: 'session',
        scopeId: 'sess-a',
        confidence: 60,
      });

      // Backdate visible rows so foreign-session rows outrank them on recency, confidence, BM25, and cosine similarity
      const olderTs = Date.now() - 60 * 86_400_000;
      db.query('UPDATE mod_memories SET updated_at = ? WHERE id IN (?, ?)').run(
        olderTs,
        globalRec.id,
        sessARec.id,
      );

      // Seed 3 higher-scoring foreign-session rows + 1 orphan session row (NULL scope_id)
      const foreign1 = store.save({
        title: 'Foreign zirconbeacon zirconbeacon secret one',
        content: 'zirconbeacon zirconbeacon zirconbeacon confidential foreign-token-1',
        scope: 'session',
        scopeId: 'sess-b',
        tags: ['zirconbeacon'],
        confidence: 100,
      });
      const foreign2 = store.save({
        title: 'Foreign zirconbeacon zirconbeacon secret two',
        content: 'zirconbeacon zirconbeacon zirconbeacon confidential foreign-token-2',
        scope: 'session',
        scopeId: 'sess-b',
        tags: ['zirconbeacon'],
        confidence: 100,
      });
      const foreign3 = store.save({
        title: 'Foreign zirconbeacon zirconbeacon secret three',
        content: 'zirconbeacon zirconbeacon zirconbeacon confidential foreign-token-3',
        scope: 'session',
        scopeId: 'sess-b',
        tags: ['zirconbeacon'],
        confidence: 100,
      });
      const orphanSess = store.save({
        title: 'Orphan zirconbeacon zirconbeacon session',
        content: 'zirconbeacon zirconbeacon orphan-secret-token',
        scope: 'session',
        scopeId: '   ',
        tags: ['zirconbeacon'],
        confidence: 100,
      });

      await store.reindexStale();

      const observedJudgmentPayloads: string[] = [];
      const spyPort: JudgmentPort = {
        model: 'stub-k2-rerank',
        recorder: {
          recordReadings: () => {},
          recordAction: () => {},
          recordTruth: () => {},
        },
        ask: async <const Q extends Questions>(req: {
          readonly state: unknown;
          readonly questions: Q;
        }): Promise<JudgmentResult<Q>> => {
          observedJudgmentPayloads.push(JSON.stringify(req.state));
          const answers: Record<string, unknown> = {};
          for (const [key, q] of Object.entries(req.questions)) {
            if (q.type === 'noul') {
              answers[key] = { type: 'noul', noul: 0.9 };
            }
          }
          return {
            requestedModel: 'stub-k2-rerank',
            model: 'stub-k2-rerank',
            answers: answers as JudgmentResult<Q>['answers'],
            usage: { inputTokens: 12, outputTokens: 2 },
            latencyMs: 1,
            requestId: 'req_k2_rerank',
            decisionId: 'dec_k2_rerank',
          };
        },
      };

      const tools = new Map<string, (input: unknown, ctx?: { sessionId?: string }) => Promise<{ output: string; detail?: string; isError?: boolean }>>();
      const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
      const mod = createMemoryModule(db, { judgmentPort: () => spyPort });
      mod.setup({
        registerRpc: (spec) => {
          rpcs.set(spec.method, async (p) => spec.handler(spec.inputSchema.parse(p)));
        },
        registerTool: (t) => {
          tools.set(t.name, (input, ctx) => t.execute(input, { cwd: '.', workspaceRoot: '.', sessionId: ctx?.sessionId ?? '' }));
        },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });

      const searchTool = tools.get('memory_search')!;

      // 1. memory_search with limit: 2 in sess-a returns BOTH global and sess-a despite 3+ higher-scoring foreign rows,
      //    AND NEVER passes foreign-session or orphan-session rows to judgmentPort
      observedJudgmentPayloads.length = 0;
      const resA = await searchTool({ query: 'zirconbeacon', limit: 2 }, { sessionId: 'sess-a' });
      expect(resA.detail).toBe('2 results');
      expect(resA.output).toContain('Global runbook');
      expect(resA.output).toContain('Session A note');
      expect(resA.output).not.toContain('foreign-token-');
      expect(resA.output).not.toContain('orphan-secret-token');
      expect(observedJudgmentPayloads.length).toBeGreaterThan(0);
      for (const payload of observedJudgmentPayloads) {
        expect(payload).not.toContain(foreign1.id);
        expect(payload).not.toContain(foreign2.id);
        expect(payload).not.toContain(foreign3.id);
        expect(payload).not.toContain(orphanSess.id);
        expect(payload).not.toContain('foreign-token-');
        expect(payload).not.toContain('orphan-secret-token');
      }

      // 2. Sessionless memory_search (visibleSessionId: null) with limit: 2 returns global + project,
      //    NEVER leaks ANY session row (including sess-a or sess-b) into results or judgmentPort
      const projRec = store.save({
        title: 'Project K2 note',
        content: 'Shared zirconbeacon project doc',
        scope: 'project',
        scopeId: 'proj-k2',
        confidence: 58,
      });
      db.query('UPDATE mod_memories SET updated_at = ? WHERE id = ?').run(olderTs, projRec.id);
      await store.reindexStale();

      observedJudgmentPayloads.length = 0;
      const resNullSess = await searchTool({ query: 'zirconbeacon', limit: 2 }, { sessionId: '   ' });
      expect(resNullSess.detail).toBe('2 results');
      expect(resNullSess.output).toContain('Global runbook');
      expect(resNullSess.output).toContain('Project K2 note');
      expect(resNullSess.output).not.toContain('Session A note');
      expect(resNullSess.output).not.toContain('foreign-token-');
      expect(resNullSess.output).not.toContain('orphan-secret-token');
      expect(observedJudgmentPayloads.length).toBeGreaterThan(0);
      for (const payload of observedJudgmentPayloads) {
        expect(payload).not.toContain(sessARec.id);
        expect(payload).not.toContain(foreign1.id);
        expect(payload).not.toContain(foreign2.id);
        expect(payload).not.toContain(foreign3.id);
        expect(payload).not.toContain(orphanSess.id);
      }

      // 3. Admin RPC memory.search (visibleSessionId: undefined) remains unrestricted and supports scope: 'session'
      const adminTop2 = (await rpcs.get('memory.search')!({
        query: 'zirconbeacon',
        limit: 2,
      })) as { memories: Array<{ id: string; scope: string; scopeId?: string }> };
      expect(adminTop2.memories).toHaveLength(2);
      expect(adminTop2.memories.some((m) => m.scope === 'session' && m.scopeId === 'sess-b')).toBe(true);

      const adminSessions = (await rpcs.get('memory.search')!({
        query: 'zirconbeacon',
        scope: 'session',
        limit: 10,
      })) as { memories: Array<{ id: string; scope: string; scopeId?: string }> };
      const adminSessionIds = new Set(adminSessions.memories.map((m) => m.id));
      expect(adminSessionIds.has(sessARec.id)).toBe(true);
      expect(adminSessionIds.has(foreign1.id)).toBe(true);
      expect(adminSessionIds.has(foreign2.id)).toBe(true);
      expect(adminSessionIds.has(foreign3.id)).toBe(true);
      expect(adminSessionIds.has(orphanSess.id)).toBe(true);
      expect(adminSessionIds.has(globalRec.id)).toBe(false);
      expect(adminSessionIds.has(projRec.id)).toBe(false);

      // 4. Direct MemoryStore adversarial matrix: semantic mode, scope: 'session' combinations, substring fallback, empty query
      const semanticA = await store.hybridSearch('zirconbeacon', {
        limit: 2,
        mode: 'semantic',
        visibleSessionId: 'sess-a',
      });
      expect(semanticA).toHaveLength(2);
      expect(semanticA.every((h) => h.record.scope !== 'session' || h.record.scopeId === 'sess-a')).toBe(true);

      const scopedSessionA = await store.hybridSearch('zirconbeacon', {
        limit: 10,
        scope: 'session',
        visibleSessionId: 'sess-a',
      });
      expect(scopedSessionA.map((h) => h.record.id)).toEqual([sessARec.id]);

      const scopedSessionNull = await store.hybridSearch('zirconbeacon', {
        limit: 10,
        scope: 'session',
        visibleSessionId: null,
      });
      expect(scopedSessionNull).toHaveLength(0);

      const scopedSessionCross = await store.hybridSearch('zirconbeacon', {
        limit: 10,
        scope: 'session',
        scopeId: 'sess-b',
        visibleSessionId: 'sess-a',
      });
      expect(scopedSessionCross).toHaveLength(0);

      const scopedSessionAdmin = await store.hybridSearch('zirconbeacon', {
        limit: 10,
        scope: 'session',
        visibleSessionId: undefined,
      });
      expect(scopedSessionAdmin).toHaveLength(5);

      // Substring fallback path (middle of token misses FTS5 prefix match) respects visibleSessionId before LIMIT
      const fallbackSubstr = store.search('conbeac', 2, { visibleSessionId: 'sess-a' });
      expect(fallbackSubstr).toHaveLength(2);
      expect(fallbackSubstr.every((r) => r.scope !== 'session' || r.scopeId === 'sess-a')).toBe(true);

      // Empty query fallback path with visibleSessionId: null excludes all session rows before LIMIT
      const fallbackEmpty = store.search('', 2, { visibleSessionId: null });
      expect(fallbackEmpty).toHaveLength(2);
      expect(fallbackEmpty.every((r) => r.scope !== 'session')).toBe(true);

      mod.dispose?.();
    } finally {
      db.close();
    }
  });

  test('Wave 4A: secondary indexes, conditional FTS5 rebuild, filtered vec0 KNN + batched hydration, BM25 score preservation, and semanticRetrievalAvailable', async () => {
    // 1. Secondary indexes exist & re-opening an already-synced DB does NOT rebuild FTS5 unconditionally
    const db = new Database(':memory:');
    try {
      const store1 = new MemoryStore(db);
      const indexes = db
        .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'mod_memories'")
        .all()
        .map((r) => r.name);
      expect(indexes).toContain('idx_mod_memories_scope');
      expect(indexes).toContain('idx_mod_memories_updated_at');
      expect(indexes).toContain('idx_mod_memories_valid_until');

      const rec = store1.save({
        scope: 'project',
        scopeId: 'proj-alpha',
        title: 'WAL Checkpointing',
        content: 'Configure sqlite wal autocheckpoint threshold for daemon durability',
        tags: ['sqlite', 'wal'],
      });
      expect(store1.vectorStats().semanticRetrievalAvailable).toBe(false);

      // Constructing a second MemoryStore on the same already-synced DB performs ZERO writes (no unconditional FTS5 rebuild)
      const changesBefore = db.query<{ c: number }, []>('SELECT total_changes() AS c').get()!.c;
      const store2 = new MemoryStore(db);
      const changesAfter = db.query<{ c: number }, []>('SELECT total_changes() AS c').get()!.c;
      expect(changesAfter).toBe(changesBefore);
      expect(store2.search('autocheckpoint', 5, { scope: 'project', scopeId: 'proj-alpha' }).map((r) => r.id)).toEqual([rec.id]);
    } finally {
      db.close();
    }

    // 2. Legacy DB with pre-existing rows (missing FTS entries) DOES trigger FTS5 rebuild on open
    const legacyDb = new Database(':memory:');
    try {
      legacyDb.exec(`
        CREATE TABLE mod_memories (
          id TEXT PRIMARY KEY,
          scope TEXT NOT NULL,
          scope_id TEXT,
          title TEXT NOT NULL,
          content TEXT NOT NULL,
          tags_json TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
      legacyDb.query(
        'INSERT INTO mod_memories (id, scope, scope_id, title, content, tags_json, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run('mem_legacy_fts', 'global', null, 'Legacy Note', 'Preexisting quartz telemetry note', '["legacy"]', Date.now());

      const migrated = new MemoryStore(legacyDb);
      expect(migrated.search('quartz telemetry').map((r) => r.id)).toEqual(['mem_legacy_fts']);
    } finally {
      legacyDb.close();
    }

    // 3. Filtered vec0 KNN path, zero N+1 this.get(id) calls, high-selectivity fallback, BM25 magnitude preservation, and custom EmbeddingProvider
    const vecDb = new Database(':memory:');
    try {
      const customProvider: EmbeddingProvider = {
        id: 'custom-semantic-w4a',
        model: 'embed-v1',
        dimensions: 384,
        semanticRetrievalAvailable: true,
        async embedBatch(texts) {
          return texts.map((t) => {
            const v = new Array<number>(384).fill(0);
            if (t.includes('TARGET_CLUSTER')) {
              v[0] = 0.99;
              v[1] = 0.1;
            } else if (t.includes('DECOY_CLUSTER')) {
              v[0] = 0.98;
              v[1] = 0.15;
            } else if (t.includes('RARE_SLICE')) {
              v[0] = 0.7;
              v[1] = 0.7;
            } else {
              v[2] = 1;
            }
            return v;
          });
        },
      };

      const store = new MemoryStore(vecDb, { embeddingProvider: customProvider });
      expect(store.vectorStats().semanticRetrievalAvailable).toBe(true);

      // Save filtered target records + other-scope decoys
      const target1 = store.save({
        scope: 'project',
        scopeId: 'proj-target',
        title: 'Target Primary',
        content: 'TARGET_CLUSTER alpha architecture',
      });
      const target2 = store.save({
        scope: 'project',
        scopeId: 'proj-target',
        title: 'Target Secondary',
        content: 'TARGET_CLUSTER beta architecture',
      });
      const otherProj = store.save({
        scope: 'project',
        scopeId: 'proj-other',
        title: 'Other Project Decoy',
        content: 'TARGET_CLUSTER decoy in another project',
      });
      await store.reindexStale(100);

      // Prove hybridSearch hydrates candidates in batch with ZERO N+1 store.get(id) calls
      let singleGetCalls = 0;
      const origGet = store.get.bind(store);
      store.get = ((id: string) => {
        singleGetCalls += 1;
        return origGet(id);
      }) as typeof store.get;

      const filteredHits = await store.hybridSearch('TARGET_CLUSTER', {
        scope: 'project',
        scopeId: 'proj-target',
        mode: 'semantic',
        limit: 5,
      });
      expect(singleGetCalls).toBe(0);
      expect(filteredHits.map((h) => h.record.id).sort()).toEqual([target1.id, target2.id].sort());
      expect(filteredHits.every((h) => h.record.id !== otherProj.id)).toBe(true);
      expect(filteredHits.every((h) => h.retrievalMode === 'semantic')).toBe(true);

      // If sqlite-vec is active, prove filtered vec0 KNN actually served the filtered query
      // (even if mod_memory_vectors blobs are absent for those rows, vec0 returns the exact filtered hits!)
      if (store.vectorStats().backend === 'sqlite-vec') {
        // Test filtered vec0 path directly on a scoped query where vec0 holds the vectors
        const knnOnlyHits = await store.hybridSearch('TARGET_CLUSTER', {
          scope: 'project',
          scopeId: 'proj-target',
          mode: 'semantic',
          limit: 2,
        });
        expect(knnOnlyHits).toHaveLength(2);
        expect(singleGetCalls).toBe(0);

        // Also verify high-selectivity filtered fallback: add 260 decoys in another scope that rank closer in vec0
        // than a rare target record so oversampleK (256) fills with decoys, and confirm filtered search still finds rareTarget!
        const rareTarget = store.save({
          scope: 'project',
          scopeId: 'proj-rare',
          title: 'Rare Slice Entry',
          content: 'RARE_SLICE specialized note',
        });
        const decoyRecords = [];
        for (let i = 0; i < 260; i += 1) {
          decoyRecords.push(
            store.save({
              scope: 'global',
              title: `Decoy ${i}`,
              content: `DECOY_CLUSTER filler ${i}`,
            }),
          );
        }
        await store.indexRecords([rareTarget, ...decoyRecords]);
        singleGetCalls = 0;
        const rareHits = await store.hybridSearch('TARGET_CLUSTER', {
          scope: 'project',
          scopeId: 'proj-rare',
          mode: 'semantic',
          limit: 3,
        });
        expect(rareHits.map((h) => h.record.id)).toEqual([rareTarget.id]);
        expect(singleGetCalls).toBe(0);
      }

      // Restore get and verify setEmbeddingProvider toggles semanticRetrievalAvailable back to false with HASHED_EMBEDDING_PROVIDER
      store.get = origGet;
      store.setEmbeddingProvider(HASHED_EMBEDDING_PROVIDER);
      expect(store.vectorStats().semanticRetrievalAvailable).toBe(false);
    } finally {
      vecDb.close();
    }

    // 4. BM25 score magnitude preservation (vs discarding scores into fixed 1/(1+idx))
    const bm25Db = new Database(':memory:');
    try {
      const store = new MemoryStore(bm25Db);
      const sameTs = 1_700_000_000_000;
      const strong = store.save({
        scope: 'global',
        title: 'kestrel kestrel kestrel',
        content: 'kestrel kestrel kestrel kestrel',
        confidence: 80,
      });
      const nearStrong = store.save({
        scope: 'global',
        title: 'kestrel kestrel kestrel',
        content: 'kestrel kestrel kestrel extra',
        confidence: 80,
      });
      const weak = store.save({
        scope: 'global',
        title: 'unrelated architecture overview',
        content: `${'filler '.repeat(60)} kestrel`,
        confidence: 80,
      });
      // Add background docs so IDF is well-defined
      for (let i = 0; i < 15; i += 1) {
        store.save({ scope: 'global', title: `Background ${i}`, content: `General notes document number ${i}` });
      }
      bm25Db.query('UPDATE mod_memories SET updated_at = ?').run(sameTs);

      const lexHits = await store.hybridSearch('kestrel', { mode: 'lexical', limit: 5, now: sameTs });
      expect(lexHits.length).toBeGreaterThanOrEqual(3);
      const sStrong = lexHits.find((h) => h.record.id === strong.id)!.score;
      const sNear = lexHits.find((h) => h.record.id === nearStrong.id)!.score;
      const sWeak = lexHits.find((h) => h.record.id === weak.id)!.score;
      expect(sStrong).toBeGreaterThanOrEqual(sNear);
      expect(sNear).toBeGreaterThan(sWeak);
      // With fixed 1/(1+idx), sNear/sStrong would be ~0.58; with normalized BM25 magnitudes, nearStrong stays close to strong (> 0.85)
      expect(sNear / sStrong).toBeGreaterThan(0.85);
    } finally {
      bm25Db.close();
    }
  });
});
