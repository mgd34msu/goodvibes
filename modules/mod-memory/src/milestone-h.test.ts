import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import {
  formatConsolidationReceipt,
  MemoryConsolidationScheduler,
  MemoryStore,
  MemoryUsageTracker,
} from './index.ts';

describe('Milestone H: mod-memory deep vectors, usage tracking, and scheduled consolidation', () => {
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
});
