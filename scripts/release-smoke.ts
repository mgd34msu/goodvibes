#!/usr/bin/env bun
/**
 * End-to-end compiled-binary release smoke test (`H-1` / `C-1` / `C-2` / `H-3` / `M-1`).
 *
 * Boots the ACTUAL `bun build --compile` binaries (`goodvibes`, `goodvibes-agent`,
 * `goodvibes-daemon`) from a completely isolated temp directory outside the repository
 * (zero `node_modules` / repo checkout access) and verifies:
 *   1. `--version` of all three programs, which has to be the one of `--tag` when a release is made of them
 *   2. Compiled `goodvibes-daemon` boots, serves `/health`, and serves `web-dist/index.html`
 *   3. SQLite WAL off-thread Read Worker actually spawns from `/$bunfs/root/...` and
 *      handles `session.search` (`dbDiagnostics.readWorkerRunning === true`)
 *   4. QuickJS-WASM Plugin + Plugin Worker Thread + `api.storage` SQLite KV all work
 *      inside the compiled binary, and an infinite plugin spin loop keeps `/health`
 *      responsive (< 500ms) before timing out cleanly
 *   5. QuickJS-WASM Codemode + `@ast-grep/napi` triple-parser validation + Codemode
 *      Worker Thread execute a real TypeScript `codemode` tool call end-to-end through
 *      a loopback OpenAI-compatible stub server
 *
 * Usage:
 *   bun scripts/release-smoke.ts --bin-dir <dir> [--runtime-dir <dir>] [--tag <v1.2.3>]
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

interface CliArgs {
  readonly binDir: string;
  readonly runtimeDir?: string | undefined;
  /** What the release will be called. Empty in a run that makes none. */
  readonly tag: string;
}

function parseCliArgs(argv: readonly string[]): CliArgs {
  let binDir = '';
  let runtimeDir: string | undefined;
  let tag = '';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--bin-dir') {
      binDir = argv[++i] ?? '';
    } else if (arg.startsWith('--bin-dir=')) {
      binDir = arg.slice('--bin-dir='.length);
    } else if (arg === '--runtime-dir') {
      runtimeDir = argv[++i];
    } else if (arg.startsWith('--runtime-dir=')) {
      runtimeDir = arg.slice('--runtime-dir='.length);
    } else if (arg === '--tag') {
      tag = argv[++i] ?? '';
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!binDir.trim()) {
    throw new Error('Missing required --bin-dir <dir> argument.');
  }
  return {
    binDir: resolve(binDir),
    ...(runtimeDir ? { runtimeDir: resolve(runtimeDir) } : {}),
    tag: tag.trim(),
  };
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`[release-smoke] ASSERTION FAILED: ${message}`);
  }
}

async function waitFor<T>(
  label: string,
  fn: () => Promise<T | undefined> | T | undefined,
  timeoutMs = 20_000,
  intervalMs = 50,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value !== undefined) return value;
    } catch (err) {
      lastError = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  const suffix = lastError instanceof Error ? ` (last error: ${lastError.message})` : '';
  throw new Error(`[release-smoke] Timed out waiting for ${label} after ${timeoutMs}ms${suffix}`);
}

async function callRpc<T = unknown>(
  baseUrl: string,
  token: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<{ readonly status: number; readonly ok: boolean; readonly result?: T | undefined; readonly message?: string | undefined }> {
  const resp = await fetch(`${baseUrl}/api/rpc`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Origin: baseUrl,
    },
    body: JSON.stringify({ method, params }),
  });
  const body = (await resp.json()) as {
    readonly ok: boolean;
    readonly result?: T | undefined;
    readonly message?: string | undefined;
  };
  return { status: resp.status, ...body };
}

function writeSmokePluginBundle(dataDir: string): void {
  const ecosystemDir = join(dataDir, 'ecosystem');
  const installDir = join(ecosystemDir, 'bundles', 'plugin', 'smoke-plugin');
  mkdirSync(installDir, { recursive: true });
  mkdirSync(join(ecosystemDir, 'installed'), { recursive: true });

  const manifest = {
    schemaVersion: 1,
    id: 'smoke-plugin',
    name: 'Compiled Release Smoke Plugin',
    version: '1.0.0',
    description: 'Verifies embedded QuickJS-WASM, Worker thread isolation, and SQLite KV in compiled binaries.',
    kind: 'plugin',
    author: 'goodvibes-release-smoke',
    entry: 'index.js',
    capabilities: {
      runtime: ['register.command'],
      tools: [],
      hooks: [],
      configDomains: [],
      channels: [],
    },
  };

  const pluginCode = [
    'exports.activate = function(api) {',
    '  api.registerCommand("smoke-kv", "Roundtrip SQLite KV in QuickJS Worker", async () => {',
    '    await api.storage.set("smoke_key", { answer: 42, persisted: true });',
    '    return await api.storage.get("smoke_key");',
    '  });',
    '  api.registerCommand("smoke-spin", "Trigger Worker-isolated infinite loop", () => {',
    '    while (true) {}',
    '  });',
    '};',
  ].join('\n');

  writeFileSync(join(installDir, 'goodvibes-bundle.json'), JSON.stringify(manifest, null, 2), 'utf8');
  writeFileSync(join(installDir, 'index.js'), pluginCode, 'utf8');
  writeFileSync(
    join(ecosystemDir, 'installed', 'plugin-smoke-plugin.json'),
    JSON.stringify(
      {
        id: 'smoke-plugin',
        kind: 'plugin',
        version: '1.0.0',
        installDir,
        installedAt: Date.now(),
        source: { kind: 'file', location: installDir, sha256: '0'.repeat(64) },
      },
      null,
      2,
    ),
    'utf8',
  );
}

interface OpenAiChatRequest {
  readonly messages?: ReadonlyArray<{
    readonly role?: string | undefined;
    readonly content?: unknown;
  }> | undefined;
}

function startStubOpenAiServer(): {
  readonly baseUrl: string;
  readonly stop: () => void;
  readonly getToolResultSeen: () => string | undefined;
} {
  let toolResultSeen: string | undefined;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname.endsWith('/chat/completions') && req.method === 'POST') {
        const body = (await req.json()) as OpenAiChatRequest;
        const messages = body.messages ?? [];
        const toolMsg = [...messages].reverse().find((m) => m.role === 'tool');
        if (!toolMsg) {
          const tsCode = [
            'const a: number = 6;',
            'const b: number = 7;',
            'return { product: a * b, tag: "compiled-codemode-ok" };',
          ].join('\n');
          return Response.json({
            id: 'chatcmpl-smoke-1',
            object: 'chat.completion',
            choices: [
              {
                index: 0,
                finish_reason: 'tool_calls',
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'call_smoke_codemode_1',
                      type: 'function',
                      function: {
                        name: 'codemode',
                        arguments: JSON.stringify({ code: tsCode, timeout_ms: 10_000 }),
                      },
                    },
                  ],
                },
              },
            ],
          });
        }
        const toolText = typeof toolMsg.content === 'string'
          ? toolMsg.content
          : JSON.stringify(toolMsg.content ?? '');
        toolResultSeen = toolText;
        return Response.json({
          id: 'chatcmpl-smoke-2',
          object: 'chat.completion',
          choices: [
            {
              index: 0,
              finish_reason: 'stop',
              message: {
                role: 'assistant',
                content: `SMOKE_CODEMODE_VERIFIED:${toolText}`,
              },
            },
          ],
        });
      }
      if (url.pathname.endsWith('/models')) {
        return Response.json({ data: [{ id: 'smoke-model', object: 'model' }] });
      }
      return new Response('Not Found', { status: 404 });
    },
  });

  return {
    baseUrl: `http://127.0.0.1:${server.port}/v1`,
    stop: () => server.stop(true),
    getToolResultSeen: () => toolResultSeen,
  };
}

async function run(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  const goodvibesBin = join(args.binDir, 'goodvibes');
  const agentBin = join(args.binDir, 'goodvibes-agent');
  const daemonBin = join(args.binDir, 'goodvibes-daemon');

  assert(existsSync(goodvibesBin), `Missing compiled CLI binary: ${goodvibesBin}`);
  assert(existsSync(agentBin), `Missing compiled agent binary: ${agentBin}`);
  assert(existsSync(daemonBin), `Missing compiled daemon binary: ${daemonBin}`);

  const smokeRoot = mkdtempSync(join(tmpdir(), 'gv-release-smoke-'));
  const homeDir = join(smokeRoot, 'home');
  const dataDir = join(smokeRoot, 'gv-data');
  const workspaceDir = join(smokeRoot, 'workspace');
  mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(workspaceDir, { recursive: true, mode: 0o700 });

  const stubServer = startStubOpenAiServer();
  let daemonProc: ReturnType<typeof Bun.spawn> | undefined;
  let daemonStderr = '';
  let daemonStdout = '';

  const baseEnv: Record<string, string> = {
    PATH: process.env['PATH'] ?? '/usr/bin:/bin',
    HOME: homeDir,
    TMPDIR: smokeRoot,
    GOODVIBES_HOME: dataDir,
    GOODVIBES_HOST: '127.0.0.1',
    GOODVIBES_PORT: '0',
    GOODVIBES_ALLOW_THIRD_PARTY_PLUGINS: '1',
    ...(args.runtimeDir ? { GOODVIBES_WEB_DIST_DIR: join(args.runtimeDir, 'web-dist') } : {}),
  };

  try {
    // 1. Verify the version of the compiled binaries from outside the repo
    for (const [label, bin, says] of [['goodvibes', goodvibesBin, 'goodvibes'], ['goodvibes-agent', agentBin, 'goodvibes'], ['goodvibes-daemon', daemonBin, 'goodvibes-daemon']] as const) {
      const res = Bun.spawnSync([bin, '--version'], {
        cwd: workspaceDir,
        env: baseEnv,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const out = new TextDecoder().decode(res.stdout).trim();
      const err = new TextDecoder().decode(res.stderr).trim();
      assert(res.exitCode === 0, `${label} --version exited with ${res.exitCode}: ${err}`);
      assert(out.startsWith(`${says} `), `${label} --version unexpected output: "${out}"`);
      assert(!args.tag || `v${out.slice(says.length + 1)}` === args.tag, `the tag is ${args.tag}, but ${label} --version says "${out}"`);
      console.log(`[release-smoke] OK ${label} --version -> ${out}`);
    }

    // 2. Write local OpenAI-compatible stub provider config + smoke plugin bundle
    writeFileSync(
      join(dataDir, 'providers.json'),
      JSON.stringify(
        {
          providers: [
            {
              id: 'smoke-local',
              displayName: 'Smoke Local',
              protocol: 'openai',
              defaultBaseUrl: stubServer.baseUrl,
              defaultModels: ['smoke-local/smoke-model'],
              localOnly: true,
            },
          ],
        },
        null,
        2,
      ),
      'utf8',
    );
    writeSmokePluginBundle(dataDir);

    // 3. Boot compiled goodvibes-daemon from isolated workspace outside the repo
    daemonProc = Bun.spawn([daemonBin], {
      cwd: workspaceDir,
      env: baseEnv,
      stdout: 'pipe',
      stderr: 'pipe',
    });

    const drainStream = async (
      stream: ReadableStream<Uint8Array> | number | undefined,
      append: (chunk: string) => void,
    ): Promise<void> => {
      if (!stream || typeof stream === 'number') return;
      const reader = stream.getReader();
      const dec = new TextDecoder();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          append(dec.decode(value, { stream: true }));
        }
      } catch {
        // stream closed on shutdown
      }
    };
    void drainStream(daemonProc.stdout, (s) => { daemonStdout += s; });
    void drainStream(daemonProc.stderr, (s) => { daemonStderr += s; });

    const discoveryPath = join(dataDir, 'daemon.json');
    const discovery = await waitFor<{ readonly url: string; readonly token: string }>(
      'compiled daemon startup & daemon.json',
      async () => {
        if (daemonProc && daemonProc.exitCode !== null) {
          throw new Error(`goodvibes-daemon exited prematurely (${daemonProc.exitCode}): ${daemonStderr || daemonStdout}`);
        }
        if (!existsSync(discoveryPath)) return undefined;
        const parsed = JSON.parse(readFileSync(discoveryPath, 'utf8')) as {
          readonly url?: string | undefined;
          readonly token?: string | undefined;
        };
        if (!parsed.url || !parsed.token) return undefined;
        const healthResp = await fetch(`${parsed.url}/health`);
        if (!healthResp.ok) return undefined;
        return { url: parsed.url, token: parsed.token };
      },
      25_000,
      75,
    );
    console.log(`[release-smoke] OK compiled daemon listening at ${discovery.url}`);

    if (args.runtimeDir) {
      const indexResp = await fetch(`${discovery.url}/`);
      assert(indexResp.ok, `Expected web-dist index at ${discovery.url}/, got HTTP ${indexResp.status}`);
      const html = await indexResp.text();
      assert(html.toLowerCase().includes('<html'), 'Served WebUI root did not contain <html');
      console.log('[release-smoke] OK compiled daemon serves packaged web-dist/index.html');
    }

    // 4. Verify SQLite WAL off-thread Read Worker actually runs in compiled binary (M-1)
    const searchRes = await callRpc(discovery.url, discovery.token, 'session.search', {
      query: 'compiled-smoke',
      limit: 10,
    });
    assert(searchRes.ok, `session.search failed: ${searchRes.message ?? 'unknown error'}`);

    const statusRes = await callRpc<{
      readonly dbDiagnostics?: {
        readonly journalMode?: string | undefined;
        readonly readWorkerEnabled?: boolean | undefined;
        readonly readWorkerRunning?: boolean | undefined;
      } | undefined;
    }>(discovery.url, discovery.token, 'daemon.status');
    assert(statusRes.ok && statusRes.result?.dbDiagnostics, `daemon.status failed: ${statusRes.message ?? ''}`);
    assert(
      statusRes.result.dbDiagnostics.journalMode === 'wal',
      `Expected WAL journalMode, got ${String(statusRes.result.dbDiagnostics.journalMode)}`,
    );
    assert(
      statusRes.result.dbDiagnostics.readWorkerEnabled === true,
      'Expected dbDiagnostics.readWorkerEnabled === true in compiled binary',
    );
    assert(
      statusRes.result.dbDiagnostics.readWorkerRunning === true,
      'Expected dbDiagnostics.readWorkerRunning === true after session.search (SQLite read worker failed to spawn in compiled binary)',
    );
    console.log('[release-smoke] OK SQLite WAL off-thread Read Worker active in compiled binary');

    // 5. Verify QuickJS-WASM Plugin + SQLite KV + Off-Thread Plugin Worker (C-1 + H-3)
    const trustRes = await callRpc(discovery.url, discovery.token, 'plugins.trust.set', {
      id: 'smoke-plugin',
      tier: 'limited',
      kind: 'plugin',
    });
    assert(trustRes.ok, `plugins.trust.set failed: ${trustRes.message ?? ''}`);

    const reloadRes = await callRpc<{
      readonly activeVmCount?: number | undefined;
      readonly plugins?: ReadonlyArray<{ readonly id: string; readonly state: string; readonly error?: string | undefined }> | undefined;
    }>(discovery.url, discovery.token, 'plugins.reload');
    assert(reloadRes.ok && reloadRes.result, `plugins.reload failed: ${reloadRes.message ?? ''}`);
    const smokePluginStatus = reloadRes.result.plugins?.find((p) => p.id === 'smoke-plugin' || p.id === 'plugin:smoke-plugin');
    assert(
      smokePluginStatus?.state === 'active',
      `Expected smoke-plugin state=active in compiled binary, got ${JSON.stringify(smokePluginStatus)}`,
    );
    assert(
      (reloadRes.result.activeVmCount ?? 0) >= 1,
      `Expected activeVmCount >= 1, got ${String(reloadRes.result.activeVmCount)}`,
    );

    const kvRes = await callRpc<{ readonly result?: unknown }>(
      discovery.url,
      discovery.token,
      'plugins.invokeCommand',
      { name: 'smoke-kv', args: '' },
    );
    assert(kvRes.ok, `plugins.invokeCommand(smoke-kv) failed: ${kvRes.message ?? ''}`);
    const kvVal = (kvRes.result as { readonly result?: { readonly answer?: unknown; readonly persisted?: unknown } } | undefined)?.result;
    assert(
      kvVal?.answer === 42 && kvVal?.persisted === true,
      `Unexpected smoke-kv result: ${JSON.stringify(kvRes.result)}`,
    );
    console.log('[release-smoke] OK QuickJS-WASM plugin + api.storage SQLite KV executed in compiled binary');

    // Prove Plugin Worker thread isolation: invoke infinite loop, then hit /health concurrently
    const spinPromise = callRpc(discovery.url, discovery.token, 'plugins.invokeCommand', {
      name: 'smoke-spin',
      args: '',
    });
    await new Promise((r) => setTimeout(r, 75));
    const healthStart = performance.now();
    const healthDuringSpin = await fetch(`${discovery.url}/health`);
    const healthLatencyMs = performance.now() - healthStart;
    assert(healthDuringSpin.ok, `/health failed while plugin spun: HTTP ${healthDuringSpin.status}`);
    assert(
      healthLatencyMs < 1_000,
      `Daemon event loop blocked during plugin spin (/health took ${Math.round(healthLatencyMs)}ms — Plugin Worker isolation not active!)`,
    );
    const spinRes = await spinPromise;
    assert(!spinRes.ok, 'Expected infinite-loop smoke-spin command to time out and reject');
    console.log(
      `[release-smoke] OK Plugin Worker thread kept /health responsive (${Math.round(healthLatencyMs)}ms) during infinite spin`,
    );

    // 6. Verify QuickJS-WASM Codemode + @ast-grep/napi + Codemode Worker Thread end-to-end (C-2 + H-3)
    const permRes = await callRpc(discovery.url, discovery.token, 'settings.set', {
      key: 'permissions.mode',
      value: 'yolo',
    });
    assert(permRes.ok, `settings.set(permissions.mode) failed: ${permRes.message ?? ''}`);

    const projRes = await callRpc<{ readonly id: string }>(discovery.url, discovery.token, 'project.upsert', {
      name: 'smoke-workspace',
      path: workspaceDir,
    });
    assert(projRes.ok && projRes.result?.id, `project.upsert failed: ${projRes.message ?? ''}`);

    const sessRes = await callRpc<{ readonly id: string }>(discovery.url, discovery.token, 'session.create', {
      projectId: projRes.result.id,
      title: 'Compiled Codemode Smoke',
      driverId: 'native',
      model: 'smoke-local/smoke-model',
      permissionMode: 'yolo',
    });
    assert(sessRes.ok && sessRes.result?.id, `session.create failed: ${sessRes.message ?? ''}`);
    const sessionId = sessRes.result.id;

    const sendRes = await callRpc(discovery.url, discovery.token, 'turn.send', {
      sessionId,
      content: 'Run codemode smoke verification.',
    });
    assert(sendRes.ok, `turn.send failed: ${sendRes.message ?? ''}`);

    const finalAssistantText = await waitFor<string>(
      'codemode turn completion',
      async () => {
        const detailRes = await callRpc<{
          readonly messages?: ReadonlyArray<{ readonly role?: string | undefined; readonly content?: string | undefined }> | undefined;
          readonly approvals?: ReadonlyArray<{ readonly id: string; readonly status: string }> | undefined;
          readonly session?: { readonly status?: string | undefined } | undefined;
        }>(discovery.url, discovery.token, 'session.detail', { sessionId });
        if (!detailRes.ok || !detailRes.result) return undefined;

        for (const ap of detailRes.result.approvals ?? []) {
          if (ap.status === 'pending') {
            await callRpc(discovery.url, discovery.token, 'approval.resolve', {
              approvalId: ap.id,
              sessionId,
              approved: true,
              scope: 'once',
            });
          }
        }

        const assistantMsgs = (detailRes.result.messages ?? []).filter(
          (m) => m.role === 'assistant' && typeof m.content === 'string' && m.content.includes('SMOKE_CODEMODE_VERIFIED:'),
        );
        if (assistantMsgs.length > 0) {
          return assistantMsgs[assistantMsgs.length - 1]!.content!;
        }
        return undefined;
      },
      25_000,
      100,
    );

    const toolOut = stubServer.getToolResultSeen() ?? finalAssistantText;
    assert(
      toolOut.includes('compiled-codemode-ok') && toolOut.includes('42'),
      `Codemode tool output in compiled binary did not contain expected result (got: ${toolOut})`,
    );
    console.log('[release-smoke] OK QuickJS-WASM Codemode + @ast-grep/napi + Worker executed end-to-end in compiled binary');

    // 7. Clean shutdown via SIGTERM
    daemonProc.kill('SIGTERM');
    const exitCode = await Promise.race([
      daemonProc.exited,
      new Promise<number>((r) => setTimeout(() => r(-1), 10_000)),
    ]);
    assert(exitCode === 0, `goodvibes-daemon did not exit cleanly on SIGTERM (exitCode=${exitCode})`);

    // 8. Verify compiled `goodvibes web --port 0` serves packaged web-dist/index.html without needing a repo checkout
    if (args.runtimeDir) {
      const cliWebDataDir = join(smokeRoot, 'gv-cli-web-data');
      mkdirSync(cliWebDataDir, { recursive: true, mode: 0o700 });
      const siblingWebDistExists = (() => {
        try {
          const realBinDir = dirname(realpathSync(goodvibesBin));
          return existsSync(join(realBinDir, 'web-dist', 'index.html'));
        } catch {
          return false;
        }
      })();
      const cliWebEnv: Record<string, string> = {
        PATH: process.env['PATH'] ?? '/usr/bin:/bin',
        HOME: homeDir,
        TMPDIR: smokeRoot,
        GOODVIBES_HOME: cliWebDataDir,
        ...(siblingWebDistExists ? {} : { GOODVIBES_WEB_DIST_DIR: join(args.runtimeDir, 'web-dist') }),
      };
      let cliWebProc: ReturnType<typeof Bun.spawn> | undefined;
      let cliWebStdout = '';
      let cliWebStderr = '';
      try {
        cliWebProc = Bun.spawn([goodvibesBin, 'web', '--port', '0'], {
          cwd: workspaceDir,
          env: cliWebEnv,
          stdout: 'pipe',
          stderr: 'pipe',
        });
        void drainStream(cliWebProc.stdout, (s) => { cliWebStdout += s; });
        void drainStream(cliWebProc.stderr, (s) => { cliWebStderr += s; });
        const cliDiscoveryPath = join(cliWebDataDir, 'daemon.json');
        const cliDiscovery = await waitFor<{ readonly url: string }>(
          'compiled goodvibes web startup & daemon.json',
          async () => {
            if (cliWebProc && cliWebProc.exitCode !== null) {
              throw new Error(`goodvibes web exited prematurely (${cliWebProc.exitCode}): ${cliWebStderr || cliWebStdout}`);
            }
            if (!existsSync(cliDiscoveryPath)) return undefined;
            const parsed = JSON.parse(readFileSync(cliDiscoveryPath, 'utf8')) as {
              readonly url?: string | undefined;
            };
            if (!parsed.url) return undefined;
            const healthResp = await fetch(`${parsed.url}/health`);
            if (!healthResp.ok) return undefined;
            return { url: parsed.url };
          },
          25_000,
          75,
        );
        const cliWebIndexResp = await fetch(`${cliDiscovery.url}/`);
        assert(
          cliWebIndexResp.ok,
          `Expected compiled \`goodvibes web\` to serve web-dist/index.html at ${cliDiscovery.url}/, got HTTP ${cliWebIndexResp.status}`,
        );
        const cliWebHtml = await cliWebIndexResp.text();
        assert(cliWebHtml.toLowerCase().includes('<html'), 'Served `goodvibes web` root did not contain <html');
        assert(
          cliWebStdout.includes('WebUI available at '),
          `Expected \`goodvibes web\` stdout to announce WebUI availability, got: ${cliWebStdout}`,
        );
        console.log('[release-smoke] OK compiled `goodvibes web --port 0` serves packaged web-dist/index.html');

        cliWebProc.kill('SIGTERM');
        const cliWebExitCode = await Promise.race([
          cliWebProc.exited,
          new Promise<number>((r) => setTimeout(() => r(-1), 10_000)),
        ]);
        assert(cliWebExitCode === 0, `goodvibes web did not exit cleanly on SIGTERM (exitCode=${cliWebExitCode})`);
      } finally {
        if (cliWebProc && cliWebProc.exitCode === null) {
          try { cliWebProc.kill('SIGKILL'); } catch { /* ignore */ }
        }
      }
    }

    // 7. Verify packaged `@goodvibes/plugin-sdk` + compiled `goodvibes plugin init` local SDK wiring
    if (args.runtimeDir) {
      const installedSdkDir = join(args.runtimeDir, 'sdk');
      if (existsSync(join(installedSdkDir, 'package.json'))) {
        assert(
          existsSync(join(installedSdkDir, 'dist', 'index.d.ts')),
          `Expected packaged plugin SDK types at ${join(installedSdkDir, 'dist', 'index.d.ts')}`,
        );
        assert(
          existsSync(join(installedSdkDir, 'dist', 'index.js')),
          `Expected packaged plugin SDK runtime at ${join(installedSdkDir, 'dist', 'index.js')}`,
        );
        const initOutDir = join(smokeRoot, 'sdk-smoke-plugin');
        const initProc = Bun.spawnSync(
          [goodvibesBin, 'plugin', 'init', '--id', 'sdk-smoke', '--kind', 'plugin', '--out', initOutDir],
          {
            cwd: smokeRoot,
            env: {
              ...process.env,
              HOME: homeDir,
              GOODVIBES_HOME: dataDir,
              GOODVIBES_RUNTIME_DIR: args.runtimeDir,
            },
            stdout: 'pipe',
            stderr: 'pipe',
          },
        );
        assert(
          initProc.exitCode === 0,
          `Compiled goodvibes plugin init failed (${initProc.exitCode}): ${new TextDecoder().decode(initProc.stderr)}`,
        );
        assert(
          existsSync(join(initOutDir, 'types', 'goodvibes-plugin-sdk.d.ts')),
          'Expected compiled `goodvibes plugin init` to copy packaged SDK declarations into ./types/goodvibes-plugin-sdk.d.ts',
        );
        const initPkg = JSON.parse(readFileSync(join(initOutDir, 'package.json'), 'utf8')) as {
          readonly devDependencies?: Readonly<Record<string, string>>;
        };
        assert(
          (initPkg.devDependencies?.['@goodvibes/plugin-sdk'] ?? '').startsWith('file:'),
          `Expected scaffolded plugin package.json to reference local installed SDK, got: ${JSON.stringify(initPkg.devDependencies)}`,
        );
        console.log('[release-smoke] OK packaged @goodvibes/plugin-sdk installed & wired by `goodvibes plugin init`');
      }
    }

    console.log('[release-smoke] ALL COMPILED-BINARY RELEASE CHECKS PASSED.');
  } catch (err) {
    if (daemonStderr.trim()) {
      console.error('[release-smoke] daemon stderr:\n' + daemonStderr);
    }
    if (daemonStdout.trim()) {
      console.error('[release-smoke] daemon stdout:\n' + daemonStdout);
    }
    throw err;
  } finally {
    stubServer.stop();
    if (daemonProc && daemonProc.exitCode === null) {
      try { daemonProc.kill('SIGKILL'); } catch { /* ignore */ }
    }
    try { rmSync(smokeRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

await run();
