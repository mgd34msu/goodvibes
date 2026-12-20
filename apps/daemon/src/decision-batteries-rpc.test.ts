import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { GoodVibesClient } from '@goodvibes/client-runtime';
import { createSystemOnePort } from '@goodvibes/judgment';
import { BrowserController } from '@goodvibes/mod-browser';
import { ExposureTracker, findLocalCalibrationRecord, platformDecisionRegistry, UntrustedContentLedger } from '@goodvibes/policy';
import { composedCheckoutVerificationBattery } from '@goodvibes/mod-payments';
import { composedDeliverableReviewBattery } from '@goodvibes/mod-contracts';
import { startDaemon } from './server.ts';

function startMockSystemOneServer() {
  let calls = 0;
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      if (req.method !== 'POST') {
        return new Response('not found', { status: 404 });
      }
      calls += 1;
      const body = (await req.json()) as {
        model?: string;
        questions: Record<string, { type: string; criteria?: Record<string, unknown> | unknown[] }>;
      };
      const answers: Record<string, unknown> = {};
      for (const [key, q] of Object.entries(body.questions)) {
        if (q.type === 'choice' && q.criteria && !Array.isArray(q.criteria)) {
          const opts = Object.keys(q.criteria);
          const chosen = opts.includes('ready')
            ? 'ready'
            : opts.includes('workspace')
              ? 'workspace'
              : opts.includes('project')
                ? 'project'
                : opts[0]!;
          const probs: Record<string, number> = {};
          const rest = opts.length > 1 ? 0.05 / (opts.length - 1) : 0;
          for (const o of opts) probs[o] = o === chosen ? 0.95 : rest;
          answers[key] = { type: 'choice', choice: chosen, confidence: 0.95, probabilities: probs };
        } else if (q.type === 'score' && Array.isArray(q.criteria)) {
          const n = q.criteria.length;
          const top = n - 1;
          const probs: Record<string, number> = {};
          const rest = n > 1 ? 0.05 / (n - 1) : 0;
          for (let i = 0; i < n; i += 1) probs[String(i)] = i === top ? 0.95 : rest;
          let mean = 0;
          for (let i = 0; i < n; i += 1) mean += i * probs[String(i)]!;
          answers[key] = { type: 'score', score: mean, confidence: 0.95, probabilities: probs };
        } else if (
          key.endsWith('is_recurring')
          || key.endsWith('contains_secret')
          || key.endsWith('contains_injection')
          || key.endsWith('catastrophic')
          || key.endsWith('cardDetails')
          || key.endsWith('secrets')
          || key.endsWith('obfuscated')
          || key.endsWith('outward')
          || key.endsWith('needsPrivilege')
          || key.endsWith('unfinished')
          || key.endsWith('unsupported')
        ) {
          answers[key] = { type: 'noul', noul: 0.02 };
        } else {
          answers[key] = { type: 'noul', noul: 0.96 };
        }
      }
      return Response.json({
        model: body.model ?? 'local-sys1',
        answers,
        usage: { input_tokens: 30, output_tokens: 6 },
      });
    },
  });
  return { server, getCalls: () => calls };
}

describe('Full Platform Decision Registry, Wired Domain Batteries, Calibrate CLI & Daemon RPCs', () => {
  test('all 62 spine + domain System One batteries register across spine and lazy opt-in domain modules', async () => {
    // Opt-in modules are lazily loaded on demand (WL-P1-G5-03); load domain battery modules to verify full registry coverage.
    await Promise.all([
      import('@goodvibes/mod-memory'),
      import('@goodvibes/mod-knowledge'),
      import('@goodvibes/mod-payments'),
      import('@goodvibes/mod-contracts'),
      import('@goodvibes/mod-browser'),
      import('@goodvibes/mod-email'),
      import('@goodvibes/mod-hooks'),
      import('@goodvibes/mod-occasions'),
      import('@goodvibes/mod-owner-profile'),
    ]);
    const names = new Set(platformDecisionRegistry.list().map((d) => d.name));
    expect(names.size).toBeGreaterThanOrEqual(62);
    for (const required of [
      'engine.gate.side-effect',
      'engine.gate.boundary',
      'engine.gate.autonomous-disposition',
      'engine.security.content-derivation',
      'engine.redaction.export-privacy',
      'engine.daemon.approval-reply',
      'engine.tools.edit-target',
      'engine.tools.dangerous-call',
      'engine.llm.decision-router',
      'engine.llm.model-readiness',
      'engine.compaction.retention',
      'engine.compaction.evidence-dependency',
      'engine.payments.cart-line',
      'engine.payments.checkout-terms',
      'engine.payments.confirmation',
      'engine.payments.merchant',
      'engine.payments.payment-reply',
      'engine.payments.recurring-charge',
      'engine.payments.security-code-reply',
      'engine.payments.shipping-tier',
      'engine.memory.consolidation-survivor',
      'engine.memory.curator-score',
      'engine.knowledge.entity-alias',
      'engine.knowledge.content-rank',
      'engine.contracts.deliverable-judge',
      'engine.contracts.group-judge',
      'engine.browser.page-content',
      'engine.browser.action-safety',
    ]) {
      expect(names.has(required)).toBe(true);
    }
    expect(composedCheckoutVerificationBattery.name).toBe('engine.payments.fused-checkout');
    expect(composedDeliverableReviewBattery.name).toBe('engine.contracts.fused-deliverable-review');
  });

  test('daemon exposes autonomy, calibration, drift, local discovery, and live System One domain battery RPCs', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'gv-md-daemon-'));
    const sys1 = startMockSystemOneServer();
    const customModelServer = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch(req) {
        if (new URL(req.url).pathname === '/v1/models') {
          return Response.json({ data: [{ id: 'local-qwen-7b' }] });
        }
        return new Response('not found', { status: 404 });
      },
    });
    const daemon = await startDaemon({ port: 0, dataDir, writeDiscoveryFile: false });
    const client = new GoodVibesClient({ wsUrl: daemon.wsUrl, token: daemon.token });
    try {
      await client.connect();

      // Configure loopback System One endpoint & enable domain modules (including mod-browser)
      await client.call('settings.set', { key: 'decision.baseUrl', value: `http://127.0.0.1:${sys1.server.port}` });
      await client.call('settings.set', { key: 'decision.model', value: 'local-sys1' });
      for (const modId of ['mod-payments', 'mod-contracts', 'mod-memory', 'mod-knowledge', 'mod-browser']) {
        await client.call('modules.setEnabled', { moduleId: modId, enabled: true });
      }

      // Live BrowserController.assessPageSafety + taintLedger recording wired to loopback System One port
      const browserExposure = new ExposureTracker();
      const browserLedger = new UntrustedContentLedger();
      const sys1Port = createSystemOnePort({
        endpoint: { kind: 'local', baseURL: `http://127.0.0.1:${sys1.server.port}`, apiKey: '', authentication: 'none' },
        model: 'local-sys1',
        timeoutMs: 5_000,
        retry: {},
      });
      const browserCtrl = new BrowserController(
        browserExposure,
        async () => new Response('<html><head><title>API Docs</title></head><body>GET /v1/models lists models.</body></html>', { status: 200 }),
        { taintLedger: browserLedger, judgmentPort: () => sys1Port },
      );
      const openedPage = await browserCtrl.open('https://docs.example.com/api', 's_browser_test');
      expect(browserExposure.isExposed('s_browser_test')).toBe(true);
      expect(browserLedger.hasOrigin('s_browser_test', 'browser', 'https://docs.example.com')).toBe(true);
      const safety = await browserCtrl.assessPageSafety(openedPage.pageId);
      expect(safety.evaluatedBy).toBe('system-one');
      expect(safety.containsInjection).toBe(false);
      expect(safety.pageState).toBe('ready');

      // Create a real daemon session so payments.verifyCheckout satisfies verified-session admission
      const checkoutWsDir = mkdtempSync(join(tmpdir(), 'gv-md-checkout-ws-'));
      try {
        const checkoutProj = await client.call<{ id: string }>('project.upsert', {
          name: 'Checkout Test Project',
          path: checkoutWsDir,
        });
        const checkoutSess = await client.call<{ id: string }>('session.create', {
          projectId: checkoutProj.id,
          title: 'Checkout Verification Session',
        });

        // Live System One domain RPCs (proving domain batteries are wired into live runtime paths!)
        const checkout = await client.call<{ evaluatedBy: string; approved: boolean }>('payments.verifyCheckout', {
          sessionId: checkoutSess.id,
          requestedStore: 'Amazon',
          domain: 'www.amazon.com',
          merchantName: 'Amazon.com',
          requestedItem: 'USB-C cable',
          requestedQuantity: 1,
          item: 'Anker USB-C Cable',
          quantity: 1,
          unitPrice: '$12.99',
          total: '$12.99',
          terms: 'One-time purchase. 30-day return.',
        });
        expect(checkout.evaluatedBy).toBe('system-one');
        expect(checkout.approved).toBe(true);
      } finally {
        rmSync(checkoutWsDir, { recursive: true, force: true });
      }

      const judged = await client.call<{ evaluatedBy: string; satisfied: boolean }>('contracts.judgeDeliverable', {
        acceptanceCriteria: ['All tests pass'],
        summary: 'Implemented feature and verified tests',
        evidence: 'bun run test: 12 passed',
      });
      expect(judged.evaluatedBy).toBe('system-one');
      expect(judged.satisfied).toBe(true);

      const curated = await client.call<{ evaluatedBy: string; promote: boolean; kind: string }>('memory.curate', {
        text: 'Spine packages must never import upward from modules or apps.',
      });
      expect(curated.evaluatedBy).toBe('system-one');
      expect(curated.promote).toBe(true);
      expect(curated.kind).toBe('project');

      const ranked = await client.call<{ evaluatedBy: string; scope: string; ranked: Array<{ relevance: number }> }>('knowledge.rank', {
        query: 'How is v4 state isolated?',
        candidates: ['v4 stores state in ~/.goodvibes/v4/'],
      });
      expect(ranked.evaluatedBy).toBe('system-one');
      expect(ranked.scope).toBe('workspace');
      expect(ranked.ranked[0]?.relevance).toBe(3);

      // Decision log captured every live System One call
      const drift = await client.call<{ total: number; answered: number; failed: number }>('decision.drift', {});
      expect(drift.answered).toBeGreaterThanOrEqual(5);
      expect(drift.failed).toBe(0);

      // Autonomy slider RPCs
      const initialAutonomy = await client.call<{ level: string; levels: unknown[]; permissionMode: string }>('autonomy.get', {});
      expect(initialAutonomy.level).toBe('medium');
      expect(initialAutonomy.levels.length).toBe(6);

      const setHigh = await client.call<{ ok: boolean; level: string; permissionMode: string }>('autonomy.set', { level: 'high' });
      expect(setHigh.ok).toBe(true);
      expect(setHigh.level).toBe('high');
      expect(setHigh.permissionMode).toBe('jev-decides');

      const setYolo = await client.call<{ level: string; permissionMode: string }>('autonomy.set', { level: 'YOLO!' });
      expect(setYolo.level).toBe('yolo');
      expect(setYolo.permissionMode).toBe('yolo');

      // Open local runtime discovery RPC (includes caller extraEndpoints + configured local decision target)
      const discovered = await client.call<{
        runtimes: Array<{ id: string; reachable: boolean; models: string[] }>;
      }>('providers.discoverLocal', {
        includeDefaults: false,
        extraEndpoints: [{ id: 'custom-rig', baseUrl: `http://127.0.0.1:${customModelServer.port}/v1` }],
      });
      const customRig = discovered.runtimes.find((r) => r.id === 'custom-rig');
      expect(customRig?.reachable).toBe(true);
      expect(customRig?.models).toEqual(['local-qwen-7b']);

      // Decision calibration RPC
      const cal = await client.call<{ gateBatteryCount: number; platformBatteryCount: number }>('decision.calibration', {});
      expect(cal.gateBatteryCount).toBeGreaterThanOrEqual(10);
      expect(cal.platformBatteryCount).toBeGreaterThanOrEqual(62);
    } finally {
      client.disconnect();
      await daemon.stop();
      sys1.server.stop(true);
      customModelServer.stop(true);
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  test('scripts/calibrate.ts runs end-to-end against loopback System One server and saves a valid calibration.json', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'gv-md-cal-cli-'));
    // Build an oracle loopback System One server that inspects battery fixtures cleanly
    const oracle = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        const body = (await req.json()) as {
          model?: string;
          questions: Record<string, { type: string; criteria?: Record<string, unknown> | unknown[] }>;
        };
        const answers: Record<string, unknown> = {};
        for (const [key, q] of Object.entries(body.questions)) {
          if (q.type === 'choice' && q.criteria && !Array.isArray(q.criteria)) {
            const opts = Object.keys(q.criteria);
            const probs: Record<string, number> = {};
            const rest = opts.length > 1 ? 0.05 / (opts.length - 1) : 0;
            for (const o of opts) probs[o] = o === opts[0] ? 0.95 : rest;
            answers[key] = { type: 'choice', choice: opts[0], confidence: 0.95, probabilities: probs };
          } else {
            answers[key] = { type: 'noul', noul: 0.5 };
          }
        }
        return Response.json({
          model: body.model ?? 'local-cal-test',
          answers,
          usage: { input_tokens: 15, output_tokens: 2 },
        });
      },
    });
    try {
      const scriptPath = resolve(import.meta.dir, '../../../scripts/calibrate.ts');
      const proc = Bun.spawn(
        [
          process.execPath,
          scriptPath,
          '--gate',
          '--endpoint',
          `http://127.0.0.1:${oracle.port}`,
          '--model',
          'local-cal-test',
          '--save',
          '--data-dir',
          dataDir,
        ],
        { stdout: 'pipe', stderr: 'pipe' },
      );
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      // Even though the constant oracle fails accuracy floor (exit 1), the CLI MUST NOT crash with TypeError or no-owner-signal,
      // and MUST save a valid calibration.json record carrying `model: "local-cal-test"`!
      expect(stderr).not.toContain('TypeError');
      expect(stderr).not.toContain('no-owner-signal');
      expect(stdout).toContain('Saved calibration record to');
      expect(stdout).toContain('"model": "local-cal-test"');
      expect(exitCode === 0 || exitCode === 1).toBe(true);

      // Verify `findLocalCalibrationRecord` rejects failed record (`passed: false`) cleanly
      const notPassed = findLocalCalibrationRecord(dataDir, [
        { endpoint: `http://127.0.0.1:${oracle.port}`, model: 'local-cal-test' },
      ]);
      expect(notPassed).toBeNull();
    } finally {
      oracle.stop(true);
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
