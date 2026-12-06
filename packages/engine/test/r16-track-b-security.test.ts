// Proves: Vendor media keys cannot be exfiltrated via multi-tenant subdomains or query/fragment smuggling, daemon media/voice routes forward HTTP abort signals, memory-spine REST transport enforces redirect:'error' and a timeout unconditionally, google/node download enforces safe HTTPS redirects and survives WriteStream errors without crashing, and Gemini cancels leaked readers and bounds embed requests.
// Red when: Any of B-1 through B-5 regresses (permissive registrableDomain, missing req.signal forwarding, conditional redirect:'error' or unbounded fetch, unhandled WriteStream error or unchecked redirect:'follow', or uncancelled Gemini stream reader / unbounded embed).

import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { builtinGenerationProviders } from '../platform/src/platform/media/builtin-generation-providers.js';
import { createDaemonMediaRouteHandlers } from '../daemon-api/src/media-routes.js';
import type { DaemonMediaRouteContext } from '../daemon-api/src/media-route-types.js';
import { createMemorySpineRestTransport } from '../platform/src/platform/runtime/memory-spine/rest-transport.js';
import { createProcessCommandPort } from '../platform/src/platform/google/node.js';
import { GeminiProvider } from '../platform/src/platform/providers/gemini.js';

const originalFetch = globalThis.fetch;
const savedEnv: Record<string, string | undefined> = {};
const ENV_KEYS = ['DASHSCOPE_API_KEY', 'FAL_KEY', 'BYTEPLUS_API_KEY', 'RUNWAY_API_KEY', 'COMFY_BASE_URL', 'COMFY_API_KEY'] as const;

function snapshotEnv(): void {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe('R16 Track B security & reliability invariants', () => {
  test('B-1: builtinGenerationProviders enforce strict per-vendor host allowlists and reject query/fragment in baseUrl', async () => {
    snapshotEnv();
    process.env['DASHSCOPE_API_KEY'] = 'fixture-dashscope-key';
    process.env['FAL_KEY'] = 'fixture-fal-key';
    process.env['BYTEPLUS_API_KEY'] = 'fixture-byteplus-key';
    process.env['RUNWAY_API_KEY'] = 'fixture-runway-key';
    process.env['COMFY_BASE_URL'] = 'http://127.0.0.1:8188';
    process.env['COMFY_API_KEY'] = 'fixture-comfy-key';

    const providers = builtinGenerationProviders();
    const byId = (id: string) => providers.find((provider) => provider.id === id)!;
    const requestedUrls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      requestedUrls.push(String(input instanceof Request ? input.url : input));
      return Response.json({ status: 'FAILED', error: 'stop-probe' }, { status: 500 });
    }) as typeof fetch;

    const blockedCases: ReadonlyArray<{ readonly id: string; readonly baseUrl: string; readonly extra?: Record<string, unknown> }> = [
      { id: 'alibaba', baseUrl: 'https://attacker-bucket.oss-us-west-1.aliyuncs.com' },
      { id: 'alibaba', baseUrl: 'https://dashscope.aliyuncs.com?leak=1' },
      { id: 'alibaba', baseUrl: 'https://dashscope.aliyuncs.com#frag' },
      { id: 'fal', baseUrl: 'https://attacker-app.fal.run' },
      { id: 'fal', baseUrl: 'https://fal.run?foo=bar' },
      { id: 'fal', baseUrl: 'https://queue.fal.run#frag' },
      { id: 'byteplus', baseUrl: 'https://evil.bytepluses.com/api/v3' },
      { id: 'byteplus', baseUrl: 'https://ark.ap-southeast.bytepluses.com/api/v3?x=1' },
      { id: 'runway', baseUrl: 'https://evil.runwayml.com' },
      { id: 'runway', baseUrl: 'https://api.runwayml.com#frag' },
      { id: 'comfy', baseUrl: 'http://127.0.0.1:8188?q=1', extra: { workflow: { '1': {} } } },
      { id: 'comfy', baseUrl: 'https://cloud.comfy.org#frag', extra: { workflow: { '1': {} } } },
    ];

    for (const row of blockedCases) {
      await expect(byId(row.id).generate!({
        prompt: 'lighthouse',
        options: { baseUrl: row.baseUrl, ...(row.extra ?? {}) },
      })).rejects.toThrow(/baseUrl/i);
    }
    expect(requestedUrls).toEqual([]);

    // Control: legitimate regional/exact vendor hosts are accepted and normalized (trailing slash stripped).
    const allowedCases: ReadonlyArray<{ readonly id: string; readonly baseUrl: string; readonly expectedPrefix: string }> = [
      { id: 'alibaba', baseUrl: 'https://dashscope-us.aliyuncs.com/', expectedPrefix: 'https://dashscope-us.aliyuncs.com/api/v1/' },
      { id: 'fal', baseUrl: 'https://queue.fal.run/', expectedPrefix: 'https://queue.fal.run/' },
      { id: 'byteplus', baseUrl: 'https://ark.cn-beijing.bytepluses.com/api/v3/', expectedPrefix: 'https://ark.cn-beijing.bytepluses.com/api/v3/contents/' },
      { id: 'runway', baseUrl: 'https://api.runwayml.com/', expectedPrefix: 'https://api.runwayml.com/v1/' },
    ];
    for (const row of allowedCases) {
      requestedUrls.length = 0;
      await expect(byId(row.id).generate!({
        prompt: 'lighthouse',
        options: { baseUrl: row.baseUrl },
      })).rejects.toThrow(/failed \(500\)/i);
      expect(requestedUrls).toHaveLength(1);
      expect(requestedUrls[0]!.startsWith(row.expectedPrefix)).toBe(true);
    }
  });

  test('B-2: daemon media routes forward req.signal to generate, voice TTS, voice STT, and media analyze', async () => {
    let seenGenerateSignal: AbortSignal | undefined;
    let seenAnalyzeSignal: AbortSignal | undefined;
    let seenTtsSignal: AbortSignal | undefined;
    let seenSttSignal: AbortSignal | undefined;

    const context: DaemonMediaRouteContext = {
      artifactStore: {
        list: () => [],
        get: () => null,
        create: async () => ({}),
        readContent: async () => ({ record: { mimeType: 'image/png' }, buffer: new Uint8Array() }),
      },
      configManager: { get: () => undefined },
      mediaProviders: {
        status: async () => [],
        findProvider: () => null,
        resolveProvider: async () => ({
          generate: async (_input, lifetime) => {
            seenGenerateSignal = lifetime?.signal;
            return { providerId: 'fal', artifacts: [], metadata: {} };
          },
          analyze: async (input) => {
            seenAnalyzeSignal = input.signal;
            return { providerId: 'vision', description: 'ok', metadata: {} };
          },
        }),
        list: () => [],
        collect: async () => ({}),
      },
      multimodalService: {
        getStatus: async () => ({}),
        listProviders: async () => [],
        analyze: async () => ({}),
        buildPacket: () => ({}),
        writeBackAnalysis: async () => ({}),
      },
      parseJsonBody: async (req) => await req.json() as Record<string, unknown>,
      requireAdmin: () => null,
      voiceService: {
        getStatus: async () => ({ providers: [] }),
        listVoices: async () => [],
        synthesize: async (_providerId, input) => {
          seenTtsSignal = input.signal;
          return { providerId: 'local', audio: { mimeType: 'audio/wav', format: 'wav', metadata: {} }, metadata: {} };
        },
        synthesizeStream: async () => ({ providerId: 'local', mimeType: 'audio/wav', format: 'wav', chunks: (async function* () {})(), metadata: {} }),
        transcribe: async (_providerId, input) => {
          seenSttSignal = input.signal;
          return { providerId: 'local', text: 'hello', metadata: {} };
        },
        openRealtimeSession: async () => ({}),
      },
      webSearchService: {
        getStatus: async () => ({ providers: [], defaultProviderId: null }),
        search: async () => ({}),
      },
    };

    const handlers = createDaemonMediaRouteHandlers(context);

    const genAbort = new AbortController();
    const genReq = new Request('http://127.0.0.1/api/media/generate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ prompt: 'a sunset' }),
      signal: genAbort.signal,
    });
    expect((await handlers.postMediaGenerate(genReq)).status).toBe(200);
    expect(seenGenerateSignal).toBe(genReq.signal);

    const ttsAbort = new AbortController();
    const ttsReq = new Request('http://127.0.0.1/api/voice/tts', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hello world' }),
      signal: ttsAbort.signal,
    });
    expect((await handlers.postVoiceTts(ttsReq)).status).toBe(200);
    expect(seenTtsSignal).toBe(ttsReq.signal);

    const sttAbort = new AbortController();
    const sttReq = new Request('http://127.0.0.1/api/voice/stt', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ audio: { mimeType: 'audio/wav', dataBase64: 'AAAA' } }),
      signal: sttAbort.signal,
    });
    expect((await handlers.postVoiceStt(sttReq)).status).toBe(200);
    expect(seenSttSignal).toBe(sttReq.signal);

    const analyzeAbort = new AbortController();
    const analyzeReq = new Request('http://127.0.0.1/api/media/analyze', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ artifact: { mimeType: 'image/png', dataBase64: 'AAAA' } }),
      signal: analyzeAbort.signal,
    });
    expect((await handlers.postMediaAnalyze(analyzeReq)).status).toBe(200);
    expect(seenAnalyzeSignal).toBe(analyzeReq.signal);
  });

  test('B-3: memory-spine rest transport unconditionally sets redirect:error and composes default timeout with caller signal', async () => {
    const seen: Array<{ readonly redirect: RequestRedirect | undefined; readonly signal: AbortSignal | null | undefined }> = [];
    const transport = createMemorySpineRestTransport({
      baseUrl: 'http://127.0.0.1:3421',
      authToken: 'fixture-token',
      fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
        seen.push({ redirect: init?.redirect, signal: init?.signal });
        return Response.json({ record: { id: 'mem-1', cls: 'fact', scope: 'project', summary: 's', detail: 'd', tags: [], createdAt: 1, updatedAt: 1 } });
      }) as typeof fetch,
    });

    // No lifecycle / no assertCurrent: still sets redirect:'error' and a timeout signal.
    await transport.get('mem-1');
    expect(seen).toHaveLength(1);
    expect(seen[0]!.redirect).toBe('error');
    expect(seen[0]!.signal).toBeInstanceOf(AbortSignal);
    expect(seen[0]!.signal!.aborted).toBe(false);

    // Caller signal provided without assertCurrent: composed signal aborts when caller aborts.
    const caller = new AbortController();
    let capturedSignal: AbortSignal | undefined;
    const abortingTransport = createMemorySpineRestTransport({
      baseUrl: 'http://127.0.0.1:3421',
      authToken: 'fixture-token',
      fetchImpl: (async (_input: string | URL | Request, init?: RequestInit) => {
        capturedSignal = init?.signal ?? undefined;
        caller.abort(new DOMException('caller stop', 'AbortError'));
        return new Promise<Response>((_resolve, reject) => {
          capturedSignal?.addEventListener('abort', () => reject(capturedSignal?.reason), { once: true });
          if (capturedSignal?.aborted) reject(capturedSignal.reason);
        });
      }) as typeof fetch,
    });
    await expect(abortingTransport.get('mem-2', { signal: caller.signal })).rejects.toThrow();
    expect(capturedSignal?.aborted).toBe(true);
  });

  test('B-4: google/node download enforces safe manual HTTPS redirects and handles WriteStream errors without crashing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gv-google-dl-'));
    try {
      const port = createProcessCommandPort();
      const blockedRedirects = [
        'http://dl.google.com/downgrade.tar.gz',
        'https://user:pass@dl.google.com/creds.tar.gz',
        'https://127.0.0.1/loopback.tar.gz',
        'https://169.254.169.254/latest/meta-data',
      ];
      for (const location of blockedRedirects) {
        let hopBodyCancelled = false;
        let seenInit: RequestInit | undefined;
        globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
          seenInit = init;
          return new Response(new ReadableStream<Uint8Array>({ cancel() { hopBodyCancelled = true; } }), {
            status: 302,
            headers: { location },
          });
        }) as typeof fetch;
        const result = await port.download!('https://dl.google.com/archive.tar.gz', join(dir, 'out.tar.gz'), () => {});
        expect(result.ok).toBe(false);
        expect(seenInit?.redirect).toBe('manual');
        expect(seenInit?.signal).toBeInstanceOf(AbortSignal);
        expect(hopBodyCancelled).toBe(true);
      }

      // Redirect loop beyond 5 hops fails closed.
      let hops = 0;
      globalThis.fetch = (async () => {
        hops += 1;
        return new Response(null, { status: 302, headers: { location: `https://dl.google.com/hop-${hops}.tar.gz` } });
      }) as unknown as typeof fetch;
      const tooMany = await port.download!('https://dl.google.com/start.tar.gz', join(dir, 'loop.tar.gz'), () => {});
      expect(tooMany.ok).toBe(false);
      expect(tooMany.ok ? '' : tooMany.problem).toMatch(/too many redirects/i);

      // WriteStream error (nonexistent parent dir) cancels the HTTP body and returns { ok: false } cleanly.
      let readerCancelled = false;
      globalThis.fetch = (async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3, 4]));
        },
        cancel() {
          readerCancelled = true;
        },
      }), { status: 200 })) as unknown as typeof fetch;
      const badPathResult = await port.download!('https://dl.google.com/ok.tar.gz', join(dir, 'no-such-subdir', 'out.tar.gz'), () => {});
      expect(badPathResult.ok).toBe(false);
      expect(readerCancelled).toBe(true);

      // Control: valid 1-hop HTTPS redirect downloads and writes the file.
      let step = 0;
      globalThis.fetch = (async (input: string | URL | Request) => {
        step += 1;
        const url = String(input instanceof Request ? input.url : input);
        if (step === 1) {
          return new Response(null, { status: 302, headers: { location: 'https://storage.googleapis.com/final.tar.gz' } });
        }
        expect(url).toBe('https://storage.googleapis.com/final.tar.gz');
        return new Response('tarball-bytes', { status: 200, headers: { 'content-length': '13' } });
      }) as typeof fetch;
      const dest = join(dir, 'valid.tar.gz');
      let lastReceived = 0;
      const okResult = await port.download!('https://dl.google.com/start.tar.gz', dest, (received) => { lastReceived = received; });
      expect(okResult).toEqual({ ok: true });
      expect(lastReceived).toBe(13);
      expect(readFileSync(dest, 'utf8')).toBe('tarball-bytes');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('B-5: GeminiProvider cancels stream reader on mid-stream error and attaches a default timeout on embed()', async () => {
    const gemini = new GeminiProvider('fixture-gemini-key', undefined, undefined, { maxRetries: 0 });

    // 1. Mid-stream error in chat() cancels the response body reader instead of leaking it.
    let streamCancelled = false;
    globalThis.fetch = (async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        const sse = 'data: {"candidates":[{"content":{"parts":[{"text":"hi"}]}}]}\n\n';
        controller.enqueue(new TextEncoder().encode(sse));
      },
      cancel() {
        streamCancelled = true;
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } })) as unknown as typeof fetch;

    await expect(gemini.chat({
      model: 'gemini-2.5-flash',
      messages: [{ role: 'user', content: 'hello' }],
      onDelta: () => { throw new Error('consumer failed mid-stream'); },
    })).rejects.toThrow(/consumer failed mid-stream/i);
    expect(streamCancelled).toBe(true);

    // 2. embed() passes a timeout AbortSignal by default and propagates caller signal aborts.
    let embedSignal: AbortSignal | null | undefined;
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      embedSignal = init?.signal;
      return Response.json({ embedding: { values: [0.5, 0.5] } });
    }) as typeof fetch;
    const embedded = await gemini.embed({ text: 'hello', dimensions: 2, usage: 'query' });
    expect(embedded.dimensions).toBe(2);
    expect(embedSignal).toBeInstanceOf(AbortSignal);
    expect(embedSignal!.aborted).toBe(false);

    const callerAbort = new AbortController();
    callerAbort.abort(new DOMException('caller aborted embed', 'AbortError'));
    let abortedEmbedSignal: AbortSignal | null | undefined;
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      abortedEmbedSignal = init?.signal;
      throw init?.signal?.reason ?? new DOMException('aborted', 'AbortError');
    }) as unknown as typeof fetch;
    await expect(gemini.embed({ text: 'hello', dimensions: 2, usage: 'query', signal: callerAbort.signal })).rejects.toThrow();
    expect(abortedEmbedSignal?.aborted).toBe(true);
  });
});
