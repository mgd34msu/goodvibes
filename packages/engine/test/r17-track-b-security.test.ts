// Proves: LSP binary downloads enforce GitHub HTTPS host/redirect allowlists, bounded reads/decompression, body cancellation, and race-free staging; installGopls and browser runCommand bound subprocess output, guard already-aborted signals, and escalate SIGTERM to SIGKILL; browser, LSP, voice, cloudflare, and audio recorder subprocesses scrub credential env vars; embedding HTTP requests retain their 30s timeout when a caller AbortSignal is passed.
// Red when: Any of B-1 through B-4 regresses (unvalidated asset URL or redirect, uncancelled non-OK body, unbounded gzip decompression, already-aborted gopls spawn, missing SIGKILL escalation or unbounded runCommand output, credential env leakage to child processes, or dropped embedding timeout on caller AbortSignal).

import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { installServerBinary } from '../platform/src/platform/intelligence/lsp/binary-downloader.js';
import { LspService } from '../platform/src/platform/intelligence/lsp/service.js';
import { runCommand, DRIVER_VERSION } from '../platform/src/platform/browser/browser-provision-io.js';
import { BrowserHostClient } from '../platform/src/platform/browser/browser-host-client.js';
import { BrowserSessionManager } from '../platform/src/platform/browser/browser-sessions.js';
import { buildLocalEngineEnv } from '../platform/src/platform/voice/providers/local.js';
import { CloudflareTunnelConnector } from '../platform/src/platform/cloudflare/tunnel-connector.js';
import type { ConfigManager } from '../platform/src/platform/config/manager.js';
import { Secret } from '../platform/src/platform/security/secret.js';
import { createBuiltinMemoryEmbeddingProviders } from '../platform/src/platform/state/memory-embedding-http.js';
import { spawnRecorderProcess } from '../terminal-shell/src/audio/capture.js';

const originalFetch = globalThis.fetch;
const originalAbortTimeout = AbortSignal.timeout;
const originalPath = process.env['PATH'];

const TRACKED_ENV_KEYS = [
  'GOODVIBES_DAEMON_TOKEN',
  'OPENAI_API_KEY',
  'DATABASE_URL',
  'GOODVIBES_R17_SAFE_MARKER',
] as const;

const savedEnv: Record<string, string | undefined> = {};
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function snapshotEnv(): void {
  for (const key of TRACKED_ENV_KEYS) savedEnv[key] = process.env[key];
}

function expectedRustAnalyzerAssetName(): string {
  if (process.platform === 'linux' && process.arch === 'x64') return 'rust-analyzer-x86_64-unknown-linux-gnu.gz';
  if (process.platform === 'linux' && process.arch === 'arm64') return 'rust-analyzer-aarch64-unknown-linux-gnu.gz';
  if (process.platform === 'darwin' && process.arch === 'x64') return 'rust-analyzer-x86_64-apple-darwin.gz';
  if (process.platform === 'darwin' && process.arch === 'arm64') return 'rust-analyzer-aarch64-apple-darwin.gz';
  throw new Error(`Unsupported test platform ${process.platform}/${process.arch}`);
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  AbortSignal.timeout = originalAbortTimeout;
  if (originalPath === undefined) delete process.env['PATH'];
  else process.env['PATH'] = originalPath;
  for (const key of TRACKED_ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('R17 Track B security & reliability invariants', () => {
  test('B-1: LSP binary downloader validates GitHub release URLs/redirects, cancels non-OK bodies, caps decompression, and serializes concurrent installs', async () => {
    const assetName = expectedRustAnalyzerAssetName();
    const binDir = makeTempDir('gv-r17-b1-');

    // 1. Blocked asset URLs in release JSON are rejected before fetching the asset.
    const blockedAssetUrls = [
      'http://github.com/rust-lang/rust-analyzer/releases/download/v1/' + assetName,
      'https://evil.example/' + assetName,
      'https://user:pass@github.com/rust-lang/rust-analyzer/releases/download/v1/' + assetName,
      'https://127.0.0.1/' + assetName,
      'https://169.254.169.254/latest/meta-data',
    ];
    for (const badUrl of blockedAssetUrls) {
      const requested: string[] = [];
      globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        requested.push(url);
        expect(init?.redirect).toBe('manual');
        return Response.json({
          assets: [
            { name: assetName, browser_download_url: badUrl },
            { name: `${assetName}.sha256`, browser_download_url: badUrl },
          ],
        });
      }) as typeof fetch;
      const result = await installServerBinary(binDir, 'rust-analyzer');
      expect(result.ok).toBe(false);
      expect(requested).toEqual(['https://api.github.com/repos/rust-lang/rust-analyzer/releases/latest']);
    }

    // 2. Untrusted redirect target cancels the 302 body and fails closed.
    let redirectBodyCancelled = false;
    globalThis.fetch = (async () => new Response(new ReadableStream<Uint8Array>({
      cancel() { redirectBodyCancelled = true; },
    }), {
      status: 302,
      headers: { location: 'https://evil.example/hijacked' },
    })) as unknown as typeof fetch;
    const badRedirect = await installServerBinary(binDir, 'rust-analyzer');
    expect(badRedirect.ok).toBe(false);
    expect(redirectBodyCancelled).toBe(true);

    // 3. Non-OK response body is cancelled.
    let nonOkCancelled = false;
    globalThis.fetch = (async () => new Response(new ReadableStream<Uint8Array>({
      cancel() { nonOkCancelled = true; },
    }), { status: 502 })) as unknown as typeof fetch;
    const nonOk = await installServerBinary(binDir, 'rust-analyzer');
    expect(nonOk.ok).toBe(false);
    expect(nonOkCancelled).toBe(true);

    // 4. Oversized checksum response (> 64 KiB) fails closed and cancels body.
    let oversizedCancelled = false;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith('/releases/latest')) {
        return Response.json({
          assets: [
            { name: assetName, browser_download_url: `https://github.com/rust-lang/rust-analyzer/releases/download/v1/${assetName}` },
            { name: `${assetName}.sha256`, browser_download_url: `https://github.com/rust-lang/rust-analyzer/releases/download/v1/${assetName}.sha256` },
          ],
        });
      }
      return new Response(new ReadableStream<Uint8Array>({
        cancel() { oversizedCancelled = true; },
      }), { status: 200, headers: { 'content-length': String(128 * 1024) } });
    }) as unknown as typeof fetch;
    const oversizedChecksum = await installServerBinary(binDir, 'rust-analyzer');
    expect(oversizedChecksum.ok).toBe(false);
    expect(oversizedCancelled).toBe(true);

    // 5. Gzip bomb exceeding 512 MiB decompressed cap (513 concatenated 1 MiB zero gzip members ~ 530 KiB compressed)
    //    with matching SHA-256 is refused and leaves no temp file behind.
    const oneMibGzip = gzipSync(Buffer.alloc(1024 * 1024));
    const bombParts: Uint8Array[] = [];
    for (let i = 0; i < 513; i += 1) bombParts.push(oneMibGzip);
    const bombBytes = Buffer.concat(bombParts);
    const bombHash = Bun.CryptoHasher.hash('sha256', bombBytes, 'hex');
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith('/releases/latest')) {
        return Response.json({
          assets: [
            { name: assetName, browser_download_url: `https://github.com/rust-lang/rust-analyzer/releases/download/v1/${assetName}` },
            { name: `${assetName}.sha256`, browser_download_url: `https://github.com/rust-lang/rust-analyzer/releases/download/v1/${assetName}.sha256` },
          ],
        });
      }
      if (url.endsWith('.sha256')) {
        return new Response(`${bombHash}  ${assetName}\n`, { status: 200 });
      }
      return new Response(new Uint8Array(bombBytes), { status: 200 });
    }) as typeof fetch;
    const bombResult = await installServerBinary(binDir, 'rust-analyzer');
    expect(bombResult.ok).toBe(false);
    expect(bombResult.ok ? '' : bombResult.reason).toMatch(/exceeds/i);
    expect(readdirSync(binDir)).toEqual([]);

    // 6. Control + concurrent LspService.installServer serialization:
    //    valid 1-hop HTTPS redirect (github.com -> objects.githubusercontent.com) installs once,
    //    and a concurrent second installServer call waits and reports already-installed.
    const payload = Buffer.from('#!/bin/sh\necho ok\n');
    const gzPayload = gzipSync(payload);
    const validHash = Bun.CryptoHasher.hash('sha256', gzPayload, 'hex');
    let releaseLookups = 0;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      expect(init?.redirect).toBe('manual');
      if (url.endsWith('/releases/latest')) {
        releaseLookups += 1;
        return Response.json({
          assets: [
            { name: assetName, browser_download_url: `https://github.com/rust-lang/rust-analyzer/releases/download/v1/${assetName}` },
            { name: `${assetName}.sha256`, browser_download_url: `https://github.com/rust-lang/rust-analyzer/releases/download/v1/${assetName}.sha256` },
          ],
        });
      }
      if (url.endsWith('.sha256')) {
        return new Response(`${validHash}  ${assetName}\n`, { status: 200 });
      }
      if (url.startsWith('https://github.com/')) {
        return new Response(null, {
          status: 302,
          headers: { location: `https://objects.githubusercontent.com/assets/${assetName}` },
        });
      }
      expect(url).toBe(`https://objects.githubusercontent.com/assets/${assetName}`);
      return new Response(new Uint8Array(gzPayload), { status: 200 });
    }) as typeof fetch;

    const userRoot = makeTempDir('gv-r17-lsp-user-');
    // Isolate PATH so pre-installed host binaries (e.g. rust-analyzer on CI runners) do not short-circuit installServer.
    process.env['PATH'] = makeTempDir('gv-r17-empty-path-');
    const service = new LspService({
      workingDirectory: userRoot,
      resolveUserPath: (...parts: string[]) => join(userRoot, ...parts),
    });
    service.registerServer('rust', { command: 'rust-analyzer', args: [] });
    const [first, second] = await Promise.all([
      service.installServer('rust'),
      service.installServer('rust'),
    ]);
    expect(releaseLookups).toBe(1);
    expect([first.status, second.status]).toEqual(['installed', 'already-installed']);
    const installedPath = join(userRoot, 'bin', 'rust-analyzer');
    expect(readFileSync(installedPath, 'utf8')).toBe(payload.toString('utf8'));
    expect((statSync(installedPath).mode & 0o111) !== 0).toBe(true);
  });

  test('B-2: installGopls guards already-aborted signal & caps stderr; runCommand caps output & escalates SIGTERM to SIGKILL', async () => {
    const dir = makeTempDir('gv-r17-b2-');
    const fakeBinDir = join(dir, 'fake-path');
    const targetBinDir = join(dir, 'target-bin');
    const markerFile = join(dir, 'go-was-spawned');
    mkdirSync(fakeBinDir, { recursive: true });
    mkdirSync(targetBinDir, { recursive: true });

    const fakeGo = join(fakeBinDir, 'go');
    writeFileSync(
      fakeGo,
      `#!/bin/sh\necho spawned > "${markerFile}"\nhead -c 200000 /dev/zero | tr '\\0' 'E' >&2\necho "TAIL_MARKER" >&2\nexit 1\n`,
    );
    chmodSync(fakeGo, 0o755);
    process.env['PATH'] = `${fakeBinDir}:${originalPath ?? ''}`;

    // 1. Already-aborted signal returns immediately without spawning go.
    const alreadyAborted = new AbortController();
    alreadyAborted.abort(new DOMException('pre-aborted', 'AbortError'));
    const abortedResult = await installServerBinary(targetBinDir, 'gopls', { signal: alreadyAborted.signal });
    expect(abortedResult.ok).toBe(false);
    expect(abortedResult.ok ? false : abortedResult.timedOut).toBe(true);
    expect(existsSync(markerFile)).toBe(false);

    // 2. Noisy stderr is bounded while preserving tail diagnostics.
    const noisyResult = await installServerBinary(targetBinDir, 'gopls', { timeoutMs: 15_000 });
    expect(noisyResult.ok).toBe(false);
    expect(existsSync(markerFile)).toBe(true);
    expect(noisyResult.ok ? '' : noisyResult.reason).toContain('TAIL_MARKER');

    // 3. runCommand caps stdout and stderr at 256 KiB each without blocking the child.
    const bigOut = await runCommand(
      process.execPath,
      ['-e', 'process.stdout.write("A".repeat(400_000)); process.stderr.write("B".repeat(400_000));'],
      { timeoutMs: 15_000 },
    );
    expect(bigOut.code).toBe(0);
    expect(bigOut.stdout.length).toBe(256 * 1024);
    expect(bigOut.stderr.length).toBe(256 * 1024);

    // 4. runCommand escalates timeout SIGTERM to SIGKILL when the child ignores SIGTERM.
    const stubborn = await runCommand(
      process.execPath,
      ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 60_000);'],
      { timeoutMs: 50 },
    );
    expect(stubborn.timedOut).toBe(true);
    expect(stubborn.code).not.toBe(0);
  });

  test('B-3: browser, LSP installer, local voice, cloudflare probe, and audio recorder subprocesses scrub credential env vars', async () => {
    snapshotEnv();
    process.env['GOODVIBES_DAEMON_TOKEN'] = 'fixture-daemon-operator-value';
    process.env['OPENAI_API_KEY'] = 'fixture-openai-value';
    process.env['DATABASE_URL'] = 'postgres://user:pass@db.example/app';
    process.env['GOODVIBES_R17_SAFE_MARKER'] = 'safe-visible-value';

    const dir = makeTempDir('gv-r17-b3-');

    const assertScrubbed = (env: Record<string, string | undefined>, label: string): void => {
      expect(env['GOODVIBES_R17_SAFE_MARKER'], `${label} keeps non-credential env`).toBe('safe-visible-value');
      expect(env['GOODVIBES_DAEMON_TOKEN'], `${label} strips GOODVIBES_DAEMON_TOKEN`).toBeUndefined();
      expect(env['OPENAI_API_KEY'], `${label} strips OPENAI_API_KEY`).toBeUndefined();
      expect(env['DATABASE_URL'], `${label} strips DATABASE_URL`).toBeUndefined();
    };

    // 1. browser-provision-io:runCommand
    const cmdOut = await runCommand(
      process.execPath,
      ['-e', 'process.stdout.write(JSON.stringify(process.env));'],
      { timeoutMs: 10_000, env: { EXPLICIT_CHILD_FLAG: '1' } },
    );
    expect(cmdOut.code).toBe(0);
    const cmdEnv = JSON.parse(cmdOut.stdout) as Record<string, string>;
    assertScrubbed(cmdEnv, 'runCommand');
    expect(cmdEnv['EXPLICIT_CHILD_FLAG']).toBe('1');

    // 2. voice/providers/local:buildLocalEngineEnv
    const localVoiceEnv = buildLocalEngineEnv('/opt/piper/bin/piper', { platform: 'linux', dirExists: () => false });
    assertScrubbed(localVoiceEnv, 'buildLocalEngineEnv');

    // 3. lsp/binary-downloader:installGopls
    const fakeGoDir = join(dir, 'go-bin');
    const goplsDestDir = join(dir, 'gopls-dest');
    const goEnvFile = join(dir, 'go-env.json');
    mkdirSync(fakeGoDir, { recursive: true });
    const fakeGo = join(fakeGoDir, 'go');
    writeFileSync(
      fakeGo,
      `#!/bin/sh\nexec "${process.execPath}" -e 'require("node:fs").writeFileSync(${JSON.stringify(goEnvFile)}, JSON.stringify(process.env)); process.exit(1);'\n`,
    );
    chmodSync(fakeGo, 0o755);
    process.env['PATH'] = `${fakeGoDir}:${originalPath ?? ''}`;
    await installServerBinary(goplsDestDir, 'gopls', { timeoutMs: 10_000 });
    const goEnv = JSON.parse(readFileSync(goEnvFile, 'utf8')) as Record<string, string>;
    assertScrubbed(goEnv, 'installGopls');
    expect(goEnv['GOBIN']).toBe(goplsDestDir);

    // 4. browser-sessions:launchPersistentContext passes scrubbed env
    let launchOptions: Record<string, unknown> | undefined;
    const fakeContext = {
      pages: () => [],
      newPage: async () => ({ url: () => 'about:blank', on: () => {}, close: async () => {} }),
      on: () => {},
      close: async () => {},
    };
    const fakeExec = join(dir, 'fake-chromium');
    writeFileSync(fakeExec, '#!/bin/sh\nexit 0\n');
    chmodSync(fakeExec, 0o755);
    const manager = new BrowserSessionManager({
      profileRoot: join(dir, 'profiles'),
      surfaceRoot: 'tui',
      homeDirectory: dir,
      io: {
        resolveDriver: () => ({ available: true, packageDirectory: dir, cliPath: join(dir, 'cli.js'), version: DRIVER_VERSION, error: null }),
        expectedExecutablePath: () => fakeExec,
        browsersPath: () => dir,
        pathExists: () => true,
        isExecutableFile: () => true,
        directoryWritable: () => true,
        removePath: () => {},
        runCommand: async () => ({ code: 0, stdout: 'Chromium 1.0', stderr: '', timedOut: false, spawnError: null }),
        systemBrowserCandidates: () => [],
        now: () => Date.now(),
      },
      loadDriver: () => ({
        chromium: {
          launchPersistentContext: async (_userDataDir, options) => {
            launchOptions = options;
            return fakeContext as unknown as import('playwright-core').BrowserContext;
          },
          connectOverCDP: async () => { throw new Error('unused'); },
        },
      }),
    });
    const session = await manager.launch({ headless: true });
    expect(session.sessionId).toBeTruthy();
    expect(launchOptions?.env).toBeDefined();
    assertScrubbed(launchOptions!.env as Record<string, string>, 'BrowserSessionManager.launchPersistentContext');
    await manager.shutdown();

    // 5. browser-host-client:start() scrubs env of spawned Node helper
    const hostEnvFile = join(dir, 'host-env.json');
    const hostScript = join(dir, 'fake-browser-host.mjs');
    writeFileSync(
      hostScript,
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(hostEnvFile)}, JSON.stringify(process.env));\nprocess.stdout.write(JSON.stringify({ id: 0, ok: true }) + '\\n');\nprocess.stdin.resume();\n`,
    );
    const hostClient = new BrowserHostClient({ scriptPath: hostScript });
    try {
      await hostClient.start();
      const hostEnv = JSON.parse(readFileSync(hostEnvFile, 'utf8')) as Record<string, string>;
      assertScrubbed(hostEnv, 'BrowserHostClient');
    } finally {
      await hostClient.close();
    }

    // 6. cloudflare/tunnel-connector: --help probe scrubs env
    const cfEnvFile = join(dir, 'cf-help-env.json');
    const fakeCloudflared = join(dir, 'fake-cloudflared');
    writeFileSync(
      fakeCloudflared,
      `#!/bin/sh\nexec "${process.execPath}" -e 'require("node:fs").writeFileSync(${JSON.stringify(cfEnvFile)}, JSON.stringify(process.env)); process.stdout.write("--token-file\\n");'\n`,
    );
    chmodSync(fakeCloudflared, 0o755);
    let connectorSpawnEnv: NodeJS.ProcessEnv | undefined;
    const connector = new CloudflareTunnelConnector({
      binary: fakeCloudflared,
      tokenFileFolder: join(dir, 'cf-home'),
      configManager: {
        get: ((key: string) => {
          if (key === 'cloudflare.enabled') return true;
          if (key === 'cloudflare.tunnelId') return 'tun-r17';
          if (key === 'cloudflare.tunnelTokenRef') return '';
          return undefined;
        }) as unknown as ConfigManager['get'],
      },
      secretsManager: {
        get: async () => Secret.of('fixture-tunnel-token', 'cloudflare.tunnelToken'),
        getGlobalHome: () => dir,
      },
      spawnConnector: (_bin, _args, env) => {
        connectorSpawnEnv = env;
        let onExit: ((code: number | null, signal: NodeJS.Signals | null) => void) | undefined;
        return {
          pid: 123456,
          stderr: null,
          kill: () => {
            onExit?.(0, 'SIGTERM');
            return true;
          },
          on: (event, listener) => {
            if (event === 'exit') onExit = listener as (code: number | null, signal: NodeJS.Signals | null) => void;
          },
        };
      },
    });
    await connector.reconcile();
    const cfHelpEnv = JSON.parse(readFileSync(cfEnvFile, 'utf8')) as Record<string, string>;
    assertScrubbed(cfHelpEnv, 'CloudflareTunnelConnector --help probe');
    assertScrubbed(connectorSpawnEnv as Record<string, string>, 'CloudflareTunnelConnector child');
    await connector.dispose();

    // 7. terminal-shell/audio/capture:spawnRecorderProcess scrubs env
    const recChild = spawnRecorderProcess(process.execPath, ['-e', 'process.stdout.write(JSON.stringify(process.env));']);
    const recOut = await new Promise<string>((resolve, reject) => {
      let data = '';
      recChild.stdout?.on('data', (chunk) => { data += Buffer.from(chunk).toString('utf8'); });
      recChild.on('error', reject);
      recChild.on('close', () => resolve(data));
    });
    const recEnv = JSON.parse(recOut) as Record<string, string>;
    assertScrubbed(recEnv, 'spawnRecorderProcess');
  });

  test('B-4: memory-embedding-http retains 30s timeout when caller passes AbortSignal and classifies timeout vs caller abort', async () => {
    // 1. Passing a caller signal produces a composed signal (distinct from caller.signal) and still propagates caller abort.
    const caller = new AbortController();
    let seenSignal: AbortSignal | null | undefined;
    const providers = createBuiltinMemoryEmbeddingProviders({
      env: { OPENAI_API_KEY: 'fixture-openai-key' },
      fetchImpl: async (_input, init) => {
        seenSignal = init?.signal;
        return Response.json({ data: [{ index: 0, embedding: [0.1, 0.2, 0.3] }] });
      },
    });
    const openai = providers.find((provider) => provider.id === 'openai')!;
    const ok = await openai.embed!({ text: 'hello', dimensions: 3, usage: 'query', signal: caller.signal });
    expect(ok.vector).toEqual([0.1, 0.2, 0.3]);
    expect(seenSignal).toBeInstanceOf(AbortSignal);
    expect(seenSignal).not.toBe(caller.signal);

    // 2. When internal timeout fires while caller.signal is NOT aborted, the friendly timeout error is thrown.
    const liveCaller = new AbortController();
    const syntheticTimeout = new AbortController();
    AbortSignal.timeout = (() => syntheticTimeout.signal) as typeof AbortSignal.timeout;
    const timeoutProviders = createBuiltinMemoryEmbeddingProviders({
      env: { OPENAI_API_KEY: 'fixture-openai-key' },
      fetchImpl: async (_input, init) => {
        syntheticTimeout.abort(new DOMException('timed out', 'TimeoutError'));
        throw init?.signal?.reason ?? new DOMException('timed out', 'TimeoutError');
      },
    });
    const timeoutOpenai = timeoutProviders.find((provider) => provider.id === 'openai')!;
    await expect(timeoutOpenai.embed!({ text: 'hello', dimensions: 3, usage: 'query', signal: liveCaller.signal }))
      .rejects.toThrow(/Embedding provider openai did not answer within 30 s/i);

    // 3. Control: when caller.signal aborts (and internal timeout has NOT fired), the caller's abort reason propagates directly.
    AbortSignal.timeout = originalAbortTimeout;
    const abortingCaller = new AbortController();
    const abortProviders = createBuiltinMemoryEmbeddingProviders({
      env: { OPENAI_API_KEY: 'fixture-openai-key' },
      fetchImpl: async (_input, init) => {
        abortingCaller.abort(new DOMException('caller cancelled turn', 'AbortError'));
        throw init?.signal?.reason ?? new DOMException('caller cancelled turn', 'AbortError');
      },
    });
    const abortOpenai = abortProviders.find((provider) => provider.id === 'openai')!;
    await expect(abortOpenai.embed!({ text: 'hello', dimensions: 3, usage: 'query', signal: abortingCaller.signal }))
      .rejects.toThrow(/caller cancelled turn/i);
  });
});
