import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import type { AnsweredEntry, DecisionEntry, DecisionLog } from '@goodvibes/judgment';
import {
  computeJudgmentAccuracy,
  computeJudgmentDrift,
  JudgmentVolumeMonitor,
  ObserveService,
  OtlpExporter,
  sanitizeTelemetryAttributes,
  type JudgmentVolumeAlert,
} from './index.ts';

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

describe('Milestone H: mod-observe live OTLP exporter, spans, and judgment accuracy/drift/volume monitors', () => {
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
    expect(() => exporter.configure({ endpoint: 'http://user:secret@127.0.0.1:4318/v1/metrics' })).toThrow(/credentials/i);
    expect(() => exporter.configure({ endpoint: 'http://127.0.0.1:4318/v1/metrics?token=xyz#frag' })).toThrow(/query|fragment/i);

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
    const acc = computeJudgmentAccuracy(entries, floors);
    expect(acc.truthCheckedEntries).toBe(12);
    expect(acc.batteries).toHaveLength(1);
    const gate = acc.batteries[0]!;
    expect(gate.accuracy).toBe(0.75);
    expect(gate.belowFloor).toBe(true);
    expect(gate.ece).not.toBeNull();
    expect(gate.brier).not.toBeNull();
    expect(gate.sweep.length).toBeGreaterThan(0);

    const drift = computeJudgmentDrift(entries, { windowMs: 86_400_000, minReadings: 5 });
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

  test('JudgmentVolumeMonitor detects breaches, deduplicates alerts, detects incomplete windows, and emits recovery', () => {
    let entriesCount = 0;
    const alerts: JudgmentVolumeAlert[] = [];
    const fakeLog: Pick<DecisionLog, 'query' | 'queryVolume'> = {
      query: () => [],
      queryVolume: () => Array.from({ length: entriesCount }, (_, i) => ({
        id: `v_${i}` as AnsweredEntry['id'],
        context: { battery: 'policy.gate', site: 'daemon' },
        volume: { targetAttempts: 1, wireAttempts: 2, unknownDispatchAttempts: 0, callsWithoutAttemptEvidence: 0 },
      })),
    };

    const monitor = new JudgmentVolumeMonitor({
      log: fakeLog,
      settings: {
        enabled: true,
        budgets: [{ name: 'gate-hourly', scope: 'battery', match: 'policy.gate', kind: 'wireAttempts', maximum: 10 }],
        limit: 20,
      },
      notify: (a) => alerts.push(a),
    });

    // Healthy start -> no spurious recovered alert emitted
    entriesCount = 2; // 4 wireAttempts <= 10
    expect(monitor.check().kind).toBe('recovered');
    expect(alerts).toHaveLength(0);

    // Breach! (7 * 2 = 14 > 10)
    entriesCount = 7;
    const b1 = monitor.check();
    expect(b1.kind).toBe('budget-exceeded');
    expect(alerts).toHaveLength(1);

    // Same breach again -> deduplicated!
    monitor.check();
    expect(alerts).toHaveLength(1);

    // Incomplete window (> limit=20)
    entriesCount = 21;
    expect(monitor.check().kind).toBe('incomplete-window');
    expect(alerts).toHaveLength(2);

    // Recovery -> emits 'recovered'
    entriesCount = 1;
    expect(monitor.check().kind).toBe('recovered');
    expect(alerts).toHaveLength(3);
    expect(alerts[2]!.kind).toBe('recovered');
    monitor.dispose();
  });

  test('ObserveService persists spans, OTLP config, and volume monitor settings across instances', () => {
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
    expect(svc2.checkJudgmentVolume().settings.budgets).toHaveLength(1);
    svc2.dispose();
    db.close();
  });
});
