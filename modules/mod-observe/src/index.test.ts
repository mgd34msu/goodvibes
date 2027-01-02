import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import type { AnsweredEntry, DecisionId, IsoTime } from '@goodvibes/judgment';
import { runSchemaMigrations } from '@goodvibes/kernel';
import { UsageLedger } from '@goodvibes/usage-history/ledger';
import {
  buildOtlpDeltaMetricsPayload,
  computeJudgmentAccuracy,
  LoggedDecisions,
  loggedReading,
  ObserveService,
} from './index.ts';
import { MOD_OBSERVE_MIGRATIONS } from './migrations.ts';

describe('mod-observe', () => {
  test('the ledger of 4.3.0 is carried forward: a cost no program named is unknown, and a running total becomes the cost of each reply', () => {
    const db = new Database(':memory:');
    try {
      runSchemaMigrations(db, 'mod-observe', MOD_OBSERVE_MIGRATIONS.filter(({ version }) => version === 1));
      const add = db.query('INSERT INTO mod_usage_ledger VALUES (?, ?, ?, ?, 100, 20, 40, ?, ?)');
      const now = Date.now();
      add.run('b', 's1', 'codex', 'gpt-6', 0, now - 4);
      add.run('a', 's1', 'native', 'openai/gpt-6', 0.25, now - 5);
      add.run('c', 's2', 'claude-code', 'opus', 0.5, now - 3);
      add.run('d', 's2', 'claude-code', 'opus', 0.75, now - 2);
      add.run('e', 's3', 'opencode', 'big-pickle', 0, now - 1);
      const { byModel, totalInputTokens } = new ObserveService(db).summary(24);
      expect(totalInputTokens).toBe(500);
      expect(new Map(byModel.map(({ model, costUsd }) => [model, costUsd]))).toEqual(
        new Map([['openai/gpt-6', 0.25], ['gpt-6', undefined], ['opus', 0.75], ['big-pickle', 0]]),
      );
      const rows = new UsageLedger(db).rowsAfter(0, ['native', 'codex', 'claude-code'], 10);
      expect(rows.map(({ place, id, costUsd }) => [place, id, costUsd])).toEqual([[1, 'a', 0.25], [2, 'b', null], [3, 'c', 0.5], [4, 'd', 0.25]]);
    } finally {
      db.close();
    }
  });

  test('aggregates token/cost usage and exports redacted diagnostic support bundles', () => {
    const db = new Database(':memory:');
    try {
      const secret = ['gv', 'support', 'secret', '999999'].join('_');
      const svc = new ObserveService(db, () => [secret]);
      svc.recordUsage({ sessionId: 's1', driverId: 'native', model: 'openai/gpt-5.4', inputTokens: 1000, outputTokens: 500, costUsd: 0.0075 });
      const sum = svc.summary(24);
      expect(sum.totalInputTokens).toBe(1000);
      expect(sum.totalOutputTokens).toBe(500);
      expect(sum.totalCostUsd).toBe(0.0075);

      const bundle = svc.exportSupportBundle(`Issue with key ${secret}`);
      expect(JSON.stringify(bundle)).not.toContain(secret);
    } finally {
      db.close();
    }
  });

  test('loggedReading & computeJudgmentAccuracy include together-rerank batteries (memory-usage) and buildOtlpDeltaMetricsPayload emits goodvibes.cost.usd as monotonic DELTA sum', () => {
    // M-13: together: true rerank entry (`{ none, top: [{ id, share, verdict }] }`)
    const togetherEntry: AnsweredEntry = {
      id: 'dec_mem_usage_1' as DecisionId,
      status: 'answered',
      at: '2026-07-01T00:00:00.000Z' as IsoTime,
      requestedModel: 'flash',
      model: 'flash-v1',
      latencyMs: 12,
      usage: { inputTokens: 10, outputTokens: 5 },
      requestId: 'req_mem_1',
      context: { battery: 'engine.state.memory-usage', site: 'mod-memory.usage-tracker' },
      questions: {},
      answers: {},
      notes: [
        {
          kind: 'readings',
          readings: {
            none: 0.15,
            top: [{ id: 'mem_0', share: 0.85, verdict: 'yes' }],
          },
        },
        {
          kind: 'truth',
          truth: {
            source: 'fixture',
            checks: [{ fixture: 'used-memory', aspect: 'top', outcome: 'act', expected: 'mem_0', got: 'none', correct: false, signal: 0.15 }],
          },
        },
      ],
    };
    const extracted = loggedReading(togetherEntry);
    expect(extracted?.battery).toBe('engine.state.memory-usage');
    expect(extracted?.got).toBe('mem_0');
    expect(extracted?.signal).toBeCloseTo(0.85, 5);

    const accuracy = computeJudgmentAccuracy(new LoggedDecisions([togetherEntry]), new Map([['engine.state.memory-usage', 0.88]]));
    expect(accuracy.batteries).toHaveLength(1);
    expect(accuracy.batteries[0]!.battery).toBe('engine.state.memory-usage');
    expect(accuracy.batteries[0]!.accuracy).toBe(0);
    expect(accuracy.batteries[0]!.belowFloor).toBe(true);

    // L-16: goodvibes.cost.usd is encoded as monotonic DELTA sum (not gauge)
    const payload = buildOtlpDeltaMetricsPayload({
      startMs: 1_700_000_000_000,
      endMs: 1_700_000_060_000,
      inputTokens: 100,
      outputTokens: 50,
      costUsd: 0.042,
    }) as {
      resourceMetrics: Array<{
        scopeMetrics: Array<{
          metrics: Array<{ name: string; gauge?: unknown; sum?: { aggregationTemporality: number; isMonotonic: boolean; dataPoints: Array<{ asDouble?: number }> } }>;
        }>;
      }>;
    };
    const metrics = payload.resourceMetrics[0]!.scopeMetrics[0]!.metrics;
    const costMetric = metrics.find((m) => m.name === 'goodvibes.cost.usd')!;
    expect(costMetric.gauge).toBeUndefined();
    expect(costMetric.sum?.aggregationTemporality).toBe(1);
    expect(costMetric.sum?.isMonotonic).toBe(true);
    expect(costMetric.sum?.dataPoints[0]?.asDouble).toBe(0.042);
  });
});
