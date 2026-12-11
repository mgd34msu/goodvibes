import { describe, expect, test } from 'bun:test';
import { VoiceService } from './index.ts';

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
});
