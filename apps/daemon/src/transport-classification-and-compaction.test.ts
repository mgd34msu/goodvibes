import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applyEnvelope,
  applySessionDetail,
  applyShellSnapshot,
  createInitialClientState,
} from '@goodvibes/client-runtime';
import type { EventEnvelope } from '@goodvibes/contracts';
import type { AgentDriver } from '@goodvibes/driver-core';
import type { NativeAgentDriver } from '@goodvibes/driver-native';
import { EncryptedSecretsStore } from '@goodvibes/secrets';
import { mcpOAuthSecretKey } from '@goodvibes/tools-core';
import { createBrowserSecretResolver } from './opt-in-catalog.ts';
import { startDaemon } from './server.ts';

async function callRpc<T = unknown>(
  url: string,
  token: string,
  method: string,
  params?: unknown,
  extraHeaders?: Record<string, string>,
): Promise<{ readonly ok: boolean; readonly status: number; readonly result?: T; readonly message?: string; readonly code?: string }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
    ...(extraHeaders ?? {}),
  };
  const res = await fetch(`${url}/api/rpc`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ method, params }),
  });
  const rawText = await res.text();
  try {
    const body = JSON.parse(rawText) as { ok: boolean; result?: T; message?: string; code?: string };
    return { ...body, status: res.status };
  } catch {
    return { ok: false, status: res.status, message: rawText };
  }
}

describe('regressions', () => {
  test('classifyRequestTransport rejects proxied plain-HTTP requests & non-loopback Host as remote-unpaired while allowing direct loopback and trusted HTTPS', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r11-transport-'));
    const dataDir = join(dir, 'data');
    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
    });
    try {
      const enabled = await callRpc(daemon.url, daemon.token, 'modules.setEnabled', {
        moduleId: 'mod-payments',
        enabled: true,
      });
      expect(enabled.ok).toBe(true);

      const profileRes = await callRpc<{ id: string }>(daemon.url, daemon.token, 'payments.registerProfile', {
        label: 'R11 Owner Card',
        brand: 'Visa',
        last4: '0002',
        expMonth: 12,
        expYear: 2030,
        spendLimitUsd: 100,
      });
      expect(profileRes.ok).toBe(true);
      const profileId = profileRes.result!.id;
      const testCardNum = ['4000', '0000', '0000', '0002'].join('');

      // With remote.trustProxy=false (default), ALL forwarding headers and non-loopback Host MUST fail closed as remote-unpaired
      const proxiedCases: Array<{ readonly label: string; readonly headers: Record<string, string> }> = [
        { label: 'X-Forwarded-For remote', headers: { 'X-Forwarded-For': '203.0.113.10' } },
        { label: 'X-Forwarded-For loopback', headers: { 'X-Forwarded-For': '127.0.0.1' } },
        { label: 'Forwarded header', headers: { Forwarded: 'for=203.0.113.10;proto=http' } },
        { label: 'X-Real-IP header', headers: { 'X-Real-IP': '203.0.113.10' } },
        { label: 'X-Forwarded-Host header', headers: { 'X-Forwarded-Host': 'daemon.example.test' } },
        { label: 'Spoofed X-Forwarded-Proto https when trustProxy=false', headers: { 'X-Forwarded-Proto': 'https' } },
        { label: 'CF-Connecting-IP header', headers: { 'CF-Connecting-IP': '198.51.100.7' } },
        { label: 'True-Client-IP header', headers: { 'True-Client-IP': '198.51.100.8' } },
        { label: 'Via header', headers: { Via: '1.1 proxy.example.test' } },
        { label: 'Non-loopback Host header', headers: { Host: 'daemon.example.test:4878' } },
      ];

      for (const tc of proxiedCases) {
        const res = await callRpc(
          daemon.url,
          daemon.token,
          'payments.card.set',
          { profileId, number: testCardNum, cardholderName: 'R11 Owner', expMonth: 12, expYear: 2030 },
          tc.headers,
        );
        expect(res.ok).toBe(false);
        expect(res.message ?? '').toMatch(/remote-unpaired|untrusted transport/i);
      }

      // Direct loopback (no forwarding headers, loopback Host) MUST succeed as local-cli
      const directRes = await callRpc(daemon.url, daemon.token, 'payments.card.set', {
        profileId,
        number: testCardNum,
        cardholderName: 'R11 Owner',
        expMonth: 12,
        expYear: 2030,
      });
      expect(directRes.ok).toBe(true);

      // When remote.trustProxy=true, plain HTTP forwarding MUST STILL be rejected as remote-unpaired
      await callRpc(daemon.url, daemon.token, 'settings.set', { key: 'remote.trustProxy', value: true });
      const trustedPlainHttp = await callRpc(
        daemon.url,
        daemon.token,
        'payments.card.set',
        { profileId, number: testCardNum, cardholderName: 'R11 Owner', expMonth: 12, expYear: 2030 },
        { 'X-Forwarded-For': '203.0.113.10', 'X-Forwarded-Proto': 'http' },
      );
      expect(trustedPlainHttp.ok).toBe(false);
      expect(trustedPlainHttp.message ?? '').toMatch(/remote-unpaired|untrusted transport/i);

      // When remote.trustProxy=true AND X-Forwarded-Proto=https, TLS-terminated proxy request succeeds
      const trustedHttps = await callRpc(
        daemon.url,
        daemon.token,
        'payments.card.set',
        { profileId, number: testCardNum, cardholderName: 'R11 Owner', expMonth: 12, expYear: 2030 },
        { 'X-Forwarded-For': '203.0.113.10', 'X-Forwarded-Proto': 'https' },
      );
      expect(trustedHttps.ok).toBe(true);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('compaction.restore emits session.rewound(clearAll) + redacted message.upserted + session.updated through EventSink and updates client-runtime cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r11-compaction-'));
    const dataDir = join(dir, 'data');
    const wsDir = join(dir, 'ws');
    mkdirSync(wsDir, { recursive: true });
    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
    });
    try {
      const nativeDriver = daemon.drivers.get('native') as NativeAgentDriver | undefined;
      expect(nativeDriver).toBeDefined();

      const customSecret = 'gv_r11_vault_secret_alpha_994411';
      const setSecRes = await callRpc(daemon.url, daemon.token, 'secrets.set', {
        key: 'R11_COMPACTION_TEST_SECRET',
        value: customSecret,
      });
      expect(setSecRes.ok).toBe(true);

      const proj = daemon.engine.upsertProject({ name: 'R11Comp', path: wsDir });
      const sess = daemon.engine.createSession({ projectId: proj.id, title: 'R11 Compaction Restore' });

      // Seed existing post-compaction messages (including thinking) into EventSink
      const now = Date.now();
      daemon.sink.commit([
        {
          sessionId: sess.id,
          event: {
            type: 'message.upserted',
            message: {
              id: 'stale_user_1',
              sessionId: sess.id,
              role: 'user',
              content: 'stale post-compaction message',
              deliveryState: 'sent',
              createdAt: now,
              updatedAt: now,
            },
          },
        },
        {
          sessionId: sess.id,
          event: {
            type: 'message.upserted',
            message: {
              id: 'stale_asst_1',
              sessionId: sess.id,
              role: 'assistant',
              content: 'stale assistant summary',
              thinking: 'stale thinking trace',
              deliveryState: 'sent',
              createdAt: now + 1,
              updatedAt: now + 1,
            },
          },
        },
      ]);

      // Hydrate a @goodvibes/client-runtime store BEFORE restore
      let clientState = createInitialClientState();
      clientState = applyShellSnapshot(clientState, daemon.sink.getShellSnapshot());
      const detailBefore = daemon.sink.getSessionDetail(sess.id);
      expect(detailBefore).toBeDefined();
      clientState = applySessionDetail(clientState, detailBefore!);
      expect(clientState.messagesBySession[sess.id]?.map((m) => m.id)).toEqual(['stale_user_1', 'stale_asst_1']);
      expect(clientState.thinkingByMessage['stale_asst_1']).toBe('stale thinking trace');

      // Save pre-compaction snapshot containing secrets in BOTH message content and tool output detail
      const snap = nativeDriver!.compactionSnapshots.save({
        sessionId: sess.id,
        timestamp: now + 10,
        trigger: 'manual',
        strategy: 'autocompact',
        messagesBefore: 3,
        messagesAfter: 2,
        tokensBeforeEstimate: 500,
        tokensAfterEstimate: 120,
        before: [
          { role: 'user', content: `Please inspect token=${customSecret}` },
          {
            role: 'assistant',
            content: `Checking secret=${customSecret} via tool`,
            toolCalls: [{ id: 'tc_r11_1', name: 'read_file', arguments: JSON.stringify({ path: 'config.txt' }) }],
          },
          { role: 'tool', toolCallId: 'tc_r11_1', content: `file contents: api=${customSecret}` },
        ],
        lineage: { originalTask: 'Inspect config', entries: [] },
      });

      const captured: EventEnvelope[] = [];
      const unsub = daemon.sink.subscribe((env) => {
        captured.push(env);
      });

      const restoreRes = await callRpc<{ ok: boolean; snapshotId: string; restoredMessages: number }>(
        daemon.url,
        daemon.token,
        'compaction.restore',
        { sessionId: sess.id, snapshotRef: snap.snapshotId },
      );
      unsub();

      expect(restoreRes.ok).toBe(true);
      expect(restoreRes.result?.restoredMessages).toBe(2);

      // Verify exact EventSink sequence: session.rewound(clearAll:true) -> message.upserted x2 -> session.updated
      expect(captured.map((e) => e.event.type)).toEqual([
        'session.rewound',
        'message.upserted',
        'message.upserted',
        'session.updated',
      ]);
      const rewindEv = captured[0]!.event;
      expect(rewindEv.type).toBe('session.rewound');
      if (rewindEv.type === 'session.rewound') {
        expect(rewindEv.clearAll).toBe(true);
        expect(rewindEv.removedCount).toBe(2);
      }

      // Verify redaction across BOTH emitted events AND persisted SQLite messages (content + tool detail)
      const serializedEvents = JSON.stringify(captured);
      expect(serializedEvents).not.toContain(customSecret);
      const persisted = daemon.sink.listMessages(sess.id);
      expect(persisted).toHaveLength(2);
      expect(persisted[0]!.content).not.toContain(customSecret);
      expect(persisted[0]!.content).toContain('[REDACTED');
      expect(persisted[1]!.content).not.toContain(customSecret);
      expect(persisted[1]!.content).toContain('[REDACTED');
      expect(persisted[1]!.tools).toHaveLength(1);
      expect(persisted[1]!.tools![0]!.detail).toBeDefined();
      expect(persisted[1]!.tools![0]!.detail).not.toContain(customSecret);
      expect(persisted[1]!.tools![0]!.detail).toContain('[REDACTED');

      // Apply all envelopes to @goodvibes/client-runtime and confirm stale messages & thinking are cleared
      for (const env of captured) {
        clientState = applyEnvelope(clientState, env);
      }
      const clientMsgs = clientState.messagesBySession[sess.id] ?? [];
      expect(clientMsgs).toHaveLength(2);
      expect(clientMsgs.map((m) => m.id)).toEqual([
        `restored_${snap.snapshotId}_0`,
        `restored_${snap.snapshotId}_1`,
      ]);
      expect(clientState.thinkingByMessage['stale_asst_1']).toBeUndefined();
      expect(JSON.stringify(clientMsgs)).not.toContain(customSecret);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('browserSecretResolver is strictly vault-only (ignores process.env), validates key format, and blocks daemon-needed keys case-insensitively', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r11-browser-sec-'));
    const prevDbUrl = process.env['DATABASE_URL'];
    const prevPgPass = process.env['PGPASSWORD'];
    try {
      process.env['DATABASE_URL'] = 'postgres://local-host-env-only/prod';
      process.env['PGPASSWORD'] = 'env-only-pg-secret-42';

      const store = new EncryptedSecretsStore(dir);
      store.set('site.shop.password', 'vault-shop-pw-881', 'surface-local');
      store.set('USER_PORTAL_LOGIN', 'vault-portal-login-99', 'surface-local');
      store.set('OPENAI_API_KEY', 'vault-daemon-only-openai-val', 'daemon-needed');
      store.set('payments.card.c1', '{"pan":"vault-card"}', 'daemon-needed');

      const resolver = createBrowserSecretResolver({ get: (k) => store.get(k) });

      // Host process.env vars NOT in vault MUST return undefined (NEVER leak process.env)
      expect(resolver('DATABASE_URL')).toBeUndefined();
      expect(resolver('PGPASSWORD')).toBeUndefined();
      expect(resolver('secret://DATABASE_URL')).toBeUndefined();

      // Allowed vault secrets resolve cleanly with or without GoodVibes secret URI prefixes
      expect(resolver('site.shop.password')).toBe('vault-shop-pw-881');
      expect(resolver('secret://site.shop.password')).toBe('vault-shop-pw-881');
      expect(resolver('goodvibes://secrets/site.shop.password')).toBe('vault-shop-pw-881');
      expect(resolver('goodvibes://secrets/goodvibes/site.shop.password')).toBe('vault-shop-pw-881');
      expect(resolver('USER_PORTAL_LOGIN')).toBe('vault-portal-login-99');

      // daemon-needed credentials blocked case-insensitively
      expect(resolver('OPENAI_API_KEY')).toBeUndefined();
      expect(resolver('openai_api_key')).toBeUndefined();
      expect(resolver('OpenAI_Api_Key')).toBeUndefined();
      expect(resolver('secret://openai_api_key')).toBeUndefined();

      // Internal vault prefixes blocked case-insensitively
      expect(resolver('payments.card.c1')).toBeUndefined();
      expect(resolver('PAYMENTS.CARD.C1')).toBeUndefined();
      expect(resolver('secret://payments.card.c1')).toBeUndefined();

      // Invalid vault key formats & prototype keys return undefined cleanly (never throw)
      expect(resolver('')).toBeUndefined();
      expect(resolver('   ')).toBeUndefined();
      expect(resolver('foo/bar')).toBeUndefined();
      expect(resolver('../escape')).toBeUndefined();
      expect(resolver('has spaces')).toBeUndefined();
      expect(resolver('__proto__')).toBeUndefined();
      expect(resolver('constructor')).toBeUndefined();
      expect(resolver('prototype')).toBeUndefined();
      expect(resolver('a'.repeat(129))).toBeUndefined();
    } finally {
      if (prevDbUrl === undefined) delete process.env['DATABASE_URL'];
      else process.env['DATABASE_URL'] = prevDbUrl;
      if (prevPgPass === undefined) delete process.env['PGPASSWORD'];
      else process.env['PGPASSWORD'] = prevPgPass;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('offline persisted MCP server replace preserves/clears headers & env cleanly, and mcp.servers.remove handles offline servers and rejects malformed IDs with 400 INVALID_PARAMS', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r11-mcp-offline-'));
    const dataDir = join(dir, 'data');
    const dbPath = join(dataDir, 'goodvibes.db');

    const observedAuthHeaders: Array<string | null> = [];
    const observedCustomHeaders: Array<string | null> = [];
    let mcpHttpOnline = true;
    const mcpServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        if (!mcpHttpOnline) return new Response('offline for startup test', { status: 503 });
        if (req.method === 'DELETE') return new Response(null, { status: 200 });
        observedAuthHeaders.push(req.headers.get('authorization'));
        observedCustomHeaders.push(req.headers.get('x-r11-custom'));
        const body = (await req.json()) as { id?: number | string; method?: string };
        if (body.method === 'server/discover') return new Response(null, { status: 405 });
        if (body.method === 'initialize') {
          return Response.json(
            {
              jsonrpc: '2.0',
              id: body.id,
              result: {
                protocolVersion: '2025-03-26',
                capabilities: { tools: {} },
                serverInfo: { name: 'r11-http-mcp', version: '1.0.0' },
              },
            },
            { headers: { 'Mcp-Session-Id': 'r11-http-sess' } },
          );
        }
        if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
        if (body.method === 'tools/list') {
          return Response.json({
            jsonrpc: '2.0',
            id: body.id,
            result: {
              tools: [
                {
                  name: 'r11_echo',
                  description: 'R11 echo tool',
                  inputSchema: { type: 'object', properties: {} },
                },
              ],
            },
          });
        }
        return Response.json({ jsonrpc: '2.0', id: body.id, result: {} });
      },
    });
    const liveMcpUrl = `http://127.0.0.1:${mcpServer.port}/mcp`;

    // Reserve a closed ephemeral port so daemon restart sees the persisted MCP server as offline
    const tempDead = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('ok') });
    const deadMcpUrl = `http://127.0.0.1:${tempDead.port}/mcp`;
    tempDead.stop(true);

    // Tiny stdio MCP stub that records process.env.R11_STDIO_ENV on initialize (constant tool schema for digest pinning)
    // and exits non-zero when offlineFlagPath exists so startup reconnect sees the same command as offline.
    const stdioEnvLogPath = join(dir, 'stdio-env-log.txt');
    const stdioOfflineFlagPath = join(dir, 'stdio-offline.flag');
    const stdioStubPath = join(dir, 'stdio-mcp-stub.mjs');
    writeFileSync(
      stdioStubPath,
      [
        `import { appendFileSync, existsSync } from 'node:fs';`,
        `import { createInterface } from 'node:readline';`,
        `if (existsSync(${JSON.stringify(stdioOfflineFlagPath)})) process.exit(1);`,
        `const rl = createInterface({ input: process.stdin });`,
        `rl.on('line', (line) => {`,
        `  if (!line.trim()) return;`,
        `  const msg = JSON.parse(line);`,
        `  if (msg.method === 'initialize') {`,
        `    appendFileSync(${JSON.stringify(stdioEnvLogPath)}, (process.env.R11_STDIO_ENV ?? 'MISSING') + '\\n', 'utf8');`,
        `    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'r11-stdio', version: '1.0.0' } } }) + '\\n');`,
        `  } else if (msg.method === 'tools/list') {`,
        `    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'r11_stdio_tool', description: 'R11 stdio echo tool', inputSchema: { type: 'object', properties: {} } }] } }) + '\\n');`,
        `  }`,
        `});`,
      ].join('\n'),
      'utf8',
    );

    try {
      // Step 1: Seed persisted HTTP & stdio servers with secrets on daemon1, then stop
      const d1 = await startDaemon({ host: '127.0.0.1', port: 0, dataDir, dbPath });
      try {
        const addHttp = await callRpc(d1.url, d1.token, 'mcp.servers.add', {
          id: 'offline-http',
          transport: 'http',
          url: liveMcpUrl,
          headers: { Authorization: 'Bearer r11-saved-hdr', 'X-R11-Custom': 'hdr-val-1' },
        });
        expect(addHttp.ok).toBe(true);

        const addStdio = await callRpc(d1.url, d1.token, 'mcp.servers.add', {
          id: 'offline-stdio',
          transport: 'stdio',
          command: [process.execPath, stdioStubPath],
          env: { R11_STDIO_ENV: 'saved-env-v1' },
          useBubblewrap: false,
        });
        expect(addStdio.ok).toBe(true);
      } finally {
        await d1.stop();
      }

      // Step 2: Take the SAME endpoints temporarily offline so daemon2 starts with them persisted-but-offline
      // (preserving exact persisted URL/command so `targetChangedOnReplace` stays false on reconnect)
      mcpHttpOnline = false;
      writeFileSync(stdioOfflineFlagPath, 'offline', 'utf8');
      observedAuthHeaders.length = 0;
      observedCustomHeaders.length = 0;
      const d2 = await startDaemon({ host: '127.0.0.1', port: 0, dataDir, dbPath });
      try {
        const listedBefore = await callRpc<{
          servers: Array<{ id: string; status: string; toolCount: number; lastError?: string }>;
        }>(d2.url, d2.token, 'mcp.servers.list');
        const offlineHttpBefore = listedBefore.result?.servers.find((s) => s.id === 'offline-http');
        const offlineStdioBefore = listedBefore.result?.servers.find((s) => s.id === 'offline-stdio');
        expect(offlineHttpBefore?.status).toBe('reconnecting');
        expect(offlineHttpBefore?.toolCount).toBe(0);
        expect(offlineHttpBefore?.lastError).toBeTruthy();
        expect(offlineStdioBefore?.status).toBe('reconnecting');
        expect(offlineStdioBefore?.toolCount).toBe(0);
        expect(offlineStdioBefore?.lastError).toBeTruthy();

        // Bring both endpoints back online before calling replace:true
        mcpHttpOnline = true;
        rmSync(stdioOfflineFlagPath, { force: true });

        // 4a: replace:true WITHOUT headers MUST preserve saved headers for offline persisted HTTP server
        const repKeepHttp = await callRpc(d2.url, d2.token, 'mcp.servers.add', {
          id: 'offline-http',
          transport: 'http',
          url: liveMcpUrl,
          replace: true,
        });
        expect(repKeepHttp.ok).toBe(true);
        expect(observedAuthHeaders).toContain('Bearer r11-saved-hdr');
        expect(observedCustomHeaders).toContain('hdr-val-1');

        // 4b: replace:true WITHOUT env MUST preserve saved env for offline persisted stdio server
        const repKeepStdio = await callRpc(d2.url, d2.token, 'mcp.servers.add', {
          id: 'offline-stdio',
          transport: 'stdio',
          command: [process.execPath, stdioStubPath],
          useBubblewrap: false,
          replace: true,
        });
        expect(repKeepStdio.ok).toBe(true);
        const envLogAfterKeep = readFileSync(stdioEnvLogPath, 'utf8').trim().split('\n');
        expect(envLogAfterKeep.at(-1)).toBe('saved-env-v1');
      } finally {
        await d2.stop();
      }

      // Step 3: Boot daemon3 with both endpoints offline again — test explicit empty headers/env clearing, offline remove, and malformed ID 400
      mcpHttpOnline = false;
      writeFileSync(stdioOfflineFlagPath, 'offline', 'utf8');
      observedAuthHeaders.length = 0;
      observedCustomHeaders.length = 0;
      const d3 = await startDaemon({ host: '127.0.0.1', port: 0, dataDir, dbPath });
      const d3Secrets = new EncryptedSecretsStore(dataDir);
      try {
        mcpHttpOnline = true;
        rmSync(stdioOfflineFlagPath, { force: true });
        // Explicit headers: {} MUST clear saved headers and NOT send stale ones
        const repClearHttp = await callRpc(d3.url, d3.token, 'mcp.servers.add', {
          id: 'offline-http',
          transport: 'http',
          url: liveMcpUrl,
          headers: {},
          replace: true,
        });
        expect(repClearHttp.ok).toBe(true);
        expect(observedAuthHeaders.every((h) => h === null)).toBe(true);
        expect(observedCustomHeaders.every((h) => h === null)).toBe(true);
        expect(d3Secrets.get('mcp.offline-http.headers')).toBeUndefined();

        // Explicit env: {} MUST clear saved env and NOT pass stale env
        const repClearStdio = await callRpc(d3.url, d3.token, 'mcp.servers.add', {
          id: 'offline-stdio',
          transport: 'stdio',
          command: [process.execPath, stdioStubPath],
          env: {},
          useBubblewrap: false,
          replace: true,
        });
        expect(repClearStdio.ok).toBe(true);
        const envLogAfterClear = readFileSync(stdioEnvLogPath, 'utf8').trim().split('\n');
        expect(envLogAfterClear.at(-1)).toBe('MISSING');
        expect(d3Secrets.get('mcp.offline-stdio.env')).toBeUndefined();

        // Offline persisted server remove: seed DB row + all 3 secret keys without live entry
        d3.sink.db.query(`
          INSERT OR REPLACE INTO mcp_servers (id, transport, command_json, url, cwd, use_bubblewrap, boundary, isolate_network, expected_digest, updated_at)
          VALUES (?, 'http', NULL, ?, ?, 1, NULL, 0, NULL, ?)
        `).run('offline-rm', deadMcpUrl, dir, Date.now());
        const offlineRmOAuthKey = mcpOAuthSecretKey('offline-rm');
        d3Secrets.set('mcp.offline-rm.headers', JSON.stringify({ Authorization: 'Bearer dead' }), 'daemon-needed');
        d3Secrets.set('mcp.offline-rm.env', JSON.stringify({ FOO: 'bar' }), 'daemon-needed');
        d3Secrets.set(offlineRmOAuthKey, JSON.stringify({ accessToken: 'dead-oauth' }), 'daemon-needed');

        const rmOffline = await callRpc<{ removed: boolean }>(d3.url, d3.token, 'mcp.servers.remove', { id: 'offline-rm' });
        expect(rmOffline.ok).toBe(true);
        expect(rmOffline.result?.removed).toBe(true);
        expect(d3.sink.db.query<{ id: string }, [string]>('SELECT id FROM mcp_servers WHERE id = ?').get('offline-rm')).toBeNull();
        expect(d3Secrets.get('mcp.offline-rm.headers')).toBeUndefined();
        expect(d3Secrets.get('mcp.offline-rm.env')).toBeUndefined();
        expect(d3Secrets.get(offlineRmOAuthKey)).toBeUndefined();

        // Removing a truly nonexistent server returns { removed: false }
        const rmAgain = await callRpc<{ removed: boolean }>(d3.url, d3.token, 'mcp.servers.remove', { id: 'offline-rm' });
        expect(rmAgain.ok).toBe(true);
        expect(rmAgain.result?.removed).toBe(false);

        // Malformed ID MUST fail schema validation with HTTP 400 INVALID_PARAMS (not 500)
        const rmBadId = await callRpc(d3.url, d3.token, 'mcp.servers.remove', { id: 'foo/bar' });
        expect(rmBadId.ok).toBe(false);
        expect(rmBadId.status).toBe(400);
        expect(rmBadId.code).toBe('INVALID_PARAMS');
      } finally {
        await d3.stop();
      }
    } finally {
      mcpServer.stop(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('v3.import changing permissions.mode syncs autonomy.level, evicts cached external DriverSessions, and broadcasts settings.updated', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-r11-v3import-'));
    const dataDir = join(dir, 'data');
    const wsDir = join(dir, 'ws');
    const v3Dir = join(dir, 'v3-home');
    mkdirSync(wsDir, { recursive: true });
    mkdirSync(v3Dir, { recursive: true });
    writeFileSync(
      join(v3Dir, 'settings.json'),
      JSON.stringify({ permissions: { mode: 'plan' } }),
      'utf8',
    );

    let extStartCount = 0;
    let extStopCount = 0;
    const startedModes: Array<string | undefined> = [];

    const extDriver: AgentDriver = {
      id: 'claude-code',
      displayName: 'R11 External Stub',
      capabilities: { streaming: true, tools: true, steer: false, rollback: false, usageProbe: false },
      async probeStatus() {
        return {
          id: 'claude-code',
          displayName: 'R11 External Stub',
          installed: true,
          authenticated: true,
          models: ['claude-sonnet-4'],
          capabilities: this.capabilities,
        };
      },
      async startSession(opts) {
        extStartCount += 1;
        startedModes.push(opts.permissionMode);
        return {
          driverId: 'claude-code',
          sessionId: opts.sessionId,
          async sendTurn(prompt) {
            return { content: `ext-ok:${prompt}`, cancelled: false };
          },
          async interrupt() {},
          async stop() {
            extStopCount += 1;
          },
        };
      },
    };

    const daemon = await startDaemon({
      host: '127.0.0.1',
      port: 0,
      dataDir,
      dbPath: join(dataDir, 'goodvibes.db'),
      customDrivers: [extDriver],
    });
    try {
      const waitTurnDone = (sessionId: string): Promise<string> =>
        new Promise((resolve) => {
          const unsub = daemon.sink.subscribe((env) => {
            if (
              env.sessionId === sessionId
              && (env.event.type === 'turn.completed' || env.event.type === 'turn.failed' || env.event.type === 'turn.cancelled')
            ) {
              unsub();
              resolve(env.event.type);
            }
          });
        });

      const proj = daemon.engine.upsertProject({ name: 'R11V3', path: wsDir });
      const sess = daemon.engine.createSession({ projectId: proj.id, title: 'R11 V3 Mode Sync', driverId: 'claude-code' });

      // Run a turn under initial default mode ('jev-decides') so activeDriverSessions caches the external DriverSession
      const done1 = waitTurnDone(sess.id);
      await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: sess.id, content: 'turn 1' });
      expect(await done1).toBe('turn.completed');
      expect(extStartCount).toBe(1);
      expect(extStopCount).toBe(0);
      expect(startedModes).toEqual(['jev-decides']);

      const settingsEvents: Array<{ permissionMode: string; autonomyLevel?: string | undefined }> = [];
      const unsubSettings = daemon.sink.subscribe((env) => {
        if (env.event.type === 'settings.updated') {
          settingsEvents.push({
            permissionMode: env.event.permissionMode,
            autonomyLevel: env.event.autonomyLevel,
          });
        }
      });

      const importRes = await callRpc(daemon.url, daemon.token, 'v3.import', { sourceDir: v3Dir });
      unsubSettings();
      expect(importRes.ok).toBe(true);

      // permissions.mode & autonomy.level synced, settings.updated emitted; the program is left as it is until the next message
      expect(daemon.sink.getSetting('permissions.mode', 'jev-decides')).toBe('plan');
      expect(daemon.sink.getSetting<string | null>('autonomy.level', null)).toBe('off');
      expect(extStopCount).toBe(0);
      expect(settingsEvents).toEqual([{ permissionMode: 'plan', autonomyLevel: 'off' }]);

      // Next turn spawns a fresh external DriverSession with the imported 'plan' permission mode
      const done2 = waitTurnDone(sess.id);
      await callRpc(daemon.url, daemon.token, 'turn.send', { sessionId: sess.id, content: 'turn 2' });
      expect(await done2).toBe('turn.completed');
      expect(extStopCount).toBe(1);
      expect(extStartCount).toBe(2);
      expect(startedModes).toEqual(['jev-decides', 'plan']);
    } finally {
      await daemon.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
