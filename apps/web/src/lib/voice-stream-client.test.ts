import { describe, expect, test } from 'bun:test';
import { VoiceStreamClient, type VoiceRpcCaller } from './voice-stream-client.ts';

describe('VoiceStreamClient spoken cleanup and capture generation safety', () => {
  test('speakText interrupts open daemon spoken session when pushSpokenDelta throws before falling back', async () => {
    const calls: Array<{ readonly method: string; readonly params: unknown }> = [];
    const client: VoiceRpcCaller = {
      async call<T>(method: string, params?: unknown): Promise<T> {
        calls.push({ method, params });
        if (method === 'voice.spoken.start') {
          return { sessionId: 'spk_leak_1' } as T;
        }
        if (method === 'voice.spoken.push') {
          throw new Error('push transport failure');
        }
        if (method === 'voice.spoken.interrupt') {
          return { interrupted: true } as T;
        }
        if (method === 'voice.synthesize') {
          return { mimeType: 'audio/mpeg', audioBase64: 'ZmFrZQ==' } as T;
        }
        return {} as T;
      },
    };

    const voice = new VoiceStreamClient(client);
    const res = await voice.speakText('Hello world');
    expect(res.mode).toBe('batch');
    expect(calls.some((c) => c.method === 'voice.spoken.interrupt' && (c.params as { sessionId?: string }).sessionId === 'spk_leak_1')).toBe(true);
    expect(voice.getSpokenStatus().sessionId).toBeNull();
    expect(voice.getSpokenStatus().state).toBe('idle');
  });

  test('stopCaptureAndTranscribe does not clobber captureState when a new capture starts while stop is in flight', async () => {
    let resolveStop!: (val: {
      durationMs: number;
      sampleCount: number;
      rms: number;
      isSilent: boolean;
      noiseSuppressed: boolean;
      wavBase64: string;
    }) => void;
    let resolveTranscribe!: (val: { text: string }) => void;
    let startCount = 0;

    const client: VoiceRpcCaller = {
      call<T>(method: string): Promise<T> {
        if (method === 'voice.capture.start') {
          startCount += 1;
          return Promise.resolve({
            captureId: `cap_${startCount}`,
            spec: { backend: 'pw-record', sampleRate: 16000, channels: 1 },
          } as T);
        }
        if (method === 'voice.capture.stop') {
          return new Promise((resolve) => {
            resolveStop = resolve as unknown as typeof resolveStop;
          });
        }
        if (method === 'voice.transcribe') {
          return new Promise((resolve) => {
            resolveTranscribe = resolve as unknown as typeof resolveTranscribe;
          });
        }
        return Promise.resolve({} as T);
      },
    };

    const voice = new VoiceStreamClient(client);
    const firstStart = await voice.startCapture();
    expect(firstStart.mode).toBe('daemon');
    expect(voice.getCaptureStatus().state).toBe('capturing');

    // Begin stopping cap_1 -> voice.capture.stop is now in flight
    const stopAndTranscribePromise = voice.stopCaptureAndTranscribe();

    // Operator immediately starts a brand-new capture (cap_2) before cap_1's stop settles
    const secondStart = await voice.startCapture();
    expect(secondStart.mode).toBe('daemon');
    expect(voice.getCaptureStatus().captureId).toBe('cap_2');
    expect(voice.getCaptureStatus().state).toBe('capturing');

    // Now cap_1's stop completes and begins transcribing
    resolveStop({
      durationMs: 1200,
      sampleCount: 19200,
      rms: 0.2,
      isSilent: false,
      noiseSuppressed: true,
      wavBase64: 'UklGRg==',
    });
    await Promise.resolve();
    await Promise.resolve();

    // cap_2 MUST remain 'capturing' (never overwritten to 'transcribing')
    expect(voice.getCaptureStatus().captureId).toBe('cap_2');
    expect(voice.getCaptureStatus().state).toBe('capturing');

    // Now cap_1's transcription finishes
    resolveTranscribe({ text: 'first utterance' });
    const transcribed = await stopAndTranscribePromise;
    expect(transcribed.text).toBe('first utterance');

    // cap_2 MUST still remain 'capturing' (never overwritten to 'idle')
    expect(voice.getCaptureStatus().captureId).toBe('cap_2');
    expect(voice.getCaptureStatus().state).toBe('capturing');
  });

  test('startCapture does not spawn voice.capture.start if dispose() runs while cancelCapture() is awaiting', async () => {
    let resolveCancel!: (val: { cancelled: boolean }) => void;
    let startCalls = 0;

    const client: VoiceRpcCaller = {
      call<T>(method: string): Promise<T> {
        if (method === 'voice.capture.start') {
          startCalls += 1;
          return Promise.resolve({
            captureId: `cap_${startCalls}`,
            spec: { backend: 'pw-record', sampleRate: 16000, channels: 1 },
          } as T);
        }
        if (method === 'voice.capture.cancel') {
          return new Promise((resolve) => {
            resolveCancel = resolve as unknown as typeof resolveCancel;
          });
        }
        return Promise.resolve({} as T);
      },
    };

    const voice = new VoiceStreamClient(client);
    const first = await voice.startCapture();
    expect(first.mode).toBe('daemon');
    expect(startCalls).toBe(1);

    // Start a second capture -> awaits cancelCapture() for cap_1 first
    const secondPromise = voice.startCapture();
    await Promise.resolve();

    // Dispose while cancelCapture() is still in flight
    voice.dispose();
    resolveCancel({ cancelled: true });

    const second = await secondPromise;
    expect(second.mode).toBe('fallback');
    if (second.mode === 'fallback') {
      expect(second.reason).toContain('disposed');
    }
    // MUST NOT have invoked voice.capture.start after dispose()!
    expect(startCalls).toBe(1);
  });
});
