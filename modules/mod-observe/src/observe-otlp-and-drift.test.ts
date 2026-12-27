import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { homedir, userInfo } from 'node:os';
import { isoTime, SqliteDecisionLog, type AnsweredEntry, type DecisionEntry, type DecisionId, type DecisionLog, type DecisionVolumeEntry } from '@goodvibes/judgment';
import {
  buildOtlpDeltaMetricsPayload,
  buildOtlpTracesPayload,
  computeJudgmentAccuracy,
  computeJudgmentDrift,
  createObserveModule,
  evaluateVolumeBreaches,
  JudgmentVolumeMonitor,
  LoggedDecisions,
  loggedReading,
  ObserveService,
  OTLP_HEADER_KEY,
  OtlpExporter,
  sanitizeTelemetryAttributes,
  type JudgmentVolumeAlert,
} from './index.ts';

const ASKED_AT = Date.parse('2026-12-01T12:20:00.000Z');

/** A record of so many decisions, all of them at that time, and each of them sent twice. */
function volumeLog(count: () => number): Pick<DecisionLog, 'query' | 'queryVolume'> {
  const at = isoTime(new Date(ASKED_AT));
  return {
    query: () => [],
    queryVolume: ({ since = '', until = '' } = {}) => Array.from({ length: at >= since && at < until ? count() : 0 }, (_, i) => ({
      id: `v_${i}` as DecisionId,
      at,
      context: { battery: 'policy.gate', site: 'daemon' },
      volume: { targetAttempts: 1, wireAttempts: 2, unknownDispatchAttempts: 0, callsWithoutAttemptEvidence: 0 },
    })),
  };
}

function makeAnsweredEntry(params: {
  readonly id: string;
  readonly battery: string;
  readonly model: string;
  readonly at: string;
  readonly outcome: 'act' | 'confirm' | 'escalate';
  readonly probability: number;
  readonly action: string;
  readonly expected?: string;
}): AnsweredEntry {
  const verdict: 'yes' | 'no' = params.probability >= 0.5 ? 'yes' : 'no';
  const winningSignal = Math.max(params.probability, 1 - params.probability);
  const notes: AnsweredEntry['notes'][number][] = [
    {
      kind: 'readings',
      readings: {
        decision: {
          kind: 'yes-no',
          probability: params.probability,
          verdict,
          outcome: params.outcome,
        },
      },
    },
    { kind: 'action', action: params.action },
  ];
  if (params.expected !== undefined) {
    notes.push({
      kind: 'truth',
      truth: {
        source: 'owner',
        checks: [{
          fixture: params.id,
          aspect: 'action',
          expected: params.expected,
          got: params.action,
          correct: params.expected === params.action,
          signal: winningSignal,
          outcome: params.outcome,
        }],
      },
    });
  }
  return {
    id: params.id as AnsweredEntry['id'],
    at: params.at as AnsweredEntry['at'],
    status: 'answered',
    requestedModel: params.model,
    model: params.model,
    usage: { inputTokens: 20, outputTokens: 2 },
    latencyMs: 40,
    requestId: `req_${params.id}`,
    context: { battery: params.battery, site: 'daemon:test' },
    questions: [],
    answers: [],
    notes,
  };
}

describe('mod-observe live OTLP exporter, spans, and judgment accuracy/drift/volume monitors', () => {
  test('OtlpExporter sanitizes telemetry attributes, retries transient 503, enforces SSRF, and tracks drops', async () => {
    const sanitized = sanitizeTelemetryAttributes({
      'session.id': 'sess_1',
      'input.tokens': 120,
      'prompt.raw': 'NEVER_EXPORT_PROMPT_TEXT',
      'file.contents': 'secret source code',
    });
    expect(sanitized['session.id']).toBe('sess_1');
    expect(sanitized['input.tokens']).toBe(120);
    expect(sanitized['prompt.raw']).toBeUndefined();
    expect(sanitized['file.contents']).toBeUndefined();

    const received: Array<{ url: string; auth: string | null }> = [];
    let calls = 0;
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      calls += 1;
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      received.push({ url, auth: headers.get('Authorization') });
      if (calls === 1) return new Response('busy', { status: 503 });
      return new Response('{}', { status: 200 });
    }) as unknown as typeof fetch;

    const exporter = new OtlpExporter({
      config: {
        enabled: true,
        endpoint: 'http://127.0.0.1:4318',
        serviceName: 'gv-test',
        maxQueueSize: 10,
        maxRetries: 2,
      },
      fetchImpl: fakeFetch,
      getAuthHeader: () => 'Bearer test-otlp-token',
      sleepImpl: async () => {},
    });

    expect(exporter.enqueue('metrics', { resourceMetrics: [] })).toBe(true);
    const flushed = await exporter.flush();
    expect(flushed.exported).toBe(1);
    expect(flushed.failed).toBe(0);
    expect(calls).toBe(2);
    expect(received[0]!.url).toBe('http://127.0.0.1:4318/v1/metrics');
    expect(received[0]!.auth).toBe('Bearer test-otlp-token');

    // SSRF guard blocks cloud metadata endpoint, embedded credentials, and query/fragments fail-closed at configure() time
    expect(() => exporter.configure({ endpoint: 'http://169.254.169.254' })).toThrow();
    expect(() => exporter.configure({ endpoint: 'http://user:secret@127.0.0.1:4318/v1/metrics' })).toThrow(/user name or password/);
    expect(() => exporter.configure({ endpoint: 'http://127.0.0.1:4318/v1/metrics?token=xyz#frag' })).toThrow(/has a \? or #/);

    // Explicit /v1/metrics base does not double-append /v1/metrics on export
    const sanitizedCfg = exporter.configure({ endpoint: 'http://127.0.0.1:4318/v1/metrics/' });
    expect(sanitizedCfg.endpoint).toBe('http://127.0.0.1:4318/v1/metrics');
    exporter.enqueue('metrics', { resourceMetrics: [] });
    await exporter.flush();
    expect(received[received.length - 1]!.url).toBe('http://127.0.0.1:4318/v1/metrics');
  });

  test('computes judgment accuracy, ECE/Brier, sweeps, and time-windowed drift using real AnyReading shapes', () => {
    const baseMs = Date.parse('2026-12-01T00:00:00.000Z');
    const entries: DecisionEntry[] = [];
    // Window 1 (day 1): 6 confident 'no' readings (probability: 0.02 -> signal MUST be 0.98, NOT 0.02!) with outcome 'act'
    for (let i = 0; i < 6; i++) {
      entries.push(makeAnsweredEntry({
        id: `d_w1_${i}`,
        battery: 'policy.gate',
        model: 'model-a',
        at: new Date(baseMs + i * 60_000).toISOString(),
        outcome: 'act',
        probability: 0.02,
        action: 'memory:drop',
        expected: 'memory:drop',
      }));
    }
    // Window 2 (day 2): 6 uncertain readings (probability: 0.55 -> signal 0.55) with outcome 'escalate' on model-b (half wrong)
    for (let i = 0; i < 6; i++) {
      entries.push(makeAnsweredEntry({
        id: `d_w2_${i}`,
        battery: 'policy.gate',
        model: 'model-b',
        at: new Date(baseMs + 86_400_000 + i * 60_000).toISOString(),
        outcome: 'escalate',
        probability: 0.55,
        action: 'best-of-n:undecided',
        expected: i < 3 ? 'best-of-n:undecided' : 'best-of-n:pick',
      }));
    }

    const floors = new Map<string, number>([['policy.gate', 0.85]]);
    const decisions = new LoggedDecisions(entries);
    const acc = computeJudgmentAccuracy(decisions, floors);
    expect(acc.truthCheckedEntries).toBe(12);
    expect(acc.batteries).toHaveLength(1);
    const gate = acc.batteries[0]!;
    expect(gate.accuracy).toBe(0.75);
    expect(gate.belowFloor).toBe(true);
    expect(gate.ece).not.toBeNull();
    expect(gate.brier).not.toBeNull();
    expect(gate.sweep.length).toBeGreaterThan(0);

    const drift = computeJudgmentDrift(decisions, { windowMs: 86_400_000, minReadings: 5 });
    expect(drift.anyDrift).toBe(true);
    const gateDrift = drift.batteries[0]!;
    expect(gateDrift.changed).toBe(true);
    // Window 1 meanSignal MUST be ~0.98 (verifying 'no' probability 0.02 is NOT inverted!)
    expect(gateDrift.windows[0]!.meanSignal).toBeCloseTo(0.98, 2);
    expect(gateDrift.windows[0]!.outcomeMix.act).toBe(1);
    const w2 = gateDrift.windows[1]!;
    expect(w2.outcomeMix.escalate).toBe(1);
    expect(w2.reasons.some((r) => r.includes('outcome mix'))).toBe(true);
    expect(w2.reasons.some((r) => r.includes('mean signal'))).toBe(true);
    expect(w2.reasons.some((r) => r.includes('model-b'))).toBe(true);
  });

  test('JudgmentVolumeMonitor detects breaches, deduplicates alerts, and emits recovery', async () => {
    let entriesCount = 0;
    const alerts: JudgmentVolumeAlert[] = [];
    const monitor = new JudgmentVolumeMonitor({
      log: volumeLog(() => entriesCount),
      settings: {
        enabled: true,
        budgets: [{ name: 'gate-hourly', scope: 'battery', match: 'policy.gate', kind: 'wireAttempts', maximum: 10 }],
      },
      notify: (a) => alerts.push(a),
      now: () => ASKED_AT + 1_000,
    });

    // Healthy start -> no spurious recovered alert emitted
    entriesCount = 2; // 4 wireAttempts <= 10
    expect((await monitor.check()).kind).toBe('recovered');
    expect(alerts).toHaveLength(0);

    // Breach! (7 * 2 = 14 > 10)
    entriesCount = 7;
    const b1 = await monitor.check();
    expect(b1.kind).toBe('budget-exceeded');
    expect(alerts).toHaveLength(1);

    // Same breach again -> deduplicated!
    await monitor.check();
    expect(alerts).toHaveLength(1);

    // Recovery -> emits 'recovered'
    entriesCount = 1;
    expect((await monitor.check()).kind).toBe('recovered');
    expect(alerts).toHaveLength(2);
    expect(alerts[1]!.kind).toBe('recovered');
    monitor.dispose();
  });

  test('counts every decision of a long time once: read in parts, asked again, and with one more by then', async () => {
    const log = new SqliteDecisionLog(':memory:');
    let now = Date.parse('2026-12-01T12:20:00.000Z');
    const decide = (at: number, battery: string): void => {
      log.record({
        at: isoTime(new Date(at)), status: 'failed', requestedModel: 'm', questions: [], latencyMs: 1, requestId: undefined, context: { battery },
        error: { kind: 'unavailable', message: 'gone' }, lineage: { logicalRequestId: crypto.randomUUID(), attempts: [] },
      });
    };
    try {
      // 1,200 in four and a half hours, many of them in the same moment, and one before that time.
      for (let i = 0; i < 1_200; i++) decide(now - 1 - Math.floor(i / 7) * 94_000, i % 3 === 0 ? 'policy.gate' : 'policy.taint');
      const windowMs = Math.floor(1_199 / 7) * 94_000 + 1;
      decide(now - windowMs - 1, 'policy.gate');
      const monitor = new JudgmentVolumeMonitor({
        log,
        settings: {
          windowMs,
          budgets: [
            { name: 'all', scope: 'total', kind: 'decisions', maximum: 0 },
            { name: 'gate', scope: 'battery', match: 'policy.gate', kind: 'decisions', maximum: 0 },
          ],
        },
        now: () => now,
      });
      const counted = async (): Promise<unknown> => {
        const alert = await monitor.check();
        return alert.kind === 'budget-exceeded' ? alert.breaches.map(({ actual }) => actual) : alert;
      };
      expect(await counted()).toEqual([1_200, 400]);
      expect(await counted()).toEqual([1_200, 400]);
      decide(now, 'policy.gate');
      now += 1;
      // The three oldest are out of the time now.
      expect(await counted()).toEqual([1_200 - 3 + 1, 400 - 1 + 1]);
      monitor.dispose();
    } finally {
      log.close();
    }
  });

  test('ObserveService persists spans, OTLP config, and volume monitor settings across instances', async () => {
    const db = new Database(':memory:');
    const svc1 = new ObserveService(db);
    const sp = svc1.recordSpan({
      name: 'tool.read',
      kind: 'tool',
      startTimeMs: 1000,
      endTimeMs: 1050,
      attributes: { 'tool.name': 'read', 'secret.raw': 'strip-me' },
    });
    expect(sp.attributes['tool.name']).toBe('read');
    expect(sp.attributes['secret.raw']).toBeUndefined();

    svc1.configureOtlp({ enabled: false, endpoint: 'http://127.0.0.1:4318', serviceName: 'gv-persisted' });
    svc1.configureVolumeMonitor({
      enabled: false,
      budgets: [{ name: 'all', scope: 'total', kind: 'decisions', maximum: 500 }],
    });
    svc1.dispose();

    const svc2 = new ObserveService(db);
    expect(svc2.listSpans(10)).toHaveLength(1);
    expect(svc2.getOtlpStatus().serviceName).toBe('gv-persisted');
    expect((await svc2.checkJudgmentVolume()).settings.budgets).toHaveLength(1);
    svc2.dispose();
    db.close();
  });

  test('enforces DELTA OTLP temporality, cancels response bodies without buffering, rejects missing budget match, survives bad persisted OTLP URL, and guards malformed span JSON', async () => {
    const db = new Database(':memory:');
    try {
      // 1. OTLP exporter cancels response body instead of buffering via arrayBuffer()
      let cancelCalled = false;
      let arrayBufferCalled = false;
      const sentBodies: unknown[] = [];
      const fakeFetch = (async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        if (typeof init?.body === 'string') {
          sentBodies.push(JSON.parse(init.body));
        }
        return {
          ok: true,
          status: 200,
          body: {
            cancel: async () => { cancelCalled = true; },
          },
          arrayBuffer: async () => {
            arrayBufferCalled = true;
            return new ArrayBuffer(0);
          },
        } as unknown as Response;
      }) as unknown as typeof fetch;

      const svc = new ObserveService(db, { fetchImpl: fakeFetch });
      svc.configureOtlp({ enabled: true, endpoint: 'http://127.0.0.1:4318', serviceName: 'gv-delta' });
      svc.recordUsage({ sessionId: 's1', driverId: 'native', model: 'm1', inputTokens: 120, outputTokens: 45, costUsd: 0.02 });
      const flushRes = await svc.flushOtlp();
      expect(flushRes.exported).toBe(1);
      expect(cancelCalled).toBe(true);
      expect(arrayBufferCalled).toBe(false);

      // 2. Enqueued OTLP sum metrics use AGGREGATION_TEMPORALITY_DELTA (1) with startTimeUnixNano + timeUnixNano
      const payload = sentBodies[0] as {
        resourceMetrics: Array<{
          scopeMetrics: Array<{
            metrics: Array<{
              name: string;
              sum?: { aggregationTemporality: number; isMonotonic: boolean; dataPoints: Array<{ startTimeUnixNano?: string; timeUnixNano: string; asInt: string }> };
            }>;
          }>;
        }>;
      };
      const metrics = payload.resourceMetrics[0]!.scopeMetrics[0]!.metrics;
      const inMetric = metrics.find((m) => m.name === 'goodvibes.tokens.input')!;
      const outMetric = metrics.find((m) => m.name === 'goodvibes.tokens.output')!;
      expect(inMetric.sum?.aggregationTemporality).toBe(1);
      expect(inMetric.sum?.isMonotonic).toBe(true);
      expect(inMetric.sum?.dataPoints[0]?.asInt).toBe('120');
      expect(inMetric.sum?.dataPoints[0]?.startTimeUnixNano).toBeDefined();
      expect(outMetric.sum?.aggregationTemporality).toBe(1);
      expect(outMetric.sum?.dataPoints[0]?.asInt).toBe('45');

      const snapshot = svc.exportOtlpPayload(1) as typeof payload;
      const snapIn = snapshot.resourceMetrics[0]!.scopeMetrics[0]!.metrics.find((m) => m.name === 'goodvibes.tokens.input')!;
      expect(snapIn.sum?.aggregationTemporality).toBe(1);

      // 3. Volume budget validation requires non-empty `match` for scope: 'battery' | 'site' (service + RPC schema)
      expect(() =>
        svc.configureVolumeMonitor({
          enabled: true,
          budgets: [{ name: 'missing-match', scope: 'battery', kind: 'decisions', maximum: 10 }],
        }),
      ).toThrow(/match/i);
      expect(() =>
        svc.configureVolumeMonitor({
          enabled: true,
          budgets: [{ name: 'blank-site', scope: 'site', match: '   ', kind: 'decisions', maximum: 10 }],
        }),
      ).toThrow(/match/i);

      const schemas = new Map<string, { parse: (v: unknown) => unknown }>();
      const mod = createObserveModule(db);
      mod.setup({
        registerRpc: (def) => {
          if (def.inputSchema) schemas.set(def.method, def.inputSchema);
        },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });
      expect(() =>
        schemas.get('observe.judgment.volume.configure')!.parse({
          budgets: [{ name: 'bad-rpc', scope: 'site', kind: 'decisions', maximum: 5 }],
        }),
      ).toThrow();
      mod.dispose?.();

      // 4. Malformed attributes_json in mod_observe_spans does not crash listSpans
      svc.recordSpan({ name: 'ok.span', kind: 'turn', startTimeMs: 100, endTimeMs: 200 });
      db.query('UPDATE mod_observe_spans SET attributes_json = ?').run('{broken-json');
      const spans = svc.listSpans(10);
      expect(spans).toHaveLength(1);
      expect(spans[0]!.attributes).toEqual({});
      svc.dispose();

      // 5. Corrupted / disallowed persisted OTLP URL does not crash ObserveService startup
      db.query('INSERT OR REPLACE INTO mod_observe_otlp_config (id, enabled, endpoint, service_name) VALUES (1, 1, ?, ?)').run(
        'http://169.254.169.254/latest/meta-data',
        'bad',
      );
      const recovered = new ObserveService(db);
      expect(recovered.getOtlpStatus().enabled).toBe(false);
      expect(recovered.getOtlpStatus().endpoint).toBe('');
      recovered.dispose();

      // 6. Corrupted persisted mod_observe_volume_budgets rows never crash ObserveService startup
      const emptyLog: DecisionLog = {
        append: () => {},
        query: () => [],
        queryVolume: () => [],
      } as unknown as DecisionLog;

      // a) Non-array JSON object in budgets_json
      db.query(`
        INSERT OR REPLACE INTO mod_observe_volume_budgets
        (id, enabled, budgets_json, interval_ms, window_ms, row_limit)
        VALUES (1, 1, '{"bad":true}', 60000, 3600000, 10000)
      `).run();
      const nonArrSvc = new ObserveService(db, { decisionLog: () => emptyLog });
      const nonArrStatus = await nonArrSvc.checkJudgmentVolume();
      expect(nonArrStatus.settings.enabled).toBe(false);
      expect(nonArrStatus.settings.budgets).toEqual([]);
      nonArrSvc.dispose();

      // b) Invalid budget entry (battery scope missing required match) fails safe instead of crashing constructor
      db.query(`
        INSERT OR REPLACE INTO mod_observe_volume_budgets
        (id, enabled, budgets_json, interval_ms, window_ms, row_limit)
        VALUES (1, 1, '[{"name":"broken","scope":"battery","kind":"decisions","maximum":5}]', 60000, 3600000, 10000)
      `).run();
      const invalidBudgetSvc = new ObserveService(db, { decisionLog: () => emptyLog });
      const invalidStatus = await invalidBudgetSvc.checkJudgmentVolume();
      expect(invalidStatus.settings.enabled).toBe(false);
      expect(invalidStatus.settings.budgets).toEqual([]);
      invalidBudgetSvc.dispose();

      // c) Malformed JSON in budgets_json fails safe cleanly
      db.query(`
        INSERT OR REPLACE INTO mod_observe_volume_budgets
        (id, enabled, budgets_json, interval_ms, window_ms, row_limit)
        VALUES (1, 1, '[{not-json', 60000, 3600000, 10000)
      `).run();
      const malformedSvc = new ObserveService(db, { decisionLog: () => emptyLog });
      expect((await malformedSvc.checkJudgmentVolume()).settings.enabled).toBe(false);
      malformedSvc.dispose();
    } finally {
      db.close();
    }
  });

  test('Round-3 audit regressions: recordSpan validates/normalizes W3C traceId, spanId, and parentSpanId', () => {
    const db = new Database(':memory:');
    try {
      const svc = new ObserveService(db);

      // Non-hex traceId (e.g., turn_abc) is replaced with a valid 32-hex lowercase non-zero OTLP traceId
      const nonHex = svc.recordSpan({
        name: 'turn.run',
        kind: 'turn',
        startTimeMs: 1000,
        endTimeMs: 1100,
        traceId: 'turn_abc',
        parentSpanId: 'not-a-span-id',
      });
      expect(nonHex.traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(nonHex.traceId).not.toBe('0'.repeat(32));
      expect(nonHex.spanId).toMatch(/^[0-9a-f]{16}$/);
      expect(nonHex.spanId).not.toBe('0'.repeat(16));
      expect(nonHex.parentSpanId).toBeUndefined();

      // All-zero W3C traceId / spanId / parentSpanId are rejected per W3C Trace Context spec
      const allZero = svc.recordSpan({
        name: 'turn.zero',
        kind: 'turn',
        startTimeMs: 2000,
        endTimeMs: 2100,
        traceId: '0'.repeat(32),
        spanId: '0'.repeat(16),
        parentSpanId: '0'.repeat(16),
      });
      expect(allZero.traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(allZero.traceId).not.toBe('0'.repeat(32));
      expect(allZero.spanId).toMatch(/^[0-9a-f]{16}$/);
      expect(allZero.spanId).not.toBe('0'.repeat(16));
      expect(allZero.parentSpanId).toBeUndefined();

      // Valid 32-hex traceId and 16-hex spanId/parentSpanId are preserved and normalized to lowercase
      const validTrace = '0123456789ABCDEF0123456789ABCDEF';
      const validSpan = 'FEDCBA9876543210';
      const validParent = '0011223344556677';
      const preserved = svc.recordSpan({
        name: 'tool.exec',
        kind: 'tool',
        startTimeMs: 3000,
        endTimeMs: 3050,
        traceId: validTrace,
        spanId: validSpan,
        parentSpanId: validParent,
      });
      expect(preserved.traceId).toBe(validTrace.toLowerCase());
      expect(preserved.spanId).toBe(validSpan.toLowerCase());
      expect(preserved.parentSpanId).toBe(validParent);

      svc.dispose();
    } finally {
      db.close();
    }
  });

  test('Round-6 audit regression: JudgmentVolumeMonitor.check retries alert notification after a transient notify throw', async () => {
    let entriesCount = 7;
    let throwNext = true;
    let notifyAttempts = 0;
    const delivered: JudgmentVolumeAlert[] = [];

    const monitor = new JudgmentVolumeMonitor({
      log: volumeLog(() => entriesCount),
      now: () => ASKED_AT + 1_000,
      settings: {
        enabled: true,
        budgets: [{ name: 'gate-hourly', scope: 'battery', match: 'policy.gate', kind: 'wireAttempts', maximum: 10 }],
      },
      notify: (alert) => {
        notifyAttempts += 1;
        if (throwNext) {
          throwNext = false;
          throw new Error('transient sink failure');
        }
        delivered.push(alert);
      },
    });

    // Check #1: breach detected, notify throws -> monitor survives without suppressing future retries
    expect((await monitor.check()).kind).toBe('budget-exceeded');
    expect(notifyAttempts).toBe(1);
    expect(delivered).toHaveLength(0);

    // Check #2: breach persists -> retried and delivered!
    expect((await monitor.check()).kind).toBe('budget-exceeded');
    expect(notifyAttempts).toBe(2);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.kind).toBe('budget-exceeded');

    // Check #3: same breach persists after successful delivery -> deduplicated
    expect((await monitor.check()).kind).toBe('budget-exceeded');
    expect(notifyAttempts).toBe(2);
    expect(delivered).toHaveLength(1);

    // Check #4 & #5: transient throw on recovery also retries cleanly
    entriesCount = 1;
    throwNext = true;
    expect((await monitor.check()).kind).toBe('recovered');
    expect(notifyAttempts).toBe(3);
    expect(delivered).toHaveLength(1);

    expect((await monitor.check()).kind).toBe('recovered');
    expect(notifyAttempts).toBe(4);
    expect(delivered).toHaveLength(2);
    expect(delivered[1]!.kind).toBe('recovered');

    monitor.dispose();
  });

  test('regressions: OtlpExporter pins validated IPs on default transport, refuses 3xx redirects, and blocks DNS rebinding to metadata IPs', async () => {
    const received: Array<{ path: string; host: string | null; auth: string | null }> = [];
    let redirectHits = 0;
    let rebindHits = 0;

    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req): Response {
        const url = new URL(req.url);
        received.push({
          path: url.pathname,
          host: req.headers.get('host'),
          auth: req.headers.get('authorization'),
        });
        if (url.pathname === '/redirect/v1/metrics') {
          redirectHits += 1;
          return new Response('', {
            status: 302,
            headers: { Location: `http://127.0.0.1:${url.port}/ok/v1/metrics` },
          });
        }
        if (url.pathname === '/rebind/v1/metrics') {
          rebindHits += 1;
          return new Response('temporary overload', { status: 503 });
        }
        return new Response('{}', { status: 200 });
      },
    });

    try {
      // 1. Default transport (fetchImpl omitted -> uses pinnedHttpRequestAnyAddress) delivers to pinned loopback
      //    while preserving the logical Host header and Authorization header
      const pinnedExporter = new OtlpExporter({
        config: {
          enabled: true,
          endpoint: `http://localhost:${server.port}/ok`,
          maxRetries: 0,
        },
        getAuthHeader: () => 'Bearer pinned-otlp-token',
      });
      expect(pinnedExporter.enqueue('metrics', { resourceMetrics: [] })).toBe(true);
      const okRes = await pinnedExporter.flush();
      expect(okRes).toEqual({ exported: 1, failed: 0 });
      expect(received).toHaveLength(1);
      expect(received[0]!.path).toBe('/ok/v1/metrics');
      expect(received[0]!.host).toBe(`localhost:${server.port}`);
      expect(received[0]!.auth).toBe('Bearer pinned-otlp-token');

      // 2. Explicit 3xx redirect refusal on real pinned transport (never follows redirect and does not retry;
      //    note global fetch with redirect:'error' throws TypeError instead of returning a 3xx status, so
      //    receiving the exact error string proves pinnedHttpRequestAnyAddress ran and explicitly refused 3xx)
      const redirectExporter = new OtlpExporter({
        config: {
          enabled: true,
          endpoint: `http://127.0.0.1:${server.port}/redirect`,
          maxRetries: 2,
        },
        sleepImpl: async () => {},
      });
      redirectExporter.enqueue('metrics', { resourceMetrics: [] });
      const redirRes = await redirectExporter.flush();
      expect(redirRes).toEqual({ exported: 0, failed: 0 });
      expect(redirectExporter.status().queuedItems).toBe(1);
      expect(redirectExporter.status().lastError).toBe(`127.0.0.1:${server.port} sends to another address (HTTP 302). Enter that one instead.`);
      expect(redirectHits).toBe(1);
      expect(received.filter((r) => r.path === '/ok/v1/metrics')).toHaveLength(1);

      // 3. DNS rebinding to cloud metadata IP on retry #2 is rejected fail-closed before any second request
      let lookupCount = 0;
      const rebindExporter = new OtlpExporter({
        config: {
          enabled: true,
          endpoint: `http://rebind.example.test:${server.port}/rebind`,
          maxRetries: 2,
        },
        fetchImpl: (async (): Promise<Response> => {
          rebindHits += 1;
          return new Response('temporary overload', { status: 503 });
        }) as unknown as typeof fetch,
        dnsLookupFn: async () => {
          lookupCount += 1;
          return lookupCount === 1
            ? [{ address: '127.0.0.1' }]
            : [{ address: '169.254.169.254' }];
        },
        sleepImpl: async () => {},
      });
      rebindExporter.enqueue('metrics', { resourceMetrics: [] });
      const rebindRes = await rebindExporter.flush();
      expect(rebindRes).toEqual({ exported: 0, failed: 0 });
      expect(lookupCount).toBe(2);
      expect(rebindHits).toBe(1);
      expect(rebindExporter.status().lastError).toMatch(/never connects/);
    } finally {
      server.stop(true);
    }
  });

  test('what a receiver missed while it was away reaches it later, also after a restart', async () => {
    const db = new Database(':memory:');
    let isThere = false;
    const arrived: string[] = [];
    const fetchImpl = Object.assign(async (_: string | URL | Request, init?: RequestInit) => {
      if (!isThere) throw new TypeError('fetch failed');
      arrived.push(String(init?.body));
      return new Response('{}');
    }, { preconnect: fetch.preconnect });
    try {
      const before = new ObserveService(db, { fetchImpl });
      before.configureOtlp({ enabled: true, endpoint: 'http://127.0.0.1:4318', maxRetries: 0 });
      before.recordUsage({ sessionId: 's', driverId: 'native', model: 'm', inputTokens: 41, outputTokens: 1 });
      before.recordSpan({ name: 'made-up-step', kind: 'tool', startTimeMs: 1, endTimeMs: 2 });
      expect(await before.flushOtlp()).toMatchObject({ exported: 0, failed: 0, status: { queuedItems: 2 } });
      before.dispose();

      isThere = true;
      const after = new ObserveService(db, { fetchImpl });
      expect(await after.flushOtlp()).toMatchObject({ exported: 2, failed: 0, status: { queuedItems: 0 } });
      after.dispose();
      expect(arrived.join()).toContain('"asInt":"41"');
      expect(arrived.join()).toContain('made-up-step');
    } finally {
      db.close();
    }
  });

  test('the key for the measurements goes only to the server it was entered for', async () => {
    const db = new Database(':memory:');
    const kept = new Map<string, { readonly value: string; readonly isFor?: string | undefined }>();
    const sent: Array<readonly [host: string, header: string | null]> = [];
    const fetchImpl = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
      sent.push([new URL(String(input)).host, new Headers(init?.headers).get('authorization')]);
      return new Response('{}');
    }, { preconnect: fetch.preconnect });
    const secretStore = {
      getAsync: async (key: string) => kept.get(key)?.value,
      set: (key: string, value: string, isFor?: string) => { kept.set(key, { value, isFor }); },
      delete: (key: string) => kept.delete(key),
      has: (key: string) => kept.has(key),
      savedFor: (key: string) => kept.get(key)?.isFor,
      noteFor: (places: Readonly<Record<string, string | undefined>>) => {
        for (const [key, isFor] of Object.entries(places)) {
          const entry = kept.get(key);
          if (entry && entry.isFor === undefined) kept.set(key, { ...entry, isFor });
        }
      },
    };
    const send = async (svc: ObserveService): Promise<void> => {
      svc.recordUsage({ sessionId: 's', driverId: 'native', model: 'm', inputTokens: 1, outputTokens: 1 });
      await svc.flushOtlp();
    };
    try {
      const first = new ObserveService(db, { fetchImpl });
      first.configureOtlp({ enabled: true, endpoint: 'http://127.0.0.1:4318' });
      first.dispose();
      // Saved without its address, as GoodVibes up to 4.4 did.
      kept.set(OTLP_HEADER_KEY, { value: 'made-up-one' });

      const svc = new ObserveService(db, { fetchImpl, secretStore });
      await send(svc);
      svc.configureOtlp({ endpoint: 'http://127.0.0.1:4319' });
      await send(svc);
      svc.configureOtlp({ authorization: 'made-up-two' });
      await send(svc);
      svc.configureOtlp({ endpoint: 'http://127.0.0.1:4318' });
      await send(svc);
      expect(sent).toEqual([
        ['127.0.0.1:4318', 'made-up-one'],
        ['127.0.0.1:4319', null],
        ['127.0.0.1:4319', 'made-up-two'],
        ['127.0.0.1:4318', null],
      ]);
      svc.dispose();
    } finally {
      db.close();
    }
  });

  test('regression: recordSpan export-redacts input.name (including getExtraSecrets) BEFORE 128-char slice and buildOtlpTracesPayload scrubs span/service strings', async () => {
    const db = new Database(':memory:');
    try {
      const syntheticPat = ['ghp', '_', 'M'.repeat(36)].join('');
      const patPrefix = syntheticPat.slice(0, 10);
      const extraSecret = ['gv', '_', 'extra', '_', '998877665544'].join('');
      const extraPrefix = extraSecret.slice(0, 9);

      const exportedBodies: string[] = [];
      const fakeFetch = (async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        if (typeof init?.body === 'string') exportedBodies.push(init.body);
        return new Response('{}', { status: 200 });
      }) as unknown as typeof fetch;

      const svc = new ObserveService(db, {
        getExtraSecrets: () => [extraSecret],
        fetchImpl: fakeFetch,
      });
      svc.configureOtlp({ enabled: true, endpoint: 'http://127.0.0.1:4318', serviceName: 'gv-r6-observe' });

      // 1. Issuer secret straddling offset 128 (starts at 101, spans 101..140; redacted token fits inside 128)
      const boundaryPatName = `span.${'a'.repeat(95)} ${syntheticPat} tail`;
      const sp1 = svc.recordSpan({
        name: boundaryPatName,
        kind: 'tool',
        startTimeMs: 1_000,
        endTimeMs: 1_050,
      });
      expect(sp1.name).toContain('[REDACTED_GITHUB_TOKEN]');
      expect(sp1.name).not.toContain(syntheticPat);
      expect(sp1.name).not.toContain(patPrefix);
      expect(sp1.name.length).toBeLessThanOrEqual(128);

      // 2. Extra secret from getExtraSecrets straddling offset 128 (starts at 115, spans 115..135)
      const boundaryExtraName = `span.${'b'.repeat(109)} ${extraSecret} tail`;
      const sp2 = svc.recordSpan({
        name: boundaryExtraName,
        kind: 'turn',
        startTimeMs: 2_000,
        endTimeMs: 2_050,
      });
      expect(sp2.name).toContain('[REDACTED]');
      expect(sp2.name).not.toContain(extraSecret);
      expect(sp2.name).not.toContain(extraPrefix);
      expect(sp2.name.length).toBeLessThanOrEqual(128);

      // Verify persisted SQLite spans and flushed OTLP payloads contain zero leaked secrets/prefixes
      const listed = svc.listSpans(10);
      expect(listed).toHaveLength(2);
      const serializedListed = JSON.stringify(listed);
      expect(serializedListed).not.toContain(syntheticPat);
      expect(serializedListed).not.toContain(patPrefix);
      expect(serializedListed).not.toContain(extraSecret);
      expect(serializedListed).not.toContain(extraPrefix);

      const flushRes = await svc.flushOtlp();
      expect(flushRes.exported).toBe(2);
      const serializedExported = exportedBodies.join('\n');
      expect(serializedExported).toContain('[REDACTED_GITHUB_TOKEN]');
      expect(serializedExported).toContain('[REDACTED]');
      expect(serializedExported).not.toContain(syntheticPat);
      expect(serializedExported).not.toContain(patPrefix);
      expect(serializedExported).not.toContain(extraSecret);
      expect(serializedExported).not.toContain(extraPrefix);

      // 3. Direct buildOtlpTracesPayload call also export-redacts span name & serviceName
      const directPayload = JSON.stringify(
        buildOtlpTracesPayload(
          [
            {
              id: 'spn_direct',
              traceId: '0123456789abcdef0123456789abcdef',
              spanId: '0123456789abcdef',
              name: `direct ${syntheticPat}`,
              kind: 'system',
              startTimeMs: 100,
              endTimeMs: 200,
              status: 'ok',
              attributes: { 'tool.name': `tool ${syntheticPat}` },
            },
          ],
          `svc-${syntheticPat}`,
        ),
      );
      expect(directPayload).toContain('[REDACTED_GITHUB_TOKEN]');
      expect(directPayload).not.toContain(syntheticPat);
      expect(directPayload).not.toContain(patPrefix);

      svc.dispose();
    } finally {
      db.close();
    }
  });

  test('regression: full ExportRedactionContext (homeDirectory, userName, secretValues) scrubs ALL OTLP trace, span, and metric paths', async () => {
    const db = new Database(':memory:');
    try {
      const home = homedir();
      let currentUser = '';
      try { currentUser = userInfo().username; } catch { /* ignore */ }
      const extraSecret = ['otlp', 'r7', 'secret', '445566'].join('_');

      const exportedBodies: string[] = [];
      const fakeFetch = (async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        if (typeof init?.body === 'string') exportedBodies.push(init.body);
        return new Response('{}', { status: 200 });
      }) as unknown as typeof fetch;

      const svc = new ObserveService(db, {
        getExtraSecrets: () => [extraSecret],
        fetchImpl: fakeFetch,
      });
      const sensitiveServiceName = `svc ${home}/proj ${currentUser} ${extraSecret}`;
      svc.configureOtlp({
        enabled: true,
        endpoint: 'http://127.0.0.1:4318',
        serviceName: sensitiveServiceName,
      });

      // 1. recordSpan scrubs homeDirectory, userName, and extraSecrets from span name, attributes, and enqueued OTLP trace payload
      const sp = svc.recordSpan({
        name: `read ${home}/notes by ${currentUser} ${extraSecret}`,
        kind: 'tool',
        startTimeMs: 1_000,
        endTimeMs: 1_020,
        attributes: {
          'tool.name': `tool ${home}/file ${currentUser} ${extraSecret}`,
        },
      });
      expect(sp.name).not.toContain(home);
      if (currentUser) expect(sp.name).not.toContain(currentUser);
      expect(sp.name).not.toContain(extraSecret);
      expect(String(sp.attributes['tool.name'])).not.toContain(home);
      if (currentUser) expect(String(sp.attributes['tool.name'])).not.toContain(currentUser);
      expect(String(sp.attributes['tool.name'])).not.toContain(extraSecret);

      // 2. recordUsage + exportOtlpPayload scrub homeDirectory, userName, and extraSecrets from metrics service.name
      svc.recordUsage({
        sessionId: 'sess_r7',
        driverId: 'native',
        model: 'm1',
        inputTokens: 10,
        outputTokens: 5,
        costUsd: 0.01,
      });
      const metricsSnapshot = JSON.stringify(svc.exportOtlpPayload(1));
      expect(metricsSnapshot).not.toContain(home);
      if (currentUser) expect(metricsSnapshot).not.toContain(currentUser);
      expect(metricsSnapshot).not.toContain(extraSecret);

      const flushed = await svc.flushOtlp();
      expect(flushed.exported).toBe(2); // 1 trace + 1 metric
      const flushedAll = exportedBodies.join('\n');
      expect(flushedAll).not.toContain(home);
      if (currentUser) expect(flushedAll).not.toContain(currentUser);
      expect(flushedAll).not.toContain(extraSecret);

      // 3. Direct otlp.ts helpers accept and apply ExportRedactionContext across serviceName, serviceVersion, span name, and attributes
      const ctx = {
        homeDirectory: '/home/owner_r7',
        userName: 'owner_r7',
        secretValues: [extraSecret],
      };
      const san = sanitizeTelemetryAttributes({
        'tool.name': `/home/owner_r7/repo owner_r7 ${extraSecret}`,
      }, ctx);
      expect(String(san['tool.name'])).not.toContain('/home/owner_r7');
      expect(String(san['tool.name'])).not.toContain('owner_r7');
      expect(String(san['tool.name'])).not.toContain(extraSecret);

      const traceJson = JSON.stringify(
        buildOtlpTracesPayload(
          [
            {
              id: 'spn_ctx',
              traceId: '0123456789abcdef0123456789abcdef',
              spanId: '0123456789abcdef',
              name: `/home/owner_r7/span owner_r7 ${extraSecret}`,
              kind: 'system',
              startTimeMs: 10,
              endTimeMs: 20,
              status: 'ok',
              attributes: { 'tool.name': `/home/owner_r7/attr owner_r7 ${extraSecret}` },
            },
          ],
          `svc /home/owner_r7 ${extraSecret}`,
          `ver owner_r7 ${extraSecret}`,
          ctx,
        ),
      );
      expect(traceJson).not.toContain('/home/owner_r7');
      expect(traceJson).not.toContain('owner_r7');
      expect(traceJson).not.toContain(extraSecret);

      const deltaJson = JSON.stringify(
        buildOtlpDeltaMetricsPayload(
          { startMs: 10, endMs: 20, inputTokens: 1, outputTokens: 2, costUsd: 0.001 },
          `svc /home/owner_r7 ${extraSecret}`,
          `ver owner_r7 ${extraSecret}`,
          ctx,
        ),
      );
      expect(deltaJson).not.toContain('/home/owner_r7');
      expect(deltaJson).not.toContain('owner_r7');
      expect(deltaJson).not.toContain(extraSecret);

      svc.dispose();
    } finally {
      db.close();
    }
  });

  test('regression: same-millisecond listSpans tie-breaks by rowid DESC', () => {
    const db = new Database(':memory:');
    try {
      const svc = new ObserveService(db);
      const first = svc.recordSpan({
        name: 'span.first',
        kind: 'tool',
        startTimeMs: 50_000,
        endTimeMs: 50_010,
      });
      const second = svc.recordSpan({
        name: 'span.second',
        kind: 'tool',
        startTimeMs: 50_000,
        endTimeMs: 50_020,
      });

      const spans = svc.listSpans(10);
      expect(spans[0]!.id).toBe(second.id);
      expect(spans[0]!.name).toBe('span.second');
      expect(spans[1]!.id).toBe(first.id);
      expect(spans[1]!.name).toBe('span.first');
      svc.dispose();
    } finally {
      db.close();
    }
  });

  test('regression: summary() deterministically tie-breaks equal-cost models by model ASC', () => {
    const db = new Database(':memory:');
    try {
      const svc = new ObserveService(db);
      svc.recordUsage({ sessionId: 's1', driverId: 'native', model: 'model-zeta', inputTokens: 10, outputTokens: 10, costUsd: 0.25 });
      svc.recordUsage({ sessionId: 's1', driverId: 'native', model: 'model-alpha', inputTokens: 10, outputTokens: 10, costUsd: 0.25 });
      svc.recordUsage({ sessionId: 's1', driverId: 'native', model: 'model-mid', inputTokens: 10, outputTokens: 10, costUsd: 0.25 });
      svc.recordUsage({ sessionId: 's1', driverId: 'native', model: 'model-top', inputTokens: 10, outputTokens: 10, costUsd: 0.5 });

      const sum = svc.summary(24);
      expect(sum.byModel.map((m) => m.model)).toEqual(['model-top', 'model-alpha', 'model-mid', 'model-zeta']);
      svc.dispose();
    } finally {
      db.close();
    }
  });

  test('regression: evaluateVolumeBreaches deduplicates logicalRequestId and tallies lineage/callsWithoutAttemptEvidence accurately', () => {
    const vol1: DecisionVolumeEntry = {
      id: 'dec_v1' as DecisionId,
      at: isoTime(new Date(ASKED_AT)),
      context: { battery: 'bat_a', site: 'site_1' },
      volume: {
        logicalRequestId: 'req_dup',
        targetAttempts: 2,
        wireAttempts: 2,
        unknownDispatchAttempts: 1,
        callsWithoutAttemptEvidence: 1,
      },
    };
    const volDup: DecisionVolumeEntry = {
      id: 'dec_v2' as DecisionId,
      at: isoTime(new Date(ASKED_AT)),
      context: { battery: 'bat_a', site: 'site_1' },
      volume: {
        logicalRequestId: 'req_dup',
        targetAttempts: 5,
        wireAttempts: 5,
        unknownDispatchAttempts: 5,
        callsWithoutAttemptEvidence: 1,
      },
    };
    const entryNoLineage: DecisionEntry = makeAnsweredEntry({
      id: 'dec_no_lineage',
      battery: 'bat_a',
      model: 'm1',
      at: '2026-01-01T00:00:00.000Z',
      outcome: 'act',
      probability: 0.9,
      action: 'go',
    });
    const entryWithLineage: DecisionEntry = {
      ...makeAnsweredEntry({
        id: 'dec_lineage',
        battery: 'bat_a',
        model: 'm1',
        at: '2026-01-01T00:01:00.000Z',
        outcome: 'act',
        probability: 0.9,
        action: 'go',
      }),
      lineage: {
        logicalRequestId: 'req_lineage',
        attempts: [
          { attempt: 1, endpointIndex: 0, endpointKind: 'local', requestedModel: 'm1', latencyMs: 5, dispatched: true, outcome: 'answered' },
          { attempt: 2, endpointIndex: 1, endpointKind: 'local', requestedModel: 'm1', latencyMs: 1, dispatched: false, outcome: 'unavailable' },
          { attempt: 3, endpointIndex: 2, endpointKind: 'local', requestedModel: 'm1', latencyMs: 10, outcome: 'unavailable' },
        ],
        omittedAttempts: 2,
      },
    };
    const entryWithLineageDup: DecisionEntry = {
      ...entryWithLineage,
      id: 'dec_lineage_dup' as DecisionId,
    };

    const entries: readonly (DecisionVolumeEntry | DecisionEntry)[] = [
      vol1,
      volDup,
      entryNoLineage,
      entryWithLineage,
      entryWithLineageDup,
    ];

    // Unique logical decisions: req_dup (1) + dec_no_lineage (1) + req_lineage (1) = 3
    // Wire attempts (high-water-mark per logicalRequestId to prevent undercounting):
    //   max(vol1=2, volDup=5) + entryNoLineage (0) + entryWithLineage (1 dispatched:true) = 6
    // Unknown dispatch (high-water-mark per logicalRequestId):
    //   max(vol1=1+1=2, volDup=5+1=6) + entryNoLineage (1) + entryWithLineage (1 undefined + 2 omitted = 3) = 10
    const breaches = evaluateVolumeBreaches(entries, [
      { name: 'decisions-cap', scope: 'battery', match: 'bat_a', kind: 'decisions', maximum: 2 },
      { name: 'wire-cap', scope: 'battery', match: 'bat_a', kind: 'wireAttempts', maximum: 5 },
      { name: 'unknown-cap', scope: 'battery', match: 'bat_a', kind: 'unknownDispatchAttempts', maximum: 9 },
      { name: 'decisions-ok', scope: 'battery', match: 'bat_a', kind: 'decisions', maximum: 3 },
      { name: 'wire-ok', scope: 'battery', match: 'bat_a', kind: 'wireAttempts', maximum: 6 },
      { name: 'unknown-ok', scope: 'battery', match: 'bat_a', kind: 'unknownDispatchAttempts', maximum: 10 },
    ]);

    expect(breaches).toEqual([
      { budget: 'decisions-cap', kind: 'decisions', actual: 3, maximum: 2 },
      { budget: 'wire-cap', kind: 'wireAttempts', actual: 6, maximum: 5 },
      { budget: 'unknown-cap', kind: 'unknownDispatchAttempts', actual: 10, maximum: 9 },
    ]);
  });

  test('regression: ObserveService.dispose() prevents OTLP/volume timer resurrection and post-dispose enqueues', async () => {
    const db = new Database(':memory:');
    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;
    let intervalsCreatedAfterDispose = 0;
    let disposedFlag = false;
    try {
      globalThis.setInterval = ((..._args: Parameters<typeof setInterval>) => {
        if (disposedFlag) intervalsCreatedAfterDispose += 1;
        return { unref: () => {} } as unknown as ReturnType<typeof setInterval>;
      }) as typeof setInterval;
      globalThis.clearInterval = (() => {}) as typeof clearInterval;

      const stubLog: Pick<DecisionLog, 'query' | 'queryVolume'> = {
        query: () => [],
        queryVolume: () => [],
      };
      const svc = new ObserveService(db, {
        decisionLog: () => stubLog as DecisionLog,
        fetchImpl: (async () => new Response('', { status: 200 })) as unknown as typeof fetch,
      });

      svc.configureOtlp({ enabled: true, endpoint: 'http://127.0.0.1:4318', exportIntervalMs: 5_000 });
      svc.configureVolumeMonitor({
        enabled: true,
        intervalMs: 5_000,
        budgets: [{ name: 'b1', scope: 'total', kind: 'decisions', maximum: 10 }],
      });

      svc.dispose();
      disposedFlag = true;

      expect(() => svc.configureOtlp({ enabled: true, endpoint: 'http://127.0.0.1:4318' })).toThrow(/disposed/i);
      expect(() => svc.configureVolumeMonitor({ enabled: true })).toThrow(/disposed/i);

      const volCheck = await svc.checkJudgmentVolume();
      expect(volCheck.alert).toEqual({ kind: 'unavailable', reason: 'ObserveServiceDisposed' });

      const statusBefore = svc.getOtlpStatus();
      svc.recordUsage({ sessionId: 's_post', driverId: 'native', model: 'm1', inputTokens: 5, outputTokens: 5 });
      svc.recordSpan({ name: 'span_post', kind: 'tool', startTimeMs: 1, endTimeMs: 2 });
      const statusAfter = svc.getOtlpStatus();
      expect(statusAfter.queuedItems).toBe(statusBefore.queuedItems);
      expect(statusAfter.enqueuedTotal).toBe(statusBefore.enqueuedTotal);
      expect(intervalsCreatedAfterDispose).toBe(0);
    } finally {
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
      db.close();
    }
  });

  test('regression: OtlpExporter.dispose(), ObserveService post-dispose flushOtlp/recordUsage/recordSpan no-ops, and createObserveModule no-resurrection', async () => {
    const db = new Database(':memory:');
    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;
    let fetchCalls = 0;
    let intervalsAfterDispose = 0;
    let moduleDisposed = false;
    try {
      globalThis.setInterval = ((..._args: Parameters<typeof setInterval>) => {
        if (moduleDisposed) intervalsAfterDispose += 1;
        return { unref: () => {} } as unknown as ReturnType<typeof setInterval>;
      }) as typeof setInterval;
      globalThis.clearInterval = (() => {}) as typeof clearInterval;

      const fakeFetch = (async () => {
        fetchCalls += 1;
        return new Response('{}', { status: 200 });
      }) as unknown as typeof fetch;

      // 1. OtlpExporter.dispose() clears queue and disables start()/enqueue()/flush()
      const exp = new OtlpExporter({
        config: { enabled: true, endpoint: 'http://127.0.0.1:4318', exportIntervalMs: 5_000 },
        fetchImpl: fakeFetch,
      });
      expect(exp.enqueue('metrics', { resourceMetrics: [] })).toBe(true);
      expect(exp.status().queuedItems).toBe(1);
      exp.dispose();
      expect(exp.status().queuedItems).toBe(0);
      expect(exp.enqueue('metrics', { resourceMetrics: [] })).toBe(false);
      exp.start();
      expect(await exp.flush()).toEqual({ exported: 0, failed: 0 });
      expect(fetchCalls).toBe(0);

      // 2. ObserveService post-dispose flushOtlp() makes zero fetches and recordUsage/recordSpan do not write DB
      const svc = new ObserveService(db, { fetchImpl: fakeFetch });
      svc.configureOtlp({ enabled: true, endpoint: 'http://127.0.0.1:4318', exportIntervalMs: 5_000 });
      svc.recordUsage({ sessionId: 's_pre', driverId: 'native', model: 'm1', inputTokens: 10, outputTokens: 20 });
      svc.recordSpan({ name: 'span_pre', kind: 'tool', startTimeMs: 10, endTimeMs: 20 });
      expect(svc.getOtlpStatus().queuedItems).toBe(2);

      svc.dispose();
      const flushRes = await svc.flushOtlp();
      expect(flushRes.exported).toBe(0);
      expect(flushRes.failed).toBe(0);
      expect(flushRes.status.queuedItems).toBe(0);
      expect(fetchCalls).toBe(0);

      const usageBefore = db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM usage_ledger').get()!.c;
      const spansBefore = db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM mod_observe_spans').get()!.c;
      const noOpUsage = svc.recordUsage({ sessionId: 's_post', driverId: 'native', model: 'm1', inputTokens: 99, outputTokens: 99 });
      const noOpSpan = svc.recordSpan({ name: 'span_post', kind: 'tool', startTimeMs: 30, endTimeMs: 40 });
      expect(noOpUsage.id).toBe('');
      expect(noOpSpan.id).toBe('');
      expect(db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM usage_ledger').get()!.c).toBe(usageBefore);
      expect(db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM mod_observe_spans').get()!.c).toBe(spansBefore);

      // 3. createObserveModule RPC handlers never lazily resurrect ObserveService or timers after dispose()
      const rpcs = new Map<string, (input: unknown) => Promise<unknown>>();
      const mod = createObserveModule(db, { fetchImpl: fakeFetch });
      mod.setup({
        registerRpc: (def) => { rpcs.set(def.method, def.handler as (input: unknown) => Promise<unknown>); },
        publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
      });
      mod.dispose?.();
      moduleDisposed = true;

      await expect(rpcs.get('observe.summary')!({})).rejects.toThrow(/disposed/i);
      await expect(rpcs.get('observe.otlp.flush')!({})).rejects.toThrow(/disposed/i);
      await expect(rpcs.get('observe.recordUsage')!({
        sessionId: 's_resurrect',
        driverId: 'native',
        model: 'm1',
        inputTokens: 1,
        outputTokens: 1,
      })).rejects.toThrow(/disposed/i);
      expect(intervalsAfterDispose).toBe(0);
    } finally {
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
      db.close();
    }
  });

  test('8 regression: OtlpExporter.flush() stopped/disposed mid-flight does not pollute failedTotal or lastError, and loggedReading requires canonical readings', async () => {
    let enteredFetch!: () => void;
    const fetchStarted = new Promise<void>((r) => { enteredFetch = r; });

    const abortAwareFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      enteredFetch();
      return await new Promise<Response>((_resolve, reject) => {
        const sig = init?.signal;
        if (sig?.aborted) {
          reject(new Error('Aborted'));
          return;
        }
        sig?.addEventListener('abort', () => reject(new Error('OTLP fetch aborted')), { once: true });
      });
    }) as unknown as typeof fetch;

    // 1. Mid-flight dispose() exits cleanly without incrementing failedTotal or setting lastError
    const exp1 = new OtlpExporter({
      config: { enabled: true, endpoint: 'http://127.0.0.1:4318', maxRetries: 0, exportIntervalMs: 60_000 },
      fetchImpl: abortAwareFetch,
    });
    exp1.enqueue('traces', { resourceSpans: [] });
    exp1.enqueue('traces', { resourceSpans: [] });
    const flush1 = exp1.flush();
    await fetchStarted;
    exp1.dispose();
    const res1 = await flush1;
    expect(res1).toEqual({ exported: 0, failed: 0 });
    expect(exp1.status().failedTotal).toBe(0);
    expect(exp1.status().lastError).toBeUndefined();

    // 2. Mid-flight stop() (abort without dispose) also does not pollute failedTotal or lastError
    let enteredFetch2!: () => void;
    const fetchStarted2 = new Promise<void>((r) => { enteredFetch2 = r; });
    const abortAwareFetch2 = (async (_input: string | URL | Request, init?: RequestInit) => {
      enteredFetch2();
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('Stopped during flush')), { once: true });
      });
    }) as unknown as typeof fetch;
    const exp2 = new OtlpExporter({
      config: { enabled: true, endpoint: 'http://127.0.0.1:4318', maxRetries: 0, exportIntervalMs: 60_000 },
      fetchImpl: abortAwareFetch2,
    });
    exp2.enqueue('metrics', { resourceMetrics: [] });
    const flush2 = exp2.flush();
    await fetchStarted2;
    exp2.stop();
    const res2 = await flush2;
    expect(res2).toEqual({ exported: 0, failed: 0 });
    expect(exp2.status().failedTotal).toBe(0);
    expect(exp2.status().lastError).toBeUndefined();
    exp2.dispose();

    // 3. loggedReading ignores entries without canonical leaf readings (no flat fallback)
    const canonicalEntry = makeAnsweredEntry({
      id: 'dec_canon_1',
      battery: 'canon-bat',
      model: 'm1',
      at: '2026-07-01T00:00:00.000Z',
      outcome: 'act',
      probability: 0.9,
      action: 'yes',
    });
    const malformedFlatEntry: AnsweredEntry = {
      ...canonicalEntry,
      id: 'dec_flat_1' as DecisionId,
      notes: [{ kind: 'readings', readings: { outcome: 'act', signal: 0.99 } }],
    };
    expect(loggedReading(canonicalEntry)?.id).toBe('dec_canon_1');
    expect(loggedReading(malformedFlatEntry)).toBeUndefined();
  });
});
