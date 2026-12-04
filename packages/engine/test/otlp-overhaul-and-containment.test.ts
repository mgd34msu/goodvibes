// Proves: Telemetry never transmits anything unless the user configures an OTLP endpoint, and when configured exports live platformMeter metrics and redacted trace-correlated logs.
// Red when: Telemetry defaults to a remote endpoint, drops live platformMeter counters on shutdown, leaks raw credentials in OTLP logs, or recurses on exporter logs.
// Proves: W3C traceparent and tracestate propagate natively across transport-core and daemon spans without requiring @opentelemetry/api.
// Red when: injectTraceparent returns empty with an active GoodVibes span, malformed traceparent headers are accepted, or child spans fail to inherit traceId and parentSpanId.
// Proves: OAuth RFC 9207 issuer checks, HTML transcript redaction, plugin hook disclosure notices, OS-aware MCP sandbox auto containment, and inline per-line diffing enforce their contracts.
// Red when: Missing Google iss bypasses loopback verification, HTML export leaks secrets, hook plugins hide risk notices, MCP isolation defaults off or exposes docker.sock, or inline diff rewrites unchanged frames.

import { afterEach, describe, expect, test } from 'bun:test';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  createTelemetryProvider,
  extractTraceContextFromHeaders,
  formatTraceparent,
  OtlpLogExporter,
  otlpFromEnvironment,
  parseTraceparent,
  RuntimeTracer,
  withActiveSpan,
  withActiveTraceContext,
} from '../platform/src/platform/runtime/telemetry/index.js';
import {
  codemodeRunsTotal,
  jevDecisionsTotal,
  mcpHttpRequestsTotal,
  resetMetrics,
  sandboxEgressTotal,
} from '../platform/src/platform/runtime/metrics.js';
import { injectTraceparent, injectTraceparentAsync } from '../transport-core/src/otel.js';
import { logger } from '../platform/src/platform/utils/logger.js';
import { syntheticCredential } from '../platform/src/platform/utils/fixture-credentials.js';
import { classifyLoopbackRedirect } from '../platform/src/platform/google/oauth-loopback.js';
import { completeAuthCodeFlow, readPastedAuthorization } from '../platform/src/platform/calendar/oauth-flow.js';
import { GOOGLE_PROFILE, resolveClientConfig } from '../platform/src/platform/calendar/oauth-providers.js';
import { formatTranscript } from '../terminal-shell/src/session-export-format.js';
import { inspectPluginCapabilityDisclosure } from '../platform/src/platform/runtime/plugins/manifest.js';
import { pluginTrustConfirmation } from '../terminal-shell/src/plugin-trust-command.js';
import { getSandboxConfigSnapshot } from '../platform/src/platform/runtime/sandbox/manager.js';
import { sandboxCommandWrapper } from '../platform/src/platform/runtime/sandbox/backend.js';
import { InlineViewportRenderer } from '../terminal-shell/src/renderer/inline-renderer.js';

interface RecordedRequest {
  readonly path: string;
  readonly body: string;
}

async function startLoopbackCollector(): Promise<{
  readonly baseUrl: string;
  readonly requests: RecordedRequest[];
  close(): Promise<void>;
}> {
  const requests: RecordedRequest[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (chunk: string) => { body += chunk; });
    req.on('end', () => {
      requests.push({ path: req.url ?? '/', body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

afterEach(() => {
  resetMetrics();
});

describe('User-only OTLP telemetry overhaul', () => {
  test('never configures remote export when user sets no collector endpoint, and exports live platformMeter metrics + redacted logs to user collector', async () => {
    // 1. Strict user-only privacy: empty env + empty config => undefined (zero phone-home).
    expect(otlpFromEnvironment({}, { get: () => '' })).toBeUndefined();
    expect(
      otlpFromEnvironment(
        {},
        { get: (k: string) => (k === 'telemetry.otlpLogsEnabled' ? true : '') },
      ),
    ).toBeUndefined();

    // 2. When the user points at their own loopback collector, live platformMeter
    //    metrics + redacted trace-correlated logs flush cleanly on shutdown.
    const collector = await startLoopbackCollector();
    try {
      const secret = syntheticCredential('sk-', 'otlp-log-secret', 32);
      const flags = { isEnabled: () => true };
      const configMap: Record<string, unknown> = {
        'telemetry.otlpEndpoint': collector.baseUrl,
        'telemetry.otlpLogsEnabled': true,
        'telemetry.otlpServiceName': 'goodvibes-user-box',
        'telemetry.otlpMetricsIntervalMs': 60_000,
      };
      const resolved = otlpFromEnvironment({}, { get: (k: string) => configMap[k] });
      expect(resolved?.endpoint).toBe(`${collector.baseUrl}/v1/traces`);
      expect(resolved?.metricsEndpoint).toBe(`${collector.baseUrl}/v1/metrics`);
      expect(resolved?.logsEndpoint).toBe(`${collector.baseUrl}/v1/logs`);
      expect(resolved?.serviceName).toBe('goodvibes-user-box');

      const provider = createTelemetryProvider(undefined, {
        featureFlags: flags,
        otlp: resolved,
      });

      jevDecisionsTotal.add(1, { decision_site: 'test.site', outcome: 'judged' });
      sandboxEgressTotal.add(2, { egress_action: 'deny' });
      codemodeRunsTotal.add(1, { outcome: 'success' });
      mcpHttpRequestsTotal.add(1, { mcp_method: 'POST', status_class: '2xx' });

      const rootSpan = provider.tracer.startSpan('user.turn');
      withActiveSpan(rootSpan, () => {
        logger.info(`Operator debug line containing ${secret}`, { token: secret });
      });
      rootSpan.end();

      await provider.shutdown();

      const metricReqs = collector.requests.filter((r) => r.path === '/v1/metrics');
      expect(metricReqs.length).toBeGreaterThan(0);
      const metricPayload = metricReqs.map((r) => r.body).join('\n');
      expect(metricPayload).toContain('jev.decisions.total');
      expect(metricPayload).toContain('sandbox.egress.total');
      expect(metricPayload).toContain('codemode.runs.total');
      expect(metricPayload).toContain('mcp.http.requests.total');

      const logReqs = collector.requests.filter((r) => r.path === '/v1/logs');
      expect(logReqs.length).toBeGreaterThan(0);
      const logPayload = logReqs.map((r) => r.body).join('\n');
      expect(logPayload).toContain('Operator debug line');
      expect(logPayload).not.toContain(secret);
      expect(logPayload).toContain(rootSpan.spanContext.traceId);
      expect(logPayload).toContain(rootSpan.spanContext.spanId);

      // Direct log exporter skips exporter self-diagnostic prefixes (non-recursion).
      const directLogExporter = new OtlpLogExporter({ endpoint: collector.baseUrl });
      const beforeCount = collector.requests.length;
      directLogExporter.record({ timestampMs: Date.now(), level: 'WARN', message: '[OtlpExporter] self failure' });
      await directLogExporter.shutdown();
      expect(collector.requests.length).toBe(beforeCount);
    } finally {
      await collector.close();
    }
  });

  test('propagates W3C traceparent and tracestate natively through transport-core and links child spans', async () => {
    expect(parseTraceparent('00-00000000000000000000000000000000-1234567890abcdef-01')).toBeNull();
    expect(parseTraceparent('ff-0123456789abcdef0123456789abcdef-1234567890abcdef-01')).toBeNull();
    expect(parseTraceparent('malformed')).toBeNull();

    const tracer = new RuntimeTracer({ scope: 'test', enabled: true, exporters: [] });
    const parent = tracer.startSpan('client.request');
    const syncHeaders: Record<string, string> = {};
    const asyncHeaders: Record<string, string> = {};

    await withActiveSpan(parent, async () => {
      injectTraceparent(syncHeaders);
      await injectTraceparentAsync(asyncHeaders);
    }, { tracestate: 'goodvibes=surface-tui' });

    const expected = formatTraceparent({
      traceId: parent.spanContext.traceId,
      spanId: parent.spanContext.spanId,
      sampled: true,
    });
    expect(syncHeaders['traceparent']).toBe(expected!);
    expect(syncHeaders['tracestate']).toBe('goodvibes=surface-tui');
    expect(asyncHeaders['traceparent']).toBe(expected!);

    const extracted = extractTraceContextFromHeaders(syncHeaders);
    expect(extracted?.traceId).toBe(parent.spanContext.traceId);
    expect(extracted?.parentSpanId).toBe(parent.spanContext.spanId);
    expect(extracted?.tracestate).toBe('goodvibes=surface-tui');

    const child = withActiveTraceContext(
      { traceId: extracted!.traceId, spanId: extracted!.parentSpanId, sampled: true },
      () => tracer.startSpan('daemon.handler'),
    );
    expect(child.spanContext.traceId).toBe(parent.spanContext.traceId);
    expect(child.parentSpanId).toBe(parent.spanContext.spanId);
    child.end();
    parent.end();
  });
});

describe('1.2, 2B.2, 2B.4, and 2D security and rendering contracts', () => {
  test('enforces RFC 9207 iss on Google loopback and calendar OAuth callbacks and redacts standalone HTML export', async () => {
    const missingIss = classifyLoopbackRedirect('http://127.0.0.1:4321/?state=abc&code=123', 'abc');
    expect(missingIss.kind).toBe('error');

    const wrongIss = classifyLoopbackRedirect('http://127.0.0.1:4321/?state=abc&code=123&iss=https://evil.example', 'abc');
    expect(wrongIss.kind).toBe('error');

    const validIss = classifyLoopbackRedirect('http://127.0.0.1:4321/?state=abc&code=123&iss=https://accounts.google.com', 'abc');
    expect(validIss.kind).toBe('code');

    expect(() =>
      readPastedAuthorization('http://127.0.0.1/?state=st1&code=c1&iss=https://evil.example', 'st1', 'https://accounts.google.com'),
    ).toThrow(/issuer|iss/i);

    const googleConfig = resolveClientConfig(GOOGLE_PROFILE, { clientId: 'test-client' });
    const fakeFetch = async () => ({ ok: true, status: 200, header: () => null, json: async () => ({}), text: async () => '' });
    await expect(
      completeAuthCodeFlow(
        googleConfig,
        fakeFetch,
        { code: 'c1', verifier: 'v1', redirectUri: 'http://127.0.0.1/cb', requireIssuer: true },
        Date.now(),
      ),
    ).rejects.toThrow(/issuer|iss/i);

    const secret = syntheticCredential('ghp_', 'html-export-secret', 36);
    const html = formatTranscript(
      [{ role: 'user', content: `Leaked token: ${secret}` }],
      'html',
      {
        markdown: (msgs) => msgs.map((m) => ({ role: 'user' as const, content: m.content })),
        text: (m) => m.content,
        role: (m) => m.role,
      },
      { sessionId: 's-redact', title: `Title ${secret}` },
    );
    expect(html).not.toContain(secret);
  });

  test('discloses plugin hooks and high-risk capabilities, defaults MCP isolation to auto without docker.sock, and diffs inline frames per line', () => {
    const disclosure = inspectPluginCapabilityDisclosure({
      capabilities: ['register.hook', 'shell.exec', 'filesystem.write', 'network.outbound'],
      hooks: [{ event: 'Pre:tool' }],
    });
    expect(disclosure.hasHooks).toBe(true);
    expect(disclosure.hasShellExec).toBe(true);
    expect(disclosure.hasLegacyHooksField).toBe(true);
    expect(disclosure.warnings.length).toBeGreaterThanOrEqual(4);

    const fakeManager = {
      list: () => [],
      capabilities: () => ({
        tier: 'untrusted' as const,
        requested: ['register.hook'] as const,
        granted: [] as const,
        blocked: ['register.hook'] as const,
        highRisk: [] as const,
      }),
      verify: () => ({ ok: true, valid: true }),
      trust: () => ({ ok: true }),
      trustSigned: () => ({ ok: true }),
      setPublisherKey: () => ({ ok: true }),
    };
    const confirmLimited = pluginTrustConfirmation(fakeManager as never, ['trust', 'hook-plug', 'limited']);
    expect(confirmLimited?.title).toContain('lifecycle hooks');

    expect(getSandboxConfigSnapshot({ get: () => undefined }).mcpIsolation).toBe('auto');

    const basePlan = {
      backend: 'bubblewrap' as const,
      bwrapPath: '/usr/bin/bwrap',
      workspaceRoot: '/tmp/ws',
      writableExtras: [] as const,
      network: 'enabled' as const,
      summary: 'test',
    };
    const defaultArgv = sandboxCommandWrapper(basePlan, '/usr/bin/node', ['server.js']);
    expect(defaultArgv).not.toContain('/var/run/docker.sock');
    const customArgv = sandboxCommandWrapper(basePlan, '/usr/bin/node', ['server.js'], undefined, {
      extraWritable: ['/var/run/docker.sock'],
      network: 'disabled',
    });
    expect(customArgv).toContain('/var/run/docker.sock');
    expect(customArgv).toContain('--unshare-net');

    const writes: string[] = [];
    const renderer = new InlineViewportRenderer(
      { write: (chunk: string | Uint8Array) => { writes.push(String(chunk)); return true; } },
      { synchronizedOutput: false },
    );
    renderer.renderInline(['line-a', 'line-b', 'line-c']);
    const afterFirst = writes.length;
    // Identical frame writes nothing.
    renderer.renderInline(['line-a', 'line-b', 'line-c']);
    expect(writes.length).toBe(afterFirst);
    // Changing only line 3 rewrites only line 3, not line-a/line-b.
    renderer.renderInline(['line-a', 'line-b', 'line-c-updated']);
    expect(writes.length).toBe(afterFirst + 1);
    const diffWrite = writes[writes.length - 1]!;
    expect(diffWrite).toContain('line-c-updated');
    expect(diffWrite).not.toContain('line-a');
    expect(diffWrite).not.toContain('line-b');
  });
});
