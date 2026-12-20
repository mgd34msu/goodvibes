import { describe, expect, test } from 'bun:test';
import type { ModuleContext } from '@goodvibes/contracts';
import {
  PushToTalkSession,
  VoiceService,
  buildRecorderCommand,
  createVoiceModule,
  synthesizeGoogleCloud,
  type SpokenTurnStatus,
  type VoiceCaptureStatus,
} from './index.ts';

describe('mod-voice', () => {
  test('synthesizes TTS and transcribes STT via configured local endpoints', async () => {
    const svc = new VoiceService(
      async (url) => {
        if (String(url).includes('piper')) return new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'audio/wav' } });
        return new Response(JSON.stringify({ text: 'hello world' }), { headers: { 'content-type': 'application/json' } });
      },
      { GOODVIBES_PIPER_URL: 'http://127.0.0.1:5000/piper', GOODVIBES_WHISPER_URL: 'http://127.0.0.1:5001/whisper' },
    );
    expect(svc.listProviders().filter((p) => p.available).length).toBe(2);
    const tts = await svc.synthesize({ text: 'Hi' });
    expect(tts.audioBase64).toBe(Buffer.from([1, 2, 3]).toString('base64'));
    const stt = await svc.transcribe({ audioBase64: tts.audioBase64 });
    expect(stt.text).toBe('hello world');
  });

  test('pw-record backend passes --raw for headerless little-endian PCM capture', () => {
    const spec = buildRecorderCommand('pw-record', { sampleRate: 16_000, device: 'alsa_input.usb' });
    expect(spec.command).toContain('--raw');
    expect(spec.command).toContain('--format=s16');
    expect(spec.command).toContain('--rate=16000');
    expect(spec.command).toContain('--channels=1');
    expect(spec.command).toContain('--target=alsa_input.usb');
    expect(spec.command[spec.command.length - 1]).toBe('-');
  });

  test('Google Cloud TTS derives languageCode from non-en-US voiceName unless explicitly provided', async () => {
    const bodies: Array<{ voice?: { languageCode?: string; name?: string } }> = [];
    const mockFetch = async (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')) as { voice?: { languageCode?: string; name?: string } });
      return Response.json({ audioContent: Buffer.from([7, 8, 9]).toString('base64') });
    };
    const key = ['gcp', 'tts', 'unit', 'key'].join('-');
    await synthesizeGoogleCloud({
      apiKey: key,
      text: 'Bonjour',
      voiceName: 'fr-FR-Standard-A',
      fetchImpl: mockFetch,
    });
    await synthesizeGoogleCloud({
      apiKey: key,
      text: 'Hola',
      voiceName: 'es-419-Neural2-B',
      fetchImpl: mockFetch,
    });
    await synthesizeGoogleCloud({
      apiKey: key,
      text: 'Explicit override',
      voiceName: 'fr-FR-Standard-A',
      languageCode: 'fr-CA',
      fetchImpl: mockFetch,
    });
    expect(bodies[0]?.voice?.languageCode).toBe('fr-FR');
    expect(bodies[0]?.voice?.name).toBe('fr-FR-Standard-A');
    expect(bodies[1]?.voice?.languageCode).toBe('es-419');
    expect(bodies[2]?.voice?.languageCode).toBe('fr-CA');
  });

  test('fails closed when vault OPENAI_BASE_URL exists but resolves to undefined instead of falling back to public OpenAI', async () => {
    const requestedUrls: string[] = [];
    const mockFetch = async (url: string | URL | Request): Promise<Response> => {
      requestedUrls.push(String(url));
      return new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'audio/mpeg' } });
    };
    const key = ['voice', 'vault', 'openai', 'key'].join('_');
    const svc = new VoiceService(
      mockFetch,
      {},
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      async (k) => (k === 'OPENAI_API_KEY' ? key : undefined),
      (k) => k === 'OPENAI_API_KEY' || k === 'OPENAI_BASE_URL',
    );
    await expect(svc.synthesize({ text: 'Hello', provider: 'openai' })).rejects.toThrow(
      /OPENAI_BASE_URL in vault is malformed or contains an unresolved secret reference/i,
    );
    expect(requestedUrls).toEqual([]);
  });

  test('listProviders() reports available:false when OPENAI_API_KEY exists in vault as unresolved ref even if present in env', async () => {
    const envKey = ['env', 'openai', 'fallback', 'key'].join('_');
    const svc = new VoiceService(
      async () => new Response('', { status: 500 }),
      { OPENAI_API_KEY: envKey },
      undefined,
      undefined,
      undefined,
      () => undefined, // sync vault resolver cannot resolve external ref
      undefined,
      async () => undefined, // async vault resolver also cannot resolve external ref
      (k) => k === 'OPENAI_API_KEY',
    );
    const syncOpenAi = svc.listProviders().find((p) => p.id === 'openai');
    const asyncOpenAi = (await svc.listProvidersAsync()).find((p) => p.id === 'openai');
    expect(syncOpenAi?.available).toBe(false);
    expect(asyncOpenAi?.available).toBe(false);
  });

  test('voice.capture.status and voice.spoken.status report live state and enforce split read/write/admin risk classes', async () => {
    class StubCaptureSession extends PushToTalkSession {
      override async start() {
        return {
          backend: 'pw-record' as const,
          command: ['pw-record', '--raw', '-'],
          sampleRate: 16_000,
          channels: 1 as const,
        };
      }
      override async finish() {
        return {
          durationMs: 100,
          sampleCount: 1600,
          rms: 500,
          isSilent: false,
          noiseSuppressed: true,
          wavBase64: '',
        };
      }
      override async cancel(): Promise<void> {}
      override hasTimedOut(): boolean {
        return false;
      }
    }

    const svc = new VoiceService(
      async () => new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'audio/wav' } }),
      { GOODVIBES_PIPER_URL: 'http://127.0.0.1:5000/piper' },
      undefined,
      (opts) => new StubCaptureSession(opts),
    );
    const mod = createVoiceModule(svc);
    const rpcs = new Map<string, { readonly riskClass: string; readonly invoke: (raw: unknown) => Promise<unknown> }>();
    const ctx: ModuleContext = {
      registerRpc: (reg) => {
        rpcs.set(reg.method, {
          riskClass: reg.riskClass,
          invoke: async (raw) => reg.handler(reg.inputSchema ? reg.inputSchema.parse(raw) : (raw as never)),
        });
      },
      publishEvent: () => { throw new Error('Unexpected publishEvent'); },
    };
    await mod.setup(ctx);
    try {
      // Risk classes: read / write / admin (host mic remains admin)
      expect(rpcs.get('voice.capture.status')?.riskClass).toBe('read');
      expect(rpcs.get('voice.spoken.status')?.riskClass).toBe('read');
      expect(rpcs.get('voice.providers')?.riskClass).toBe('read');
      expect(rpcs.get('voice.synthesize')?.riskClass).toBe('write');
      expect(rpcs.get('voice.transcribe')?.riskClass).toBe('write');
      expect(rpcs.get('voice.spoken.start')?.riskClass).toBe('write');
      expect(rpcs.get('voice.capture.start')?.riskClass).toBe('admin');
      expect(rpcs.get('voice.capture.stop')?.riskClass).toBe('admin');
      expect(rpcs.get('voice.capture.cancel')?.riskClass).toBe('admin');

      // Idle capture status
      const idleCap = (await rpcs.get('voice.capture.status')!.invoke({})) as VoiceCaptureStatus;
      expect(idleCap.active).toBe(false);
      expect(idleCap.backend).toBeNull();
      expect(idleCap.activeSessionId).toBeNull();
      expect(idleCap.startedAt).toBeNull();
      expect(typeof idleCap.noiseSuppressionSupported).toBe('boolean');

      // Start capture -> active capture status
      const startedCap = (await rpcs.get('voice.capture.start')!.invoke({})) as { captureId: string };
      const activeCap = (await rpcs.get('voice.capture.status')!.invoke({})) as VoiceCaptureStatus;
      expect(activeCap.active).toBe(true);
      expect(activeCap.backend).toBe('pw-record');
      expect(activeCap.activeSessionId).toBe(startedCap.captureId);
      expect(typeof activeCap.startedAt).toBe('number');

      // Cancel capture -> back to idle
      await rpcs.get('voice.capture.cancel')!.invoke({ captureId: startedCap.captureId });
      const afterCancel = (await rpcs.get('voice.capture.status')!.invoke({})) as VoiceCaptureStatus;
      expect(afterCancel.active).toBe(false);
      expect(afterCancel.activeSessionId).toBeNull();

      // Spoken turn status lifecycle: idle -> speaking -> interrupted -> finished (idle)
      const idleSpoken = (await rpcs.get('voice.spoken.status')!.invoke({})) as SpokenTurnStatus;
      expect(idleSpoken).toEqual({ speaking: false, turnId: null, sessionId: null, interrupted: false });

      const startedSpoken = (await rpcs.get('voice.spoken.start')!.invoke({ turnId: 'turn_42' })) as { sessionId: string };
      const speaking = (await rpcs.get('voice.spoken.status')!.invoke({})) as SpokenTurnStatus;
      expect(speaking).toEqual({
        speaking: true,
        turnId: 'turn_42',
        sessionId: startedSpoken.sessionId,
        interrupted: false,
      });

      await rpcs.get('voice.spoken.interrupt')!.invoke({ sessionId: startedSpoken.sessionId });
      const interrupted = (await rpcs.get('voice.spoken.status')!.invoke({ sessionId: startedSpoken.sessionId })) as SpokenTurnStatus;
      expect(interrupted).toEqual({
        speaking: false,
        turnId: 'turn_42',
        sessionId: startedSpoken.sessionId,
        interrupted: true,
      });

      await rpcs.get('voice.spoken.finish')!.invoke({ sessionId: startedSpoken.sessionId });
      const finished = (await rpcs.get('voice.spoken.status')!.invoke({})) as SpokenTurnStatus;
      expect(finished).toEqual({ speaking: false, turnId: null, sessionId: null, interrupted: false });
    } finally {
      await mod.dispose?.();
    }
  });
});
