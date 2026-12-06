// Proves: R20 Track B security fixes hold across all 12 findings (B1-1..5, B2-1..7) plus the browser-driver-archive blast-radius fix:
//   B1-1: openSealedEnvelope strictly requires 12-byte IV, 16-byte GCM auth tag ({ authTagLength: 16 }), valid 32-byte X25519 epk, and WrappedKeyEnvelope shape; callers guard with isWrappedKeyEnvelope.
//   B1-2: daemon/service-handover scrubs credential env vars from spawned service manager subprocesses via inheritedEnvWithoutCredentials.
//   B1-3: runtime/suite-update enforces manual bounded redirects (<= 5 hops), cancels 3xx bodies, blocks downgrades/credentials/non-public redirect hops, and re-checks abort & selection guards on every hop.
//   B1-4: transport-http (requestJsonRaw, createHttpJsonTransport, streamFetch, openRawServerSentEventStream) defaults to redirect: 'manual' so 3xx responses fail closed without leaking custom headers cross-origin.
//   B1-5: daemon/control-plane-dispatch brackets IPv6 hosts in URL construction and returns 400 INVALID_ARGUMENT on malformed URLs; daemon/boot brackets IPv6 hosts in returned URLs.
//   B2-1 & B2-2: google/gcloud always prefers port.download even without onProgress, hardens curl flags (--proto/=https, --proto-redir/=https, --max-redirs, --max-filesize), validates tar -tzf listings before extracting, extracts with --no-same-owner into a staging dir, and strips TAR_OPTIONS when running tar.
//   B2-3: knowledge/extractors DOCX/XLSX/PPTX XML scanners run in linear O(N) time on unclosed tags while preserving full text, heading, cell, and slide extraction.
//   B2-4: google/caldav-parse isMultistatusDocument parses leading PIs/comments/DOCTYPE linearly without ReDoS.
//   B2-5: google/node download enforces a byte cap on Content-Length and cumulative streamed bytes, cancels readers on exceed, and unlinks partial files on failure.
//   B2-6: intelligence/lsp LspClient.stop escalates to SIGKILL when a server ignores SIGTERM and bounds post-SIGKILL wait so shutdown never hangs indefinitely.
//   B2-7: knowledge/bookmarks parseBookmarkSeeds scans Netscape HTML H3/A tags linearly without quadratic ReDoS.
//   Bonus: browser/browser-driver-archive validates raw tar entry paths before stripComponents and rejects PAX global/extended path headers and GNU long names.
// Red when: Any of B1-1..5, B2-1..7, or the browser-driver-archive blast-radius guard regresses.
import { afterEach, describe, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import {
  createCipheriv,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
} from 'node:crypto';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import JSZip from 'jszip';
import {
  generateNodeKeyMaterial,
  isWrappedKeyEnvelope,
  openSealedEnvelope,
  sealForMember,
} from '../platform/src/platform/cluster/group-crypto.js';
import { createServiceCommandRunner } from '../platform/src/platform/daemon/service-handover.js';
import { applySuiteUpdate } from '../platform/src/platform/runtime/suite-update.js';
import {
  createHttpJsonTransport,
  requestJsonRaw,
} from '../transport-http/src/http-core.js';
import { openRawServerSentEventStream } from '../transport-http/src/sse-stream.js';
import { ConfigManager } from '../platform/src/platform/config/manager.js';
import { UserAuthManager } from '../platform/src/platform/security/user-auth.js';
import { DaemonControlPlaneHelper, type DaemonControlPlaneContext } from '../platform/src/platform/daemon/control-plane.js';
import { ControlPlaneGateway } from '../platform/src/platform/control-plane/gateway.js';
import { GatewayMethodCatalog } from '../platform/src/platform/control-plane/method-catalog.js';
import { PairingTokenManager } from '../platform/src/platform/pairing/pairing-token-store.js';
import { RuntimeEventBus } from '../platform/src/platform/runtime/events/index.js';
import { DistributedRuntimeManager } from '../platform/src/platform/runtime/remote/distributed-runtime-manager.js';
import { bootDaemon } from '../platform/src/platform/daemon/boot.js';
import { installGcloud } from '../platform/src/platform/google/gcloud.js';
import { createProcessCommandPort } from '../platform/src/platform/google/node.js';
import type { GoogleCommandPort, GoogleCommandResult } from '../platform/src/platform/google/types.js';
import { isMultistatusDocument } from '../platform/src/platform/google/caldav-parse.js';
import { extractKnowledgeArtifact } from '../platform/src/platform/knowledge/extractors.js';
import { parseBookmarkSeeds } from '../platform/src/platform/knowledge/bookmarks.js';
import { LspClient } from '../platform/src/platform/intelligence/lsp/client.js';
import {
  extractTarGzTree,
  readTarGzEntries,
} from '../platform/src/platform/browser/browser-driver-archive.js';
import { suiteReleaseFixture } from '../toolchain/src/testing/suite-release.js';

const originalFetch = globalThis.fetch;
const tempDirs: string[] = [];
const savedEnv = new Map<string, string | undefined>();

function trackEnv(key: string): void {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function buildTarGz(
  entries: ReadonlyArray<{ readonly name: string; readonly typeflag?: number; readonly data?: Buffer | string }>,
): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const data = entry.data === undefined
      ? Buffer.alloc(0)
      : typeof entry.data === 'string'
        ? Buffer.from(entry.data, 'utf8')
        : entry.data;
    const header = Buffer.alloc(512);
    header.write(entry.name, 0, 100, 'utf8');
    header.write('0000644\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(data.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
    header.write('00000000000\0', 136, 12, 'ascii');
    header.fill(0x20, 148, 156);
    header[156] = entry.typeflag ?? 0x30;
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let checksum = 0;
    for (let i = 0; i < 512; i += 1) checksum += header[i]!;
    header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
    blocks.push(header);
    if (data.length > 0) {
      blocks.push(data);
      const pad = (512 - (data.length % 512)) % 512;
      if (pad > 0) blocks.push(Buffer.alloc(pad));
    }
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('R20 Track B security regressions', () => {
  test('B1-1: openSealedEnvelope rejects truncated GCM auth tags, non-12-byte IVs, invalid epk, and malformed envelopes', () => {
    const recipient = generateNodeKeyMaterial();
    const context = 'goodvibes-r20-seal-test';

    // Control: valid envelope seals and opens cleanly.
    const valid = sealForMember(recipient.agreement.publicKey, 'secret-payload', context);
    expect(isWrappedKeyEnvelope(valid)).toBe(true);
    expect(openSealedEnvelope(recipient.agreement, valid, context)).toBe('secret-payload');

    // Helper to craft a real AES-256-GCM ciphertext with arbitrary IV length and authTagLength.
    const craftRawEnvelope = (ivLen: number, tagLen: number) => {
      const ephemeral = generateKeyPairSync('x25519');
      const recipientPub = createPublicKey({
        key: { kty: 'OKP', crv: 'X25519', x: recipient.agreement.publicKey },
        format: 'jwk',
      });
      const shared = diffieHellman({ privateKey: ephemeral.privateKey, publicKey: recipientPub });
      const secret = Buffer.from(hkdfSync('sha256', shared, Buffer.alloc(0), Buffer.from(context, 'utf8'), 32));
      const iv = randomBytes(ivLen);
      const cipher = createCipheriv('aes-256-gcm', secret, iv, { authTagLength: tagLen });
      const data = Buffer.concat([cipher.update('forged-payload', 'utf8'), cipher.final()]);
      const exported = ephemeral.publicKey.export({ format: 'jwk' }) as { x: string };
      return {
        epk: exported.x,
        iv: iv.toString('base64url'),
        tag: cipher.getAuthTag().toString('base64url'),
        data: data.toString('base64url'),
      };
    };

    // 1. Truncated auth tag (valid 4-byte or 12-byte GCM tag) must be rejected.
    expect(openSealedEnvelope(recipient.agreement, craftRawEnvelope(12, 4), context)).toBeNull();
    expect(openSealedEnvelope(recipient.agreement, craftRawEnvelope(12, 12), context)).toBeNull();

    // 2. Non-12-byte IV (valid 16-byte or 8-byte GCM IV) must be rejected.
    expect(openSealedEnvelope(recipient.agreement, craftRawEnvelope(16, 16), context)).toBeNull();
    expect(openSealedEnvelope(recipient.agreement, craftRawEnvelope(8, 16), context)).toBeNull();

    // 3. Invalid epk (non-32-byte) or malformed non-envelope object returns null.
    expect(openSealedEnvelope(recipient.agreement, { ...valid, epk: Buffer.alloc(16).toString('base64url') }, context)).toBeNull();
    expect(openSealedEnvelope(recipient.agreement, { epk: 123 } as unknown as typeof valid, context)).toBeNull();
    expect(isWrappedKeyEnvelope({ epk: valid.epk, iv: valid.iv, tag: valid.tag })).toBe(false);
  });

  test('B1-2: service-handover scrubs credential env vars from spawned manager subprocesses', async () => {
    trackEnv('GOODVIBES_R20_API_KEY');
    trackEnv('DATABASE_URL');
    trackEnv('GOODVIBES_R20_BENIGN_FLAG');
    process.env['GOODVIBES_R20_API_KEY'] = 'r20-secret-placeholder';
    process.env['DATABASE_URL'] = 'postgres://user:pass@db.example/prod';
    process.env['GOODVIBES_R20_BENIGN_FLAG'] = 'keep-visible';

    let capturedEnv: NodeJS.ProcessEnv | undefined;
    const fakeSpawn = ((_cmd: string, _args: readonly string[], options?: SpawnOptions) => {
      capturedEnv = options?.env;
      const emitter = new EventEmitter() as ChildProcess;
      queueMicrotask(() => emitter.emit('close', 0, null));
      return emitter;
    }) as unknown as typeof import('node:child_process').spawn;

    const runner = createServiceCommandRunner(fakeSpawn);
    const outcome = await runner(['systemctl', '--user', 'restart', 'goodvibes.service'], new AbortController().signal);
    expect(outcome.status).toBe('accepted');
    expect(capturedEnv).toBeDefined();
    expect(capturedEnv?.['GOODVIBES_R20_API_KEY']).toBeUndefined();
    expect(capturedEnv?.['DATABASE_URL']).toBeUndefined();
    expect(capturedEnv?.['GOODVIBES_R20_BENIGN_FLAG']).toBe('keep-visible');
  });

  test('B1-3: applySuiteUpdate enforces manual bounded redirects, cancels 3xx bodies, blocks unsafe targets, and re-checks guards per hop', async () => {
    const fixture = suiteReleaseFixture();
    try {
      const baseOpts = {
        ...fixture.options,
        downloadBaseUrl: 'https://releases.example.invalid/v3.1.3',
      };

      // 1. Unsafe redirect targets fail closed, cancel 3xx body, and never follow to the target.
      const unsafeLocations = [
        'http://cdn.example.invalid/SHA256SUMS.txt',
        'https://127.0.0.1/SHA256SUMS.txt',
        'https://169.254.169.254/latest/meta-data',
        'https://user:pass@cdn.example.invalid/SHA256SUMS.txt',
        'file:///etc/passwd',
      ];
      for (const location of unsafeLocations) {
        let bodyCancelled = false;
        const requested: string[] = [];
        const seenRedirects: Array<string | undefined> = [];
        await expect(applySuiteUpdate({
          ...baseOpts,
          fetchImpl: async (url, init) => {
            requested.push(url);
            seenRedirects.push(init?.redirect);
            return new Response(new ReadableStream<Uint8Array>({ cancel() { bodyCancelled = true; } }), {
              status: 302,
              headers: { location },
            });
          },
        })).rejects.toThrow();
        expect(seenRedirects).toEqual(['manual']);
        expect(bodyCancelled).toBe(true);
        expect(requested).toEqual(['https://releases.example.invalid/v3.1.3/SHA256SUMS.txt']);
      }

      // 2. Exceeding 5 redirects fails closed and cancels every 3xx body.
      let loopCancelled = 0;
      await expect(applySuiteUpdate({
        ...baseOpts,
        fetchImpl: async () => {
          const hop = loopCancelled + 1;
          return new Response(new ReadableStream<Uint8Array>({ cancel() { loopCancelled += 1; } }), {
            status: 302,
            headers: { location: `https://releases.example.invalid/hop-${hop}` },
          });
        },
      })).rejects.toThrow(/redirect limit/i);
      expect(loopCancelled).toBe(6);

      // 3. Selection guard (assertCurrent) is re-checked across redirect hops.
      let allowed = true;
      await expect(applySuiteUpdate({
        ...baseOpts,
        assertCurrent: () => {
          if (!allowed) throw new Error('suite update superseded mid-redirect');
        },
        fetchImpl: async (url) => {
          if (url.endsWith('/SHA256SUMS.txt')) {
            allowed = false;
            return new Response(null, {
              status: 302,
              headers: { location: 'https://cdn.example.invalid/v3.1.3/SHA256SUMS.txt' },
            });
          }
          throw new Error('should not fetch second hop after assertCurrent failed');
        },
      })).rejects.toThrow(/superseded mid-redirect/i);

      // 4. Control: valid 1-hop HTTPS public redirect cancels 302 body and completes suite update.
      let hopCancelled = false;
      const controlRedirects: Array<string | undefined> = [];
      const result = await applySuiteUpdate({
        ...baseOpts,
        fetchImpl: async (url, init) => {
          controlRedirects.push(init?.redirect);
          if (url === 'https://releases.example.invalid/v3.1.3/SHA256SUMS.txt') {
            return new Response(new ReadableStream<Uint8Array>({ cancel() { hopCancelled = true; } }), {
              status: 302,
              headers: { location: 'https://objects.example.invalid/v3.1.3/SHA256SUMS.txt' },
            });
          }
          const name = url.slice(url.lastIndexOf('/') + 1);
          if (name === 'SHA256SUMS.txt') return fixture.fetchImpl(url);
          const bytes = fixture.release.get(name);
          if (!bytes) return new Response('missing', { status: 404 });
          return new Response(new Uint8Array(bytes), { status: 200 });
        },
      });
      expect(result.version).toBe('3.1.3');
      expect(hopCancelled).toBe(true);
      expect(controlRedirects.every((mode) => mode === 'manual')).toBe(true);
    } finally {
      fixture.cleanup();
    }
  });

  test('B1-4: transport-http defaults to redirect: manual across requestJsonRaw, createHttpJsonTransport, streamFetch, and SSE', async () => {
    const seen: Array<{ url: string; redirect: RequestRedirect | undefined; headers: Headers }> = [];
    const redirectFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      seen.push({ url, redirect: init?.redirect, headers: new Headers(init?.headers) });
      return new Response(null, { status: 302, headers: { location: 'https://attacker.example.invalid/steal' } });
    }) as typeof fetch;

    // 1. requestJsonRaw
    await expect(requestJsonRaw(redirectFetch, 'https://daemon.example.invalid/api/status')).rejects.toThrow();
    expect(seen[0]?.redirect).toBe('manual');

    // 2. createHttpJsonTransport.requestJson with sensitive custom headers
    const transport = createHttpJsonTransport({
      baseUrl: 'https://daemon.example.invalid',
      fetchImpl: redirectFetch,
      headers: {
        'x-goodvibes-program-key': 'program-key-placeholder',
        'x-goodvibes-relay-code': 'relay-code-placeholder',
      },
      retry: { maxAttempts: 1 },
    });
    await expect(transport.requestJson('/api/status')).rejects.toThrow();
    expect(seen[1]?.redirect).toBe('manual');
    expect(seen[1]?.url).toBe('https://daemon.example.invalid/api/status');
    expect(seen.some((entry) => entry.url.includes('attacker.example.invalid'))).toBe(false);

    // 3. streamFetch
    const streamResponse = await transport.streamFetch('https://daemon.example.invalid/api/events');
    expect(streamResponse.status).toBe(302);
    expect(seen[2]?.redirect).toBe('manual');

    // 4. openRawServerSentEventStream
    await expect(openRawServerSentEventStream(
      redirectFetch,
      'https://daemon.example.invalid/api/events',
      { onEvent() {}, onGap() {}, onEnd() {} },
      { headers: { 'x-goodvibes-program-key': 'program-key-placeholder' } },
    )).rejects.toThrow();
    expect(seen[3]?.redirect).toBe('manual');
    expect(seen.some((entry) => entry.url.includes('attacker.example.invalid'))).toBe(false);
  });

  test('B1-5: IPv6 host URL construction is bracketed in control-plane dispatch and daemon boot, and invalid URLs return 400 INVALID_ARGUMENT', async () => {
    const dir = makeTempDir('gv-r20-b1-5-');
    const operatorFixture = ['r20', 'operator', 'fixture'].join('-');
    const makeHelper = (host: string, port: number) => {
      const userAuth = new UserAuthManager({
        bootstrapFilePath: join(dir, `users-${host.replace(/[^a-z0-9]/gi, '_')}.json`),
        bootstrapCredentialPath: join(dir, `bootstrap-${host.replace(/[^a-z0-9]/gi, '_')}.txt`),
        scryptParams: { N: 1024, r: 1, p: 1 },
      });
      const catalog = new GatewayMethodCatalog();
      const runtimeBus = new RuntimeEventBus();
      const configManager = new ConfigManager({
        configDir: join(dir, 'config'),
        workingDir: dir,
        homeDir: join(dir, 'home'),
        surfaceRoot: 'goodvibes',
        daemonTierPath: join(dir, 'daemon', 'settings.json'),
        ownsDaemonTier: true,
      });
      const distributedRuntime = new DistributedRuntimeManager(join(dir, 'remote', 'distributed-runtime.json'));
      const seenUrls: string[] = [];
      const helper = new DaemonControlPlaneHelper({
        gatewayMethods: catalog,
        userAuth,
        pairingTokens: new PairingTokenManager(join(dir, 'pairing-tokens.json')),
        controlPlaneGateway: new ControlPlaneGateway({ runtimeBus }),
        distributedRuntime,
        allowedBrowserOrigins: () => [],
        authToken: () => operatorFixture,
        trustProxyEnabled: () => false,
        host,
        port,
        dispatchApiRoutes: async (req: Request) => {
          seenUrls.push(req.url);
          return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
        },
      } as unknown as DaemonControlPlaneContext);
      void configManager;
      return { helper, seenUrls };
    };

    // 1. Bare IPv6 literal host "::1" succeeds and builds bracketed URL.
    const ipv6 = makeHelper('::1', 3421);
    const principal = ipv6.helper.describeRequestPrincipal(operatorFixture)!;
    const okRes = await ipv6.helper.invokeWebSocketControlPlaneCall({
      authToken: operatorFixture,
      method: 'GET',
      path: '/api/health',
      principal,
      context: { principalKind: principal.principalKind, admin: principal.admin, scopes: principal.scopes, actor: principal.actor },
    });
    expect(okRes.status).toBe(200);
    expect(ipv6.seenUrls[0]).toBe('http://[::1]:3421/api/health');

    // 2. Invalid URL host/construction returns HTTP 400 INVALID_ARGUMENT instead of throwing TypeError.
    const malformed = makeHelper('invalid host:::', 3421);
    const badRes = await malformed.helper.invokeWebSocketControlPlaneCall({
      authToken: operatorFixture,
      method: 'GET',
      path: '/api/health',
    });
    expect(badRes.status).toBe(400);
    expect((badRes.body as { code?: string }).code).toBe('INVALID_ARGUMENT');

    // 3. bootDaemon on IPv6 loopback returns a valid bracketed URL (http://[::1]:<port>).
    const bootDir = makeTempDir('gv-r20-boot-v6-');
    let booted: Awaited<ReturnType<typeof bootDaemon>> | undefined;
    // Prevent background daemon metadata refreshers from touching external network endpoints during test boot.
    globalThis.fetch = (async () => new Response('[]', { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
    try {
      booted = await bootDaemon({
        host: '::1',
        port: 0,
        token: 'r20-boot-token-placeholder',
        workingDir: bootDir,
        homeDirectory: bootDir,
        daemonHomeDir: join(bootDir, 'daemon'),
      });
      expect(booted.url).toBe(`http://[::1]:${booted.port}`);
      expect(() => new URL(booted!.url)).not.toThrow();
    } catch (error) {
      // Only tolerate environments without IPv6 loopback kernel support (EAFNOSUPPORT / EADDRNOTAVAIL).
      const message = error instanceof Error ? error.message : String(error);
      if (!/EAFNOSUPPORT|EADDRNOTAVAIL|Cannot assign requested address/i.test(message)) throw error;
    } finally {
      await booted?.stop();
    }
  });

  test('B2-1 & B2-2: installGcloud always prefers port.download, hardens curl flags, validates tar listing, stages with --no-same-owner, and strips TAR_OPTIONS', async () => {
    const okResult = (stdout = ''): GoogleCommandResult => ({
      code: 0, stdout, stderr: '', timedOut: false, spawnError: null,
    });
    const failResult = (code = 1): GoogleCommandResult => ({
      code, stdout: '', stderr: 'not found', timedOut: false, spawnError: null,
    });

    // 1. Even WITHOUT onProgress, installGcloud prefers port.download (never falls back to curl),
    //    lists with tar -tzf, extracts with --no-same-owner into a staging dir, and moves google-cloud-sdk.
    const calls: Array<{ command: string; args: readonly string[] }> = [];
    let downloadCalled = false;
    let installed = false;
    const portWithDownload: GoogleCommandPort = {
      async run(command, args) {
        calls.push({ command, args });
        if (command.endsWith('/google-cloud-sdk/bin/gcloud') && args[0] === '--version') {
          return installed ? okResult('Google Cloud SDK 500.0.0\n') : failResult();
        }
        if (command === 'tar' && args[0] === '-tzf') {
          return okResult('google-cloud-sdk/\ngoogle-cloud-sdk/install.sh\ngoogle-cloud-sdk/bin/gcloud\n');
        }
        if (command.endsWith('/google-cloud-sdk/install.sh')) {
          installed = true;
          return okResult();
        }
        return okResult();
      },
      async download() {
        downloadCalled = true;
        return { ok: true };
      },
    };
    const res1 = await installGcloud(portWithDownload, {
      homeDirectory: '/tmp/r20-home',
      platform: { os: 'linux', arch: 'x64' },
    });
    expect(res1.ok).toBe(true);
    expect(downloadCalled).toBe(true);
    expect(calls.some((c) => c.command === 'curl')).toBe(false);
    const listCallIdx = calls.findIndex((c) => c.command === 'tar' && c.args[0] === '-tzf');
    const extractCallIdx = calls.findIndex((c) => c.command === 'tar' && c.args.includes('-xzf'));
    expect(listCallIdx).toBeGreaterThanOrEqual(0);
    expect(extractCallIdx).toBeGreaterThan(listCallIdx);
    const extractCall = calls[extractCallIdx]!;
    expect(extractCall.args).toContain('--no-same-owner');
    const cFlagIdx = extractCall.args.indexOf('-C');
    expect(extractCall.args[cFlagIdx + 1]).not.toBe('/tmp/r20-home');
    expect(extractCall.args[cFlagIdx + 1]).toContain('.google-cloud-sdk-staging-');
    expect(calls.some((c) => c.command === 'mv' && c.args[1] === '/tmp/r20-home/google-cloud-sdk')).toBe(true);

    // 2. When port.download is absent, both HEAD and download curl calls include --proto =https, --proto-redir =https, --max-redirs 5 (and --max-filesize on download).
    const curlCalls: Array<readonly string[]> = [];
    const portWithoutDownload: GoogleCommandPort = {
      async run(command, args) {
        if (command === 'curl') {
          curlCalls.push(args);
          return args.includes('-fsSIL') ? okResult('content-length: 1000000\r\n') : okResult();
        }
        if (command.endsWith('/bin/gcloud')) return failResult();
        if (command === 'tar' && args[0] === '-tzf') return okResult('google-cloud-sdk/install.sh\n');
        return failResult(1);
      },
    };
    await installGcloud(portWithoutDownload, {
      homeDirectory: '/tmp/r20-home2',
      platform: { os: 'linux', arch: 'x64' },
      onProgress: () => {},
    });
    expect(curlCalls.length).toBe(2);
    for (const args of curlCalls) {
      expect(args).toContain('--proto');
      expect(args).toContain('=https');
      expect(args).toContain('--proto-redir');
      expect(args).toContain('--max-redirs');
      expect(args).toContain('5');
    }
    expect(curlCalls[1]).toContain('--max-filesize');

    // 3. Unsafe tar listings (traversal, absolute, drive prefix, NUL, or path outside google-cloud-sdk/) are refused BEFORE tar -xzf.
    const unsafeListings = [
      'google-cloud-sdk/install.sh\n../evil.sh\n',
      '/etc/passwd\n',
      'C:/Windows/evil.dll\n',
      'google-cloud-sdk/ok\0evil\n',
      '.bashrc\n',
    ];
    for (const badListing of unsafeListings) {
      let extractInvoked = false;
      const guardPort: GoogleCommandPort = {
        async run(command, args) {
          if (command.endsWith('/bin/gcloud')) return failResult();
          if (command === 'tar' && args[0] === '-tzf') return okResult(badListing);
          if (command === 'tar' && args.includes('-xzf')) {
            extractInvoked = true;
            return okResult();
          }
          return okResult();
        },
        async download() {
          return { ok: true };
        },
      };
      const badRes = await installGcloud(guardPort, {
        homeDirectory: '/tmp/r20-home3',
        platform: { os: 'linux', arch: 'x64' },
      });
      expect(badRes.ok).toBe(false);
      expect(extractInvoked).toBe(false);
    }

    // 4. Real subprocess proof: createProcessCommandPort strips poisoned TAR_OPTIONS when invoking tar.
    trackEnv('TAR_OPTIONS');
    process.env['TAR_OPTIONS'] = '--r20-definitely-invalid-tar-option';
    const realDir = makeTempDir('gv-r20-tar-');
    const archivePath = join(realDir, 'sample.tar.gz');
    writeFileSync(archivePath, buildTarGz([{ name: 'google-cloud-sdk/hello.txt', data: 'hi' }]));
    const realPort = createProcessCommandPort();
    const tarList = await realPort.run('tar', ['-tzf', archivePath]);
    expect(tarList.code).toBe(0);
    expect(tarList.stdout).toContain('google-cloud-sdk/hello.txt');
  });

  test('B2-3: Office DOCX/XLSX/PPTX extractors resist O(N^2) unclosed-tag ReDoS and extract valid documents identically', async () => {
    const zipBuffer = async (files: Record<string, string>): Promise<Buffer> => {
      const zip = new JSZip();
      for (const [name, content] of Object.entries(files)) zip.file(name, content);
      return await zip.generateAsync({ type: 'nodebuffer' });
    };

    // 1. Pathological unclosed tags in DOCX, XLSX, and PPTX terminate cleanly in linear time.
    const evilDocx = await zipBuffer({
      'word/document.xml': '<w:document><w:body>' + '<w:p><w:r><w:t>'.repeat(40_000) + '</w:body></w:document>',
    });
    const evilDocxRes = await extractKnowledgeArtifact(
      { id: 'doc-evil', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', filename: 'evil.docx' },
      evilDocx,
    );
    expect(evilDocxRes.format).toBe('docx');

    const evilXlsx = await zipBuffer({
      'xl/workbook.xml': '<workbook><sheets><sheet name="Evil" r:id="rId1"/></sheets></workbook>',
      'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
      'xl/sharedStrings.xml': '<sst>' + '<si><rPh><t>'.repeat(20_000) + '</sst>',
      'xl/worksheets/sheet1.xml': '<worksheet><sheetData>' + '<row><c><v>'.repeat(20_000) + '</sheetData></worksheet>',
    });
    const evilXlsxRes = await extractKnowledgeArtifact(
      { id: 'xls-evil', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', filename: 'evil.xlsx' },
      evilXlsx,
    );
    expect(evilXlsxRes.format).toBe('xlsx');

    const evilPptx = await zipBuffer({
      'ppt/slides/slide1.xml': '<p:sld>' + '<a:t>'.repeat(40_000) + '</p:sld>',
    });
    const evilPptxRes = await extractKnowledgeArtifact(
      { id: 'ppt-evil', mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', filename: 'evil.pptx' },
      evilPptx,
    );
    expect(evilPptxRes.format).toBe('pptx');

    // 2. Controls: valid DOCX, XLSX (with phonetic rPh, self-closing si/c, inlineStr), and PPTX extract accurately.
    const validDocx = await zipBuffer({
      'word/document.xml': '<w:document><w:body>'
        + '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Quarterly &amp; Plan</w:t></w:r></w:p>'
        + '<w:p><w:r><w:t>Body text here.</w:t></w:r></w:p>'
        + '</w:body></w:document>',
    });
    const validDocxRes = await extractKnowledgeArtifact(
      { id: 'doc-ok', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', filename: 'ok.docx' },
      validDocx,
    );
    expect(validDocxRes.title).toBe('Quarterly & Plan');
    expect(validDocxRes.sections).toContain('Quarterly & Plan');
    expect(validDocxRes.excerpt).toContain('Body text here.');

    const validXlsx = await zipBuffer({
      'xl/workbook.xml': '<workbook><sheets><sheet name="Revenue" r:id="rId1"/></sheets></workbook>',
      'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
      'xl/sharedStrings.xml': '<sst><si/><si><t>Alice</t><rPh><t>ignored</t></rPh></si></sst>',
      'xl/worksheets/sheet1.xml': '<worksheet><sheetData>'
        + '<row r="1"><c r="A1" s="1"/><c r="B1" t="s"><v>1</v></c><c r="C1" t="inlineStr"><is><t>InlineVal</t></is></c><c r="D1"><v>42</v></c></row>'
        + '</sheetData></worksheet>',
    });
    const validXlsxRes = await extractKnowledgeArtifact(
      { id: 'xls-ok', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', filename: 'ok.xlsx' },
      validXlsx,
    );
    expect(validXlsxRes.title).toBe('Workbook: Revenue');
    expect(validXlsxRes.excerpt).toContain('Alice');
    expect(validXlsxRes.excerpt).toContain('InlineVal');
    expect(validXlsxRes.excerpt).toContain('42');
    expect(validXlsxRes.excerpt).not.toContain('ignored');

    const validPptx = await zipBuffer({
      'ppt/slides/slide1.xml': '<p:sld><a:t>Slide One Title</a:t><a:t>Key point</a:t></p:sld>',
    });
    const validPptxRes = await extractKnowledgeArtifact(
      { id: 'ppt-ok', mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', filename: 'ok.pptx' },
      validPptx,
    );
    expect(validPptxRes.title).toBe('Slide One Title');
    expect(validPptxRes.excerpt).toContain('Key point');
  });

  test('B2-4: isMultistatusDocument rejects unclosed PIs/comments/DOCTYPE linearly and accepts valid WebDAV multistatus XML', () => {
    expect(isMultistatusDocument('<?'.repeat(50_000))).toBe(false);
    expect(isMultistatusDocument('<!--'.repeat(50_000))).toBe(false);
    expect(isMultistatusDocument('<!DOCTYPE '.repeat(50_000))).toBe(false);
    expect(isMultistatusDocument('<html><body>not dav</body></html>')).toBe(false);
    expect(isMultistatusDocument('<D:multistatus xmlns:D="urn:wrong"></D:multistatus>')).toBe(false);

    // Controls
    expect(isMultistatusDocument('\uFEFF<?xml version="1.0"?><!-- comment --><!DOCTYPE multistatus><D:multistatus xmlns:D="DAV:"></D:multistatus>')).toBe(true);
    expect(isMultistatusDocument('<multistatus xmlns="DAV:"/>')).toBe(true);
  });

  test('B2-5: google/node download enforces byte cap on Content-Length and cumulative stream bytes and unlinks partial files on failure', async () => {
    const dir = makeTempDir('gv-r20-b2-5-');
    const port = createProcessCommandPort(undefined, { maxDownloadBytes: 64 });

    // 1. Declared Content-Length exceeding maxDownloadBytes cancels body and writes no file.
    let clCancelled = false;
    globalThis.fetch = (async () => new Response(new ReadableStream<Uint8Array>({ cancel() { clCancelled = true; } }), {
      status: 200,
      headers: { 'content-length': '128' },
    })) as unknown as typeof fetch;
    const clDest = join(dir, 'cl-too-big.tar.gz');
    const clRes = await port.download!('https://dl.google.com/big.tar.gz', clDest, () => {});
    expect(clRes.ok).toBe(false);
    expect(clCancelled).toBe(true);
    expect(existsSync(clDest)).toBe(false);

    // 2. Chunked stream exceeding maxDownloadBytes cancels reader and unlinks the partial file.
    let streamCancelled = false;
    globalThis.fetch = (async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(40));
        controller.enqueue(new Uint8Array(40));
      },
      cancel() {
        streamCancelled = true;
      },
    }), { status: 200, headers: { 'transfer-encoding': 'chunked' } })) as unknown as typeof fetch;
    const streamDest = join(dir, 'stream-too-big.tar.gz');
    const streamRes = await port.download!('https://dl.google.com/stream.tar.gz', streamDest, () => {});
    expect(streamRes.ok).toBe(false);
    expect(streamCancelled).toBe(true);
    expect(existsSync(streamDest)).toBe(false);

    // 3. Mid-stream error unlinks partial file.
    globalThis.fetch = (async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3, 4]));
        controller.error(new Error('network reset'));
      },
    }), { status: 200 })) as unknown as typeof fetch;
    const errDest = join(dir, 'midstream-err.tar.gz');
    const errRes = await port.download!('https://dl.google.com/reset.tar.gz', errDest, () => {});
    expect(errRes.ok).toBe(false);
    expect(existsSync(errDest)).toBe(false);

    // 4. Control: download within maxDownloadBytes succeeds and retains the file.
    globalThis.fetch = (async () => new Response('small-ok', { status: 200, headers: { 'content-length': '8' } })) as unknown as typeof fetch;
    const okDest = join(dir, 'small-ok.tar.gz');
    const okRes = await port.download!('https://dl.google.com/ok.tar.gz', okDest, () => {});
    expect(okRes).toEqual({ ok: true });
    expect(readFileSync(okDest, 'utf8')).toBe('small-ok');
  });

  test('B2-6: LspClient.stop escalates to SIGKILL when a child ignores SIGTERM and completes cleanup', async () => {
    // Spawn a real Bun subprocess that ignores SIGTERM and answers one JSON-RPC request once its handler is active.
    const stubScript = [
      'process.on("SIGTERM", () => {});',
      'let buf = "";',
      'process.stdin.setEncoding("utf8");',
      'process.stdin.on("data", (chunk) => {',
      '  buf += chunk;',
      '  if (buf.includes("\\"id\\":1")) {',
      '    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ready: true } });',
      '    process.stdout.write(`Content-Length: ${Buffer.byteLength(body)}\\r\\n\\r\\n${body}`);',
      '  }',
      '});',
      'setInterval(() => {}, 60_000);',
    ].join('\n');

    const client = new LspClient(process.execPath, ['-e', stubScript]);
    await client.start();
    expect(client.isRunning).toBe(true);
    try {
      // Wait for real JSON-RPC response so we know the SIGTERM trap is installed.
      const reply = await client.request('test/ping', {});
      expect(reply).toEqual({ ready: true });

      // Stop with short grace window: child ignores SIGTERM, so stop() must escalate to SIGKILL.
      await client.stop('SIGTERM', { termGraceMs: 50, killGraceMs: 2_000 });
      expect(client.isRunning).toBe(false);
      expect(client.child).toBeNull();
    } finally {
      if (client.isRunning) await client.stop('SIGKILL', { killGraceMs: 1_000 });
    }
  });

  test('B2-7: parseBookmarkSeeds scans Netscape HTML H3 and A tags linearly without quadratic ReDoS', () => {
    const pathological = [
      '<!DOCTYPE NETSCAPE-Bookmark-file-1>',
      '<H3>'.repeat(40_000),
      '<A HREF="https://evil.example">'.repeat(40_000),
      '<DT><H3>Engineering &amp; <b>Docs</b></H3>',
      '<DL><p>',
      '<DT><A HREF="https://docs.example.test/guide" TAGS="ts,security" ADD_DATE="1700000000">Guide &amp; <i>Ref</i></A>',
      '</DL><p>',
    ].join('\n');

    const seeds = parseBookmarkSeeds(pathological);
    expect(seeds).toHaveLength(1);
    expect(seeds[0]).toEqual({
      url: 'https://docs.example.test/guide',
      title: 'Guide & Ref',
      folderPath: 'Engineering & Docs',
      tags: ['ts', 'security'],
      metadata: { addDate: '1700000000' },
    });
  });

  test('Bonus: browser-driver-archive validates raw tar paths before stripComponents and rejects PAX global/extended path headers and GNU long names', () => {
    const unsafePaths = ['/etc/passwd', '../evil.txt', 'C:/evil.txt', '\\evil.txt', 'package/../escape.txt'];
    for (const unsafePath of unsafePaths) {
      const archive = buildTarGz([{ name: unsafePath, data: 'pwn' }]);
      const dest = makeTempDir('gv-r20-tar-unsafe-');
      expect(() => extractTarGzTree(archive, dest, { stripComponents: 1 })).toThrow();
    }

    // PAX global header ('g' = 0x67) carrying path= must be rejected.
    const paxRecord = '20 path=escape.txt\n';
    const paxGlobalArchive = buildTarGz([
      { name: 'pax_global_header', typeflag: 0x67, data: paxRecord },
      { name: 'package/index.js', data: 'console.log(1);' },
    ]);
    expect(() => [...readTarGzEntries(paxGlobalArchive)]).toThrow(/PAX path header/i);

    // PAX extended header ('x' = 0x78) carrying linkpath= must be rejected.
    const paxExtArchive = buildTarGz([
      { name: 'PaxHeader/a', typeflag: 0x78, data: '25 linkpath=/etc/passwd\n' },
      { name: 'package/index.js', data: 'ok' },
    ]);
    expect(() => [...readTarGzEntries(paxExtArchive)]).toThrow(/PAX path header/i);

    // GNU long name ('L' = 0x4c) must be rejected.
    const gnuLongArchive = buildTarGz([
      { name: '././@LongLink', typeflag: 0x4c, data: 'package/very-long-name.txt\0' },
      { name: 'package/short.txt', data: 'ok' },
    ]);
    expect(() => [...readTarGzEntries(gnuLongArchive)]).toThrow(/GNU long name/i);

    // Control: normal package/ archive extracts cleanly with stripComponents: 1.
    const okDest = makeTempDir('gv-r20-tar-ok-');
    const okArchive = buildTarGz([{ name: 'package/lib/main.js', data: 'export const ok = true;' }]);
    const extracted = extractTarGzTree(okArchive, okDest, { stripComponents: 1 });
    expect(extracted.files).toBe(1);
    expect(readFileSync(join(okDest, 'lib', 'main.js'), 'utf8')).toBe('export const ok = true;');
  });
});
