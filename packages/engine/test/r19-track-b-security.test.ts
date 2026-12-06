// Proves: R19 Track B security & reliability invariants:
//   B-1: browser-driver-archive bounds gzip decompression by default, validates maxOutputLength, and forwards maxOutputLength across readTarGzEntries/extractTarGzEntry/extractTarGzTree.
//   B-2: GOODVIBES_HOME is honored by driverSearchDirectories and programUnverifiedReason rather than leaking to homedir() / process.env.HOME.
//   B-3: downloadVerifiedFile, downloadDriverPackage, GatewayPricingService, ModelBenchmarksService, and ModelLimitsService disable unvalidated automatic redirects and fail closed on unsafe redirect targets while cancelling 3xx bodies.
//   B-4: SseLineBuffer, Ollama consumeNDJSON, LM Studio consumeSSE, MCP readLines, and BrowserHostClient enforce bounded streaming line/frame buffers, and Ollama / OpenAI Codex release their ReadableStream readers in finally.
//   B-5: Voice provisioner defaultExtractor strips TAR_OPTIONS, uses stdin/stdout ignore on extract, honors already-aborted AbortSignal, and extracts safely without pipe deadlock.
// Red when: Any of B-1 through B-5 regresses (unbounded gunzipSync, GOODVIBES_HOME isolation leak, unvalidated automatic redirect or uncancelled 3xx body, unbounded streaming buffer or leaked reader lock, or TAR_OPTIONS / undrained tar stdout / missing abort check).

import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  DEFAULT_MAX_TAR_OUTPUT_BYTES,
  extractTarGzEntry,
  extractTarGzTree,
  readTarGzEntries,
} from '../platform/src/platform/browser/browser-driver-archive.js';
import {
  downloadDriverPackage,
  driverSearchDirectories,
} from '../platform/src/platform/browser/browser-provision-io.js';
import { BrowserHostClient } from '../platform/src/platform/browser/browser-host-client.js';
import { readLines } from '../platform/src/platform/mcp/server/stdio-server.js';
import { GatewayPricingService } from '../platform/src/platform/providers/gateway-pricing.js';
import { consumeSSE } from '../platform/src/platform/providers/lm-studio-helpers.js';
import { BenchmarkStore } from '../platform/src/platform/providers/model-benchmarks.js';
import { ModelLimitsService } from '../platform/src/platform/providers/model-limits.js';
import { consumeNDJSON } from '../platform/src/platform/providers/ollama.js';
import { chatWithOpenAICodex } from '../platform/src/platform/providers/openai-codex.js';
import { SseLineBuffer } from '../platform/src/platform/providers/sse-line-buffer.js';
import { programUnverifiedReason } from '../platform/src/platform/runtime/client/call-context.js';
import { downloadVerifiedFile } from '../platform/src/platform/voice/provisioning/download-verified.js';
import { extractEngineAtomically } from '../platform/src/platform/voice/provisioning/provisioner.js';

const originalFetch = globalThis.fetch;
const TRACKED_ENV_KEYS = ['GOODVIBES_HOME', 'GOODVIBES_DAEMON_HOME', 'TAR_OPTIONS'] as const;
const savedEnv: Record<string, string | undefined> = {};
const tempDirs: string[] = [];

function snapshotEnv(): void {
  for (const key of TRACKED_ENV_KEYS) savedEnv[key] = process.env[key];
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function buildUstarTarGz(entries: readonly { readonly name: string; readonly content: Buffer; readonly mode?: number }[]): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const header = Buffer.alloc(512, 0);
    header.write(entry.name, 0, 100, 'utf8');
    header.write((entry.mode ?? 0o644).toString(8).padStart(7, '0') + '\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(entry.content.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
    header.write('00000000000\0', 136, 12, 'ascii');
    header.fill(0x20, 148, 156);
    header[156] = 0x30; // regular file
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let checksum = 0;
    for (let i = 0; i < 512; i += 1) checksum += header[i]!;
    header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
    blocks.push(header);
    if (entry.content.length > 0) {
      const paddedLen = Math.ceil(entry.content.length / 512) * 512;
      const body = Buffer.alloc(paddedLen, 0);
      entry.content.copy(body, 0);
      blocks.push(body);
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
}

function streamFromStrings(chunks: readonly string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

function makeRuntimeCodexToken(): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' }), 'utf8').toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    'https://api.openai.com/auth': { chatgpt_account_id: 'acct-r19-test' },
  }), 'utf8').toString('base64url');
  return [header, payload, 'r19sig'].join('.');
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const key of TRACKED_ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('R19 Track B security & reliability invariants', () => {
  test('B-1: browser-driver-archive bounds gzip expansion, validates maxOutputLength, and forwards it across all APIs', () => {
    expect(DEFAULT_MAX_TAR_OUTPUT_BYTES).toBe(256 * 1024 * 1024);

    const goodArchive = buildUstarTarGz([
      { name: 'package/hello.txt', content: Buffer.from('hello world', 'utf8'), mode: 0o644 },
    ]);
    const bombArchive = buildUstarTarGz([
      { name: 'package/bomb.bin', content: Buffer.alloc(64 * 1024, 0), mode: 0o644 },
    ]);

    expect(extractTarGzEntry(goodArchive, 'package/hello.txt')?.toString('utf8')).toBe('hello world');
    const outDir = makeTempDir('gv-r19-b1-good-');
    const extracted = extractTarGzTree(goodArchive, outDir, { stripComponents: 1 });
    expect(extracted.files).toBe(1);
    expect(readFileSync(join(outDir, 'hello.txt'), 'utf8')).toBe('hello world');

    // Gzip bomb fails closed when decompressed bytes exceed maxOutputLength.
    expect(() => [...readTarGzEntries(bombArchive, { maxOutputLength: 4096 })]).toThrow();
    expect(() => extractTarGzEntry(bombArchive, 'package/bomb.bin', { maxOutputLength: 4096 })).toThrow();
    expect(() => extractTarGzTree(bombArchive, makeTempDir('gv-r19-b1-bomb-'), { maxOutputLength: 4096 })).toThrow();

    // Invalid maxOutputLength values fail closed with RangeError.
    for (const invalid of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => [...readTarGzEntries(goodArchive, { maxOutputLength: invalid })]).toThrow(RangeError);
      expect(() => extractTarGzEntry(goodArchive, 'package/hello.txt', { maxOutputLength: invalid })).toThrow(RangeError);
      expect(() => extractTarGzTree(goodArchive, makeTempDir('gv-r19-b1-invalid-'), { maxOutputLength: invalid })).toThrow(RangeError);
    }
  });

  test('B-2: GOODVIBES_HOME is honored by driverSearchDirectories and programUnverifiedReason', () => {
    snapshotEnv();
    const relocatedHome = makeTempDir('gv-r19-b2-home-');
    process.env['GOODVIBES_HOME'] = relocatedHome;
    delete process.env['GOODVIBES_DAEMON_HOME'];

    const dirs = driverSearchDirectories({ surfaceRoot: 'tui' });
    const expectedManaged = join(relocatedHome, '.goodvibes', 'tui', 'browser', 'driver', 'node_modules', 'playwright-core');
    expect(dirs).toContain(expectedManaged);

    if (process.platform === 'linux') {
      const daemonHome = join(relocatedHome, '.goodvibes', 'daemon');
      mkdirSync(daemonHome, { recursive: true });
      writeFileSync(join(daemonHome, 'programs-unverified.txt'), 'relocated-home-reason\n', 'utf8');
      expect(programUnverifiedReason()).toBe('relocated-home-reason');
    }
  });

  test('B-3: provisioning downloads and provider metadata fetches enforce redirect: manual and validate HTTPS public redirect hops', async () => {
    const workDir = makeTempDir('gv-r19-b3-');
    const payload = Buffer.from('verified-voice-payload-bytes', 'utf8');
    const sha = sha256Hex(payload);

    // 1. downloadVerifiedFile rejects unsafe initial URLs before calling fetchImpl.
    const unsafeUrls = [
      'http://example.invalid/asset.bin',
      'https://user:pass@example.invalid/asset.bin',
      'https://127.0.0.1/asset.bin',
      'https://localhost/asset.bin',
      'https://10.0.0.5/asset.bin',
      'https://169.254.169.254/latest/meta-data',
    ];
    for (const badUrl of unsafeUrls) {
      let called = 0;
      const res = await downloadVerifiedFile({
        spec: { url: badUrl, bytes: payload.byteLength, sha256: sha },
        destPath: join(workDir, 'bad-initial.bin'),
        fetchImpl: (async () => {
          called += 1;
          return new Response(new Uint8Array(payload), { status: 200 });
        }) as unknown as typeof fetch,
      });
      expect(res.ok).toBe(false);
      expect(called).toBe(0);
    }

    // 2. downloadVerifiedFile follows valid HTTPS public redirect, cancels 302 body, and succeeds.
    let hop1Cancelled = false;
    const seenRedirects: Array<string | undefined> = [];
    const okRedirectDest = join(workDir, 'ok-redirect.bin');
    const okRedirect = await downloadVerifiedFile({
      spec: { url: 'https://releases.example.invalid/asset.bin', bytes: payload.byteLength, sha256: sha },
      destPath: okRedirectDest,
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        seenRedirects.push(init?.redirect);
        if (url === 'https://releases.example.invalid/asset.bin') {
          return new Response(new ReadableStream<Uint8Array>({ cancel() { hop1Cancelled = true; } }), {
            status: 302,
            headers: { location: 'https://cdn.example.invalid/objects/asset.bin' },
          });
        }
        return new Response(new Uint8Array(payload), {
          status: 200,
          headers: { 'content-length': String(payload.byteLength) },
        });
      }) as typeof fetch,
    });
    expect(okRedirect.ok).toBe(true);
    expect(hop1Cancelled).toBe(true);
    expect(seenRedirects).toEqual(['manual', 'manual']);

    // 3. downloadVerifiedFile blocks unsafe redirect targets, cancels 3xx body, and never fetches target.
    for (const badTarget of ['http://cdn.example.invalid/a', 'https://169.254.169.254/latest', 'https://127.0.0.1/a', 'https://u:p@cdn.example.invalid/a']) {
      let bodyCancelled = false;
      const requested: string[] = [];
      const blocked = await downloadVerifiedFile({
        spec: { url: 'https://releases.example.invalid/asset.bin', bytes: payload.byteLength, sha256: sha },
        destPath: join(workDir, 'blocked-redirect.bin'),
        fetchImpl: (async (input: string | URL | Request) => {
          requested.push(String(input instanceof Request ? input.url : input));
          return new Response(new ReadableStream<Uint8Array>({ cancel() { bodyCancelled = true; } }), {
            status: 302,
            headers: { location: badTarget },
          });
        }) as typeof fetch,
      });
      expect(blocked.ok).toBe(false);
      expect(bodyCancelled).toBe(true);
      expect(requested).toEqual(['https://releases.example.invalid/asset.bin']);
    }

    // 4. downloadVerifiedFile rejects > 5 redirect hops and cancels every 3xx body.
    let cancelledHops = 0;
    const tooMany = await downloadVerifiedFile({
      spec: { url: 'https://releases.example.invalid/hop-0', bytes: payload.byteLength, sha256: sha },
      destPath: join(workDir, 'loop-redirect.bin'),
      fetchImpl: (async (_input: string | URL | Request) => {
        const nextHop = cancelledHops + 1;
        return new Response(new ReadableStream<Uint8Array>({ cancel() { cancelledHops += 1; } }), {
          status: 302,
          headers: { location: `https://releases.example.invalid/hop-${nextHop}` },
        });
      }) as typeof fetch,
    });
    expect(tooMany.ok).toBe(false);
    expect(cancelledHops).toBe(6);

    // 5. downloadDriverPackage enforces redirect: manual and rejects unsafe redirect targets while cancelling body.
    let driverRedirectCancelled = false;
    const driverRequested: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      driverRequested.push(String(input instanceof Request ? input.url : input));
      expect(init?.redirect).toBe('manual');
      return new Response(new ReadableStream<Uint8Array>({ cancel() { driverRedirectCancelled = true; } }), {
        status: 302,
        headers: { location: 'https://169.254.169.254/latest/meta-data' },
      });
    }) as typeof fetch;
    const driverOutcome = await downloadDriverPackage(join(workDir, 'driver-root'));
    expect(driverOutcome.code).toBe(1);
    expect(driverRedirectCancelled).toBe(true);
    expect(driverRequested.length).toBe(1);

    // 6. GatewayPricingService, ModelBenchmarksService, and ModelLimitsService send redirect: manual and cancel 3xx bodies.
    const checkManualMetadataFetch = async (run: () => Promise<unknown>): Promise<void> => {
      let cancelled = false;
      let sawRedirect: string | undefined;
      globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        sawRedirect = init?.redirect;
        return new Response(new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } }), {
          status: 302,
          headers: { location: 'https://169.254.169.254/metadata' },
        });
      }) as typeof fetch;
      await expect(run()).rejects.toThrow();
      expect(sawRedirect).toBe('manual');
      expect(cancelled).toBe(true);
    };

    const pricing = new GatewayPricingService({ cacheDir: join(workDir, 'pricing') });
    await checkManualMetadataFetch(() => pricing.refresh('aihubmix'));

    const benchmarks = new BenchmarkStore({ dir: join(workDir, 'benchmarks') });
    await checkManualMetadataFetch(() => benchmarks.refreshBenchmarks());

    const limits = new ModelLimitsService({ cachePath: join(workDir, 'limits', 'model-limits.json') });
    await checkManualMetadataFetch(() => limits.refresh());
  });

  test('B-4: streaming line/frame buffers enforce caps and Ollama/Codex release stream readers in finally', async () => {
    const encoder = new TextEncoder();

    // 1. SseLineBuffer
    const sseBuf = new SseLineBuffer(32);
    expect(sseBuf.feed(encoder.encode('data: ok\n'))).toEqual(['data: ok']);
    expect(() => sseBuf.feed(encoder.encode('a'.repeat(33)))).toThrow(/exceeded 32/i);
    expect(() => new SseLineBuffer(0)).toThrow(RangeError);

    // 2. Ollama consumeNDJSON bounds line length and always releases reader lock.
    const okNdjsonStream = streamFromStrings(['{"message":{"content":"hi"},"done":true}\n']);
    const received: unknown[] = [];
    await consumeNDJSON(okNdjsonStream, (chunk) => { received.push(chunk); }, 128);
    expect(received.length).toBe(1);
    expect(okNdjsonStream.locked).toBe(false);

    const bigNdjsonStream = streamFromStrings(['x'.repeat(200)]);
    await expect(consumeNDJSON(bigNdjsonStream, () => undefined, 64)).rejects.toThrow(/exceeded 64/i);
    expect(bigNdjsonStream.locked).toBe(false);

    // 3. LM Studio consumeSSE bounds both raw line length and accumulated data: payload.
    const bigSseLine = streamFromStrings(['data: ' + 'y'.repeat(100)]);
    await expect(consumeSSE(bigSseLine, () => undefined, 64)).rejects.toThrow(/exceeded 64/i);
    expect(bigSseLine.locked).toBe(false);

    const bigSseData = streamFromStrings([
      'event: message\n',
      'data: ' + 'a'.repeat(30) + '\n',
      'data: ' + 'b'.repeat(30) + '\n',
      'data: ' + 'c'.repeat(30) + '\n',
      '\n',
    ]);
    await expect(consumeSSE(bigSseData, () => undefined, 64)).rejects.toThrow(/exceeded 64/i);
    expect(bigSseData.locked).toBe(false);

    // 4. OpenAI Codex releases reader lock on both normal completion and error.
    let codexBody: ReadableStream<Uint8Array> | null = null;
    globalThis.fetch = (async () => {
      codexBody = streamFromStrings([
        'data: {"type":"response.output_text.delta","delta":"hello"}\n',
        'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":1,"output_tokens":1}}}\n',
      ]);
      return new Response(codexBody, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }) as unknown as typeof fetch;
    const codexResult = await chatWithOpenAICodex(makeRuntimeCodexToken(), {
      model: 'gpt-5-codex',
      messages: [{ role: 'user', content: 'hi' }],
      maxRetries: 0,
    });
    expect(codexResult.content).toBe('hello');
    expect(codexBody!.locked).toBe(false);

    let failedCodexBody: ReadableStream<Uint8Array> | null = null;
    globalThis.fetch = (async () => {
      failedCodexBody = streamFromStrings(['data: {not-valid-json\n']);
      return new Response(failedCodexBody, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }) as unknown as typeof fetch;
    await expect(chatWithOpenAICodex(makeRuntimeCodexToken(), {
      model: 'gpt-5-codex',
      messages: [{ role: 'user', content: 'hi' }],
      maxRetries: 0,
    })).rejects.toThrow();
    expect(failedCodexBody!.locked).toBe(false);

    // 5. MCP stdio readLines bounds line length and validates maxLineChars.
    const okSource = {
      async *[Symbol.asyncIterator]() {
        yield 'line-1\nline-2\n';
      },
    };
    const lines: string[] = [];
    for await (const line of readLines(okSource, 32)) lines.push(line);
    expect(lines).toEqual(['line-1', 'line-2']);

    const badSource = {
      async *[Symbol.asyncIterator]() {
        yield 'z'.repeat(40);
      },
    };
    await expect((async () => {
      for await (const _line of readLines(badSource, 32)) {
        // should fail before yielding
      }
    })()).rejects.toThrow(/exceeded 32/i);

    await expect((async () => {
      for await (const _line of readLines(okSource, 0)) {
        // should fail with RangeError
      }
    })()).rejects.toThrow(RangeError);

    // 6. BrowserHostClient fails closed and terminates host on oversized stdout frame (during startup and during a call).
    const hostDir = makeTempDir('gv-r19-b4-host-');
    const startupOverflowScript = join(hostDir, 'oversized-startup-host.mjs');
    writeFileSync(startupOverflowScript, 'process.stdout.write("x".repeat(4096));\nprocess.stdin.resume();\n', 'utf8');
    const startupClient = new BrowserHostClient({ scriptPath: startupOverflowScript, maxFrameChars: 512 });
    try {
      await expect(startupClient.start()).rejects.toThrow(/exceeded 512/i);
    } finally {
      await startupClient.close();
    }

    const callOverflowScript = join(hostDir, 'oversized-call-host.mjs');
    writeFileSync(
      callOverflowScript,
      `process.stdout.write(JSON.stringify({ id: 0, ok: true }) + '\\n');\nprocess.stdin.on('data', () => { process.stdout.write('y'.repeat(4096)); });\n`,
      'utf8',
    );
    const callClient = new BrowserHostClient({ scriptPath: callOverflowScript, maxFrameChars: 512 });
    try {
      await callClient.start();
      await expect(callClient.call('ping', {})).rejects.toThrow(/oversized frame|exceeded 512/i);
    } finally {
      await callClient.close();
    }
  });

  test('B-5: voice provisioner defaultExtractor scrubs TAR_OPTIONS, uses safe stdio, and honors aborted AbortSignal', async () => {
    snapshotEnv();
    const workspace = makeTempDir('gv-r19-b5-');
    const enginesDir = join(workspace, 'engines');
    mkdirSync(enginesDir, { recursive: true });

    const stage = join(workspace, 'stage');
    mkdirSync(join(stage, 'piper'), { recursive: true });
    writeFileSync(join(stage, 'piper', 'piper'), '#!/bin/sh\necho piper\n', { mode: 0o644 });
    const archivePath = join(workspace, 'piper.tar.gz');
    const pack = Bun.spawnSync(['tar', '-czf', archivePath, '-C', stage, 'piper'], { stdout: 'pipe', stderr: 'pipe' });
    expect(pack.exitCode).toBe(0);

    // 1. Already-aborted AbortSignal rejects immediately without creating the target tree.
    const aborted = new AbortController();
    aborted.abort(new Error('r19-extract-aborted'));
    await expect(extractEngineAtomically(enginesDir, archivePath, 'piper/piper', undefined, {
      signal: aborted.signal,
    })).rejects.toThrow(/r19-extract-aborted/i);
    expect(existsSync(join(enginesDir, 'piper'))).toBe(false);

    // 2. Poisoned TAR_OPTIONS in process.env is stripped so tar list/extract neither fails nor deadlocks.
    process.env['TAR_OPTIONS'] = '--r19-invalid-tar-option --verbose';
    await extractEngineAtomically(enginesDir, archivePath, 'piper/piper');
    expect(statSync(join(enginesDir, 'piper', 'piper')).mode & 0o777).toBe(0o755);
  });
});
