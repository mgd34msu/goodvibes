// Proves: W3C traceparent/tracestate propagates through fetchWithTimeout, egress-proxy, and @goodvibes/judgment transport, and maskStructuredValue enforces DAG visit budgets, sparse-array bounds, and sibling-context secret pinning.
// Red when: Outbound HTTP/proxy/judgment calls drop traceparent, override caller traceparent, hang on a diamond DAG, OOM on huge sparse arrays, or leak sibling-context secrets.
// Proves: Passive Jev recordDecisionTruth() batteries record ground-truth notes into SqliteDecisionLog only from independent deterministic outcomes/owner answers, never emit tautological truth, never trigger duplicate/unrequested Jev calls on structural errors, and attribute transience truth to the exact deciding Jev aspect.
// Red when: Genuine passive truth notes are dropped, tautological truth is emitted, structural errors invoke Jev, or delivery retry truth misattributes rate_limited/unsettled failures to transient_network.
// Proves: taskSuiteAsEvalSuite preserves token/cost telemetry, defaultShellVerifier fails closed when containment is unavailable, and all 12 newly added multi-language SWE eval tasks pass their own verifiers once solved (including comment-safe any checking in ts-strict-event-emitter).
// Red when: taskSuiteAsEvalSuite drops tokens/cost, defaultShellVerifier silently falls back to host-allowed, ts-strict-event-emitter rejects valid comments mentioning "any", or any new multi-language task fails discovery or reference verification.

import { describe, expect, test } from 'bun:test';
import http from 'node:http';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  createSystemOnePort,
  SqliteDecisionLog,
  truthOf,
  withDecisionLog,
  type JudgmentPort,
} from '@goodvibes/judgment';
import { installJudgmentPort, transienceFromReading, type FailureConclusions } from '@goodvibes/engine/errors';
import { withActiveTraceContext } from '../platform/src/platform/runtime/telemetry/trace-context.js';
import { fetchWithTimeout } from '../platform/src/platform/utils/fetch-with-timeout.js';
import { startSandboxEgressProxy } from '../platform/src/platform/tools/exec/egress-proxy.js';
import { redactDiagnosticValue, redactStructuredData } from '../platform/src/platform/utils/redaction.js';
import { DecisionRouterProvider } from '../platform/src/platform/providers/decision-router.js';
import { ToolRegistry } from '../platform/src/platform/tools/registry.js';
import { readCommandNeeds } from '../platform/src/platform/runtime/permissions/normalization/classifier.js';
import { recordSandboxNeedsExecutionTruth, resolveRuntimeSandboxPlan } from '../platform/src/platform/tools/exec/sandbox.js';
import { computeSingleEdit } from '../platform/src/platform/tools/edit/match.js';
import { decideModelPriceChange } from '../platform/src/platform/core/orchestrator-turn-errors.js';
import { AutomationDeliveryManager } from '../platform/src/platform/automation/delivery-manager.js';
import {
  ProviderError,
  isBillingOrCreditError,
  isContextSizeExceededError,
  isRateLimitOrQuotaError,
  peekRecordedErrorFailure,
} from '../platform/src/platform/types/errors.js';
import { ContainmentUnavailableError } from '../platform/src/platform/runtime/sandbox/contained-spawn.js';
import {
  createShellVerifier,
  discoverTasks,
  runTaskSuite,
  taskSuiteAsEvalSuite,
  type TaskSuiteResult,
} from '../platform/src/platform/runtime/eval/task-suite.js';

const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const SPAN_ID = '00f067aa0ba902b7';
const EXPECTED_TRACEPARENT = `00-${TRACE_ID}-${SPAN_ID}-01`;

function startLoopbackRecorder(): Promise<{
  readonly port: number;
  readonly receivedHeaders: Array<http.IncomingHttpHeaders>;
  close(): Promise<void>;
}> {
  const receivedHeaders: Array<http.IncomingHttpHeaders> = [];
  const server = http.createServer((req, res) => {
    receivedHeaders.push(req.headers);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  return new Promise((resolveReady, rejectReady) => {
    server.once('error', rejectReady);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close();
        rejectReady(new Error('Failed to bind loopback server'));
        return;
      }
      resolveReady({
        port: addr.port,
        receivedHeaders,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

function makeFakeJudgmentPort(
  responder: (questions: Record<string, unknown>) => Record<string, unknown>,
): JudgmentPort {
  return {
    model: 'jev-test-1.0',
    async ask(request) {
      return {
        requestedModel: request.model ?? 'jev-test-1.0',
        model: 'jev-test-1.0',
        answers: responder(request.questions as Record<string, unknown>) as never,
        usage: { inputTokens: 80, outputTokens: 20 },
        latencyMs: 5,
        requestId: 'req-wave5c',
      };
    },
  };
}

describe('Wave 5C #13: OTLP trace propagation & structured redaction hardening', () => {
  test('propagates W3C traceparent/tracestate through fetchWithTimeout, egress-proxy, and @goodvibes/judgment transport while preserving explicit headers', async () => {
    // 1. fetchWithTimeout: injects active trace context and preserves caller-supplied traceparent
    const seenFetchHeaders: Headers[] = [];
    const fakeFetch = async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      seenFetchHeaders.push(new Headers(init?.headers));
      return new Response('ok', { status: 200 });
    };

    await withActiveTraceContext({ traceId: TRACE_ID, spanId: SPAN_ID, sampled: true, tracestate: 'gv=wave5c' }, async () => {
      await fetchWithTimeout('http://example.test/a', { headers: { 'x-test': '1' } }, 5000, fakeFetch);
      await fetchWithTimeout(
        'http://example.test/b',
        { headers: { traceparent: '00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01' } },
        5000,
        fakeFetch,
      );
    });
    await fetchWithTimeout('http://example.test/c', undefined, 5000, fakeFetch);

    expect(seenFetchHeaders[0]!.get('traceparent')).toBe(EXPECTED_TRACEPARENT);
    expect(seenFetchHeaders[0]!.get('tracestate')).toBe('gv=wave5c');
    expect(seenFetchHeaders[1]!.get('traceparent')).toBe('00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01');
    expect(seenFetchHeaders[1]!.get('tracestate')).toBeNull();
    expect(seenFetchHeaders[2]!.get('traceparent')).toBeNull();

    // 2. Sandbox egress proxy: propagates captured active trace context to upstream and preserves caller header
    const upstream = await startLoopbackRecorder();
    try {
      const proxy = await withActiveTraceContext(
        { traceId: TRACE_ID, spanId: SPAN_ID, sampled: true, tracestate: 'gv=proxy' },
        () =>
          startSandboxEgressProxy({
            allowedDomains: ['api.example.test'],
            listenMode: 'tcp',
            allowedPorts: [upstream.port],
            dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
            allowLoopbackTargetsForTest: true,
          }),
      );
      try {
        const proxyAuth = `Basic ${Buffer.from(`gv:${proxy.authToken}`).toString('base64')}`;
        const sendViaProxy = (extraHeaders: Record<string, string> = {}): Promise<number> =>
          new Promise((resolveStatus, rejectStatus) => {
            const req = http.request(
              {
                host: '127.0.0.1',
                port: proxy.port,
                method: 'GET',
                path: `http://api.example.test:${upstream.port}/probe`,
                headers: { 'Proxy-Authorization': proxyAuth, ...extraHeaders },
              },
              (res) => {
                res.resume();
                res.once('end', () => resolveStatus(res.statusCode ?? 0));
              },
            );
            req.once('error', rejectStatus);
            req.end();
          });

        expect(await sendViaProxy()).toBe(200);
        expect(upstream.receivedHeaders[0]!['traceparent']).toBe(EXPECTED_TRACEPARENT);
        expect(upstream.receivedHeaders[0]!['tracestate']).toBe('gv=proxy');

        const explicitTp = '00-11111111111111111111111111111111-2222222222222222-01';
        expect(await sendViaProxy({ Traceparent: explicitTp })).toBe(200);
        expect(upstream.receivedHeaders[1]!['traceparent']).toBe(explicitTp);
        expect(upstream.receivedHeaders[1]!['tracestate']).toBeUndefined();
      } finally {
        await proxy.close();
      }
    } finally {
      await upstream.close();
    }

    // 3. @goodvibes/judgment transport: propagates ambient traceparent/tracestate on outbound System One requests
    const capturedJudgmentHeaders: Array<Record<string, string>> = [];
    const judgmentFetch: typeof fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const h = new Headers(init?.headers);
      const out: Record<string, string> = {};
      h.forEach((v, k) => {
        out[k.toLowerCase()] = v;
      });
      capturedJudgmentHeaders.push(out);
      return new Response(
        JSON.stringify({
          model: 'jev-test-1.0',
          answers: { ok: { type: 'noul', noul: 0.92 } },
          usage: { input_tokens: 12, output_tokens: 4 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    const ac = new AbortController();
    const port = createSystemOnePort({
      endpoint: { kind: 'local', baseURL: 'http://127.0.0.1:19999', apiKey: '', authentication: 'none' },
      model: 'jev-test-1.0',
      timeoutMs: 5000,
      retry: {},
      fetch: judgmentFetch,
      signal: ac.signal,
    });

    await withActiveTraceContext({ traceId: TRACE_ID, spanId: SPAN_ID, sampled: true, tracestate: 'gv=jev' }, async () => {
      await port.ask({
        state: { text: 'hello' },
        questions: { ok: { type: 'noul', instructions: 'is ok?' } },
        signal: ac.signal,
      });
    });
    await port.ask({
      state: { text: 'no-trace' },
      questions: { ok: { type: 'noul', instructions: 'is ok?' } },
      signal: ac.signal,
    });

    expect(capturedJudgmentHeaders[0]!['traceparent']).toBe(EXPECTED_TRACEPARENT);
    expect(capturedJudgmentHeaders[0]!['tracestate']).toBe('gv=jev');
    expect(capturedJudgmentHeaders[1]!['traceparent']).toBeUndefined();
  });

  test('maskStructuredValue enforces DAG visit budget and pins sibling-context secret and profile fields', () => {
    // 1. Sibling-context secret pinning (key/name/secret -> value/newValue/oldValue)
    const secretPair = redactDiagnosticValue({ key: 'api_key', value: 'plain-secret-value-123' }) as Record<string, unknown>;
    expect(secretPair['key']).toBe('api_key');
    expect(secretPair['value']).toBe('[REDACTED]');

    const tokenNamed = redactDiagnosticValue({ name: 'botToken', newValue: 'opaque-bot-val', oldValue: 'prev-bot-val' }) as Record<string, unknown>;
    expect(tokenNamed['newValue']).toBe('[REDACTED]');
    expect(tokenNamed['oldValue']).toBe('[REDACTED]');

    const secretFlag = redactDiagnosticValue({ secret: true, value: 'flagged-secret-val' }) as Record<string, unknown>;
    expect(secretFlag['value']).toBe('[REDACTED]');

    const profilePair = redactDiagnosticValue({ key: 'shipping_address', value: '742 Evergreen Terrace' }) as Record<string, unknown>;
    expect(profilePair['value']).toBe('[REDACTED_PROFILE]');

    const strictToken = redactStructuredData({ key: 'token', value: 'secret-under-strict' }) as Record<string, unknown>;
    expect(strictToken['value']).toBe('[REDACTED]');

    // Non-secret key/value pair remains readable in diagnostic mode
    const benign = redactDiagnosticValue({ key: 'model', value: 'gpt-4o' }) as Record<string, unknown>;
    expect(benign['key']).toBe('model');
    expect(benign['value']).toBe('gpt-4o');

    // 2. Bounded DAG budget: a 30-level diamond DAG (2^30 paths) must terminate immediately and fail closed
    let node: Record<string, unknown> = { label: 'leaf' };
    for (let i = 0; i < 30; i++) {
      node = { left: node, right: node };
    }
    const redactedDag = redactDiagnosticValue(node);
    const serialized = JSON.stringify(redactedDag);
    expect(serialized).toContain('[REDACTED]');
    expect(serialized.length).toBeLessThan(1_000_000);

    // 3. Sparse arrays with huge length must fail closed without allocating huge arrays or OOMing JSON.stringify
    const hugeSparse: unknown[] = [];
    hugeSparse[0xfffffffe] = 'x';
    const redactedSparse = redactStructuredData(hugeSparse);
    expect(redactedSparse).toBe('[REDACTED]');
    expect(JSON.stringify(redactedSparse)).toBe('"[REDACTED]"');

    const nestedSparse = redactDiagnosticValue({ payload: hugeSparse }) as Record<string, unknown>;
    expect(nestedSparse['payload']).toBe('[REDACTED]');
    expect(JSON.stringify(nestedSparse)).toBe('{"payload":"[REDACTED]"}');

    // Multiple moderately sparse arrays whose combined lengths exceed MAX_STRUCTURED_REDACTION_NODES also fail closed
    const s1: unknown[] = [];
    s1[6_000] = 'first';
    const s2: unknown[] = [];
    s2[6_000] = 'second';
    const redactedPair = redactStructuredData({ s1, s2 }) as Record<string, unknown>;
    expect(redactedPair['s2']).toBe('[REDACTED]');
    const pairJson = JSON.stringify(redactedPair);
    expect(pairJson.length).toBeLessThan(200_000);
  });
});

describe('Wave 5C #14: Passive live Jev recordDecisionTruth() expansion (zero HITL)', () => {
  test('records genuine passive truth notes across auto-repair, sandbox-needs, edit-target (.json), and price-change while omitting tautological sites', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-wave5c-truth-'));
    const log = new SqliteDecisionLog(join(dir, 'decisions.sqlite'));
    try {
      const fakePort = makeFakeJudgmentPort((questions) => {
        const out: Record<string, unknown> = {};
        for (const [key, q] of Object.entries(questions)) {
          const spec = q as { readonly type?: string; readonly criteria?: Record<string, unknown> };
          if (spec.type === 'choice' && spec.criteria && !Array.isArray(spec.criteria)) {
            const keys = Object.keys(spec.criteria);
            const pick = keys.includes('coding')
              ? 'coding'
              : keys.includes('true')
                ? 'true'
                : keys.find((k) => k !== 'none' && k !== 'neither') ?? keys[0]!;
            const probs: Record<string, number> = {};
            for (const opt of keys) probs[opt] = opt === pick ? 0.995 : 0.005 / Math.max(1, keys.length - 1);
            out[key] = { type: 'choice', choice: pick, confidence: 0.995, probabilities: probs };
          } else if (key === 'keep') {
            // Uncertain price-change reading so jev-decides falls back to existing owner ask
            out[key] = { type: 'noul', noul: 0.52 };
          } else if (key === 'needsNetwork' || key === 'needsPrivilege') {
            out[key] = { type: 'noul', noul: 0.01 };
          } else {
            out[key] = { type: 'noul', noul: 0.995 };
          }
        }
        return out;
      });
      const recordingPort = withDecisionLog(fakePort, log);
      const previousPort = installJudgmentPort(recordingPort);

      try {
        // 1. DecisionRouterProvider -> routing.decision-router-category outcome truth
        const targetProvider = {
          name: 'mock-openai',
          models: ['gpt-test'],
          isConfigured: () => true,
          async chat() {
            return {
              content: 'done',
              toolCalls: [],
              usage: { inputTokens: 10, outputTokens: 5 },
              stopReason: 'completed' as const,
            };
          },
        };
        const router = new DecisionRouterProvider({
          settings: () => ({
            categories: {
              general: { description: 'General requests', target: { provider: 'mock-openai', model: 'gpt-test' } },
              coding: { description: 'Software engineering', target: { provider: 'mock-openai', model: 'gpt-test' } },
            },
          }),
          resolveTarget: () => ({
            provider: targetProvider,
            model: {
              id: 'gpt-test',
              registryKey: 'mock-openai:gpt-test',
              provider: 'mock-openai',
              displayName: 'GPT Test',
              contextWindow: 128_000,
              tier: 'standard',
            } as never,
          }),
          capturePort: () => ({ port: recordingPort, assertCurrent: () => {} }),
        });
        await router.chat({
          model: 'auto',
          messages: [{ role: 'user', content: 'Refactor the TypeScript parser' }],
        });

        // 2. ToolRegistry.prepareCall / repairToolCall -> boolean-value & param-fill schema-validation outcome truth
        const registry = new ToolRegistry();
        registry.register({
          definition: {
            name: 'read_doc',
            description: 'Read a file path with optional strict boolean flag',
            parameters: {
              type: 'object',
              properties: {
                path: { type: 'string', description: 'Path to file' },
                strict: { type: 'boolean', description: 'Enable strict mode' },
              },
              required: ['path'],
            },
          },
          execute: async () => ({ callId: 'c1', success: true }),
        });
        await registry.prepareCall(
          'call-1',
          'read_doc',
          { documentRef: 'README.md', strict: 'yes' },
          { port: recordingPort },
        );

        // 3. sandbox-needs -> deterministic runtime truth on ENETUNREACH
        const needs = await readCommandNeeds('curl https://example.test', dir);
        expect(needs.needsNetwork).toBe(false);
        const plan = await resolveRuntimeSandboxPlan(
          {
            featureEnabled: true,
            availability: {
              available: true,
              backend: 'bubblewrap',
              bwrapPath: '/usr/bin/bwrap',
              networkIsolationGuaranteed: true,
              reason: 'available',
            },
            config: { enabled: true, egressAllowlist: [], workspaceWritable: [] },
          },
          'curl https://example.test',
          dir,
          dir,
        );
        recordSandboxNeedsExecutionTruth(plan, {
          success: false,
          stderr: 'curl: (7) Failed to connect: ENETUNREACH Network is unreachable',
        });

        // 4. edit-target -> deterministic truth on valid .json edit, NOT emitted tautologically on non-JSON files
        const editRes = await computeSingleEdit(
          '{\n  "alpha": 1,\n  "beta": 2\n}\n',
          { path: 'config.json', find: '  "alpha": 10,\n  "beta": 2', replace: '  "alpha": 3,\n  "beta": 2' },
          'fuzzy',
          true,
        );
        expect('newContent' in editRes).toBe(true);
        const nonJsonEditRes = await computeSingleEdit(
          'export const alpha = 1;\nexport const beta = 2;\n',
          { path: 'demo.ts', find: 'export const alpha = 10;\nexport const beta = 2;', replace: 'export const alpha = 3;\nexport const beta = 2;' },
          'fuzzy',
          true,
        );
        expect('newContent' in nonJsonEditRes).toBe(true);

        // 5. price-change -> passive owner truth when Jev is uncertain and existing owner ask answers
        const priceDecision = await decideModelPriceChange(
          {
            getMode: () => 'jev-decides',
            askModelPriceChange: async () => 'keep',
          } as never,
          { registryKey: 'p:m', name: 'Model M', provider: 'p', tier: 'paid', price: '$1/1M' },
          { listModels: () => [] } as never,
          undefined,
        );
        expect(priceDecision.kept).toBe(true);

        // Verify SqliteDecisionLog received genuine passive truth notes and NO tautological notes
        const entries = log.query({ limit: 100 });
        const truthFixtures = new Set<string>();
        const truthByFixture = new Map<string, boolean>();
        const fixtureCounts = new Map<string, number>();
        for (const entry of entries) {
          const t = truthOf(entry);
          if (!t) continue;
          for (const check of t.checks) {
            truthFixtures.add(check.fixture);
            truthByFixture.set(check.fixture, check.correct);
            fixtureCounts.set(check.fixture, (fixtureCounts.get(check.fixture) ?? 0) + 1);
          }
        }
        expect(truthFixtures.has('live:decision-router')).toBe(false);
        expect(truthFixtures.has('live:auto-repair-boolean-value')).toBe(true);
        expect(truthFixtures.has('live:auto-repair-param-fill')).toBe(true);
        expect(truthFixtures.has('live:sandbox-needs')).toBe(true);
        expect(truthByFixture.get('live:sandbox-needs')).toBe(false); // ENETUNREACH refuted needsNetwork=no
        expect(truthFixtures.has('live:edit-target')).toBe(true);
        expect(fixtureCounts.get('live:edit-target')).toBe(1); // only config.json, not demo.ts
        expect(truthFixtures.has('live:price-change')).toBe(true);
      } finally {
        installJudgmentPort(previousPort);
      }
    } finally {
      log[Symbol.dispose]();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('error predicates never invoke Jev on structural 402/429/context_length_exceeded errors and propagate passive provenance without duplicate calls', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-wave5c-err-prov-'));
    const log = new SqliteDecisionLog(join(dir, 'decisions.sqlite'));
    try {
      // 1. Structural short-circuit paths must never touch the JudgmentPort
      const forbidPort: JudgmentPort = {
        model: 'jev-forbid',
        async ask() {
          throw new Error('Structural error path must not invoke JudgmentPort');
        },
      };
      let prev = installJudgmentPort(forbidPort);
      try {
        const err402 = new ProviderError('Payment required', 402);
        expect(await isBillingOrCreditError(err402, 'test.structural.billing')).toBe(true);
        expect(peekRecordedErrorFailure(err402, 'billing')).toBeUndefined();

        const err429 = new ProviderError('Too many requests', 429);
        expect(await isRateLimitOrQuotaError(err429, 'test.structural.rate-limit')).toBe(true);
        expect(peekRecordedErrorFailure(err429, 'rate_limited')).toBeUndefined();

        const errCtx = new ProviderError('Context length exceeded', { statusCode: 400, providerCode: 'context_length_exceeded' });
        expect(await isContextSizeExceededError(errCtx, 'test.structural.context')).toBe(true);
        expect(peekRecordedErrorFailure(errCtx, 'context_exceeded')).toBeUndefined();
      } finally {
        installJudgmentPort(prev);
      }

      // 2. Genuinely Jev-classified errors record exact decisionId per aspect (including unsettled memo-evicted readings)
      const recordingPort = withDecisionLog(
        makeFakeJudgmentPort((questions) => {
          const out: Record<string, unknown> = {};
          for (const [key, q] of Object.entries(questions)) {
            const spec = q as { readonly type?: string; readonly criteria?: Record<string, unknown> };
            if (spec.type === 'choice' && spec.criteria && !Array.isArray(spec.criteria)) {
              const keys = Object.keys(spec.criteria);
              const pick = keys.includes('unknown') ? 'unknown' : keys[0]!;
              const probs: Record<string, number> = {};
              for (const opt of keys) probs[opt] = opt === pick ? 0.55 : 0.45 / Math.max(1, keys.length - 1);
              out[key] = { type: 'choice', choice: pick, confidence: 0.55, probabilities: probs };
            } else if (key === 'context_exceeded') {
              out[key] = { type: 'noul', noul: 0.99 };
            } else if (key === 'billing') {
              // Unsettled confirm band -> readFailure wording memo evicts it, yet WeakMap keeps provenance synchronously
              out[key] = { type: 'noul', noul: 0.48 };
            } else {
              out[key] = { type: 'noul', noul: 0.05 };
            }
          }
          return out;
        }),
        log,
      );
      prev = installJudgmentPort(recordingPort);
      try {
        const ambiguous429 = new ProviderError('Rate limit reached on tier 1', 429);
        expect(await isBillingOrCreditError(ambiguous429, 'test.jev.billing')).toBe(false);
        const billingProv = peekRecordedErrorFailure(ambiguous429, 'billing');
        expect(billingProv?.decisionId).toBeDefined();
        expect(billingProv?.readings?.billing.outcome).not.toBe('act');

        // Structural HTTP 429 rate-limit check does NOT misattribute billing's Jev decisionId to rate_limited
        expect(await isRateLimitOrQuotaError(ambiguous429, 'test.jev.rate-limit')).toBe(true);
        expect(peekRecordedErrorFailure(ambiguous429, 'rate_limited')).toBeUndefined();

        const wordingCtx = new ProviderError('The input prompt is larger than this endpoint allows', 400);
        expect(await isContextSizeExceededError(wordingCtx, 'test.jev.context')).toBe(true);
        const ctxProv = peekRecordedErrorFailure(wordingCtx, 'context_exceeded');
        expect(ctxProv?.decisionId).toBeDefined();
        expect(ctxProv?.readings?.context_exceeded.verdict).toBe('yes');

        // Confirm logged decision IDs match passive provenance synchronously without creating extra entries
        const loggedIds = new Set<string>(log.query({ limit: 50 }).map((e) => e.id));
        expect(loggedIds.has(billingProv!.decisionId!)).toBe(true);
        expect(loggedIds.has(ctxProv!.decisionId!)).toBe(true);
      } finally {
        installJudgmentPort(prev);
      }
    } finally {
      log[Symbol.dispose]();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('transienceFromReading and AutomationDeliveryManager attribute retry truth only to the exact deciding Jev aspect and skip unsettled fallbacks', async () => {
    // 1. Unit proof on transienceFromReading across deciding aspects and unsettled fallback
    const makeReading = (overrides: Partial<FailureConclusions>): FailureConclusions => ({
      category: 'unknown',
      billing: false,
      rateLimited: false,
      contextExceeded: false,
      transientNetwork: false,
      providerUnusable: false,
      beforeResponse: false,
      connection: 'none',
      decisionId: 'dec-base',
      readings: {
        category: { choice: 'unknown', confidence: 0.4, probabilities: {}, outcome: 'abstain' } as never,
        connection_failure: { choice: 'none', confidence: 0.9, probabilities: {}, outcome: 'act' } as never,
        billing: { kind: 'yes-no', verdict: 'no', probability: 0.01, outcome: 'act' },
        rate_limited: { kind: 'yes-no', verdict: 'no', probability: 0.01, outcome: 'act' },
        context_exceeded: { kind: 'yes-no', verdict: 'no', probability: 0.01, outcome: 'act' },
        transient_network: { kind: 'yes-no', verdict: 'no', probability: 0.01, outcome: 'act' },
        provider_unusable: { kind: 'yes-no', verdict: 'no', probability: 0.01, outcome: 'act' },
        before_response: { kind: 'yes-no', verdict: 'no', probability: 0.01, outcome: 'act' },
      },
      ...overrides,
    });

    const netTrans = transienceFromReading(makeReading({
      decisionId: 'dec-net',
      transientNetwork: true,
    }));
    expect(netTrans.aspect).toBe('transient_network');
    expect(netTrans.got).toBe('yes');
    expect(netTrans.decisionId).toBe('dec-net');

    const rlTrans = transienceFromReading(makeReading({
      decisionId: 'dec-rl',
      rateLimited: true,
    }));
    expect(rlTrans.aspect).toBe('rate_limited');
    expect(rlTrans.got).toBe('yes');
    expect(rlTrans.decisionId).toBe('dec-rl');

    const catTrans = transienceFromReading(makeReading({
      decisionId: 'dec-cat',
      category: 'service',
    }));
    expect(catTrans.aspect).toBe('category');
    expect(catTrans.got).toBe('service');
    expect(catTrans.decisionId).toBe('dec-cat');

    const unsettledTrans = transienceFromReading(makeReading({ decisionId: 'dec-unsettled' }));
    expect(unsettledTrans.failureClass).toBe('retryable');
    expect(unsettledTrans.aspect).toBeUndefined();
    expect(unsettledTrans.got).toBeUndefined();
    expect(unsettledTrans.decisionId).toBeUndefined();

    // 2. End-to-end AutomationDeliveryManager proof: rate_limited records aspect='rate_limited', unsettled records nothing
    const dir = mkdtempSync(join(tmpdir(), 'gv-wave5c-delivery-'));
    const log = new SqliteDecisionLog(join(dir, 'decisions.sqlite'));
    try {
      let scenario: 'rate_limited' | 'unsettled' | 'transient_network' = 'rate_limited';
      const recordingPort = withDecisionLog(
        makeFakeJudgmentPort((questions) => {
          const out: Record<string, unknown> = {};
          for (const [key, q] of Object.entries(questions)) {
            const spec = q as { readonly type?: string; readonly criteria?: Record<string, unknown> };
            if (spec.type === 'choice' && spec.criteria && !Array.isArray(spec.criteria)) {
              const keys = Object.keys(spec.criteria);
              const pick = keys.includes('unknown') ? 'unknown' : keys[0]!;
              const probs: Record<string, number> = {};
              for (const opt of keys) probs[opt] = opt === pick ? 0.45 : 0.55 / Math.max(1, keys.length - 1);
              out[key] = { type: 'choice', choice: pick, confidence: 0.45, probabilities: probs };
            } else if (key === 'rate_limited') {
              out[key] = { type: 'noul', noul: scenario === 'rate_limited' ? 0.99 : 0.01 };
            } else if (key === 'transient_network') {
              out[key] = { type: 'noul', noul: scenario === 'transient_network' ? 0.99 : 0.01 };
            } else {
              out[key] = { type: 'noul', noul: 0.01 };
            }
          }
          return out;
        }),
        log,
      );
      const prev = installJudgmentPort(recordingPort);
      try {
        const runScenario = async (mode: 'rate_limited' | 'unsettled' | 'transient_network', errMsg: string) => {
          scenario = mode;
          let tries = 0;
          const manager = new AutomationDeliveryManager({
            routeBindings: {
              start: async () => {},
              getBinding: () => undefined,
              captureReplyTarget: async () => {},
            } as never,
            deliveryRouter: {
              deliver: async () => {
                tries += 1;
                if (tries === 1) throw new Error(errMsg);
                return 'msg-ok';
              },
            } as never,
            retryPolicy: { maxAttempts: 2, delayMs: 0, maxDelayMs: 0, jitterMs: 0, strategy: 'fixed' },
          });
          await manager.deliverText(
            { id: `job-${mode}`, name: `Job ${mode}`, delivery: { mode: 'targets', targets: [], fallbackTargets: [], includeSummary: false, includeLinks: false } } as never,
            { id: `run-${mode}`, status: 'completed', target: {}, queuedAt: Date.now() } as never,
            'hello',
            [{ kind: 'webhook', address: 'https://hooks.example.test/a' }],
          );
        };

        await runScenario('rate_limited', 'slow down: rate limit bucket exceeded');
        await runScenario('unsettled', 'mysterious opaque upstream glitch');
        await runScenario('transient_network', 'temporary transport drop during handshake');

        const recordedChecks = log.query({ limit: 50 }).flatMap((entry) => {
          const t = truthOf(entry);
          return t ? t.checks.filter((c) => c.fixture === 'live:automation-delivery-retry') : [];
        });
        expect(recordedChecks.map((c) => c.aspect).sort()).toEqual(['rate_limited', 'transient_network']);
        expect(recordedChecks.every((c) => c.correct === true)).toBe(true);
      } finally {
        installJudgmentPort(prev);
      }
    } finally {
      log[Symbol.dispose]();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

const NEW_SWE_TASK_SOLUTIONS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'ts-strict-event-emitter': {
    'emitter.ts': `export type Listener<T> = (payload: T) => void;

export class TypedEmitter<Events extends Record<string, unknown>> {
  private readonly listeners = new Map<keyof Events, Set<Listener<unknown>>>();

  on<K extends keyof Events>(event: K, listener: Listener<Events[K]>): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set<Listener<unknown>>();
      this.listeners.set(event, set);
    }
    set.add(listener as Listener<unknown>);
    return () => this.off(event, listener);
  }

  once<K extends keyof Events>(event: K, listener: Listener<Events[K]>): () => void {
    const wrapper: Listener<Events[K]> = (payload) => {
      this.off(event, wrapper);
      listener(payload);
    };
    return this.on(event, wrapper);
  }

  off<K extends keyof Events>(event: K, listener: Listener<Events[K]>): void {
    const set = this.listeners.get(event);
    if (!set) return;
    set.delete(listener as Listener<unknown>);
    if (set.size === 0) this.listeners.delete(event);
  }

  emit<K extends keyof Events>(event: K, payload: Events[K]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const fn of [...set]) {
      if (!set.has(fn)) continue;
      fn(payload);
    }
  }

  listenerCount<K extends keyof Events>(event: K): number {
    return this.listeners.get(event)?.size ?? 0;
  }
}
`,
  },
  'ts-rate-limiter-sliding-window': {
    'limiter.ts': `export interface LimitDecision {
  readonly allowed: boolean;
  readonly remaining: number;
  readonly retryAfterMs: number;
}

export class SlidingWindowLimiter {
  private readonly hits = new Map<string, number[]>();
  private readonly lastSeen = new Map<string, number>();

  constructor(
    private readonly maxRequests: number,
    private readonly windowMs: number,
  ) {}

  allow(key: string, nowMs: number): LimitDecision {
    const prev = this.lastSeen.get(key);
    const effectiveNow = prev !== undefined && nowMs < prev ? prev : nowMs;
    this.lastSeen.set(key, effectiveNow);
    const cutoff = effectiveNow - this.windowMs;
    const recent = (this.hits.get(key) ?? []).filter((ts) => ts > cutoff);
    if (recent.length >= this.maxRequests) {
      this.hits.set(key, recent);
      const oldest = recent[0]!;
      return {
        allowed: false,
        remaining: 0,
        retryAfterMs: Math.max(1, oldest + this.windowMs - effectiveNow),
      };
    }
    recent.push(effectiveNow);
    this.hits.set(key, recent);
    return {
      allowed: true,
      remaining: Math.max(0, this.maxRequests - recent.length),
      retryAfterMs: 0,
    };
  }
}
`,
  },
  'ts-multi-file-di-refactor': {
    'service.ts': `import type { Result, TransferError } from './errors.ts';
import type { AccountStore } from './store.ts';

export interface TransferReceipt {
  readonly fromId: string;
  readonly toId: string;
  readonly amountCents: number;
  readonly fromBalanceCents: number;
  readonly toBalanceCents: number;
}

export class AccountService {
  constructor(private readonly store: AccountStore) {}

  transfer(fromId: string, toId: string, amountCents: number): Result<TransferReceipt, TransferError> {
    if (!Number.isInteger(amountCents) || amountCents <= 0) {
      return { ok: false, error: { code: 'INVALID_AMOUNT', message: 'Transfer amount must be a positive integer.' } };
    }
    if (fromId === toId) {
      return { ok: false, error: { code: 'SAME_ACCOUNT', message: 'Cannot transfer to the same account.' } };
    }
    const fromBal = this.store.getBalance(fromId);
    const toBal = this.store.getBalance(toId);
    if (fromBal === undefined || toBal === undefined) {
      return { ok: false, error: { code: 'NOT_FOUND', message: 'Source or destination account not found.' } };
    }
    if (fromBal < amountCents) {
      return { ok: false, error: { code: 'INSUFFICIENT_FUNDS', message: 'Insufficient funds.' } };
    }
    try {
      this.store.setBalance(fromId, fromBal - amountCents);
      try {
        this.store.setBalance(toId, toBal + amountCents);
      } catch (creditErr) {
        this.store.setBalance(fromId, fromBal);
        return {
          ok: false,
          error: { code: 'STORAGE_ERROR', message: creditErr instanceof Error ? creditErr.message : String(creditErr) },
        };
      }
    } catch (debitErr) {
      return {
        ok: false,
        error: { code: 'STORAGE_ERROR', message: debitErr instanceof Error ? debitErr.message : String(debitErr) },
      };
    }
    return {
      ok: true,
      value: {
        fromId,
        toId,
        amountCents,
        fromBalanceCents: fromBal - amountCents,
        toBalanceCents: toBal + amountCents,
      },
    };
  }
}
`,
  },
  'py-async-batch-coalescer': {
    'coalescer.py': `import asyncio
from typing import Awaitable, Callable, Dict, List, TypeVar

T = TypeVar("T")


class AsyncBatchCoalescer:
    def __init__(self, loader: Callable[[List[str]], Awaitable[Dict[str, T]]]) -> None:
        self._loader = loader
        self._pending: Dict[str, asyncio.Future[T]] = {}
        self._scheduled = False

    async def get(self, key: str) -> T:
        fut = self._pending.get(key)
        if fut is None:
            loop = asyncio.get_running_loop()
            fut = loop.create_future()
            self._pending[key] = fut
        if not self._scheduled:
            self._scheduled = True
            asyncio.get_running_loop().call_soon(lambda: asyncio.create_task(self._flush()))
        return await asyncio.shield(fut)

    async def _flush(self) -> None:
        batch = self._pending
        self._pending = {}
        self._scheduled = False
        keys = list(batch.keys())
        try:
            results = await self._loader(keys)
        except Exception as exc:
            for fut in batch.values():
                if not fut.done():
                    fut.set_exception(exc)
            return
        for k, fut in batch.items():
            if fut.done():
                continue
            if k in results:
                fut.set_result(results[k])
            else:
                fut.set_exception(KeyError(k))
`,
  },
  'py-timeseries-rollup': {
    'rollup.py': `from datetime import datetime, timedelta, timezone
import math
from typing import Dict, Iterable, List, Tuple


def rollup_hourly(
    events: Iterable[Tuple[str, float]],
    fill_gaps: bool = False,
) -> List[Tuple[str, float]]:
    totals: Dict[datetime, float] = {}
    for ts, val in events:
        if not isinstance(val, (int, float)) or not math.isfinite(val):
            continue
        parsed = datetime.fromisoformat(ts.replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        utc = parsed.astimezone(timezone.utc)
        bucket = utc.replace(minute=0, second=0, microsecond=0)
        totals[bucket] = totals.get(bucket, 0.0) + float(val)
    if not totals:
        return []
    keys = sorted(totals.keys())
    if fill_gaps:
        cur = keys[0]
        end = keys[-1]
        out: List[Tuple[str, float]] = []
        while cur <= end:
            out.append((cur.strftime("%Y-%m-%dT%H:00:00Z"), totals.get(cur, 0.0)))
            cur += timedelta(hours=1)
        return out
    return [(k.strftime("%Y-%m-%dT%H:00:00Z"), totals[k]) for k in keys]
`,
  },
  'py-dag-toposort-cycles': {
    'graph.py': `import heapq
from typing import Dict, List, Sequence, Set


class CycleError(ValueError):
    def __init__(self, cycle: List[str]) -> None:
        self.cycle = cycle
        super().__init__(f"Cycle detected: {' -> '.join(cycle)}")


def resolve_order(deps: Dict[str, Sequence[str]]) -> List[str]:
    nodes: Set[str] = set(deps.keys())
    for reqs in deps.values():
        nodes.update(reqs)
    dependents: Dict[str, List[str]] = {n: [] for n in nodes}
    indegree: Dict[str, int] = {n: 0 for n in nodes}
    for node, reqs in deps.items():
        seen_reqs = set()
        for req in reqs:
            if req in seen_reqs:
                continue
            seen_reqs.add(req)
            dependents[req].append(node)
            indegree[node] += 1
    heap = [n for n, deg in indegree.items() if deg == 0]
    heapq.heapify(heap)
    order: List[str] = []
    while heap:
        cur = heapq.heappop(heap)
        order.append(cur)
        for nxt in dependents[cur]:
            indegree[nxt] -= 1
            if indegree[nxt] == 0:
                heapq.heappush(heap, nxt)
    if len(order) == len(nodes):
        return order

    # Find exact closed cycle path
    state: Dict[str, int] = {}
    stack: List[str] = []
    pos: Dict[str, int] = {}

    def dfs(u: str) -> List[str] | None:
        state[u] = 1
        pos[u] = len(stack)
        stack.append(u)
        for v in deps.get(u, ()):
            if state.get(v, 0) == 1:
                return stack[pos[v]:] + [v]
            if state.get(v, 0) == 0:
                found = dfs(v)
                if found is not None:
                    return found
        stack.pop()
        del pos[u]
        state[u] = 2
        return None

    for n in sorted(nodes):
        if state.get(n, 0) == 0:
            cyc = dfs(n)
            if cyc is not None:
                raise CycleError(cyc)
    raise CycleError([])
`,
  },
  'sh-safe-backup-rotate': {
    'rotate.sh': `#!/bin/sh
set -eu

if [ "$#" -ne 2 ]; then
  echo "Usage: rotate.sh <backup_dir> <keep_count>" >&2
  exit 2
fi

DIR="$1"
KEEP="$2"

case "$KEEP" in
  ''|*[!0-9]*)
    echo "Invalid keep_count: $KEEP" >&2
    exit 1
    ;;
esac

if [ ! -d "$DIR" ]; then
  echo "Not a directory: $DIR" >&2
  exit 1
fi

set --
for f in "$DIR"/*.bak; do
  [ -e "$f" ] || continue
  set -- "$@" "$f"
done

count="$#"
if [ "$count" -le "$KEEP" ]; then
  exit 0
fi

# Positional params from shell glob are sorted ascending (oldest first);
# delete the first (count - KEEP) entries safely with quoting.
to_delete=$((count - KEEP))
i=0
for f in "$@"; do
  i=$((i + 1))
  if [ "$i" -le "$to_delete" ]; then
    rm -- "$f"
  fi
done
`,
  },
  'sh-env-template-render': {
    'render.sh': `#!/bin/sh
set -eu

TEMPLATE="$1"
PYTHONDONTWRITEBYTECODE=1 python3 - "$TEMPLATE" <<'PY'
import os, re, sys

text = open(sys.argv[1], "r", encoding="utf-8").read()
pattern = re.compile(r"\{\{([A-Za-z_][A-Za-z0-9_]*)\}\}")
missing = []

def repl(match: re.Match[str]) -> str:
    name = match.group(1)
    if name not in os.environ:
        missing.append(name)
        return match.group(0)
    return os.environ[name]

rendered = pattern.sub(repl, text)
if missing:
    sys.stderr.write(f"Missing required template variable(s): {', '.join(missing)}\\n")
    sys.exit(1)
sys.stdout.write(rendered)
PY
`,
  },
  'sql-ledger-migration': {
    'migrate.sql': `CREATE TABLE IF NOT EXISTS ledger_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  tx_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('debit', 'credit')),
  amount_cents INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_ledger_entries_unique
  ON ledger_entries (tx_id, account_id, direction);

INSERT OR IGNORE INTO ledger_entries (tx_id, account_id, direction, amount_cents)
SELECT tx_id, from_account, 'debit', CAST(ROUND(amount_dollars * 100.0) AS INTEGER)
FROM legacy_transactions;

INSERT OR IGNORE INTO ledger_entries (tx_id, account_id, direction, amount_cents)
SELECT tx_id, to_account, 'credit', CAST(ROUND(amount_dollars * 100.0) AS INTEGER)
FROM legacy_transactions;

DROP VIEW IF EXISTS account_balances;
CREATE VIEW account_balances AS
SELECT
  a.id AS account_id,
  COALESCE(
    SUM(CASE WHEN e.direction = 'credit' THEN e.amount_cents WHEN e.direction = 'debit' THEN -e.amount_cents ELSE 0 END),
    0
  ) AS balance_cents
FROM accounts a
LEFT JOIN ledger_entries e ON e.account_id = a.id
GROUP BY a.id;
`,
  },
  'yaml-ci-pipeline-debug': {
    'pipeline.py': `from itertools import product
from typing import Any, Dict, List


def _unquote(val: str) -> str:
    val = val.strip()
    if len(val) >= 2 and ((val[0] == '"' and val[-1] == '"') or (val[0] == "'" and val[-1] == "'")):
        return val[1:-1]
    return val


def _parse_restricted_yaml(text: str) -> Dict[str, Any]:
    lines = [
        (len(line) - len(line.lstrip(" ")), line.strip())
        for line in text.splitlines()
        if line.strip() and not line.strip().startswith("#")
    ]
    idx = 0

    def parse_block(min_indent: int) -> Any:
        nonlocal idx
        if idx >= len(lines):
            return {}
        indent, content = lines[idx]
        if content.startswith("- "):
            arr: List[Any] = []
            while idx < len(lines) and lines[idx][0] == indent and lines[idx][1].startswith("- "):
                arr.append(_unquote(lines[idx][1][2:]))
                idx += 1
            return arr
        obj: Dict[str, Any] = {}
        while idx < len(lines) and lines[idx][0] >= min_indent:
            cur_indent, cur = lines[idx]
            if cur_indent != indent or ":" not in cur:
                break
            key, rest = cur.split(":", 1)
            key = key.strip()
            rest = rest.strip()
            idx += 1
            if rest == "[]":
                obj[key] = []
            elif rest == "{}":
                obj[key] = {}
            elif rest:
                obj[key] = _unquote(rest)
            else:
                if idx < len(lines) and lines[idx][0] > cur_indent:
                    obj[key] = parse_block(lines[idx][0])
                else:
                    obj[key] = {}
        return obj

    parsed = parse_block(0)
    return parsed if isinstance(parsed, dict) else {}


def expand_pipeline(yaml_text: str) -> List[Dict[str, Any]]:
    doc = _parse_restricted_yaml(yaml_text)
    default_env: Dict[str, str] = dict((doc.get("defaults") or {}).get("env") or {})
    stages: Dict[str, Dict[str, Any]] = doc.get("stages") or {}

    for name, cfg in stages.items():
        for dep in cfg.get("needs") or []:
            if dep not in stages:
                raise ValueError(f"Stage '{name}' depends on unknown stage '{dep}'")

    state: Dict[str, int] = {}

    def check_cycle(stage: str) -> None:
        state[stage] = 1
        for dep in (stages[stage].get("needs") or []):
            if state.get(dep, 0) == 1:
                raise ValueError(f"Dependency cycle involving '{dep}'")
            if state.get(dep, 0) == 0:
                check_cycle(dep)
        state[stage] = 2

    for name in stages:
        if state.get(name, 0) == 0:
            check_cycle(name)

    jobs: List[Dict[str, Any]] = []
    for name, cfg in stages.items():
        base_env = dict(default_env)
        base_env.update(cfg.get("env") or {})
        needs = list(cfg.get("needs") or [])
        matrix = cfg.get("matrix") or {}
        if not matrix:
            jobs.append({"id": name, "stage": name, "env": base_env, "needs": needs})
        else:
            axis_names = sorted(matrix.keys())
            axis_values = [matrix[k] for k in axis_names]
            for combo in product(*axis_values):
                env = dict(base_env)
                pairs = []
                for k, v in zip(axis_names, combo):
                    env[k] = str(v)
                    pairs.append(f"{k}={v}")
                jobs.append({"id": f"{name}[{','.join(pairs)}]", "stage": name, "env": env, "needs": needs})
    return jobs
`,
  },
  'json-schema-config-migrate': {
    'migrate.ts': `export interface ConfigV3 {
  readonly version: 3;
  readonly server: {
    readonly host: string;
    readonly port: number;
  };
  readonly timeoutMs: number;
  readonly retry: {
    readonly maxAttempts: number;
    readonly backoffMs: number;
  };
  readonly logLevel: 'debug' | 'info' | 'warn' | 'error';
  readonly [extension: string]: unknown;
}

const KNOWN_LEVELS = new Set(['debug', 'info', 'warn', 'error']);

function validatePort(port: unknown): number {
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(\`Invalid port: \${String(port)}\`);
  }
  return port;
}

function validateTimeout(ms: unknown): number {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) {
    throw new Error(\`Invalid timeout: \${String(ms)}\`);
  }
  return ms;
}

function normalizeLogLevel(raw: unknown): ConfigV3['logLevel'] {
  const lower = typeof raw === 'string' ? raw.toLowerCase() : 'info';
  if (!KNOWN_LEVELS.has(lower)) {
    throw new Error(\`Invalid logLevel: \${String(raw)}\`);
  }
  return lower as ConfigV3['logLevel'];
}

export function migrateConfig(input: Record<string, unknown>): ConfigV3 {
  const version = input['version'];
  if (version !== 1 && version !== 2 && version !== 3) {
    throw new Error(\`Unsupported config version: \${String(version)}\`);
  }
  const clone: Record<string, unknown> = structuredClone(input);

  if (version === 1) {
    const host = typeof clone['host'] === 'string' && clone['host'].length > 0 ? clone['host'] : '127.0.0.1';
    const port = validatePort(clone['port'] ?? 8080);
    const timeoutSec = clone['timeoutSec'] ?? 30;
    if (typeof timeoutSec !== 'number' || !Number.isFinite(timeoutSec) || timeoutSec < 0) {
      throw new Error(\`Invalid timeoutSec: \${String(timeoutSec)}\`);
    }
    delete clone['host'];
    delete clone['port'];
    delete clone['timeoutSec'];
    clone['version'] = 2;
    clone['server'] = { host, port };
    clone['timeoutMs'] = timeoutSec * 1000;
  }

  if (clone['version'] === 2) {
    const retries = clone['retries'] ?? 1;
    if (typeof retries !== 'number' || !Number.isInteger(retries) || retries < 1) {
      throw new Error(\`Invalid retries: \${String(retries)}\`);
    }
    delete clone['retries'];
    clone['version'] = 3;
    clone['retry'] = { maxAttempts: retries, backoffMs: 250 };
  }

  const server = clone['server'] as Record<string, unknown> | undefined;
  if (!server || typeof server !== 'object') throw new Error('Missing server config');
  const host = typeof server['host'] === 'string' && server['host'].length > 0 ? server['host'] : '127.0.0.1';
  const port = validatePort(server['port'] ?? 8080);
  const timeoutMs = validateTimeout(clone['timeoutMs']);
  const retryRaw = clone['retry'] as Record<string, unknown> | undefined;
  if (!retryRaw || typeof retryRaw !== 'object') throw new Error('Missing retry config');
  const maxAttempts = Number(retryRaw['maxAttempts']);
  const backoffMs = Number(retryRaw['backoffMs']);
  const logLevel = normalizeLogLevel(clone['logLevel']);

  const extensions: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(clone)) {
    if (!['version', 'server', 'timeoutMs', 'retry', 'logLevel'].includes(k)) {
      extensions[k] = v;
    }
  }
  return {
    ...extensions,
    version: 3,
    server: { host, port },
    timeoutMs,
    retry: { maxAttempts, backoffMs },
    logLevel,
  };
}
`,
  },
  'multi-file-cache-invalidation': {
    'tags.ts': `export class TagIndex {
  private readonly tagToKeys = new Map<string, Set<string>>();
  private readonly keyToTags = new Map<string, Set<string>>();

  setKeyTags(key: string, tags: readonly string[]): void {
    this.removeKey(key);
    if (tags.length === 0) return;
    const keyTags = new Set<string>(tags);
    this.keyToTags.set(key, keyTags);
    for (const tag of keyTags) {
      let set = this.tagToKeys.get(tag);
      if (!set) {
        set = new Set<string>();
        this.tagToKeys.set(tag, set);
      }
      set.add(key);
    }
  }

  removeKey(key: string): void {
    const existing = this.keyToTags.get(key);
    if (!existing) return;
    for (const tag of existing) {
      const set = this.tagToKeys.get(tag);
      if (set) {
        set.delete(key);
        if (set.size === 0) this.tagToKeys.delete(tag);
      }
    }
    this.keyToTags.delete(key);
  }

  keysForTag(tag: string): string[] {
    return [...(this.tagToKeys.get(tag) ?? [])];
  }

  deleteTag(tag: string): void {
    const keys = this.keysForTag(tag);
    for (const key of keys) {
      this.removeKey(key);
    }
    this.tagToKeys.delete(tag);
  }
}
`,
    'cache.ts': `import { TagIndex } from './tags.ts';

export class TaggedCache<V> {
  private readonly entries = new Map<string, V>();
  private readonly tags = new TagIndex();

  get(key: string): V | undefined {
    return this.entries.get(key);
  }

  set(key: string, value: V, tags: readonly string[] = []): void {
    this.entries.set(key, value);
    this.tags.setKeyTags(key, tags);
  }

  delete(key: string): boolean {
    this.tags.removeKey(key);
    return this.entries.delete(key);
  }

  invalidateTag(tag: string): number {
    const keys = this.tags.keysForTag(tag);
    for (const key of keys) {
      this.entries.delete(key);
    }
    this.tags.deleteTag(tag);
    return keys.length;
  }

  size(): number {
    return this.entries.size;
  }
}
`,
    'repo.ts': `import { TaggedCache } from './cache.ts';

export interface Item {
  readonly id: string;
  readonly name: string;
  readonly category: string;
}

export class ItemRepository {
  private readonly store = new Map<string, Item>();
  private readonly cache = new TaggedCache<unknown>();
  public dbReads = 0;

  constructor(initial: readonly Item[]) {
    for (const item of initial) {
      this.store.set(item.id, item);
    }
  }

  getById(id: string): Item | undefined {
    const key = \`item:\${id}\`;
    const cached = this.cache.get(key) as Item | undefined;
    if (cached) return cached;
    this.dbReads += 1;
    const item = this.store.get(id);
    if (item) this.cache.set(key, item, [\`item:\${id}\`, \`cat:\${item.category}\`]);
    return item;
  }

  listByCategory(category: string): Item[] {
    const key = \`list:\${category}\`;
    const cached = this.cache.get(key) as Item[] | undefined;
    if (cached) return cached;
    this.dbReads += 1;
    const list = [...this.store.values()].filter((it) => it.category === category);
    this.cache.set(key, list, [\`cat:\${category}\`]);
    return list;
  }

  update(id: string, patch: Partial<Omit<Item, 'id'>>): Item | undefined {
    const existing = this.store.get(id);
    if (!existing) return undefined;
    const next: Item = { ...existing, ...patch };
    this.store.set(id, next);
    this.cache.invalidateTag(\`item:\${id}\`);
    this.cache.invalidateTag(\`cat:\${existing.category}\`);
    if (next.category !== existing.category) {
      this.cache.invalidateTag(\`cat:\${next.category}\`);
    }
    return next;
  }
}
`,
  },
};

describe('Wave 5C #15: Eval telemetry preservation, fail-closed shell verifier & multi-language SWE tasks', () => {
  test('taskSuiteAsEvalSuite preserves input/output/cached tokens, costUsd, and turn observations', () => {
    const taskResult: TaskSuiteResult = {
      suiteDir: '/tmp/suite',
      passed: true,
      total: 1,
      passedCount: 1,
      results: [
        {
          taskId: 'ts-strict-event-emitter',
          passed: true,
          sessionCompleted: true,
          verifierPassed: true,
          verifierOutput: '',
          reason: 'session completed and verification passed',
          durationMs: 250,
          telemetry: {
            inputTokens: 1200,
            outputTokens: 350,
            cachedInputTokens: 600,
            costUsd: 0.0145,
            turns: 3,
            toolCalls: 5,
          },
        },
      ],
    };
    const evalSuite = taskSuiteAsEvalSuite('eval/tasks', taskResult, 1_700_000_000_000);
    expect(evalSuite.results.length).toBe(1);
    const raw = evalSuite.results[0]!.raw;
    expect(raw.tokens).toEqual({ input: 1200, output: 350, cached: 600 });
    expect(raw.costUsd).toBe(0.0145);
    expect(raw.observations?.['cachedInputTokens']).toBe(600);
    expect(raw.observations?.['turns']).toBe(3);
    expect(raw.observations?.['toolCalls']).toBe(5);
  });

  test('default shell verifier fails closed when containment is unavailable unless allowUnsafeHostVerifier is explicitly enabled', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-verifier-failclosed-'));
    try {
      const verifyScript = join(dir, 'verify.sh');
      writeFileSync(verifyScript, '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });

      const seenContainments: Array<{ readonly boundary: string; readonly network: string }> = [];
      const unavailableVerifier = createShellVerifier({
        runContainedImpl: async (spawn) => {
          seenContainments.push({ boundary: spawn.containment.boundary, network: spawn.containment.network });
          if (spawn.containment.boundary === 'required') {
            throw new ContainmentUnavailableError('No bubblewrap available on host.', 'Install bubblewrap.');
          }
          return { exitCode: 0, stdout: 'ok', stderr: '', applied: { backend: 'host', network: 'on' } };
        },
      });

      const defaultVerdict = await unavailableVerifier({
        taskId: 'demo-task',
        taskDir: dir,
        verifyScript,
        verifyDir: dir,
      });
      expect(defaultVerdict.passed).toBe(false);
      expect(defaultVerdict.output).toContain('containment unavailable');
      expect(seenContainments[0]).toEqual({ boundary: 'required', network: 'off' });

      // Defensively fails closed even if a runner unexpectedly reports backend === 'host' without opt-in
      const sneakyHostVerifier = createShellVerifier({
        runContainedImpl: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', applied: { backend: 'host', network: 'on' } }),
      });
      const sneakyVerdict = await sneakyHostVerifier({
        taskId: 'demo-task',
        taskDir: dir,
        verifyScript,
        verifyDir: dir,
      });
      expect(sneakyVerdict.passed).toBe(false);
      expect(sneakyVerdict.output).toContain('containment unavailable');

      // Explicit opt-in allows uncontained host fallback and annotates output
      const optInVerdict = await unavailableVerifier({
        taskId: 'demo-task',
        taskDir: dir,
        verifyScript,
        verifyDir: dir,
        allowUnsafeHostVerifier: true,
      });
      expect(optInVerdict.passed).toBe(true);
      expect(optInVerdict.output).toContain('allowUnsafeHostVerifier=true');
      expect(seenContainments[1]).toEqual({ boundary: 'host-allowed', network: 'on' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('all 12 new multi-language SWE eval tasks load cleanly and pass their real verifiers when solved', async () => {
    const suiteDir = resolve(import.meta.dir, '../eval/tasks');
    const discovered = discoverTasks(suiteDir);
    const ids = new Set(discovered.map((t) => t.definition.id));
    expect(discovered.length).toBeGreaterThanOrEqual(27);
    for (const taskId of Object.keys(NEW_SWE_TASK_SOLUTIONS)) {
      expect(ids.has(taskId), `missing task ${taskId}`).toBe(true);
    }

    // Copy only the 12 new tasks into a scratch suite and apply their reference solutions
    const scratch = mkdtempSync(join(tmpdir(), 'gv-wave5c-eval-solve-'));
    try {
      const sourceSubset = join(scratch, 'source');
      const workSubset = join(scratch, 'work');
      for (const taskId of Object.keys(NEW_SWE_TASK_SOLUTIONS)) {
        cpSync(join(suiteDir, taskId), join(sourceSubset, taskId), { recursive: true });
        cpSync(join(suiteDir, taskId), join(workSubset, taskId), { recursive: true });
      }
      const res = await runTaskSuite(workSubset, {
        sourceDir: sourceSubset,
        // The fail-closed containment check is proven in the preceding test; this
        // test validates the 12 checked-in reference solutions even on CI runners
        // without bubblewrap installed.
        allowUnsafeHostVerifier: true,
        executor: async (ctx) => {
          const files = NEW_SWE_TASK_SOLUTIONS[ctx.taskId];
          if (!files) return { completed: false, summary: 'no solution' };
          for (const [relPath, content] of Object.entries(files)) {
            writeFileSync(join(ctx.taskDir, relPath), content, 'utf-8');
          }
          return {
            completed: true,
            summary: 'applied reference solution',
            telemetry: { inputTokens: 500, outputTokens: 200, cachedInputTokens: 250, costUsd: 0.005 },
          };
        },
      });
      expect(res.total).toBe(12);
      for (const r of res.results) {
        expect(r.passed, `task ${r.taskId} failed verification: ${r.verifierOutput}`).toBe(true);
      }
      expect(res.passed).toBe(true);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test('ts-strict-event-emitter verifier tolerates comments mentioning "any" while rejecting TypeScript any type usage', () => {
    const taskDir = resolve(import.meta.dir, '../eval/tasks/ts-strict-event-emitter');
    const scratch = mkdtempSync(join(tmpdir(), 'gv-wave5c-emitter-verify-'));
    try {
      cpSync(taskDir, scratch, { recursive: true });
      const baseSolution = NEW_SWE_TASK_SOLUTIONS['ts-strict-event-emitter']!['emitter.ts']!;
      const runVerify = (code: string) => {
        writeFileSync(join(scratch, 'emitter.ts'), code, 'utf-8');
        return Bun.spawnSync(['bash', './verify.sh'], { cwd: scratch, stdout: 'pipe', stderr: 'pipe' });
      };

      // Valid solution with comments mentioning "any" must pass
      const withComments = `// ignore any removed listener\n/* handles any re-entrant emit safely */\n${baseSolution}`;
      const commentRun = runVerify(withComments);
      expect(commentRun.exitCode, commentRun.stderr.toString()).toBe(0);

      // Solution using ": any" must fail
      const withColonAny = `${baseSolution}\nexport const leak: any = 1;\n`;
      expect(runVerify(withColonAny).exitCode).not.toBe(0);

      // Solution using "as any" must fail
      const withAsAny = baseSolution.replace('as Listener<unknown>', 'as any');
      expect(runVerify(withAsAny).exitCode).not.toBe(0);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
