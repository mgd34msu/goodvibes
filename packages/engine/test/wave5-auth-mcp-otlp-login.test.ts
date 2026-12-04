// Proves: RFC 9207 OAuth issuer verification rejects mix-up callbacks before token exchange, Streamable HTTP /mcp serves JSON-RPC 2026-07-28 discovery and notifications safely, and RuntimeMeter exports OTLP v1/metrics documents.
// Red when: Mismatched or missing required OAuth iss passes validation, Streamable HTTP /mcp mishandles server/discover, batches, notifications, or bad content types, or RuntimeMeter series are dropped from OTLP v1/metrics payloads.

import { describe, expect, test } from 'bun:test';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  exchangeOAuthAuthorizationCode,
  OAuthTokenExchangeError,
  verifyOAuthCallbackIssuer,
} from '../platform/src/platform/runtime/auth/oauth-core.js';
import {
  createStreamableHttpMcpHandler,
  OperatorMcpServer,
} from '../platform/src/platform/mcp/server/index.js';
import { RuntimeMeter } from '../platform/src/platform/runtime/telemetry/meter.js';
import {
  buildOtlpMetricsDocumentFromMeter,
  OtlpMetricsExporter,
} from '../platform/src/platform/runtime/telemetry/exporters/otlp.js';
import { createLoginCommand } from '../terminal-shell/src/login-command.js';

describe('Wave 5 OAuth RFC 9207, Streamable HTTP MCP, OTLP meter export, and /login', () => {
  test('enforces RFC 9207 iss matching and rejects mix-up callbacks before token exchange', async () => {
    expect(verifyOAuthCallbackIssuer({
      expectedIssuer: 'https://auth.openai.com',
      callbackIss: 'https://auth.openai.com/',
    }).ok).toBe(true);
    expect(verifyOAuthCallbackIssuer({
      expectedIssuer: 'https://auth.openai.com',
      callbackIss: 'https://evil.example',
    }).ok).toBe(false);
    expect(verifyOAuthCallbackIssuer({
      expectedIssuer: 'https://auth.openai.com',
      callbackIss: null,
      requireIssuer: true,
    }).ok).toBe(false);
    // Reject empty/whitespace iss, dot-segment iss, and non-loopback http: iss
    expect(verifyOAuthCallbackIssuer({
      expectedIssuer: 'https://auth.openai.com',
      callbackIss: '   ',
    }).ok).toBe(false);
    expect(verifyOAuthCallbackIssuer({
      expectedIssuer: 'https://auth.openai.com/tenant',
      callbackIss: 'https://auth.openai.com/other/../tenant',
    }).ok).toBe(false);
    expect(verifyOAuthCallbackIssuer({
      expectedIssuer: 'https://auth.openai.com/tenant',
      callbackIss: 'https://auth.openai.com/other/%2e%2e/tenant',
    }).ok).toBe(false);
    expect(verifyOAuthCallbackIssuer({
      expectedIssuer: 'https://auth.openai.com/tenant',
      callbackIss: 'https://auth.openai.com\\other\\..\\tenant',
    }).ok).toBe(false);
    expect(verifyOAuthCallbackIssuer({
      expectedIssuer: 'https://auth.openai.com/tenant',
      callbackIss: 'https:auth.openai.com/other/../tenant',
    }).ok).toBe(false);
    expect(verifyOAuthCallbackIssuer({
      expectedIssuer: 'https://auth.openai.com/tenant',
      callbackIss: 'https://auth.openai.com/other/.\t./tenant',
    }).ok).toBe(false);
    expect(verifyOAuthCallbackIssuer({
      expectedIssuer: 'http://auth.openai.com',
      callbackIss: 'http://auth.openai.com',
    }).ok).toBe(false);

    // Must fail BEFORE making any network call
    let caught: unknown;
    try {
      await exchangeOAuthAuthorizationCode(
        {
          authUrl: 'https://auth.openai.com/oauth/authorize',
          tokenUrl: 'https://auth.openai.com/oauth/token',
          clientId: 'client-1',
          redirectUri: 'http://localhost:1455/auth/callback',
        },
        {
          code: 'abc',
          verifier: 'ver',
          redirectUri: 'http://localhost:1455/auth/callback',
          callbackIss: 'https://attacker.example',
        },
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(OAuthTokenExchangeError);
    expect((caught as OAuthTokenExchangeError).oauthError).toBe('invalid_issuer');
  });

  test('Streamable HTTP /mcp handles 2026-07-28 server/discover, batches, notifications, DELETE, and validation', async () => {
    const server = new OperatorMcpServer({
      toolSet: {
        tools: [{
          name: 'demo_echo',
          operatorMethodId: 'demo.echo',
          description: 'Echo input',
          inputSchema: { type: 'object', properties: { msg: { type: 'string' } } },
        }],
        methodIdByToolName: new Map([['demo_echo', 'demo.echo']]),
      },
      invoke: async (_methodId, input) => ({ echoed: input['msg'] }),
      resources: { listResources: () => [], readResource: () => null },
    });
    const handler = createStreamableHttpMcpHandler(server);

    // 1. Stateless server/discover negotiating 2026-07-28
    const discoverRes = await handler(new Request('http://127.0.0.1/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: { protocolVersion: '2026-07-28' } }),
    }));
    expect(discoverRes.status).toBe(200);
    expect(discoverRes.headers.get('MCP-Protocol-Version')).toBe('2026-07-28');
    const discoverBody = await discoverRes.json() as { result: { protocolVersion: string } };
    expect(discoverBody.result.protocolVersion).toBe('2026-07-28');

    // 2. Batch tools/call + resources/templates/list
    const batchRes = await handler(new Request('http://127.0.0.1/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'demo_echo', arguments: { msg: 'hi' } } },
        { jsonrpc: '2.0', id: 3, method: 'resources/templates/list', params: {} },
      ]),
    }));
    expect(batchRes.status).toBe(200);
    const batchBody = await batchRes.json() as Array<{ id: number; result: Record<string, unknown> }>;
    expect(batchBody).toHaveLength(2);
    expect(JSON.stringify(batchBody[0]!.result)).toContain('hi');
    expect(batchBody[1]!.result['resourceTemplates']).toEqual([]);

    // 3. Pure notification returns 202 Accepted
    const notifRes = await handler(new Request('http://127.0.0.1/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    }));
    expect(notifRes.status).toBe(202);

    // 4. DELETE returns 204, GET returns 405, wrong Content-Type returns 415, bad MCP-Protocol-Version returns 400, untrusted Origin returns 403
    expect((await handler(new Request('http://127.0.0.1/mcp', { method: 'DELETE' }))).status).toBe(204);
    expect((await handler(new Request('http://127.0.0.1/mcp', { method: 'GET' }))).status).toBe(405);
    expect((await handler(new Request('http://127.0.0.1/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: '{}',
    }))).status).toBe(415);
    expect((await handler(new Request('http://127.0.0.1/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain; x=application/json' },
      body: '{}',
    }))).status).toBe(415);
    expect((await handler(new Request('http://127.0.0.1/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: null, method: 'ping' }),
    }))).status).toBe(400);
    expect((await handler(new Request('http://127.0.0.1/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'MCP-Protocol-Version': '1999-01-01' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'ping' }),
    }))).status).toBe(400);
    const originGuarded = createStreamableHttpMcpHandler(server, {
      allowedOrigins: new Set(['http://127.0.0.1:4193']),
      maxBodyBytes: 64,
    });
    expect((await originGuarded(new Request('http://127.0.0.1/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'ping' }),
    }))).status).toBe(403);
    expect((await originGuarded(new Request('http://127.0.0.1/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': 'abc' },
      body: '{}',
    }))).status).toBe(400);
    expect((await originGuarded(new Request('http://127.0.0.1/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'ping', params: { pad: 'x'.repeat(200) } }),
    }))).status).toBe(413);

    // 5. Tracked mcp.schema.json parses as valid JSON Schema
    const schemaPath = resolve(import.meta.dir, '../platform/src/platform/mcp/mcp.schema.json');
    const schema = JSON.parse(readFileSync(schemaPath, 'utf8')) as { $schema: string; properties: Record<string, unknown> };
    expect(schema.$schema).toContain('2020-12');
    expect(schema.properties['mcpServers']).toBeDefined();
  });

  test('RuntimeMeter snapshots convert to OTLP v1/metrics and export to loopback collector, and /login status runs cleanly', async () => {
    const meter = new RuntimeMeter({ scope: 'goodvibes.test' });
    meter.counter('turn.completed').add(3, { provider: 'anthropic,forged=yes' });
    meter.counter('turn.completed').add(Number.NaN, { provider: 'anthropic' });
    meter.counter('huge.counter').add(1e21);
    meter.gauge('mcp.connections.active').set(2);
    meter.gauge('mcp.connections.active').set(Number.POSITIVE_INFINITY);
    meter.histogram('llm.latency.ms').record(100, { provider: 'anthropic' });
    meter.histogram('llm.latency.ms').record(200, { provider: 'anthropic' });

    const doc = buildOtlpMetricsDocumentFromMeter(meter, { serviceName: 'goodvibes-test', timestampMs: 1_700_000_000_000 });
    const metrics = doc.resourceMetrics[0]!.scopeMetrics[0]!.metrics;
    const names = metrics.map((m) => m.name);
    expect(names).toContain('turn.completed');
    expect(names).toContain('huge.counter');
    expect(names).toContain('mcp.connections.active');
    expect(names).toContain('llm.latency.ms.count');
    expect(names).toContain('llm.latency.ms.sum');
    expect(names).toContain('llm.latency.ms.mean');
    // Commas/= inside allowlisted label values must stay intact without forging extra attributes
    const turnMetric = metrics.find((m) => m.name === 'turn.completed')!;
    expect(turnMetric.sum!.dataPoints[0]!.attributes).toEqual([
      { key: 'provider', value: { stringValue: 'anthropic,forged=yes' } },
    ]);
    expect(turnMetric.sum!.dataPoints[0]!.startTimeUnixNano).not.toBe('0');
    // Unsafe integer (> MAX_SAFE_INTEGER) emits asDouble rather than scientific-notation asInt
    const hugeMetric = metrics.find((m) => m.name === 'huge.counter')!;
    expect(hugeMetric.sum!.dataPoints[0]!.asInt).toBeUndefined();
    expect(hugeMetric.sum!.dataPoints[0]!.asDouble).toBe(1e21);

    const received: string[] = [];
    const collector = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        received.push(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200);
        res.end('{}');
      });
    });
    await new Promise<void>((res) => collector.listen(0, '127.0.0.1', res));
    const addr = collector.address();
    if (!addr || typeof addr === 'string') throw new Error('expected port');
    try {
      const exporter = new OtlpMetricsExporter({ endpoint: `http://127.0.0.1:${addr.port}/v1/traces` });
      expect(exporter.endpoint).toBe(`http://127.0.0.1:${addr.port}/v1/metrics`);
      const ok = await exporter.exportFromMeter(meter);
      expect(ok).toBe(true);
      expect(received).toHaveLength(1);
      expect(received[0]).toContain('turn.completed');
    } finally {
      await new Promise<void>((res) => collector.close(() => res()));
    }

    // Verify /login command status action runs cleanly
    const printed: string[] = [];
    const cmd = createLoginCommand();
    expect(cmd.name).toBe('login');
    await cmd.handler(['status'], { print: (t) => printed.push(t) });
    expect(printed.join('\n')).toContain('Provider logins:');
  });
});
