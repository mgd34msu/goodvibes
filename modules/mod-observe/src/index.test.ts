import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import {
  defineCounter,
  type AnsweredEntry,
  type DecisionId,
  type IsoTime,
  type JsonValue,
  type JudgmentPort,
} from '@goodvibes/judgment';
import { runSchemaMigrations } from '@goodvibes/kernel';
import { UsageLedger } from '@goodvibes/usage-history/ledger';
import {
  buildOtlpDeltaMetricsPayload,
  computeJudgmentAccuracy,
  extractLoggedReadings,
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

  test('redacts secrets and credentialed URLs from recordUsage fields before persistence and in summary()', () => {
    const db = new Database(':memory:');
    try {
      const secret = ['gv', 'usage', 'secret', '776655'].join('_');
      const syntheticPass = ['demo', 'pass', '9988'].join('_');
      const credModelUrl = ['https', '//alice', `${syntheticPass}@llm.local/v1/${secret}`].join(':');
      const svc = new ObserveService(db, () => [secret]);
      svc.recordUsage({
        sessionId: `sess-${secret}`,
        driverId: `driver-${secret}`,
        model: credModelUrl,
        inputTokens: 100,
        outputTokens: 50,
        costUsd: 0.01,
      });

      const stored = db.query<{ session_id: string; driver_id: string; model: string }, []>(
        'SELECT session_id, driver_id, model FROM usage_ledger',
      ).get();
      expect(stored).toBeDefined();
      expect(stored!.session_id).not.toContain(secret);
      expect(stored!.driver_id).not.toContain(secret);
      expect(stored!.model).not.toContain(secret);
      expect(stored!.model).not.toContain(syntheticPass);

      const sum = svc.summary(24);
      expect(sum.byModel).toHaveLength(1);
      expect(sum.byModel[0]?.model).not.toContain(secret);
      expect(sum.byModel[0]?.model).not.toContain(syntheticPass);
    } finally {
      db.close();
    }
  });

  test('extractLoggedReadings & computeJudgmentAccuracy include together-rerank batteries (memory-usage) and buildOtlpDeltaMetricsPayload emits goodvibes.cost.usd as monotonic DELTA sum', () => {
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
    const extracted = extractLoggedReadings([togetherEntry]);
    expect(extracted).toHaveLength(1);
    expect(extracted[0]!.battery).toBe('engine.state.memory-usage');
    expect(extracted[0]!.got).toBe('mem_0');
    expect(extracted[0]!.signal).toBeCloseTo(0.85, 5);

    const accuracy = computeJudgmentAccuracy([togetherEntry], new Map([['engine.state.memory-usage', 0.88]]));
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

  test('extractLoggedReadings decodes live defineCounter logs ({ count, uncertain: number[] }) and all canonical structured pattern schemas', async () => {
    // 1. Live defineCounter invocation recording `{ count: 1, uncertain: [1] }`
    const recordedEntries: AnsweredEntry[] = [];
    const counter = defineCounter({
      name: 'fruit-counter',
      version: 1,
      description: 'Counts fruit items in a list',
      accuracyFloor: 0.8,
      condition: 'Is `item` a fruit?',
      band: { yes: { actAt: 0.75, confirmAt: 0.6 }, no: { actAt: 0.75, confirmAt: 0.6 } },
      fixtures: [{ name: 'one', items: ['apple'], expect: 1 }],
    });
    const fakePort: JudgmentPort = {
      model: 'flash-v1',
      ask: (async (req) => {
        const decisionId = 'dec_counter_live_1' as DecisionId;
        const entry: AnsweredEntry = {
          id: decisionId,
          status: 'answered',
          at: '2026-07-02T00:00:00.000Z' as IsoTime,
          requestedModel: 'flash',
          model: 'flash-v1',
          latencyMs: 5,
          usage: { inputTokens: 10, outputTokens: 5 },
          requestId: 'req_counter_1',
          context: req.context ?? { battery: 'fruit-counter', site: 'test' },
          questions: {},
          answers: {},
          notes: [],
        };
        recordedEntries.push(entry);
        return {
          decisionId,
          requestId: 'req_counter_1',
          requestedModel: 'flash',
          model: 'flash-v1',
          latencyMs: 5,
          usage: { inputTokens: 10, outputTokens: 5 },
          answers: {
            item_0: { type: 'noul', noul: 0.95 }, // yes -> counted
            item_1: { type: 'noul', noul: 0.5 },  // uncertain -> index 1
            item_2: { type: 'noul', noul: 0.05 }, // no
          },
        };
      }) as JudgmentPort['ask'],
      recorder: {
        recordReadings: (decisionId, readings: JsonValue) => {
          const target = recordedEntries.find((e) => e.id === decisionId);
          if (target) {
            (target.notes as Array<{ kind: 'readings'; readings: JsonValue }>).push({ kind: 'readings', readings });
          }
        },
        recordAction: () => {},
      },
    };

    const countResult = await counter.count(fakePort, ['apple', 'tomato', 'rock'], { site: 'unit-test' });
    expect(countResult.count).toBe(1);
    expect(countResult.uncertain).toEqual([1]);

    const liveExtracted = extractLoggedReadings(recordedEntries);
    expect(liveExtracted).toHaveLength(1);
    expect(liveExtracted[0]!.battery).toBe('fruit-counter');
    expect(liveExtracted[0]!.outcome).toBe('escalate');
    expect(liveExtracted[0]!.got).toBe('1');
    expect(liveExtracted[0]!.signal).toBeCloseTo(0.5, 5);

    // 2. All canonical structured pattern schemas logged by packages/judgment/src/patterns/*.ts & compounds/*.ts
    const makeEntry = (id: string, battery: string, readings: JsonValue): AnsweredEntry => ({
      id: id as DecisionId,
      status: 'answered',
      at: '2026-07-02T00:01:00.000Z' as IsoTime,
      requestedModel: 'flash',
      model: 'flash-v1',
      latencyMs: 4,
      usage: { inputTokens: 5, outputTokens: 2 },
      requestId: `req_${id}`,
      context: { battery, site: 'pattern-audit' },
      questions: {},
      answers: {},
      notes: [{ kind: 'readings', readings }],
    });

    const structuredEntries: AnsweredEntry[] = [
      makeEntry('e_count_settled', 'counter-settled', { count: 2, uncertain: [] }),
      makeEntry('e_count_legacy', 'counter-legacy', { count: 2, uncertain: 1 }),
      makeEntry('e_ladder_num', 'ladder-num', { route: 'fast_path', rung: 0, probabilities: { trivial: 0.92, risky: 0.1 } }),
      makeEntry('e_ladder_null', 'ladder-null', { route: 'fallback_path', rung: null, probabilities: { trivial: 0.2 } }),
      makeEntry('e_struct_stitch', 'structure-stitch', { joins: { '0': 0.9, '1': 0.1 } }),
      makeEntry('e_extraction', 'extraction-verify', {
        escalate: true,
        fired: [{ field: 'amount', metric: 'contradicted', p: 0.88 }],
        checks: [{ field: 'amount', metric: 'contradicted', p: 0.88 }],
      }),
      makeEntry('e_fn_call', 'fn-caller', {
        fn: 'search_docs',
        args: { query: 'auth' },
        omitted: ['limit'],
        confidence: 0.91,
        weakest: 'function',
        outcome: 'act',
      }),
      makeEntry('e_date_parts', 'date-reader', {
        date: '2026-07-04',
        confidence: 0.84,
        outcome: 'confirm',
        note: '',
        today: '2026-07-01',
        parts: { mode: { choice: 'absolute', confidence: 0.9 } },
      }),
      makeEntry('e_policy', 'policy-check', {
        action: 'review',
        policy: 'strict',
        hazards: { pii: 0.77, abuse: 0.12 },
        severity: { score: 2, confidence: 0.8 },
        severityNormalized: 0.5,
      }),
      makeEntry('e_rank_wide', 'rank-recheck-wide', {
        gate: 0.82,
        shortlist: [{ id: 'opt_a', p: 0.82 }],
      }),
    ];

    const decoded = extractLoggedReadings(structuredEntries);
    expect(decoded.map((r) => r.id)).toEqual(structuredEntries.map((e) => e.id));

    const byId = new Map(decoded.map((r) => [r.id, r]));
    expect(byId.get('e_count_settled')).toMatchObject({ outcome: 'act', got: '2', signal: 1 });
    expect(byId.get('e_count_legacy')).toMatchObject({ outcome: 'escalate', got: '2' });
    expect(byId.get('e_ladder_num')).toMatchObject({ outcome: 'act', got: 'fast_path', signal: 0.92 });
    expect(byId.get('e_ladder_null')).toMatchObject({ outcome: 'act', got: 'fallback_path', signal: 0.2 });
    expect(byId.get('e_struct_stitch')?.signal).toBeCloseTo(0.9, 5);
    expect(byId.get('e_struct_stitch')?.got).toBe('joins');
    expect(byId.get('e_extraction')).toMatchObject({ outcome: 'escalate', got: 'true', signal: 0.88 });
    expect(byId.get('e_fn_call')).toMatchObject({ outcome: 'act', got: 'search_docs', signal: 0.91 });
    expect(byId.get('e_date_parts')).toMatchObject({ outcome: 'confirm', got: '2026-07-04', signal: 0.84 });
    expect(byId.get('e_policy')).toMatchObject({ outcome: 'escalate', got: 'review', signal: 0.77 });
    expect(byId.get('e_rank_wide')).toMatchObject({ outcome: 'act', got: 'opt_a', signal: 0.82 });
  });
});
