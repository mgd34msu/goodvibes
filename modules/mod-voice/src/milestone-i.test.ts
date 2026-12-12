import { describe, expect, test } from 'bun:test';
import {
  PushToTalkSession,
  SPEEX_BLOCK_SAMPLES,
  StreamingVoiceSessionManager,
  TtsTextChunker,
  VoiceService,
  buildRecorderCommand,
  computePcmRms,
  createSpeexNoiseSuppression,
  diagnoseRecorderFailure,
  encodePcm16ToWav,
  noiseSuppressionSupport,
  stripMarkdownForSpeech,
} from './index.ts';

describe('mod-voice Milestone I parity', () => {
  test('embedded SpeexDSP 1.2.1 WASM noise suppressor compiles, filters real 16kHz frames, and encodes RIFF WAV', async () => {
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
    expect(computePcmRms(filtered)).toBeGreaterThan(0);

    const wav = encodePcm16ToWav(filtered, 16_000);
    expect(wav.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(wav.subarray(8, 12).toString('ascii')).toBe('WAVE');
    expect(wav.byteLength).toBe(44 + filtered.length * 2);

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
    expect(diagnoseRecorderFailure('Device or resource busy').cause).toBe('device_busy');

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

    // Spoken turn markdown + code fence filtering + secret scrubbing
    expect(stripMarkdownForSpeech('**Bold** [link](https://example.test) `code`')).toBe('Bold link code');
    const chunker = new TtsTextChunker(() => ['MY_SUPER_SECRET_VALUE']);
    const c1 = chunker.push('First sentence with MY_SUPER_SECRET_VALUE.\n```ts\nconst x = 1;\n```\nSecond sentence!');
    const c2 = chunker.flush();
    const combined = [...c1, ...c2].join(' ');
    expect(combined).not.toContain('MY_SUPER_SECRET_VALUE');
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
});
