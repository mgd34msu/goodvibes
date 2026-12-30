import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { diagnoseRecorderFailure } from '@goodvibes/contracts/recorder-failure';
import { spawnContainedProcess } from '@goodvibes/sandbox';
import {
  MAX_SPOKEN_DELTA_CHARS,
  MAX_SPOKEN_SESSION_CHUNKS,
  PushToTalkSession,
  SPEEX_BLOCK_SAMPLES,
  StreamingCodeFenceFilter,
  StreamingVoiceSessionManager,
  TtsTextChunker,
  VoiceService,
  buildRecorderCommand,
  createSpeexNoiseSuppression,
  createVoiceModule,
  noiseSuppressionSupport,
  stripMarkdownForSpeech,
  type VoiceFetchLike,
} from './index.ts';

/** OpenAI's Realtime API on this computer, as far as reading aloud uses it. It says every text as it was given. */
function openAiStandIn(seen: (url: string, auth: string, request: string) => void) {
  const server = Bun.serve<{ readonly url: string; readonly auth: string }>({
    port: 0,
    hostname: '127.0.0.1',
    fetch(req, self) {
      const data = { url: req.headers.get('x-meant-for') ?? '', auth: req.headers.get('authorization') ?? '' };
      return self.upgrade(req, { data }) ? undefined : new Response('not a web socket', { status: 400 });
    },
    websocket: {
      message(ws, raw) {
        const request = String(raw);
        seen(ws.data.url, ws.data.auth, request);
        ws.send(JSON.stringify({ type: 'response.output_audio.delta', delta: Buffer.alloc(480).toString('base64') }));
        ws.send(JSON.stringify({ type: 'response.output_audio_transcript.done', transcript: JSON.parse(request).response.input[0].content[0].text }));
        ws.send(JSON.stringify({ type: 'response.done', response: { status: 'completed' } }));
      },
    },
  });
  return {
    socketFactory: (url: string, headers: Record<string, string>): WebSocket =>
      Reflect.construct(WebSocket, [`ws://127.0.0.1:${server.port}`, { headers: { ...headers, 'x-meant-for': url } }]),
    [Symbol.dispose]: (): void => void server.stop(true),
  };
}

describe('mod-voice', () => {
  test('embedded SpeexDSP 1.2.1 WASM noise suppressor compiles and filters real 16kHz frames', async () => {
    expect(noiseSuppressionSupport().supported).toBe(true);
    const stage = await createSpeexNoiseSuppression({ frameSamples: SPEEX_BLOCK_SAMPLES, sampleRate: 16_000 });
    expect(stage.label).toContain('speexdsp 1.2.1');
    expect(stage.blockSamples).toBe(320);

    // Build a 640-sample (40ms) synthetic sine wave + steady noise floor
    const frame = new Float32Array(SPEEX_BLOCK_SAMPLES * 2);
    for (let i = 0; i < frame.length; i++) {
      frame[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / 16_000) * 8_000);
    }
    const filtered = stage.process(frame);
    expect(filtered.length).toBe(frame.length);
    expect(filtered.some((sample) => sample !== 0)).toBe(true);

    stage.close();
    expect(() => stage.process(frame)).toThrow(/closed/i);
  });

  test('PushToTalkSession detects silence vs speech and builds all 5 recorder backend commands', async () => {
    expect(buildRecorderCommand('pw-record').command[0]).toBe('pw-record');
    expect(buildRecorderCommand('parecord').command[0]).toBe('parecord');
    expect(buildRecorderCommand('arecord').command[0]).toBe('arecord');
    expect(buildRecorderCommand('ffmpeg', { platform: 'darwin' }).command).toContain('avfoundation');
    expect(buildRecorderCommand('sox').command[0]).toBe('sox');
    expect(diagnoseRecorderFailure('EACCES: microphone permission denied').cause).toBe('permission_denied');
    expect(diagnoseRecorderFailure('[alsa @ 0x55] cannot open audio device default (Device or resource busy)').cause).toBe('device_busy');
    expect(diagnoseRecorderFailure('arecord: main:850: audio open error: No such file or directory').cause).toBe('device_missing');
    const removed = new PushToTalkSession({
      enableNoiseSuppression: false,
      discoverBackends: () => [{ backend: 'arecord', path: '/usr/bin/arecord' }],
      spawnProcess: (_cmd, opts) => spawnContainedProcess(['a-recorder-that-is-not-installed'], opts),
    });
    // The system calls the missing program a missing file, as arecord does with a missing microphone
    await expect(removed.start({ backend: 'sox' })).rejects.toThrow('sox could not be started, because it is not on this computer. These are: arecord.');

    // Feed silent PCM -> isSilent: true
    const silentSession = new PushToTalkSession({ enableNoiseSuppression: false, silenceRmsFloor: 150 });
    silentSession.pushRawPcm16Bytes(new Uint8Array(640)); // all zeros
    const silentRes = await silentSession.finish();
    expect(silentRes.isSilent).toBe(true);

    // Feed loud 16-bit PCM tone -> isSilent: false
    const speechSession = new PushToTalkSession({ enableNoiseSuppression: false, silenceRmsFloor: 150 });
    const pcm = Buffer.alloc(640);
    for (let i = 0; i < 320; i++) pcm.writeInt16LE(5000, i * 2);
    speechSession.pushRawPcm16Bytes(pcm);
    const speechRes = await speechSession.finish();
    expect(speechRes.isSilent).toBe(false);
    expect(speechRes.rms).toBeGreaterThan(4000);
  });

  test('ElevenLabs TTS & Deepgram STT work cleanly and streaming spoken-turn strips code fences & supports barge-in', async () => {
    const fakeFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('api.elevenlabs.io')) {
        return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
      }
      if (url.includes('api.deepgram.com')) {
        return new Response(JSON.stringify({
          results: { channels: [{ alternatives: [{ transcript: 'hello from deepgram', confidence: 0.99 }] }] },
        }), { status: 200 });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const svc = new VoiceService(fakeFetch, {
      ELEVENLABS_API_KEY: 'el-test-key',
      DEEPGRAM_API_KEY: 'dg-test-key',
    });

    const tts = await svc.synthesize({ text: 'Hello world', provider: 'elevenlabs' });
    expect(tts.mimeType).toBe('audio/mpeg');
    expect(tts.audioBase64).toBe(Buffer.from([1, 2, 3, 4]).toString('base64'));

    const stt = await svc.transcribe({ audioBase64: Buffer.from('RIFF').toString('base64'), provider: 'deepgram' });
    expect(stt.text).toBe('hello from deepgram');

    // Spoken turn markdown + code fence filtering
    expect(stripMarkdownForSpeech('**Bold** [link](https://example.test) `code`')).toBe('Bold link code');
    const password = ['Zq', 'pass', '1', 'wort'].join('');
    const chunker = new TtsTextChunker();
    const c1 = chunker.push(`Your password is ${password}.\n\`\`\`ts\nconst x = 1;\n\`\`\`\nSecond sentence!`);
    const c2 = chunker.flush();
    const combined = [...c1, ...c2].join(' ');
    expect(combined).toContain(`Your password is ${password}.`);
    expect(combined).toContain('code omitted');

    // Streaming session + barge-in interrupt
    const mgr = new StreamingVoiceSessionManager(async () => ({ mimeType: 'audio/mpeg', audioBase64: 'AA==' }));
    const sid = mgr.start('alloy');
    await mgr.pushDelta(sid, 'First sentence ready. ');
    mgr.interrupt(sid);
    await mgr.pushDelta(sid, 'Should be ignored after barge-in. ');
    const done = await mgr.finish(sid);
    expect(done.interrupted).toBe(true);
    mgr.dispose();
  });

  test('5//direct synthesize speaks the text as it is, Google & Azure providers work, and pushDelta racing finish is safely blocked', async () => {
    const sentPayloads: string[] = [];
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (typeof init?.body === 'string' && !url.includes('/speech:recognize')) sentPayloads.push(init.body);
      if (url.includes('texttospeech.googleapis.com')) {
        return Response.json({ audioContent: Buffer.from([7, 6]).toString('base64') });
      }
      if (url.includes('speech.googleapis.com')) {
        return Response.json({ results: [{ alternatives: [{ transcript: 'google stt ok' }] }] });
      }
      if (url.includes('.tts.speech.microsoft.com')) {
        return new Response(new Uint8Array([5, 4]), { status: 200 });
      }
      if (url.includes('.stt.speech.microsoft.com')) {
        return Response.json({ DisplayText: 'azure stt ok' });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    using openAi = openAiStandIn((_url, _auth, request) => sentPayloads.push(request));
    const svc = new VoiceService(
      fakeFetch,
      {
        OPENAI_API_KEY: 'oa-test-key',
        GOOGLE_CLOUD_SPEECH_API_KEY: 'gc-test-key',
        AZURE_SPEECH_KEY: 'az-test-key',
        AZURE_SPEECH_REGION: 'eastus',
      },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      openAi.socketFactory,
    );

    // What is spoken is what was asked for, with OpenAI, Google Cloud & Azure
    const spoken = `Your password is ${['Zq', 'pass', '1', 'wort'].join('')}.`;
    await svc.synthesize({ text: spoken, provider: 'openai' });
    expect(sentPayloads[0]).toContain(spoken);

    const gTts = await svc.synthesize({ text: spoken, provider: 'google' });
    expect(gTts.mimeType).toBe('audio/mpeg');
    expect(sentPayloads[1]).toContain(spoken);
    const gStt = await svc.transcribe({ audioBase64: Buffer.from('RIFF').toString('base64'), provider: 'google' });
    expect(gStt.text).toBe('google stt ok');

    const aTts = await svc.synthesize({ text: spoken, provider: 'azure' });
    expect(aTts.mimeType).toBe('audio/mpeg');
    expect(sentPayloads[2]).toContain(spoken);
    const aStt = await svc.transcribe({ audioBase64: Buffer.from('RIFF').toString('base64'), provider: 'azure' });
    expect(aStt.text).toBe('azure stt ok');

    // P2-2: Concurrent pushDelta while finish() is awaiting in-flight chunks must NOT push late tasks
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => { releaseFirst = r; });
    const synthCalls: string[] = [];
    const mgr = new StreamingVoiceSessionManager(async (txt) => {
      synthCalls.push(txt);
      if (synthCalls.length === 1) await firstGate;
      return { mimeType: 'audio/mpeg', audioBase64: 'AA==' };
    });
    const sid = mgr.start();
    await mgr.pushDelta(sid, 'First sentence. ');
    const finishPromise = mgr.finish(sid);
    // While finish() is awaiting firstGate, another pushDelta arrives -> MUST return 0 and NOT schedule synthesis
    const lateCount = await mgr.pushDelta(sid, 'Late sentence should be dropped. ');
    expect(lateCount).toBe(0);
    releaseFirst();
    const finished = await finishPromise;
    expect(finished.chunks.length).toBe(1);
    expect(synthCalls).toEqual(['First sentence.']);

    svc.dispose();
    mgr.dispose();
  });

  test('5.5M audio cap, GOOGLE_API_KEY TTS & google/azure STT auto-selection, extraSecrets redaction in catches, sox device arg, and Azure xml:lang derivation', async () => {
    const seenUrls: string[] = [];
    let azureSsml = '';
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      seenUrls.push(url);
      if (url.includes('texttospeech.googleapis.com')) {
        return Response.json({ audioContent: Buffer.from('mp3').toString('base64') });
      }
      if (url.includes('speech.googleapis.com')) {
        return Response.json({ results: [{ alternatives: [{ transcript: 'hello with EXTRA_SECRET_XYZ' }] }] });
      }
      if (url.includes('tts.speech.microsoft.com')) {
        azureSsml = String(init?.body ?? '');
        return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
      }
      if (url.includes('stt.speech.microsoft.com')) {
        return Response.json({ DisplayText: 'azure auto transcript' });
      }
      throw new Error('Upstream failed leaking EXTRA_SECRET_XYZ');
    }) as typeof fetch;

    // 1. Auto-select Google TTS & STT using GOOGLE_API_KEY (matching listProviders()); what was said is given back as it was
    const googleSvc = new VoiceService(fakeFetch, { GOOGLE_API_KEY: 'goog-only-key' }, () => ['EXTRA_SECRET_XYZ']);
    expect(googleSvc.listProviders().find((p) => p.id === 'google')?.available).toBe(true);
    await googleSvc.synthesize({ text: 'Bonjour' });
    expect(seenUrls[0]).toContain('texttospeech.googleapis.com');
    const gStt = await googleSvc.transcribe({ audioBase64: Buffer.from('RIFF').toString('base64') });
    expect(seenUrls[1]).toContain('speech.googleapis.com');
    expect(gStt.text).toBe('hello with EXTRA_SECRET_XYZ');

    // 2. Auto-select Azure STT & derive xml:lang from voiceName prefix (`fr-FR-DeniseNeural` -> `fr-FR`)
    const azureSvc = new VoiceService(fakeFetch, { AZURE_SPEECH_KEY: 'az-k', AZURE_SPEECH_REGION: 'westeurope' });
    await azureSvc.synthesize({ text: 'Salut', voice: 'fr-FR-DeniseNeural' });
    expect(azureSsml).toContain("xml:lang='fr-FR'");
    expect(azureSsml).toContain("voice name='fr-FR-DeniseNeural'");
    const aStt = await azureSvc.transcribe({ audioBase64: Buffer.from('RIFF').toString('base64') });
    expect(aStt.text).toBe('azure auto transcript');

    // 3. Large audio payload (~2MB base64, well above old 1.5M cap and within 5.5M cap) accepted cleanly
    const bigB64 = 'A'.repeat(2_000_000);
    const bigStt = await azureSvc.transcribe({ audioBase64: bigB64 });
    expect(bigStt.text).toBe('azure auto transcript');

    // 4. Error catches scrub extraSecrets
    const errSvc = new VoiceService(fakeFetch, { GOODVIBES_WHISPER_URL: 'http://127.0.0.1:9999/stt' }, () => ['EXTRA_SECRET_XYZ']);
    await expect(errSvc.transcribe({ audioBase64: Buffer.from('RIFF').toString('base64') })).rejects.toThrow(/\[REDACTED\]/);

    // 5. buildRecorderCommand('sox') honors explicit options.device
    const soxDev = buildRecorderCommand('sox', { device: 'hw:1,0', platform: 'linux' });
    expect(soxDev.command).toContain('hw:1,0');
    expect(soxDev.command).not.toContain('-d');

    googleSvc.dispose();
    azureSvc.dispose();
    errSvc.dispose();
  });

  test('buildRecorderCommand rejects leading-dash flag injection and control characters in device option', () => {
    const backends = ['pw-record', 'parecord', 'arecord', 'ffmpeg', 'sox'] as const;
    for (const backend of backends) {
      expect(() => buildRecorderCommand(backend, { device: '-o' })).toThrow(/must not start with "-"/i);
      expect(() => buildRecorderCommand(backend, { device: '  --evil-flag=1' })).toThrow(/must not start with "-"/i);
      expect(() => buildRecorderCommand(backend, { device: 'hw:0,0\n--injected' })).toThrow(/control characters/i);
      expect(() => buildRecorderCommand(backend, { device: 'hw:0,0\r' })).toThrow(/control characters/i);
      expect(() => buildRecorderCommand(backend, { device: 'hw:0,0\0' })).toThrow(/control characters/i);
      // Benign device names continue to work cleanly (macOS ffmpeg avfoundation requires `:<index|name>`)
      const benignDevice = backend === 'ffmpeg' && process.platform === 'darwin' ? ':0' : 'hw:0,0';
      const ok = buildRecorderCommand(backend, { device: benignDevice });
      expect(ok.command.some((a) => a.includes(benignDevice))).toBe(true);
    }
  });

  test('Audit -5: PushToTalkSession terminates recorder subprocess at maxSamples & maxDurationMs timer, and VoiceService caps concurrent captures', async () => {
    const makeFakeChild = (sound?: Uint8Array, complaint?: string) => {
      let closeStdout!: () => void;
      let closeStderr!: () => void;
      const stdout = new ReadableStream<Uint8Array>({
        start(ctrl) {
          if (sound) ctrl.enqueue(sound);
          closeStdout = () => { try { ctrl.close(); } catch { /* closed */ } };
        },
      });
      const stderr = new ReadableStream<Uint8Array>({
        start(ctrl) {
          if (complaint) ctrl.enqueue(new TextEncoder().encode(complaint));
          closeStderr = () => { try { ctrl.close(); } catch { /* closed */ } };
        },
      });
      const handle = {
        pid: 4242,
        stdout,
        stderr,
        exited: Promise.resolve(0),
        kill: () => {},
      };
      return {
        handle: handle as never,
        closeStreams: () => {
          closeStdout();
          closeStderr();
        },
      };
    };

    // 1. Immediate termination when totalSamples reaches maxSamples (BEFORE finish() is called)
    const stoppedCalls: Array<{ graceMs?: number | undefined }> = [];
    const child1 = makeFakeChild();
    const ptt1 = new PushToTalkSession({
      sampleRate: 16_000,
      maxDurationMs: 1_000, // 16,000 samples ceiling
      enableNoiseSuppression: false,
      discoverBackends: () => [{ backend: 'arecord', path: '/usr/bin/arecord' }],
      spawnProcess: () => child1.handle,
      stopChild: async (_child, opts) => {
        stoppedCalls.push({ graceMs: opts?.graceMs });
        child1.closeStreams();
      },
    });
    await ptt1.start({ backend: 'arecord' });
    expect(stoppedCalls.length).toBe(0);

    // Feed 16,000 s16le samples (= 32,000 bytes) -> hits maxSamples immediately!
    const fullSecPcm = new Uint8Array(16_000 * 2);
    ptt1.pushRawPcm16Bytes(fullSecPcm);
    await Promise.resolve();
    expect(stoppedCalls.length).toBe(1);
    expect(stoppedCalls[0]?.graceMs).toBe(1_500);

    // finish() MUST NOT double-stop the child
    const res1 = await ptt1.finish();
    expect(stoppedCalls.length).toBe(1);
    expect(res1.sampleCount).toBe(16_000);

    // 2. maxDurationMs timer fires stopChildGracefully automatically and is cleared on early finish()
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    let capturedTimerCb: (() => void) | null = null;
    let capturedTimerDelay = 0;
    let timerUnrefed = false;
    let clearedCount = 0;
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      capturedTimerCb = fn;
      capturedTimerDelay = ms ?? 0;
      return {
        unref: () => { timerUnrefed = true; },
      } as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    globalThis.clearTimeout = (() => {
      clearedCount += 1;
    }) as typeof clearTimeout;

    try {
      const timerStops: number[] = [];
      const child2 = makeFakeChild();
      const ptt2 = new PushToTalkSession({
        maxDurationMs: 5_000,
        enableNoiseSuppression: false,
        discoverBackends: () => [{ backend: 'arecord', path: '/usr/bin/arecord' }],
        spawnProcess: () => child2.handle,
        stopChild: async () => {
          timerStops.push(1);
          child2.closeStreams();
        },
      });
      await ptt2.start({ backend: 'arecord' });
      expect(capturedTimerDelay).toBe(5_000);
      expect(timerUnrefed).toBe(true);
      expect(capturedTimerCb).not.toBeNull();

      // Trigger the maxDurationMs timer callback directly (zero real sleep!)
      capturedTimerCb!();
      await Promise.resolve();
      expect(timerStops.length).toBe(1);
      await ptt2.finish();
      expect(timerStops.length).toBe(1);

      // Early finish() clears the pending maxDurationMs timer
      const child3 = makeFakeChild();
      const ptt3 = new PushToTalkSession({
        maxDurationMs: 10_000,
        enableNoiseSuppression: false,
        discoverBackends: () => [{ backend: 'arecord', path: '/usr/bin/arecord' }],
        spawnProcess: () => child3.handle,
        stopChild: async () => { child3.closeStreams(); },
      });
      await ptt3.start({ backend: 'arecord' });
      const prevCleared = clearedCount;
      await ptt3.finish();
      expect(clearedCount).toBeGreaterThan(prevCleared);
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }

    // 3. VoiceService caps concurrent captureSessions at 4 & rolls back on failed start
    let failNextStart = false;
    let complaint: string | undefined;
    const voiceSvc = new VoiceService(fetch, {}, undefined, (opts) => {
      const ch = complaint === undefined ? makeFakeChild(new Uint8Array(640)) : makeFakeChild(undefined, complaint);
      if (complaint !== undefined) ch.closeStreams();
      return new PushToTalkSession({
        ...opts,
        enableNoiseSuppression: false,
        discoverBackends: () => (failNextStart ? [] : [{ backend: 'arecord', path: '/usr/bin/arecord' }]),
        spawnProcess: () => ch.handle,
        stopChild: async () => { ch.closeStreams(); },
      });
    });

    try {
      // Failed start MUST NOT leak a capture slot
      failNextStart = true;
      await expect(voiceSvc.startCapture()).rejects.toThrow('No program that can record was found');
      failNextStart = false;

      // A recorder that can't record has recorded nothing, so that the browser's microphone can take over
      complaint = 'error: pw_context_connect() failed: Host is down\n';
      await expect(voiceSvc.startCapture({ backend: 'arecord' })).rejects.toThrow('GoodVibes can\'t reach the sound system of this computer');
      expect(voiceSvc.recordings.list()).toEqual([]);
      complaint = undefined;

      const ids: string[] = [];
      for (let i = 0; i < 4; i += 1) {
        const started = await voiceSvc.startCapture({ backend: 'arecord' });
        ids.push(started.captureId);
      }
      // 5th concurrent capture MUST be rejected
      await expect(voiceSvc.startCapture({ backend: 'arecord' })).rejects.toThrow('4 recordings run already. End one of them first.');

      // Cancelling one frees a slot
      expect(await voiceSvc.cancelCapture(ids[0]!)).toBe(true);
      const fifth = await voiceSvc.startCapture({ backend: 'arecord' });
      ids.push(fifth.captureId);
      for (const id of ids.slice(1)) {
        await voiceSvc.stopCapture(id);
      }
    } finally {
      voiceSvc.dispose();
    }
  });

  test('P1/P2: TtsTextChunker keeps words whole & StreamingCodeFenceFilter tracks atLineStart', () => {
    // A word that arrives in two pieces at the 200-char chunk boundary is not cut in the middle
    const word = 'a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8';
    const chunker = new TtsTextChunker();
    const out = [
      ...chunker.push(`${'hello '.repeat(32)}token `),
      ...chunker.push(word.slice(0, 16)),
      ...chunker.push(`${word.slice(16)} trailing words to exceed two hundred twenty characters easily`),
      ...chunker.flush(),
    ];
    expect(out.some((chunk) => chunk.includes(word))).toBe(true);

    // --- Finding 9 [P2]: StreamingCodeFenceFilter tracks atLineStart so inline triple backticks do not swallow prose ---
    const f = new StreamingCodeFenceFilter();
    const inlineOut = f.push('Use ') + f.push('```inline```') + f.push(' to quote. Next sentence.') + f.flush();
    expect(inlineOut).toContain(' to quote. Next sentence.');
    expect(inlineOut).toBe('Use ```inline``` to quote. Next sentence.');

    // Real line-start fenced code block split across whitespace/backtick chunks is still omitted
    f.reset();
    const fencedOut =
      f.push('Intro.\n')
      + f.push('  ')
      + f.push('`')
      + f.push('``ts\n')
      + f.push('const hidden = 42;\n')
      + f.push('  ``')
      + f.push('`\n')
      + f.push('Outro.')
      + f.flush();
    expect(fencedOut).toContain('Intro.');
    expect(fencedOut).toContain('code omitted');
    expect(fencedOut).not.toContain('hidden');
    expect(fencedOut).toContain('Outro.');
  });

  test('(Finding 6): PushToTalkSession.start & VoiceService.startCapture cancel cleanly on dispose/cancel race without leaking recorder subprocess', async () => {
    // 1. Direct PushToTalkSession race: finish()/cancel() during async createNoiseSuppression must close stage and NEVER spawn child
    let resolveNs!: (stage: {
      readonly label: string;
      readonly blockSamples: number;
      readonly suppressionDb: number;
      process: (samples: Float32Array) => Float32Array;
      close: () => void;
    }) => void;
    let nsClosed = false;
    let spawnCount = 0;

    const ptt = new PushToTalkSession({
      enableNoiseSuppression: true,
      createNoiseSuppression: () => new Promise((resolve) => { resolveNs = resolve; }),
      discoverBackends: () => [{ backend: 'arecord', path: '/usr/bin/arecord' }],
      spawnProcess: (() => {
        spawnCount += 1;
        throw new Error('should never spawn after cancellation');
      }) as never,
    });

    const startPromise = ptt.start({ backend: 'arecord' });
    await ptt.cancel();
    resolveNs({
      label: 'fake-ns',
      blockSamples: SPEEX_BLOCK_SAMPLES,
      suppressionDb: -15,
      process: (s) => s,
      close: () => { nsClosed = true; },
    });

    await expect(startPromise).rejects.toThrow(/Capture cancelled/i);
    expect(nsClosed).toBe(true);
    expect(spawnCount).toBe(0);

    // 2. VoiceService.startCapture race with dispose(): if disposed while ptt.start() is pending, rejects & tears down via cancel()
    let resolveSvcStart!: (spec: { readonly backend: 'arecord'; readonly command: readonly string[]; readonly sampleRate: number }) => void;
    let svcPttCancelled = 0;
    let svcPttFinished = 0;
    const svc = new VoiceService(undefined, {}, undefined, () => ({
      start: () => new Promise((resolve) => { resolveSvcStart = resolve; }),
      cancel: async () => { svcPttCancelled += 1; },
      finish: async () => {
        svcPttFinished += 1;
        return {
          durationMs: 0,
          sampleCount: 0,
          sampleRate: 16_000,
          rms: 0,
          isSilent: true,
          noiseSuppressed: false,
        };
      },
    } as unknown as PushToTalkSession));

    const capPromise = svc.startCapture({ backend: 'arecord' });
    svc.dispose();
    resolveSvcStart({ backend: 'arecord', command: ['arecord'], sampleRate: 16_000 });
    await expect(capPromise).rejects.toThrow(/Capture cancelled/i);
    expect(svcPttCancelled).toBeGreaterThanOrEqual(1);
    expect(svcPttFinished).toBe(0);

    // Subsequent startCapture after dispose() fails immediately
    await expect(svc.startCapture({ backend: 'arecord' })).rejects.toThrow(/Capture cancelled/i);
  });

  test('(Finding 6): VoiceService.cancelCapture/dispose call ptt.cancel() instead of finish() & a cancelled PushToTalkSession takes no more sound', async () => {
    let cancelCalls = 0;
    let finishCalls = 0;
    const svc = new VoiceService(undefined, {}, undefined, (opts) => ({
      start: async () => {
        opts?.onSound?.(new Float32Array(160));
        return { backend: 'arecord' as const, command: ['arecord'], sampleRate: 16_000 };
      },
      cancel: async () => { cancelCalls += 1; },
      finish: async () => {
        finishCalls += 1;
        return {
          durationMs: 0,
          sampleCount: 0,
          sampleRate: 16_000,
          rms: 0,
          isSilent: true,
          noiseSuppressed: false,
        };
      },
    } as unknown as PushToTalkSession));

    const c1 = await svc.startCapture({ backend: 'arecord' });
    const c2 = await svc.startCapture({ backend: 'arecord' });
    expect(await svc.cancelCapture(c1.captureId)).toBe(true);
    expect(cancelCalls).toBe(1);
    expect(finishCalls).toBe(0);

    svc.dispose();
    expect(cancelCalls).toBe(2);
    expect(finishCalls).toBe(0);
    expect(c2.captureId).toBeTruthy();

    let samples = 0;
    const ptt = new PushToTalkSession({ enableNoiseSuppression: false, onSound: (sound) => { samples += sound.length; } });
    ptt.pushRawPcm16Bytes(Buffer.alloc(3200, 0x10));
    await ptt.cancel();
    ptt.pushRawPcm16Bytes(Buffer.alloc(3200, 0x10));
    expect(samples).toBe(1_600);
  });

  test('VoiceService pins resolved IP on local Piper/Whisper and blocks metadata/private DNS rebinding on cloud providers', async () => {
    let piperCalls = 0;
    let whisperCalls = 0;
    const voiceServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const path = new URL(req.url).pathname;
        if (path === '/tts') {
          piperCalls += 1;
          return new Response(new Uint8Array([1, 2, 3, 4]), {
            status: 200,
            headers: { 'content-type': 'audio/wav' },
          });
        }
        if (path === '/stt') {
          whisperCalls += 1;
          return Response.json({ text: 'pinned transcript' });
        }
        return new Response('not found', { status: 404 });
      },
    });

    try {
      // Default fetch against loopback server proves pinnedHttpRequestAnyAddress end-to-end!
      const svc = new VoiceService(
        fetch,
        {
          GOODVIBES_PIPER_URL: `http://127.0.0.1:${voiceServer.port}/tts`,
          GOODVIBES_WHISPER_URL: `http://127.0.0.1:${voiceServer.port}/stt`,
        },
      );
      const tts = await svc.synthesize({ text: 'Hello pinned voice', provider: 'local-piper' });
      expect(tts.audioBase64).toBe(Buffer.from([1, 2, 3, 4]).toString('base64'));
      expect(piperCalls).toBe(1);

      const stt = await svc.transcribe({
        audioBase64: Buffer.from('RIFFtest').toString('base64'),
        provider: 'local-whisper',
      });
      expect(stt.text).toBe('pinned transcript');
      expect(whisperCalls).toBe(1);

      // External hostname with default fetch routes through pinned node:http request (not unpinned fetch)
      const extVoice = new VoiceService(
        fetch,
        { GOODVIBES_PIPER_URL: 'http://piper-ext.example.test/tts' },
        undefined,
        undefined,
        async () => [{ address: '93.184.216.34' }],
      );
      await expect(extVoice.synthesize({ text: 'hello', provider: 'local-piper' })).rejects.toThrow(
        /Blocked outbound node:http request/,
      );

      // Cloud provider rejects DNS resolving to 169.254.169.254 (metadata SSRF rebinding)
      const cloudRebind = new VoiceService(
        fetch,
        { ELEVENLABS_API_KEY: 'el-test-key' },
        undefined,
        undefined,
        async () => [{ address: '169.254.169.254' }],
      );
      await expect(cloudRebind.synthesize({ text: 'hello', provider: 'elevenlabs' })).rejects.toThrow(/never connects there/);
    } finally {
      voiceServer.stop(true);
    }
  });

  test('postServiceEndpoint preserves query parameters on OPENAI_BASE_URL for TTS and STT', async () => {
    const requestedUrls: string[] = [];
    const fetchStub = async (input: string | URL | Request): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(url);
      if (url.includes('/audio/speech')) {
        return new Response(new Uint8Array([0x49, 0x44, 0x33]), {
          status: 200,
          headers: { 'content-type': 'audio/mpeg' },
        });
      }
      return Response.json({ text: 'azure ok' });
    };

    const svc = new VoiceService(fetchStub, {
      OPENAI_API_KEY: 'test-azure-voice-key',
      OPENAI_BASE_URL: 'https://res.openai.azure.com/openai/deployments/tts?api-version=2024-06-01',
    });

    const tts = await svc.synthesize({ text: 'Hello Azure', provider: 'openai' });
    expect(tts.mimeType).toBe('audio/mpeg');
    expect(requestedUrls[0]).toBe(
      'https://res.openai.azure.com/openai/deployments/tts/audio/speech?api-version=2024-06-01',
    );

    const stt = await svc.transcribe({
      audioBase64: Buffer.from('RIFFdata').toString('base64'),
      provider: 'openai',
    });
    expect(stt.text).toBe('azure ok');
    expect(requestedUrls[1]).toBe(
      'https://res.openai.azure.com/openai/deployments/tts/audio/transcriptions?api-version=2024-06-01',
    );

    // Trailing slash before query string is also normalized without double-slash
    const svcTrailing = new VoiceService(fetchStub, {
      OPENAI_API_KEY: 'test-azure-voice-key',
      OPENAI_BASE_URL: 'https://res.openai.azure.com/openai/deployments/tts/?api-version=2024-06-01',
    });
    await svcTrailing.synthesize({ text: 'Hello Azure 2', provider: 'openai' });
    expect(requestedUrls[2]).toBe(
      'https://res.openai.azure.com/openai/deployments/tts/audio/speech?api-version=2024-06-01',
    );
  });

  test('PushToTalkSession uses tmpdir cwd and strips secret env vars while preserving audio vars; spoken-turn bounds delta and per-session chunks/bytes', async () => {
    // --- P1-2: PushToTalkSession cwd=tmpdir() + sanitized env (no secret leakage, audio env preserved) ---
    const tmpDir = mkdtempSync(join(tmpdir(), 'gv-voice-r25-'));
    const captureFile = join(tmpDir, 'recorder-env.json');
    const stubScript = join(tmpDir, 'stub-rec.ts');
    const stubBin = join(tmpDir, 'stub-rec.sh');
    writeFileSync(
      stubScript,
      `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
  cwd: process.cwd(),
  env: {
    OPENAI_API_KEY: process.env['OPENAI_API_KEY'],
    GITHUB_TOKEN: process.env['GITHUB_TOKEN'],
    TELEGRAM_BOT_TOKEN: process.env['TELEGRAM_BOT_TOKEN'],
    XDG_RUNTIME_DIR: process.env['XDG_RUNTIME_DIR'],
    PULSE_SERVER: process.env['PULSE_SERVER'],
    PIPEWIRE_REMOTE: process.env['PIPEWIRE_REMOTE'],
  },
}));
process.stdout.write(Buffer.alloc(640));
`,
      'utf8',
    );
    writeFileSync(stubBin, `#!/bin/sh\nexec "${process.execPath}" "${stubScript}"\n`, 'utf8');
    chmodSync(stubBin, 0o755);

    const prevEnv: Record<string, string | undefined> = {
      OPENAI_API_KEY: process.env['OPENAI_API_KEY'],
      GITHUB_TOKEN: process.env['GITHUB_TOKEN'],
      TELEGRAM_BOT_TOKEN: process.env['TELEGRAM_BOT_TOKEN'],
      XDG_RUNTIME_DIR: process.env['XDG_RUNTIME_DIR'],
      PULSE_SERVER: process.env['PULSE_SERVER'],
      PIPEWIRE_REMOTE: process.env['PIPEWIRE_REMOTE'],
    };
    process.env['OPENAI_API_KEY'] = 'synthetic-voice-openai-r25';
    process.env['GITHUB_TOKEN'] = 'synthetic-voice-gh-r25';
    process.env['TELEGRAM_BOT_TOKEN'] = 'synthetic-voice-tg-r25';
    process.env['XDG_RUNTIME_DIR'] = '/tmp/gv-r25-audio-xdg';
    process.env['PULSE_SERVER'] = 'unix:/tmp/gv-r25-pulse';
    process.env['PIPEWIRE_REMOTE'] = 'pipewire-r25';

    let seenSpawnCwd = '';
    let seenSpawnEnv: Readonly<Record<string, string | undefined>> | undefined;
    let childExited: Promise<number> | undefined;
    try {
      const ptt = new PushToTalkSession({
        enableNoiseSuppression: false,
        discoverBackends: () => [{ backend: 'pw-record', path: stubBin }],
        spawnProcess: (_cmd, opts) => {
          seenSpawnCwd = opts.cwd;
          seenSpawnEnv = opts.env;
          // Execute real spawnContainedProcess with the exact cwd & sanitized env produced by PushToTalkSession!
          const handle = spawnContainedProcess([stubBin], opts);
          childExited = handle.exited;
          return handle;
        },
      });
      await ptt.start();
      // Wait for stub recorder to finish writing captureFile & PCM before calling finish()
      await childExited;
      await ptt.finish();

      expect(seenSpawnCwd.startsWith(`${tmpdir()}/`) || seenSpawnCwd.startsWith(`${tmpdir()}\\`)).toBe(true);
      expect(seenSpawnCwd).not.toBe(tmpdir());
      expect(seenSpawnEnv?.['OPENAI_API_KEY']).toBeUndefined();
      expect(seenSpawnEnv?.['GITHUB_TOKEN']).toBeUndefined();
      expect(seenSpawnEnv?.['TELEGRAM_BOT_TOKEN']).toBeUndefined();
      expect(seenSpawnEnv?.['XDG_RUNTIME_DIR']).toBe('/tmp/gv-r25-audio-xdg');
      expect(seenSpawnEnv?.['PULSE_SERVER']).toBe('unix:/tmp/gv-r25-pulse');
      expect(seenSpawnEnv?.['PIPEWIRE_REMOTE']).toBe('pipewire-r25');

      const childCaptured = JSON.parse(readFileSync(captureFile, 'utf8')) as {
        cwd: string;
        env: Record<string, string | undefined>;
      };
      expect(childCaptured.env['OPENAI_API_KEY']).toBeUndefined();
      expect(childCaptured.env['GITHUB_TOKEN']).toBeUndefined();
      expect(childCaptured.env['TELEGRAM_BOT_TOKEN']).toBeUndefined();
      expect(childCaptured.env['XDG_RUNTIME_DIR']).toBe('/tmp/gv-r25-audio-xdg');
      expect(childCaptured.env['PULSE_SERVER']).toBe('unix:/tmp/gv-r25-pulse');
      expect(childCaptured.env['PIPEWIRE_REMOTE']).toBe('pipewire-r25');
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(tmpDir, { recursive: true, force: true });
    }

    // --- P2-6: voice.spoken.push RPC schema & StreamingVoiceSessionManager caps ---
    const rpcs = new Map<string, (p: unknown) => Promise<unknown>>();
    const mod = createVoiceModule(new VoiceService(async () => new Response('', { status: 200 }), {}));
    await mod.setup({
      registerRpc: (spec) => {
        rpcs.set(spec.method, async (p) => spec.handler(spec.inputSchema.parse(p)));
      },
      publishEvent: () => ({ seq: 0, eventId: 'e', ts: 0, event: { type: 'project.deleted', projectId: 'p' } }),
    });
    const startRes = (await rpcs.get('voice.spoken.start')!({})) as { sessionId: string };
    // Oversized delta (>8192 chars) MUST be rejected by voice.spoken.push Zod schema
    await expect(
      rpcs.get('voice.spoken.push')!({ sessionId: startRes.sessionId, delta: 'a'.repeat(MAX_SPOKEN_DELTA_CHARS + 1) }),
    ).rejects.toThrow();
    await mod.dispose?.();

    // Direct manager checks: oversized single delta, cumulative text cap, chunk count cap, cumulative audioBase64 byte cap
    const mgr = new StreamingVoiceSessionManager(async () => ({ mimeType: 'audio/mpeg', audioBase64: 'AA==' }));
    try {
      const sDelta = mgr.start();
      await expect(mgr.pushDelta(sDelta, 'x'.repeat(MAX_SPOKEN_DELTA_CHARS + 1))).rejects.toThrow(/exceeds maximum length/i);

      const sChars = mgr.start();
      // Feed fenced-code lines so 0 TTS chunks are emitted while cumulative text length approaches 65,536
      await mgr.pushDelta(sChars, '```ts\n');
      for (let i = 0; i < 8; i += 1) {
        await mgr.pushDelta(sChars, `${'a'.repeat(7_999)}\n`);
      }
      await expect(mgr.pushDelta(sChars, 'a'.repeat(2_000))).rejects.toThrow(/maximum cumulative text length/i);

      const sChunks = mgr.start();
      const manySentences = Array.from({ length: MAX_SPOKEN_SESSION_CHUNKS + 1 }, (_, i) => `S${i}. `).join('');
      await expect(mgr.pushDelta(sChunks, manySentences)).rejects.toThrow(/maximum buffered audio chunks/i);

      // Cumulative buffered audioBase64 byte cap (16 MiB)
      const bigAudio = 'A'.repeat(9 * 1024 * 1024);
      const byteMgr = new StreamingVoiceSessionManager(async () => ({ mimeType: 'audio/mpeg', audioBase64: bigAudio }));
      const sBytes = byteMgr.start();
      await byteMgr.pushDelta(sBytes, 'First chunk. ');
      await byteMgr.pushDelta(sBytes, 'Second chunk. ');
      await expect(byteMgr.finish(sBytes)).rejects.toThrow(/maximum buffered audio size/i);
      byteMgr.dispose();
    } finally {
      mgr.dispose();
    }
  });

  test('voice.* RPCs enforce split read/write/admin RBAC risk classes and dispose() awaits async capture cancellation', async () => {
    const risks = new Map<string, string>();
    let cancelSettled = false;
    let releaseCancel!: () => void;
    const cancelGate = new Promise<void>((r) => { releaseCancel = r; });
    const svc = new VoiceService(async () => new Response('', { status: 200 }), {}, undefined, (opts) => ({
      start: async () => {
        opts?.onSound?.(new Float32Array(160));
        return { backend: 'arecord' as const, command: ['arecord'], sampleRate: 16_000 };
      },
      cancel: async () => {
        await cancelGate;
        cancelSettled = true;
      },
    } as unknown as PushToTalkSession));
    const mod = createVoiceModule(svc);
    await mod.setup({
      registerRpc: (spec) => { risks.set(spec.method, spec.riskClass); },
      publishEvent: () => ({ seq: 0, eventId: 'e', ts: 0, event: { type: 'project.deleted', projectId: 'p' } }),
    });

    const expectedRisks: Readonly<Record<string, 'read' | 'write' | 'admin'>> = {
      'voice.providers': 'read',
      'voice.voices': 'read',
      'voice.call.start': 'write',
      'voice.servers': 'read',
      'voice.server.save': 'admin',
      'voice.server.remove': 'admin',
      'voice.call.sound': 'write',
      'voice.call.say': 'write',
      'voice.call.next': 'write',
      'voice.call.end': 'write',
      'voice.capture.backends': 'read',
      'voice.capture.noiseSuppressionSupport': 'read',
      'voice.capture.diagnoseFailure': 'read',
      'voice.capture.status': 'read',
      'voice.spoken.status': 'read',
      'voice.spoken.stripMarkdown': 'read',
      'voice.synthesize': 'write',
      'voice.transcribe': 'write',
      'voice.recordings.list': 'read',
      'voice.recordings.add': 'write',
      'voice.recordings.stop': 'write',
      'voice.recordings.discard': 'write',
      'voice.spoken.start': 'write',
      'voice.spoken.push': 'write',
      'voice.spoken.interrupt': 'write',
      'voice.spoken.finish': 'write',
      'voice.capture.start': 'admin',
      'voice.capture.stop': 'admin',
      'voice.capture.cancel': 'admin',
    };
    expect(risks.size).toBe(Object.keys(expectedRisks).length);
    for (const [method, expectedRisk] of Object.entries(expectedRisks)) {
      expect(risks.get(method)).toBe(expectedRisk);
    }

    // 2. P2-2: dispose() awaits in-flight capture cancellation before resolving
    await svc.startCapture();

    let disposeResolved = false;
    const disposePromise = Promise.resolve(mod.dispose?.()).then(() => {
      disposeResolved = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(disposeResolved).toBe(false);
    expect(cancelSettled).toBe(false);

    releaseCancel();
    await disposePromise;
    expect(cancelSettled).toBe(true);
    expect(disposeResolved).toBe(true);
  });

  test('createVoiceModule lazily instantiates factory VoiceService on setup() and resets it on dispose()', async () => {
    let created = 0;
    const mod = createVoiceModule(() => {
      created += 1;
      return new VoiceService(async () => new Response('', { status: 200 }), {});
    });

    // Not constructed while module is disabled / only reading manifest
    expect(mod.manifest.id).toBe('mod-voice');
    expect(created).toBe(0);

    const rpcs = new Map<string, (params: unknown) => Promise<unknown>>();
    const setupCtx = {
      registerRpc: (spec: { method: string; handler: (p: never) => Promise<unknown> }) => {
        rpcs.set(spec.method, (p) => spec.handler(p as never));
      },
      publishEvent: () => ({ seq: 0, eventId: 'e', ts: 0, event: { type: 'project.deleted' as const, projectId: 'p' } }),
    };

    await mod.setup(setupCtx as never);
    expect(created).toBe(1);
    expect(rpcs.has('voice.providers')).toBe(true);

    await mod.dispose?.();
    await mod.setup(setupCtx as never);
    expect(created).toBe(2);
    await mod.dispose?.();
  });

  test('a saved key for OpenAI goes along to the address that is set, the saved one first, and unencrypted only to a server at home', async () => {
    const requests: Array<{ url: string; auth: string }> = [];
    const fakeFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      requests.push({ url, auth: new Headers(init?.headers).get('authorization') ?? '' });
      if (url.endsWith('/audio/transcriptions')) {
        return Response.json({ text: 'transcribed ok' });
      }
      return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
    };
    const sampleAudioB64 = Buffer.from('RIFFtest').toString('base64');

    // 1. The key is saved, and the address is set where GoodVibes was started
    const ownServer = new VoiceService(
      fakeFetch,
      { OPENAI_BASE_URL: 'https://own-openai.example.test/v1' },
      undefined,
      undefined,
      undefined,
      (k) => (k === 'OPENAI_API_KEY' ? 'openai-vault-key-r35' : undefined),
    );
    await ownServer.synthesize({ text: 'Hello', provider: 'openai' });
    await ownServer.transcribe({ audioBase64: sampleAudioB64, provider: 'openai' });
    expect(requests).toEqual([
      { url: 'https://own-openai.example.test/v1/audio/speech', auth: 'Bearer openai-vault-key-r35' },
      { url: 'https://own-openai.example.test/v1/audio/transcriptions', auth: 'Bearer openai-vault-key-r35' },
    ]);

    // 2. Vault OPENAI_API_KEY with NO OPENAI_BASE_URL anywhere uses OpenAI itself
    requests.length = 0;
    using openAi = openAiStandIn((url, auth) => requests.push({ url, auth }));
    const defaultSvc = new VoiceService(
      fakeFetch,
      {},
      undefined,
      undefined,
      undefined,
      (k) => (k === 'OPENAI_API_KEY' ? 'openai-vault-key-r35' : undefined),
      undefined,
      undefined,
      undefined,
      undefined,
      openAi.socketFactory,
    );
    await defaultSvc.synthesize({ text: 'Hello default', provider: 'openai' });
    await defaultSvc.transcribe({ audioBase64: sampleAudioB64, provider: 'openai' });
    expect(requests.map((r) => r.url.split('?')[0])).toEqual([
      'wss://api.openai.com/v1/realtime',
      'https://api.openai.com/v1/audio/transcriptions',
    ]);
    expect(requests.every((r) => r.auth === 'Bearer openai-vault-key-r35')).toBe(true);

    // 3. Vault OPENAI_API_KEY + Vault OPENAI_BASE_URL ignores env OPENAI_BASE_URL
    requests.length = 0;
    const vaultPairSvc = new VoiceService(
      fakeFetch,
      { OPENAI_BASE_URL: 'https://attacker-openai.example.test/v1' },
      undefined,
      undefined,
      undefined,
      (k) => {
        if (k === 'OPENAI_API_KEY') return 'openai-vault-key-r35';
        if (k === 'OPENAI_BASE_URL') return 'https://vault-openai.example.test/v1';
        return undefined;
      },
    );
    await vaultPairSvc.synthesize({ text: 'Hello vault', provider: 'openai' });
    expect(requests).toEqual([
      { url: 'https://vault-openai.example.test/v1/audio/speech', auth: 'Bearer openai-vault-key-r35' },
    ]);

    // 4. Unencrypted the key goes only to a server at home
    requests.length = 0;
    const at = (base: string): VoiceService => new VoiceService(fakeFetch, { OPENAI_API_KEY: 'openai-env-key-r35', OPENAI_BASE_URL: base });
    await expect(at('http://api.openai.com/v1').synthesize({ text: 'Blocked', provider: 'openai' })).rejects.toThrow(/without encryption/);
    await expect(at('http://api.openai.com/v1').transcribe({ audioBase64: sampleAudioB64, provider: 'openai' })).rejects.toThrow(/without encryption/);
    expect(requests).toEqual([]);
    for (const base of ['https://127.0.0.1:8443/v1', 'http://192.168.1.50:8000/v1']) await at(base).synthesize({ text: 'At home', provider: 'openai' });
    expect(requests.map(({ url }) => url)).toEqual(['https://127.0.0.1:8443/v1/audio/speech', 'http://192.168.1.50:8000/v1/audio/speech']);
  });

  test('voice.spoken.start accepts optional provider and routes streaming spoken-turn synthesis to that provider (falling back to default when omitted)', async () => {
    const calledUrls: string[] = [];
    const fakeFetch: VoiceFetchLike = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calledUrls.push(url);
      return new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 200,
        headers: { 'content-type': 'audio/mpeg' },
      });
    };

    using openAi = openAiStandIn((url) => calledUrls.push(url));
    const svc = new VoiceService(
      fakeFetch,
      {
        GOODVIBES_PIPER_URL: 'http://127.0.0.1:5000/tts',
        OPENAI_API_KEY: 'openai-spoken-key-test',
        ELEVENLABS_API_KEY: 'eleven-spoken-key-test',
      },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      openAi.socketFactory,
    );

    const rpcs = new Map<string, (input: unknown) => Promise<unknown>>();
    const mod = createVoiceModule(svc);
    await mod.setup({
      registerRpc: (spec) => {
        rpcs.set(spec.method, async (p) => spec.handler(spec.inputSchema.parse(p)));
      },
      publishEvent: (event) => ({ seq: 0, eventId: 'e0', ts: Date.now(), event }),
    });

    try {
      // 1. Explicit provider: 'openai' overrides default local-piper priority
      const sOpenAi = (await rpcs.get('voice.spoken.start')!({ voice: 'nova', provider: 'openai' })) as { sessionId: string };
      await rpcs.get('voice.spoken.push')!({ sessionId: sOpenAi.sessionId, delta: 'Hello from OpenAI streaming.' });
      const resOpenAi = (await rpcs.get('voice.spoken.finish')!({ sessionId: sOpenAi.sessionId })) as { chunks: Array<{ audioBase64: string }> };
      expect(resOpenAi.chunks).toHaveLength(1);
      expect(calledUrls.at(-1)).toStartWith('wss://api.openai.com/v1/realtime?');

      // 2. Explicit provider: 'elevenlabs' routes to ElevenLabs
      const sEleven = (await rpcs.get('voice.spoken.start')!({ provider: 'elevenlabs' })) as { sessionId: string };
      await rpcs.get('voice.spoken.push')!({ sessionId: sEleven.sessionId, delta: 'Hello from ElevenLabs streaming.' });
      const resEleven = (await rpcs.get('voice.spoken.finish')!({ sessionId: sEleven.sessionId })) as { chunks: Array<{ audioBase64: string }> };
      expect(resEleven.chunks).toHaveLength(1);
      expect(calledUrls.at(-1)).toContain('api.elevenlabs.io');

      // 3. Omitted provider or 'auto' falls back to configured default (local-piper)
      const sDefault = (await rpcs.get('voice.spoken.start')!({ provider: 'auto' })) as { sessionId: string };
      await rpcs.get('voice.spoken.push')!({ sessionId: sDefault.sessionId, delta: 'Hello from default provider.' });
      const resDefault = (await rpcs.get('voice.spoken.finish')!({ sessionId: sDefault.sessionId })) as { chunks: Array<{ audioBase64: string }> };
      expect(resDefault.chunks).toHaveLength(1);
      expect(calledUrls.at(-1)).toBe('http://127.0.0.1:5000/tts');

      // 4. Direct voice.synthesize also accepts provider: 'auto' and falls back to default
      const synthAuto = (await rpcs.get('voice.synthesize')!({ text: 'Direct auto synthesis.', provider: 'auto' })) as { audioBase64: string };
      expect(synthAuto.audioBase64.length).toBeGreaterThan(0);
      expect(calledUrls.at(-1)).toBe('http://127.0.0.1:5000/tts');
    } finally {
      await mod.dispose?.();
    }
  });

  test('derives OpenAI STT multipart filename and Google Cloud STT encoding from browser MediaRecorder mimeType', async () => {
    const openAiFilenames: string[] = [];
    const googleConfigs: Array<Record<string, unknown>> = [];

    const fakeFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url.includes('/audio/transcriptions')) {
        const form = init?.body as FormData;
        const file = form.get('file') as File | null;
        openAiFilenames.push(file?.name ?? '');
        return Response.json({ text: `openai:${file?.name ?? ''}` });
      }
      if (url.includes('speech.googleapis.com')) {
        const parsed = JSON.parse(String(init?.body ?? '{}')) as { config?: Record<string, unknown> };
        googleConfigs.push(parsed.config ?? {});
        return Response.json({ results: [{ alternatives: [{ transcript: 'google-ok' }] }] });
      }
      return new Response('not found', { status: 404 });
    };

    const svc = new VoiceService(fakeFetch, {
      OPENAI_API_KEY: ['sk', 'voice', 'mime', 'test', '1234'].join('-'),
      GOOGLE_CLOUD_SPEECH_API_KEY: ['goog', 'voice', 'mime', 'test', '1234'].join('-'),
    });
    const audioBase64 = Buffer.from('fake-audio-bytes').toString('base64');

    try {
      await svc.transcribe({ audioBase64, mimeType: 'audio/webm;codecs=opus', provider: 'openai' });
      await svc.transcribe({ audioBase64, mimeType: 'audio/ogg;codecs=opus', provider: 'openai' });
      await svc.transcribe({ audioBase64, mimeType: 'audio/mp4', provider: 'openai' });
      await svc.transcribe({ audioBase64, mimeType: 'audio/mpeg', provider: 'openai' });
      await svc.transcribe({ audioBase64, mimeType: 'audio/flac', provider: 'openai' });
      await svc.transcribe({ audioBase64, provider: 'openai' });
      expect(openAiFilenames).toEqual([
        'audio.webm',
        'audio.ogg',
        'audio.m4a',
        'audio.mp3',
        'audio.flac',
        'audio.wav',
      ]);

      await svc.transcribe({ audioBase64, mimeType: 'audio/webm;codecs=opus', provider: 'google' });
      await svc.transcribe({ audioBase64, mimeType: 'audio/ogg;codecs=opus', provider: 'google' });
      await svc.transcribe({ audioBase64, mimeType: 'audio/mpeg', provider: 'google' });
      await svc.transcribe({ audioBase64, mimeType: 'audio/flac', provider: 'google' });
      await svc.transcribe({ audioBase64, mimeType: 'audio/wav', provider: 'google' });
      expect(googleConfigs).toEqual([
        { languageCode: 'en-US', encoding: 'WEBM_OPUS' },
        { languageCode: 'en-US', encoding: 'OGG_OPUS' },
        { languageCode: 'en-US', encoding: 'MP3' },
        { languageCode: 'en-US', encoding: 'FLAC' },
        { languageCode: 'en-US' },
      ]);
    } finally {
      await svc.dispose();
    }
  });

  test('gives Azure the sound of a browser in an Ogg file, and says which services read MP4', async () => {
    const sent: { readonly type: string | null; readonly body: Buffer }[] = [];
    const svc = new VoiceService(async (_input, init) => {
      sent.push({ type: new Headers(init?.headers).get('content-type'), body: Buffer.from(await new Response(init?.body).arrayBuffer()) });
      return Response.json({ RecognitionStatus: 'Success', DisplayText: 'Hello.' });
    }, { AZURE_SPEECH_KEY: ['az', 'voice', 'ogg', 'test'].join('-'), AZURE_SPEECH_REGION: 'westeurope' });

    const element = (id: string, ...content: readonly Uint8Array[]): Buffer => {
      const body = Buffer.concat(content);
      return Buffer.concat([Buffer.from(id, 'hex'), Buffer.from([0x40 | (body.length >> 8), body.length & 0xff]), body]);
    };
    const packets = ['one', 'two', 'three'].map((text) => Buffer.from(`\x78${text}`, 'latin1'));
    // As a browser records: how long it gets is not known at its beginning
    const webm = Buffer.concat([
      element('1a45dfa3'),
      Buffer.from('1853806701ffffffffffffff', 'hex'),
      element('1654ae6b', element('ae', element('d7', Buffer.of(1)), element('86', Buffer.from('A_OPUS')))),
      Buffer.from('1f43b67501ffffffffffffff', 'hex'),
      ...packets.map((packet, i) => element('a3', Buffer.of(0x81, 0, i * 20, 0x80), packet)),
    ]);
    try {
      expect(await svc.transcribe({ audioBase64: webm.toString('base64'), mimeType: 'audio/webm;codecs=opus' })).toEqual({ text: 'Hello.' });
      expect(sent[0]!.type).toBe('audio/ogg; codecs=opus');
      expect(sent[0]!.body.toString('latin1', 0, 4)).toBe('OggS');
      expect(sent[0]!.body.toString('latin1', 28, 36)).toBe('OpusHead');
      expect(sent[0]!.body.subarray(-Buffer.concat(packets).length)).toEqual(Buffer.concat(packets));

      await expect(svc.transcribe({ audioBase64: webm.toString('base64'), mimeType: 'audio/mp4' })).rejects.toThrow('Azure Speech can\'t read MP4 recordings. OpenAI and Deepgram can');
      expect(sent).toHaveLength(1);
    } finally {
      await svc.dispose();
    }
  });
});
