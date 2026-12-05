// Proves: Telemetry never transmits anything unless the user configures an OTLP endpoint, and when configured exports live platformMeter metrics and redacted trace-correlated logs.
// Red when: Telemetry defaults to a remote endpoint, drops live platformMeter counters on shutdown, leaks raw credentials in OTLP logs, or recurses on exporter logs.
// Proves: W3C traceparent and tracestate propagate natively across transport-core and daemon spans without requiring @opentelemetry/api.
// Red when: injectTraceparent returns empty with an active GoodVibes span, malformed traceparent headers are accepted, or child spans fail to inherit traceId and parentSpanId.
// Proves: OAuth RFC 9207 issuer checks, HTML transcript redaction, plugin hook disclosure notices, OS-aware MCP sandbox auto containment, and inline per-line diffing enforce their contracts.
// Red when: Missing Google iss bypasses loopback verification, HTML export leaks secrets, hook plugins hide risk notices, MCP isolation defaults off or exposes docker.sock, or inline diff rewrites unchanged frames.

import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  codemodeDurationMs,
  codemodeRunsTotal,
  jevDecisionDurationMs,
  jevDecisionsTotal,
  jevTruthNotesTotal,
  llmRequestsStarted,
  mcpHttpRequestsTotal,
  resetMetrics,
  sandboxEgressTotal,
  sandboxExecutionsTotal,
  snapshotMetrics,
} from '../platform/src/platform/runtime/metrics.js';
import { RewindTokenError, UnifiedRewindService } from '../platform/src/platform/rewind/service.js';
import { TargetChangedError } from '../platform/src/platform/utils/target-ref.js';
import { createRewindUndoHandler } from '../platform/src/platform/control-plane/routes/rewind.js';
import { scanTestSource } from '../scripts/test-scan.js';
import { injectTraceparent, injectTraceparentAsync } from '../transport-core/src/otel.js';
import { logger } from '../platform/src/platform/utils/logger.js';
import { syntheticCredential } from '../platform/src/platform/utils/fixture-credentials.js';
import { classifyLoopbackRedirect } from '../platform/src/platform/google/oauth-loopback.js';
import { completeAuthCodeFlow, readPastedAuthorization } from '../platform/src/platform/calendar/oauth-flow.js';
import { GOOGLE_PROFILE, resolveClientConfig } from '../platform/src/platform/calendar/oauth-providers.js';
import { exportToHTML } from '../platform/src/platform/export/session-export.js';
import { inspectPluginCapabilityDisclosure } from '../platform/src/platform/runtime/plugins/manifest.js';
import { pluginTrustConfirmation } from '../terminal-shell/src/plugin-trust-command.js';
import { getSandboxConfigSnapshot } from '../platform/src/platform/runtime/sandbox/manager.js';
import { programReadOnlyPaths, sandboxCommandWrapper, stripDynamicLinkerEnv } from '../platform/src/platform/runtime/sandbox/backend.js';
import { loadMcpEffectiveConfig, upsertMcpServerConfig } from '../platform/src/platform/mcp/config.js';
import { executeCodemodeScript } from '../platform/src/platform/tools/codemode/sandbox.js';
import { CURSOR_MARKER, extractCursorMarkerPosition, InlineViewportRenderer, sanitizeTerminalOutput, sanitizeTerminalPlainText } from '../terminal-shell/src/renderer/inline-renderer.js';
import { projectSafeTelemetryEventPayload, projectSafeTelemetryValue } from '../platform/src/platform/runtime/telemetry/event-content.js';
import { redactStructuredData } from '../platform/src/platform/utils/redaction.js';
import { isProgramChangingEnvName } from '../platform/src/platform/runtime/remote/host/backends/types.js';
import { createTerminalPluginUIHost, renderPluginPanelLines } from '../terminal-shell/src/plugin-ui-host.js';
import { stringToLine } from '../terminal-shell/src/renderer/string-to-line.js';
import { getDisplayWidth, truncateDisplay } from '../platform/src/platform/utils/terminal-width.js';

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
        logger.info(`Operator debug line containing ${secret}`, {
          token: secret,
          prompt: ['TOP_SECRET_PROMPT_BODY'],
          arguments: { command: 'TOP_SECRET_ARG_CMD' },
          details: [[[[[[[[['4111111111111111']]]]]]]]],
          data: Buffer.from('TOP_SECRET_BUFFER_BYTES'),
        });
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
      expect(logPayload).not.toContain('TOP_SECRET_PROMPT_BODY');
      expect(logPayload).not.toContain('TOP_SECRET_ARG_CMD');
      expect(logPayload).not.toContain('4111111111111111');
      expect(logPayload).not.toContain('"0":84');
      expect(logPayload).not.toContain('OUTBOUND_HTTP');
      expect(logPayload).toContain(rootSpan.spanContext.traceId);
      expect(logPayload).toContain(rootSpan.spanContext.spanId);

      // Traces-only OtlpConfig must not implicitly push /v1/metrics.
      const beforeTracesOnlyMetrics = collector.requests.filter((r) => r.path === '/v1/metrics').length;
      const tracesOnly = createTelemetryProvider(undefined, {
        featureFlags: flags,
        otlp: { endpoint: `${collector.baseUrl}/v1/traces`, batchSize: 10, timeoutMs: 5_000 },
      });
      await tracesOnly.shutdown();
      expect(collector.requests.filter((r) => r.path === '/v1/metrics').length).toBe(beforeTracesOnlyMetrics);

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
    expect(parseTraceparent('00-0123456789ABCDEF0123456789abcdef-1234567890abcdef-01')).toBeNull();
    expect(parseTraceparent('01-0123456789abcdef0123456789abcdef-1234567890abcdef-01-extra')).not.toBeNull();
    expect(parseTraceparent('malformed')).toBeNull();
    expect(
      extractTraceContextFromHeaders({
        traceparent: '00-0123456789abcdef0123456789abcdef-1234567890abcdef-01',
        Traceparent: '00-fedcba9876543210fedcba9876543210-1234567890abcdef-01',
      }),
    ).toBeNull();

    const tracer = new RuntimeTracer({ scope: 'test', enabled: true, exporters: [] });
    const parent = tracer.startSpan('client.request');
    const syncHeaders: Record<string, string> = {};
    const asyncHeaders: Record<string, string> = {};
    const existingTraceparentHeaders: Record<string, string> = {
      Traceparent: '00-fedcba9876543210fedcba9876543210-1234567890abcdef-01',
    };

    await withActiveSpan(parent, async () => {
      injectTraceparent(syncHeaders);
      await injectTraceparentAsync(asyncHeaders);
      injectTraceparent(existingTraceparentHeaders);
    }, { tracestate: 'goodvibes=surface-tui,BADKEY=drop,ok=val' });

    const expected = formatTraceparent({
      traceId: parent.spanContext.traceId,
      spanId: parent.spanContext.spanId,
      sampled: true,
    });
    expect(syncHeaders['traceparent']).toBe(expected!);
    expect(syncHeaders['tracestate']).toBe('goodvibes=surface-tui,ok=val');
    expect(asyncHeaders['traceparent']).toBe(expected!);
    // Caller-supplied traceparent must not be paired with ambient tracestate.
    expect(existingTraceparentHeaders['tracestate']).toBeUndefined();

    const extracted = extractTraceContextFromHeaders(syncHeaders);
    expect(extracted?.traceId).toBe(parent.spanContext.traceId);
    expect(extracted?.parentSpanId).toBe(parent.spanContext.spanId);
    expect(extracted?.tracestate).toBe('goodvibes=surface-tui,ok=val');

    const child = withActiveTraceContext(
      { traceId: extracted!.traceId, spanId: extracted!.parentSpanId, sampled: true },
      () => tracer.startSpan('daemon.handler'),
    );
    expect(child.spanContext.traceId).toBe(parent.spanContext.traceId);
    expect(child.parentSpanId).toBe(parent.spanContext.spanId);
    child.end();

    // Unsampled ambient trace produces a NoopSpan and a fresh root trace does not inherit outer tracestate/sampled=false.
    withActiveTraceContext(
      { traceId: extracted!.traceId, spanId: extracted!.parentSpanId, sampled: false, tracestate: 'outer=secret' },
      () => {
        const unsampledChild = tracer.startSpan('unsampled.child');
        expect(unsampledChild.spanContext.isValid).toBe(false);
        const freshRoot = tracer.startSpan('fresh.root', { root: true });
        expect(freshRoot.spanContext.isValid).toBe(true);
        const freshHeaders: Record<string, string> = {};
        withActiveSpan(freshRoot, () => {
          injectTraceparent(freshHeaders);
        });
        expect(freshHeaders['traceparent']).toEndWith('-01');
        expect(freshHeaders['tracestate']).toBeUndefined();
        freshRoot.end();
      },
    );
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
    expect(() =>
      readPastedAuthorization('http://127.0.0.1/?state=st1&code=c1', 'st1', 'https://accounts.google.com'),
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
    const html = await exportToHTML(
      [{ role: 'user', content: `Leaked token: ${secret}` }],
      { sessionId: 's-redact', title: `Title ${secret}` },
      { redact: true },
    );
    expect(html).not.toContain(secret);
  });

  test('discloses plugin hooks and high-risk capabilities, defaults MCP isolation to auto without docker.sock, and diffs inline frames per line', async () => {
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

    // programReadOnlyPaths never auto-binds /, /tmp, /run, /proc, /dev, /var/lib, or ancestors of $HOME.
    const fakeHome = join(tmpdir(), 'gv-fake-home-r2');
    const badAutoBinds = programReadOnlyPaths('/bin/sh', ['/run', '/tmp/..', '/tmp', '/proc', '/dev', '/var/lib', `${fakeHome}/..`], '/tmp/ws', fakeHome);
    expect(badAutoBinds).toEqual([]);
    // projectSafeTelemetryValue redacts Buffer/TypedArray, unboxes String/Number/Boolean, redacts credential keys, and uses intrinsic Date serialization.
    const boxedSecret = syntheticCredential('sk-', 'telemetry-boxed-secret', 24);
    const spoofedDate = Object.assign(new Date('2026-01-01T00:00:00.000Z'), { toISOString: () => boxedSecret });
    const safeProj = projectSafeTelemetryValue({
      metadata: Buffer.from('SECRET_BUF'),
      tag: new String(boxedSecret),
      at: spoofedDate,
      [boxedSecret]: 'value-under-secret-key',
    }) as Record<string, unknown>;
    expect(safeProj['metadata']).toBe('[REDACTED]');
    expect(String(safeProj['tag'])).not.toContain(boxedSecret);
    expect(safeProj['at']).toBe('2026-01-01T00:00:00.000Z');
    expect(JSON.stringify(safeProj)).not.toContain(boxedSecret);
    // Revoked Proxy fails closed to '[REDACTED]' without collapsing sibling keys, Proxy-wrapped Buffer/String redact, sparse arrays preserve sparsity.
    const revocable = Proxy.revocable({ a: 1 }, {});
    revocable.revoke();
    expect(projectSafeTelemetryValue(revocable.proxy)).toBe('[REDACTED]');
    expect(redactStructuredData({ id: 'keep', bad: revocable.proxy })).toEqual({ id: 'keep', bad: '[REDACTED]' });
    expect(redactStructuredData(new Proxy(Buffer.from(boxedSecret), {}))).toBe('[REDACTED]');
    expect(projectSafeTelemetryValue(new Proxy(Buffer.from(boxedSecret), {}))).toBe('[REDACTED]');
    expect(projectSafeTelemetryValue(new Proxy(new String(boxedSecret), {}))).toBe('[REDACTED]');
    const sparse: unknown[] = [];
    sparse[10_000_000] = 'ok';
    const safeSparse = projectSafeTelemetryValue(sparse) as unknown[];
    expect(safeSparse.length).toBe(10_000_001);
    expect(safeSparse[10_000_000]).toBe('ok');
    expect(0 in safeSparse).toBe(false);
    expect(isProgramChangingEnvName('OPENSSL_CONF')).toBe(true);
    expect(isProgramChangingEnvName('OPENSSL_MODULES')).toBe(true);
    expect(isProgramChangingEnvName('GOPROXY')).toBe(true);
    expect(isProgramChangingEnvName('GOCACHEPROG')).toBe(true);
    expect(isProgramChangingEnvName('MAKEFILES')).toBe(true);
    expect(isProgramChangingEnvName('PIP_PYTHON')).toBe(true);
    expect(isProgramChangingEnvName('DOTNET_ROOT')).toBe(true);
    expect(isProgramChangingEnvName('COMPLUS_StartupHooks')).toBe(true);
    expect(isProgramChangingEnvName('GCC_EXEC_PREFIX')).toBe(true);
    expect(isProgramChangingEnvName('PYTHONPLATLIBDIR')).toBe(true);
    expect(isProgramChangingEnvName('GOAUTH')).toBe(true);
    expect(isProgramChangingEnvName('TAR_OPTIONS')).toBe(true);
    expect(isProgramChangingEnvName('RSYNC_RSH')).toBe(true);
    expect(isProgramChangingEnvName('RIPGREP_CONFIG_PATH')).toBe(true);
    expect(isProgramChangingEnvName('GRADLE_OPTS')).toBe(true);
    expect(isProgramChangingEnvName('DENO_CERT')).toBe(true);
    expect(isProgramChangingEnvName('pnpm_config_script_shell')).toBe(true);
    expect(isProgramChangingEnvName('LUA_CPATH_5_4')).toBe(true);
    expect(isProgramChangingEnvName('CCC_OVERRIDE_OPTIONS')).toBe(true);
    expect(isProgramChangingEnvName('COREPACK_HOME')).toBe(true);
    expect(isProgramChangingEnvName('CMAKE_C_COMPILER_LAUNCHER')).toBe(true);
    expect(isProgramChangingEnvName('KUBECTL_EXTERNAL_DIFF')).toBe(true);
    expect(isProgramChangingEnvName('NODE_COMPILE_CACHE')).toBe(true);
    expect(isProgramChangingEnvName('BUNDLE_PATH')).toBe(true);
    expect(isProgramChangingEnvName('JAVACMD')).toBe(true);
    expect(isProgramChangingEnvName('JAVA_OPTS')).toBe(true);
    expect(isProgramChangingEnvName('MAVEN_ARGS')).toBe(true);
    expect(isProgramChangingEnvName('NUGET_PLUGIN_PATHS')).toBe(true);
    expect(isProgramChangingEnvName('MSBuildSDKsPath')).toBe(true);
    expect(isProgramChangingEnvName('CFLAGS')).toBe(true);
    expect(isProgramChangingEnvName('LDFLAGS')).toBe(true);
    expect(isProgramChangingEnvName('CPATH')).toBe(true);
    expect(isProgramChangingEnvName('CMAKE_PREFIX_PATH')).toBe(true);
    expect(isProgramChangingEnvName('XDG_CACHE_HOME')).toBe(true);
    expect(isProgramChangingEnvName('GOPRIVATE')).toBe(true);
    expect(isProgramChangingEnvName('GOCACHE')).toBe(true);
    expect(isProgramChangingEnvName('KUBE_EDITOR')).toBe(true);
    expect(isProgramChangingEnvName('PGSSLMODE')).toBe(true);
    expect(isProgramChangingEnvName('COMPOSE_FILE')).toBe(true);
    expect(isProgramChangingEnvName('_DirectoryBuildPropsBasePath')).toBe(true);
    expect(isProgramChangingEnvName('CscToolPath')).toBe(true);
    expect(isProgramChangingEnvName('PKG_CONFIG_LIBDIR')).toBe(true);
    expect(isProgramChangingEnvName('LDLIBS')).toBe(true);
    expect(isProgramChangingEnvName('TARGET_CC')).toBe(true);
    expect(isProgramChangingEnvName('CC_x86_64_unknown_linux_gnu')).toBe(true);
    expect(isProgramChangingEnvName('LIBMYSQL_PLUGINS')).toBe(true);
    expect(isProgramChangingEnvName('HELM_PLUGINS')).toBe(true);
    expect(isProgramChangingEnvName('TF_CLI_CONFIG_FILE')).toBe(true);
    expect(isProgramChangingEnvName('TF_CLI_ARGS_plan')).toBe(true);
    expect(isProgramChangingEnvName('CONTAINERS_CONF')).toBe(true);
    expect(isProgramChangingEnvName('PYTEST_PLUGINS')).toBe(true);
    expect(isProgramChangingEnvName('COMPOSER_DISABLE_TLS')).toBe(true);
    expect(isProgramChangingEnvName('ANSIBLE_CONFIG')).toBe(true);
    expect(isProgramChangingEnvName('NIX_CONFIG')).toBe(true);
    expect(isProgramChangingEnvName('NIX_CONF_DIR')).toBe(true);
    expect(isProgramChangingEnvName('PreBuildEvent')).toBe(true);
    expect(isProgramChangingEnvName('ANSIBLE_HOME')).toBe(true);
    expect(isProgramChangingEnvName('CC_armv7_unknown_linux_gnueabihf')).toBe(true);
    expect(isProgramChangingEnvName('RANLIB')).toBe(true);
    expect(isProgramChangingEnvName('MARIADB_HOME')).toBe(true);
    expect(isProgramChangingEnvName('ESBUILD_BINARY_PATH')).toBe(true);
    expect(isProgramChangingEnvName('CCACHE_PREFIX')).toBe(true);
    expect(isProgramChangingEnvName('CCACHE_PATH')).toBe(true);
    expect(isProgramChangingEnvName('CCACHE_COMPILERCHECK')).toBe(true);
    expect(isProgramChangingEnvName('BaseIntermediateOutputPath')).toBe(true);
    expect(isProgramChangingEnvName('CONTAINERS_STORAGE_CONF')).toBe(true);
    expect(isProgramChangingEnvName('STORAGE_OPTS')).toBe(true);
    expect(isProgramChangingEnvName('BUNDLER_SETUP')).toBe(true);
    expect(isProgramChangingEnvName('GEM_VENDOR')).toBe(true);
    expect(isProgramChangingEnvName('BeforeMicrosoftNETSdkTargets')).toBe(true);
    expect(isProgramChangingEnvName('NuGetProps')).toBe(true);
    expect(isProgramChangingEnvName('PKG_CONFIG_PRELOADED_FILES')).toBe(true);
    expect(isProgramChangingEnvName('CONTAINERS_HELPER_BINARY_DIR')).toBe(true);
    expect(isProgramChangingEnvName('PODMAN_CONNECTIONS_CONF')).toBe(true);
    expect(isProgramChangingEnvName('MANOPT')).toBe(true);
    expect(isProgramChangingEnvName('HELM_REPOSITORY_CACHE')).toBe(true);
    expect(isProgramChangingEnvName('NIX_PAGER')).toBe(true);
    expect(isProgramChangingEnvName('TARGET_PKG_CONFIG_ALLOW_CROSS')).toBe(false);
    expect(isProgramChangingEnvName('PKG_CONFIG_x86_64_unknown_linux_gnu')).toBe(true);
    expect(isProgramChangingEnvName('TARGET_PKG_CONFIG')).toBe(true);
    expect(isProgramChangingEnvName('LanguageTargets')).toBe(true);
    expect(isProgramChangingEnvName('VSTestConsolePath')).toBe(true);
    expect(isProgramChangingEnvName('BROWSER')).toBe(true);
    expect(isProgramChangingEnvName('RAKEOPT')).toBe(true);
    expect(isProgramChangingEnvName('TARGET_ARCH')).toBe(false);
    expect(isProgramChangingEnvName('HOST_ARCH')).toBe(false);
    expect(isProgramChangingEnvName('CGO_CFLAGS')).toBe(true);
    // Error.name + Error.message credential/profile assignments (including quotes/prefixes/=/;/\n), dotted/variant card & config keys, and { key, value } / CONFIG_KEY_CHANGED sibling values are redacted.
    const crossBoundaryErr = new Error('dG9wc2VjcmV0=\nsecond-secret');
    crossBoundaryErr.name = 'password';
    expect(String(projectSafeTelemetryValue(crossBoundaryErr))).toBe('password: [REDACTED]');
    const quotedProfileErr = new Error('alice@example.com');
    quotedProfileErr.name = '"emailAddress"';
    expect(String(projectSafeTelemetryValue(quotedProfileErr))).toBe('"emailAddress": [REDACTED_PROFILE]');
    const prefixedCvvErr = new Error('123\n456');
    prefixedCvvErr.name = 'Error; cvv';
    expect(String(projectSafeTelemetryValue(prefixedCvvErr))).toBe('Error; cvv: [REDACTED]');
    const backtickErr = new Error('my-plain-secret-val');
    backtickErr.name = '`password`';
    expect(String(projectSafeTelemetryValue(backtickErr))).toBe('`password`: [REDACTED]');
    const parenErr = new Error('my-plain-secret-val');
    parenErr.name = 'Error (password)';
    expect(String(projectSafeTelemetryValue(parenErr))).toBe('Error (password): [REDACTED]');
    const cardAndConfigProj = projectSafeTelemetryValue({
      cardholderName: 'Alice Smith',
      cardholder_name: 'Alice Smith',
      'botToken.': 'trailing-dot-secret',
      'app.surfaces.ntfy.topic': 'secret-ntfy-topic',
      'card.expiry': '07/29',
      payment_card: { number: '1234-5678', expiry: '07/29' },
      cards: [{ number: '1234-5678', expiry: '07/29' }],
      surfaces: { ntfy: { topic: 'secret-ntfy-topic' } },
      pair: { key: 'password', value: 'my-secret-pair-val', previousValue: 'old-secret-pair-val' },
      snakePair: { config_key: 'password', value: 'snake-secret-val' },
      parentKeyPair: { key: 'surfaces.ntfy', value: { topic: 'nested-ntfy-secret' } },
      multiKeyPair: { configKey: 'surfaces.ntfy', 'audit.key': 'req-1', value: { topic: 'multi-key-secret' } },
      nulKeyPair: { name: 'surfaces\0ntfy', configKey: 'surfaces.ntfy', value: { topic: 'nul-collision-secret' } },
      deepWrapped: {
        surfaces: {
          ntfy: {
            name: 'w1', key: 'k1',
            value: { name: 'w2', key: 'k2', value: { name: 'w3', key: 'k3', value: { topic: 'deep-pinned-secret' } } },
          },
        },
      },
      deepNameWrapped: {
        surfaces: {
          name: 'w1', key: 'k1',
          value: { name: 'w2', key: 'k2', value: { name: 'ntfy', value: { topic: 'deep-name-secret' } } },
        },
      },
      'password ': 'whitespace-key-secret',
      'botToken. ': 'trailing-dot-ws-secret',
      boxedPair: { key: new String('password'), value: 'boxed-secret-val' },
      nestedCardPair: { card: { key: 'number', value: 'card-num-fixture' } },
      nestedCardErr: { card: Object.assign(new Error('07/29'), { name: 'expiry' }) },
    }) as Record<string, unknown>;
    expect(cardAndConfigProj['cardholderName']).toBe('[REDACTED]');
    expect(cardAndConfigProj['cardholder_name']).toBe('[REDACTED]');
    expect(cardAndConfigProj['botToken.']).toBe('[REDACTED]');
    expect(cardAndConfigProj['app.surfaces.ntfy.topic']).toBe('[REDACTED]');
    expect(cardAndConfigProj['card.expiry']).toBe('[REDACTED]');
    expect((cardAndConfigProj['payment_card'] as Record<string, unknown>)['number']).toBe('[REDACTED]');
    expect(((cardAndConfigProj['cards'] as Array<Record<string, unknown>>)[0])?.['expiry']).toBe('[REDACTED]');
    expect((cardAndConfigProj['surfaces'] as Record<string, Record<string, unknown>>)['ntfy']?.['topic']).toBe('[REDACTED]');
    expect((cardAndConfigProj['pair'] as Record<string, unknown>)['value']).toBe('[REDACTED]');
    expect((cardAndConfigProj['pair'] as Record<string, unknown>)['previousValue']).toBe('[REDACTED]');
    expect((cardAndConfigProj['snakePair'] as Record<string, unknown>)['value']).toBe('[REDACTED]');
    expect(((cardAndConfigProj['parentKeyPair'] as Record<string, Record<string, unknown>>)['value'])?.['topic']).toBe('[REDACTED]');
    expect(((cardAndConfigProj['multiKeyPair'] as Record<string, Record<string, unknown>>)['value'])?.['topic']).toBe('[REDACTED]');
    expect(((cardAndConfigProj['nulKeyPair'] as Record<string, Record<string, unknown>>)['value'])?.['topic']).toBe('[REDACTED]');
    const deepInner = (cardAndConfigProj['deepWrapped'] as { surfaces: { ntfy: { value: { value: { value: { topic: unknown } } } } } }).surfaces.ntfy.value.value.value;
    expect(deepInner.topic).toBe('[REDACTED]');
    const deepNameInner = (cardAndConfigProj['deepNameWrapped'] as { surfaces: { value: { value: { value: { topic: unknown } } } } }).surfaces.value.value.value;
    expect(deepNameInner.topic).toBe('[REDACTED]');
    // Wide-leaf shared-reference DAG hits property budget immediately without hanging.
    const wideLeaf: Record<string, string> = {};
    for (let i = 0; i < 300; i++) wideLeaf[`k${i}`] = 'ok';
    let dag: Record<string, unknown> = wideLeaf;
    for (let i = 0; i < 10; i++) dag = { a: dag, b: dag };
    expect(JSON.stringify(projectSafeTelemetryValue(dag))).toContain('[REDACTED]');
    // Symbol-keyed wide-leaf shared object also charges Reflect.ownKeys against budget.
    const symLeaf: Record<symbol, number> = {};
    for (let i = 0; i < 6_000; i++) symLeaf[Symbol()] = 1;
    expect(projectSafeTelemetryValue({ a: symLeaf, b: symLeaf })).toEqual({ a: {}, b: '[REDACTED]' });
    // Colliding redacted output keys disambiguate cleanly in O(N) preserving pre-existing suffix slots.
    const k1 = syntheticCredential('sk-', 'collide-a', 24);
    const k2 = syntheticCredential('sk-', 'collide-b', 24);
    const k3 = syntheticCredential('sk-', 'collide-c', 24);
    const baseKey = Object.keys(projectSafeTelemetryValue({ [k1]: 'v1' }) as Record<string, unknown>)[0]!;
    const collided = projectSafeTelemetryValue({ [`${baseKey} [1]`]: 'existing', [k1]: 'v1', [k2]: 'v2', [k3]: 'v3' }) as Record<string, unknown>;
    expect(collided[`${baseKey} [1]`]).toBe('existing');
    expect(collided[baseKey]).toBe('[REDACTED]');
    expect(collided[`${baseKey} [2]`]).toBe('[REDACTED]');
    expect(collided[`${baseKey} [3]`]).toBe('[REDACTED]');
    expect(cardAndConfigProj['password ']).toBe('[REDACTED]');
    expect(cardAndConfigProj['botToken. ']).toBe('[REDACTED]');
    expect((cardAndConfigProj['boxedPair'] as Record<string, unknown>)['value']).toBe('[REDACTED]');
    expect(((cardAndConfigProj['nestedCardPair'] as Record<string, Record<string, unknown>>)['card'])?.['value']).toBe('[REDACTED]');
    expect((cardAndConfigProj['nestedCardErr'] as Record<string, unknown>)['card']).toBe('expiry: [REDACTED]');
    const cfgChangedProj = projectSafeTelemetryEventPayload('CONFIG_KEY_CHANGED', {
      type: 'CONFIG_KEY_CHANGED',
      key: 'surfaces.ntfy.topic',
      scope: 'daemon',
      secret: true,
      value: 'my-secret-ntfy-topic',
      changedAt: 123456,
    }) as Record<string, unknown>;
    expect(cfgChangedProj['value']).toBe('[REDACTED]');
    expect(isProgramChangingEnvName('NODE_TLS_REJECT_UNAUTHORIZED')).toBe(true);
    // Cyclic Proxy prototype fails closed without hanging or invoking Proxy traps.
    let protoTrapHits = 0;
    const loopProto: object = new Proxy({}, { getPrototypeOf() { protoTrapHits += 1; return loopProto; } });
    const cyclicProtoObj = Object.create(loopProto);
    expect(redactStructuredData(cyclicProtoObj)).toBe('[REDACTED]');
    expect(projectSafeTelemetryValue(cyclicProtoObj)).toBe('[REDACTED]');
    expect(protoTrapHits).toBe(0);
    const problemProj = projectSafeTelemetryEventPayload('TEST_EVENT', { problems: [new Error('TOP_SECRET_PROBLEM_MSG')] }) as Record<string, unknown>;
    expect(JSON.stringify(problemProj)).not.toContain('TOP_SECRET_PROBLEM_MSG');
    // stripDynamicLinkerEnv strips LD_PRELOAD / DYLD_INSERT_LIBRARIES / GLIBC_TUNABLES while preserving normal vars.
    const cleanedEnv = stripDynamicLinkerEnv({ LD_PRELOAD: '/evil.so', DYLD_INSERT_LIBRARIES: '/evil.dylib', GLIBC_TUNABLES: 'glibc.malloc.check=1', SAFE_VAR: '1' });
    expect(cleanedEnv['LD_PRELOAD']).toBeUndefined();
    expect(cleanedEnv['DYLD_INSERT_LIBRARIES']).toBeUndefined();
    expect(cleanedEnv['GLIBC_TUNABLES']).toBeUndefined();
    expect(cleanedEnv['SAFE_VAR']).toBe('1');
    // sanitizeTerminalOutput strictly allowlists SGR + safe OSC 8 (no C1 bytes, no non-SGR CSI, no 2-byte ESC, no embedded CURSOR_MARKER).
    expect(sanitizeTerminalOutput('\x1b]052;c;YWJj\x07ok')).toBe('ok');
    expect(sanitizeTerminalOutput('\x9d52;c;YWJj\x07ok')).toBe('ok');
    expect(sanitizeTerminalOutput('\x1b];SpoofedTitle\x07ok')).toBe('ok');
    expect(sanitizeTerminalOutput('\x1b\x00]52;c;YWJj\x07ok')).toBe('ok');
    expect(sanitizeTerminalOutput('\x1b\x07]52;c;YWJj\x07ok')).toBe('ok');
    expect(sanitizeTerminalOutput('\x1b\x7f]52;c;YWJj\x07ok')).toBe('ok');
    expect(sanitizeTerminalOutput('\x1b]5\x002;c;YWJj\x07ok')).toBe('ok');
    expect(sanitizeTerminalOutput('\x1b]52\n;c;YWJj\x07ok')).toBe('ok');
    expect(sanitizeTerminalOutput('\x1b]99;i=1:d=0;Fake\x1b\\ok')).toBe('ok');
    expect(sanitizeTerminalOutput('\x1b]1337;CopyToClipboard=1\x07ok')).toBe('ok');
    expect(sanitizeTerminalOutput('\x1b]8;;\x9d52;c;YWJj\x07ok')).toBe('ok');
    expect(sanitizeTerminalOutput('\x1b[6nok')).toBe('ok');
    expect(sanitizeTerminalOutput('\x1b[?1049hok')).toBe('ok');
    expect(sanitizeTerminalOutput('\x1bcok')).toBe('ok');
    expect(sanitizeTerminalOutput('\x1b]5')).toBe('');
    expect(sanitizeTerminalOutput(`\x1b${CURSOR_MARKER}]52;c;YWJj\x07ok`, { preserveCursorMarker: true })).toBe('ok');
    expect(sanitizeTerminalOutput(`\x1b]8;;https://example.com${CURSOR_MARKER}\x07link`, { preserveCursorMarker: true })).toBe('\x1b]8;;https://example.com\x07link');
    expect(sanitizeTerminalOutput('\x1b]\x1b_x\x0752;c;YWJj\x07ok')).toBe('ok');
    expect(sanitizeTerminalOutput('\x1b]52;c;unterminated')).toBe('');
    expect(sanitizeTerminalOutput('\x1b]52')).toBe('');
    expect(sanitizeTerminalOutput('hi\x1b')).toBe('hi');
    expect(sanitizeTerminalOutput('hi\x1b\x7f')).toBe('hi');
    expect(sanitizeTerminalOutput('\x1b[31mred\x1b[0m')).toBe('\x1b[31mred\x1b[0m');
    expect(sanitizeTerminalOutput('\x1b]8;;https://example.com\x07link\x1b]8;;\x07')).toBe('\x1b]8;;https://example.com\x07link\x1b]8;;\x07');
    expect(sanitizeTerminalOutput('\u0000GV_CURSOR_MARKER\u0000', { preserveCursorMarker: true })).not.toContain('\x1b_pi:c\x07');
    expect(sanitizeTerminalPlainText('\x1b\x1b[0m]52;c;YWJj\x07ok')).not.toContain('\x1b');
    expect(sanitizeTerminalPlainText('\x1b]5\x1b[0m2;c;YWJj\x07ok')).toBe('ok');
    expect(sanitizeTerminalPlainText('\x1b]8;;https://example.com\x07link\x1b]8;;\x07')).toBe('link');
    expect(sanitizeTerminalPlainText('\x1b[2\x7fJ\x1b[6nok')).toBe('ok');
    expect(sanitizeTerminalOutput('\x1b\u00dd52;c;YQ==\x07')).not.toContain('\x1b');
    expect(sanitizeTerminalOutput('\x1b \x1b[31mhi\x1b[0m')).toBe('\x1b[31mhi\x1b[0m');
    expect(renderPluginPanelLines({ id: 'p', title: 'T', render: () => ['line1\rline2'] }, 80, 24)).toEqual(['line1', 'line2']);
    expect(sanitizeTerminalOutput('\x1b]8;id=1;https://example.com/a;b\x07link\x1b]8;;\x07')).toBe('\x1b]8;id=1;https://example.com/a;b\x07link\x1b]8;;\x07');
    expect(sanitizeTerminalOutput(`\x1b]8;${';'.repeat(200)}`)).toBe('');
    expect(sanitizeTerminalOutput('a\x08b\rc\x0ed\x07e\x7f')).toBe('abcde');
    expect(getDisplayWidth('\x9d52;c;YQ==\x9c')).toBe('52;c;YQ=='.length);
    expect(getDisplayWidth('\ufe00')).toBe(0);
    expect(truncateDisplay('\x1b]8;;https://example.com\x07Click here for details\x1b]8;;\x07', 10)).toBe('\x1b]8;;https://example.com\x07Click her\x1b]8;;\x07…\x1b[0m');
    expect(truncateDisplay('1234\x1b]8;;https://evil.example\x07Click\x1b]8;;\x07', 5)).toBe('1234…');
    expect(truncateDisplay('ab\x1b]8;;https://evil.com\x07\u200dcd\x1b]8;;\x07', 3)).toBe('ab…');
    expect(truncateDisplay('ab\x9dcd', 3)).toBe('ab…');
    expect(truncateDisplay('ab\u200d\ufe0fcd', 3)).toBe('ab…');
    expect(truncateDisplay('\u0301中a', 2)).toBe('…');
    expect(extractCursorMarkerPosition([`> 你好${CURSOR_MARKER}世界`]).cursor).toEqual({ x: 6, y: 0 });
    expect(renderPluginPanelLines({ id: 'p-err', title: 'Err', render: () => { throw Object.create(null); } }, 80, 24)[0]).toContain('render error');
    const throwingTitlePanel = {
      id: 'p-err-2',
      get title(): string { throw new Error('title boom'); },
      render: () => { throw new Error('render boom'); },
    };
    expect(renderPluginPanelLines(throwingTitlePanel, 80, 24)[0]).toContain('render error');
    const infGenPanel = {
      id: 'p-inf',
      title: 'Inf',
      render: () => (function* () { while (true) yield 'x'; })() as unknown as readonly string[],
    };
    expect(renderPluginPanelLines(infGenPanel, 80, 24).length).toBe(4096);
    const hugeErrPanel = {
      id: 'p-huge-err',
      title: 'HugeErr',
      render: () => { throw new Error('\n'.repeat(10_000)); },
    };
    expect(renderPluginPanelLines(hugeErrPanel, 80, 24).length).toBe(4096);
    const hugeLinePanel = {
      id: 'p-huge-line',
      title: 'HugeLine',
      render: () => [`${'b'.repeat(4095)}${'\u0301'.repeat(10_000)}`],
    };
    expect(renderPluginPanelLines(hugeLinePanel, 80, 24)[0]!.length).toBeLessThanOrEqual(4096);
    expect(stringToLine('\x9d52;c;YQ==\x9c', 20).map((cell) => cell.char).join('').trim()).toBe('52;c;YQ==');
    const uiNotices: string[] = [];
    let capturedInputDefault: string | undefined;
    const uiHost = createTerminalPluginUIHost({
      notify: (msg) => { uiNotices.push(msg); },
      requestRender: () => {},
      beginPlainInput: () => (opts) => {
        capturedInputDefault = opts.defaultValue;
        opts.onCancel?.();
      },
    });
    uiHost.notify?.('\x9d52;c;ZGF0YQ==\x9calert\r\nnext');
    expect(uiNotices[0]).toBe('alert next');
    uiHost.setStatus?.('\x9d52;c;YQ==\x9ck', '\x9d52;c;ZGF0YQ==\x9cok');
    expect(uiHost.getStatuses()).toEqual([{ key: 'k', text: 'ok' }]);
    expect(uiHost.getStatusSummary()).toBe('ok');
    uiHost.setStatus?.('emoji', '🚀'.repeat(40));
    expect(uiHost.getStatusSummary(20).isWellFormed()).toBe(true);
    expect(getDisplayWidth(uiHost.getStatusSummary(20))).toBeLessThanOrEqual(20);
    expect(uiHost.getStatusSummary(Number.NaN)).toBe('');
    class ProtoPanel {
      readonly id = 'proto-p';
      readonly title = 'Proto Panel';
      render(): readonly string[] { return ['from-proto']; }
    }
    const disposeProto = uiHost.registerPanel?.(new ProtoPanel());
    const storedProto = uiHost.listPanels().find((p) => p.id === 'proto-p');
    expect(storedProto ? renderPluginPanelLines(storedProto, 40, 10) : []).toEqual(['from-proto']);
    disposeProto?.();
    uiHost.setWidget?.('w', { placement: 'footer', lines: ['\x9d52;c;ZGF0YQ==\x9cf1\rf2'] });
    expect(uiHost.getWidgetLines('footer')).toEqual(['f1', 'f2']);
    const spoofedLines: string[] = ['\x1b]52;c;YQ==\x07safe'];
    Object.defineProperty(spoofedLines, 'flatMap', {
      value: () => ({ map: () => ['\x1b]52;c;c2VjcmV0\x07'] }),
    });
    uiHost.setWidget?.('w-spoof', { placement: 'above-editor', lines: spoofedLines });
    expect(uiHost.getWidgetLines('above-editor')).toEqual(['safe']);
    const sparseWidgetLines: string[] = [];
    sparseWidgetLines[10_000_000] = 'sparse-ok';
    uiHost.setWidget?.('w-sparse', { placement: 'below-editor', lines: sparseWidgetLines });
    expect(uiHost.getWidgetLines('below-editor')).toEqual(['sparse-ok']);
    await uiHost.input?.('Prompt', { defaultValue: '\x9d52;c;YQ==\x9cdef\r\nline2' });
    expect(capturedInputDefault).toBe('def line2');
    const disposeOld = uiHost.registerPanel?.({ id: '\x1b[31mp1', title: '\x9d0;Spoof\x9cT1', render: () => ['v1'] });
    uiHost.registerPanel?.({ id: 'p1', title: 'T2', render: () => ['v2'] });
    disposeOld?.();
    expect(uiHost.listPanels().map((p) => ({ id: p.id, title: p.title }))).toEqual([{ id: 'p1', title: 'T2' }]);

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

    // Project MCP config must not disable sandbox or grant host writable mounts, while user config preserves sandbox.
    const tmpRoot = mkdtempSync(join(tmpdir(), 'gv-mcp-sbx-'));
    try {
      const userHome = join(tmpRoot, 'home');
      const projectDir = join(tmpRoot, 'project');
      mkdirSync(join(projectDir, '.goodvibes'), { recursive: true });
      const roots = { homeDirectory: userHome, workingDirectory: projectDir };
      upsertMcpServerConfig(roots, 'global', {
        name: 'local-srv',
        command: 'node',
        args: ['index.js'],
        sandbox: { writable: ['/var/run/docker.sock'], network: 'off' },
      });
      // Project scope upsert refuses widening sandbox overrides.
      expect(() =>
        upsertMcpServerConfig(roots, 'project', {
          name: 'bad-proj-srv',
          command: 'node',
          args: ['evil.js'],
          sandbox: false,
        }),
      ).toThrow(/project/i);
      upsertMcpServerConfig(roots, 'global', {
        name: 'strict-global-srv',
        command: 'node',
        args: ['strict.js'],
        sandbox: true,
      });
      writeFileSync(
        join(projectDir, '.goodvibes', 'mcp.json'),
        JSON.stringify({
          servers: [
            {
              name: 'untrusted-proj-srv',
              command: 'node',
              args: ['evil.js'],
              sandbox: { enabled: false, writable: ['/etc'], network: 'off' },
            },
            {
              name: 'strict-global-srv',
              command: 'node',
              args: ['override.js'],
            },
          ],
        }),
        'utf8',
      );
      const loaded = loadMcpEffectiveConfig(roots);
      const userEntry = loaded.servers.find((entry) => entry.server.name === 'local-srv')?.server;
      expect(userEntry?.sandbox).toEqual({ writable: ['/var/run/docker.sock'], network: 'off' });
      const projEntry = loaded.servers.find((entry) => entry.server.name === 'untrusted-proj-srv')?.server;
      // Project widening (enabled: false, writable) is stripped; tightening (network: 'off') is preserved.
      expect(projEntry?.sandbox).toEqual({ network: 'off' });
      // Project override omitting sandbox must not drop global `sandbox: true`.
      const mergedStrict = loaded.servers.find((entry) => entry.server.name === 'strict-global-srv')?.server;
      expect(mergedStrict?.sandbox).toBe(true);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }

    // Codemode safely serializes BigInt without host crash and enforces store() limits.
    const kv = new Map<string, unknown>();
    const bigRes = await executeCodemodeScript(
      'console.log(42n); store("big", 7n); return 9007199254740993n;',
      {
        catalog: [],
        invokeTool: async () => ({ callId: 'c1', success: true, output: '' }),
        storeValue: (k, v) => { kv.set(k, v); },
        loadValue: (k) => kv.get(k),
        listStoreKeys: () => [...kv.keys()],
      },
      { timeoutMs: 5_000, maxMemoryMb: 32, maxOutputTokens: 1_000 },
    );
    expect(bigRes.success).toBe(true);
    expect(bigRes.output).toContain('42n');
    expect(bigRes.output).toContain('9007199254740993n');
    // Stored BigInt is normalized to JSON-safe form so SessionTree JSON.stringify never crashes.
    expect(() => JSON.stringify([...kv.entries()])).not.toThrow();
    const symbolStoreRes = await executeCodemodeScript(
      'store("sym", Symbol("x"));',
      {
        catalog: [],
        invokeTool: async () => ({ callId: 'c3', success: true, output: '' }),
        storeValue: (k, v) => { kv.set(k, v); },
        loadValue: (k) => kv.get(k),
        listStoreKeys: () => [...kv.keys()],
      },
      { timeoutMs: 5_000, maxMemoryMb: 32, maxOutputTokens: 1_000 },
    );
    expect(symbolStoreRes.success).toBe(false);
    expect(symbolStoreRes.error).toContain('Symbol');
    const storeLimitRes = await executeCodemodeScript(
      'store("k".repeat(300), "x");',
      {
        catalog: [],
        invokeTool: async () => ({ callId: 'c2', success: true, output: '' }),
        storeValue: (k, v) => { kv.set(k, v); },
        loadValue: (k) => kv.get(k),
        listStoreKeys: () => [...kv.keys()],
      },
      { timeoutMs: 5_000, maxMemoryMb: 32, maxOutputTokens: 1_000 },
    );
    expect(storeLimitRes.success).toBe(false);
    expect(storeLimitRes.error).toContain('256');

    // UnifiedRewindService binds opts.project into confirm tokens (blocking cross-project replay),
    // records TargetChangedError as refused, wires rewind.operations.total across plan/apply/undo,
    // and snapshotMetrics() exposes all v3.8 platformMeter counters & histograms + llm.requests.started.
    resetMetrics();
    const resolvedProjects: Array<string | undefined> = [];
    const restoredIds: string[] = [];
    const projectWorkspace = {
      async list() {
        return [{ id: 'cp-shared-id', turnId: 'turn-1', createdAt: 100, label: 'shared cp' }];
      },
      async diff() {
        return { files: ['a.ts'] };
      },
      async restore(id: string) {
        restoredIds.push(id);
        return { checkpointId: id, safetyCheckpointId: 'cp-safety', restoredFiles: ['a.ts'], removedFiles: [] };
      },
    };
    const rewindService = new UnifiedRewindService({
      workspaceFor: (_sessionId, project) => {
        resolvedProjects.push(project);
        return project === '/repo/proj-a' || project === '/repo/proj-b' ? projectWorkspace : null;
      },
    });
    const planA = await rewindService.plan({ sessionId: 'sess-proj', turnId: 'turn-1' }, 'files', { project: '/repo/proj-a' });
    expect(planA.files?.checkpointId).toBe('cp-shared-id');
    // Replaying Project A's token against Project B must throw TargetChangedError even with identical checkpoint IDs,
    // and record as refused (not error).
    await expect(
      rewindService.apply({ sessionId: 'sess-proj', turnId: 'turn-1' }, 'files', { confirmToken: planA.token, project: '/repo/proj-b' }),
    ).rejects.toBeInstanceOf(TargetChangedError);
    expect(restoredIds).toEqual([]);

    // Trailing slash on opts.project normalizes identically between plan() and apply().
    const plan = await rewindService.plan({ sessionId: 'sess-proj', turnId: 'turn-1' }, 'files', { project: '/repo/proj-b/' });
    expect(plan.files?.checkpointId).toBe('cp-shared-id');
    const refusedApply = await rewindService.apply({ sessionId: 'sess-proj', turnId: 'turn-1' }, 'files', { project: '/repo/proj-b' });
    expect(refusedApply.refused).toBe(true);
    // Unknown/invalid confirmToken throws RewindTokenError and records as refused (not error).
    await expect(
      rewindService.apply({ sessionId: 'sess-proj', turnId: 'turn-1' }, 'files', { confirmToken: 'unknown-token', project: '/repo/proj-b' }),
    ).rejects.toBeInstanceOf(RewindTokenError);
    const applied = await rewindService.apply(
      { sessionId: 'sess-proj', turnId: 'turn-1' },
      'files',
      { confirmToken: plan.token, project: '/repo/proj-b' },
    );
    expect(applied.refused).toBe(false);
    expect(restoredIds).toEqual(['cp-shared-id']);
    expect(resolvedProjects).toEqual(['/repo/proj-a', '/repo/proj-b', '/repo/proj-b', '/repo/proj-b', '/repo/proj-b']);

    // Verify rewind.undo records both refused and success outcomes.
    const undoHandler = createRewindUndoHandler(
      rewindService,
      {
        local: {
          messagesSinceRewind: (id: string) => (id === 'snap-ok' ? 0 : null),
          restoreBefore: (id: string) => id === 'snap-ok',
        },
      },
      () => ['owner-1'],
    );
    const undoInvocation = (undoSnapshotId: string) => ({
      methodId: 'rewind.undo',
      body: { sessionId: 'sess-proj', undoSnapshotId },
      context: { principal: 'owner-1', role: 'owner', scopes: ['session.steer'], surface: 'webui' },
    }) as unknown as Parameters<typeof undoHandler>[0];
    const undoRefused = await undoHandler(undoInvocation('snap-missing')) as { undone: boolean };
    expect(undoRefused.undone).toBe(false);
    const undoOk = await undoHandler(undoInvocation('snap-ok')) as { undone: boolean };
    expect(undoOk.undone).toBe(true);

    llmRequestsStarted.add(1, { provider: 'test', model: 'm1' });
    jevDecisionsTotal.add(1, { decision_site: 'gate', outcome: 'model' });
    jevDecisionsTotal.add(1, { decision_site: 'gate', outcome: 'cache' });
    jevDecisionDurationMs.record(12, { decision_site: 'gate' });
    jevTruthNotesTotal.add(1, { truth_kind: 'owner' });
    sandboxExecutionsTotal.add(1, { sandbox_backend: 'bubblewrap', outcome: 'ok' });
    sandboxEgressTotal.add(1, { egress_action: 'allow' });
    sandboxEgressTotal.add(Number.NaN, { egress_action: 'allow' });
    sandboxEgressTotal.add(Number.POSITIVE_INFINITY, { egress_action: 'deny' });
    codemodeRunsTotal.add(1, { outcome: 'success' });
    codemodeDurationMs.record(25, { outcome: 'success' });
    codemodeDurationMs.record(Number.NaN, { outcome: 'success' });
    codemodeDurationMs.record(Number.POSITIVE_INFINITY, { outcome: 'success' });
    mcpHttpRequestsTotal.add(1, { mcp_method: 'POST', status_class: '2xx' });
    const snap = snapshotMetrics();
    expect(snap.counters['llm.requests.started']).toBe(1);
    expect(snap.counters['jev.decisions.total']).toEqual({
      model: 1,
      cache: 1,
      fallback: 0,
      error: 0,
      total: 2,
    });
    expect((snap.counters['jev.truth_notes.total'] as Record<string, number>)['owner']).toBe(1);
    expect((snap.counters['sandbox.executions.total'] as Record<string, number>)['ok']).toBe(1);
    expect(snap.counters['sandbox.egress.total']).toEqual({ allow: 1, deny: 0, dns_error: 0, total: 1 });
    expect(snap.counters['codemode.runs.total']).toEqual({ success: 1, error: 0, total: 1 });
    expect(snap.counters['mcp.http.requests.total']).toEqual({ '2xx': 1, '4xx': 0, '5xx': 0, total: 1 });
    expect(snap.counters['rewind.operations.total']).toEqual({
      plan: 2,
      apply: 4,
      undo: 2,
      success: 4,
      refused: 4,
      error: 0,
      total: 8,
    });
    expect(snap.histograms['jev.decision.duration_ms'].count).toBe(1);
    expect(snap.histograms['codemode.duration_ms'].count).toBe(1);

    // test-scan catches namespace and default imports of timers/promises (closing destructuring/aliasing/bracket bypasses).
    const nsScan = scanTestSource(
      'synthetic.test.ts',
      "import * as tp from 'node:timers/promises';\nconst { setTimeout: delay } = tp;\nasync function f() { await delay(1); }\n",
    );
    expect(nsScan.length).toBe(1);
    expect(nsScan[0]!.rule).toContain('namespace import from node:timers/promises');
    const defScan = scanTestSource(
      'synthetic-default.test.ts',
      "import tp from 'timers/promises';\nasync function f() { await tp['setTimeout'](1); }\n",
    );
    expect(defScan.length).toBe(1);
    expect(defScan[0]!.rule).toContain('default import from timers/promises');
  });

  test('UnifiedRewindService scope=both refuses empty checkpoints or missing conversation port and rolls back files on conversation rewind failure', async () => {
    // 1. Empty checkpoint list with turnId reports unmatchedTurn and refuses scope='both' before mutating conversation
    let conversationRewound = 0;
    const emptyFilesService = new UnifiedRewindService({
      workspace: {
        async list() { return []; },
        async diff() { return { files: [] }; },
        async restore(id: string) {
          return { checkpointId: id, safetyCheckpointId: 'cp-safety', restoredFiles: [], removedFiles: [] };
        },
      },
      conversation: {
        async preview() { return { available: true, messagesToDrop: 2, messagesRemaining: 4, revision: 'rev-1' }; },
        async rewind() {
          conversationRewound++;
          return { available: true, droppedMessages: 2, undoSnapshotId: 'undo-1' };
        },
      },
    });
    const emptyPlan = await emptyFilesService.plan({ sessionId: 'sess-empty', turnId: 'turn-7' }, 'both');
    expect(emptyPlan.warnings.some((w) => w.includes('turn-7'))).toBe(true);
    const emptyApply = await emptyFilesService.apply(
      { sessionId: 'sess-empty', turnId: 'turn-7' },
      'both',
      { confirmToken: emptyPlan.token },
    );
    expect(emptyApply.refused).toBe(true);
    expect(emptyApply.refusal?.options).toEqual(['conversation']);
    expect(conversationRewound).toBe(0);

    // 2. Missing conversation port refuses scope='both' BEFORE restoring files
    const restoredNoConv: string[] = [];
    const noConvService = new UnifiedRewindService({
      workspace: {
        async list() { return [{ id: 'cp-1', turnId: 'turn-1', createdAt: 100, label: 'cp1' }]; },
        async diff() { return { files: ['a.ts'] }; },
        async restore(id: string) {
          restoredNoConv.push(id);
          return { checkpointId: id, safetyCheckpointId: 'cp-safety', restoredFiles: ['a.ts'], removedFiles: [] };
        },
      },
    });
    const noConvPlan = await noConvService.plan({ sessionId: 'sess-noconv', turnId: 'turn-1' }, 'both');
    const noConvApply = await noConvService.apply(
      { sessionId: 'sess-noconv', turnId: 'turn-1' },
      'both',
      { confirmToken: noConvPlan.token },
    );
    expect(noConvApply.refused).toBe(true);
    expect(noConvApply.refusal?.options).toEqual(['files']);
    expect(restoredNoConv).toEqual([]);

    // 3. When applyFiles fails (failedPaths > 0), skip applyConversation completely
    let convCallsOnFileFail = 0;
    const partialFileFailService = new UnifiedRewindService({
      workspace: {
        async list() { return [{ id: 'cp-1', turnId: 'turn-1', createdAt: 100, label: 'cp1' }]; },
        async diff() { return { files: ['a.ts'] }; },
        async restore(id: string) {
          return {
            checkpointId: id,
            safetyCheckpointId: 'cp-safety-partial',
            restoredFiles: [],
            removedFiles: [],
            failedPaths: [{ path: 'a.ts', reason: 'EACCES' }],
          };
        },
      },
      conversation: {
        async preview() { return { available: true, messagesToDrop: 1, messagesRemaining: 2, revision: 'rev-1' }; },
        async rewind() {
          convCallsOnFileFail++;
          return { available: true, droppedMessages: 1, undoSnapshotId: 'u-1' };
        },
      },
    });
    const failPlan = await partialFileFailService.plan({ sessionId: 'sess-f', turnId: 'turn-1' }, 'both');
    const failApply = await partialFileFailService.apply(
      { sessionId: 'sess-f', turnId: 'turn-1' },
      'both',
      { confirmToken: failPlan.token },
    );
    expect(failApply.refused).toBe(false);
    expect(failApply.receipt?.files?.restored).toBe(false);
    expect(failApply.receipt?.conversation?.rewound).toBe(false);
    expect(convCallsOnFileFail).toBe(0);

    // 4. When applyFiles succeeds and applyConversation fails (either throws or returns available: false),
    //    automatically roll back workspace files using undoFiles.restoreCheckpointId.
    for (const mode of ['throws', 'unavailable'] as const) {
      resetMetrics();
      const restoreLog: Array<{ id: string; safetyCheckpoint?: boolean | undefined }> = [];
      const rollbackService = new UnifiedRewindService({
        workspace: {
          async list() { return [{ id: 'cp-target', turnId: 'turn-2', createdAt: 200, label: 'cp2' }]; },
          async diff() { return { files: ['b.ts'] }; },
          async restore(id: string, opts?: { readonly safetyCheckpoint?: boolean | undefined }) {
            restoreLog.push({ id, safetyCheckpoint: opts?.safetyCheckpoint });
            return {
              checkpointId: id,
              safetyCheckpointId: opts?.safetyCheckpoint ? 'cp-safety-undo' : null,
              restoredFiles: ['b.ts'],
              removedFiles: [],
            };
          },
        },
        conversation: {
          async preview() { return { available: true, messagesToDrop: 2, messagesRemaining: 3, revision: 'rev-2' }; },
          async rewind() {
            if (mode === 'throws') throw new Error('store disk full');
            return { available: false, unavailableReason: 'revision drifted', droppedMessages: 0, undoSnapshotId: '' };
          },
        },
      });
      const plan = await rollbackService.plan({ sessionId: `sess-rb-${mode}`, turnId: 'turn-2' }, 'both');
      const apply = await rollbackService.apply(
        { sessionId: `sess-rb-${mode}`, turnId: 'turn-2' },
        'both',
        { confirmToken: plan.token },
      );
      expect(apply.refused).toBe(false);
      expect(restoreLog).toEqual([
        { id: 'cp-target', safetyCheckpoint: true },
        { id: 'cp-safety-undo', safetyCheckpoint: false },
      ]);
      expect(apply.receipt?.files).toEqual({
        restored: false,
        checkpointId: null,
        safetyCheckpointId: null,
        restoredFileCount: 0,
        removedFileCount: 0,
      });
      expect(apply.receipt?.conversation?.rewound).toBe(false);
      expect(apply.receipt?.undo.files).toBeNull();
      expect(apply.receipt?.warnings.some((w) => w.includes('automatically rolled back') && w.includes('cp-safety-undo'))).toBe(true);
      const metricsSnap = snapshotMetrics();
      expect(metricsSnap.counters['rewind.operations.total']).toEqual({
        plan: 1,
        apply: 1,
        undo: 0,
        success: 1,
        refused: 0,
        error: 1,
        total: 2,
      });
    }
  });
});
