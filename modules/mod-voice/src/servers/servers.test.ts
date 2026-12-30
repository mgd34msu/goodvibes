import { describe, expect, test } from 'bun:test';
import type { SpeechServer } from '@goodvibes/contracts';
import { VoiceService } from '../index.ts';
import { OwnServers, type KeepsServers } from './own-servers.ts';
import { hearLive } from './realtime.ts';
import { sharedServers } from './shared-servers.ts';
import type { ServerAt } from './kinds.ts';

/** Servers and keys in memory. */
function kept(keys: Record<string, string> = {}): KeepsServers {
  let all: readonly SpeechServer[] = [];
  return {
    read: () => all,
    write: (servers) => { all = servers; },
    hasKey: (id) => id in keys,
    key: async (id) => keys[id],
    setKey: async (id, key) => {
      if (key === null) delete keys[id];
      else keys[id] = key;
    },
    unchoose: () => {},
  };
}
const nowhere = (): Promise<ServerAt> => Promise.reject(new Error('It is off'));

describe('speech servers of the user', () => {
  test('one of another computer goes to the other machines once its key is there, one of this computer never', async () => {
    const here = new OwnServers(kept(), nowhere);
    const id = await here.save({ address: '192.168.1.20:8000', name: 'Study', key: 'made-up' });
    for (const address of ['127.0.0.1:8000', 'localhost:8000', '[::1]:8000']) await here.save({ address });
    const list = sharedServers(() => here);
    const shared = [...list.all()];
    expect(shared).toEqual([[id, { name: 'Study', address: 'http://192.168.1.20:8000', hasKey: true }]]);

    const keys: Record<string, string> = {};
    const there = new OwnServers(kept(keys), nowhere);
    const [[, value]] = shared as [[string, unknown]];
    expect(await sharedServers(() => there).put(id, value)).toBe('later');
    keys[id] = 'made-up';
    expect(await sharedServers(() => there).put(id, value)).toBe('put');
    expect(there.find(id)).toMatchObject({ id, name: 'Study' });
  });

  test('each form of hearing live is spoken to in its own words', async () => {
    const forms = {
      flat: { id: 'a', turn_detection: {} },
      transcription: { type: 'transcription', audio: { input: {} } },
      realtime: { type: 'realtime', audio: { input: {} } },
    };
    const wanted: Record<string, unknown> = {};
    for (const [name, session] of Object.entries(forms)) {
      using server = Bun.serve({
        port: 0,
        hostname: '127.0.0.1',
        fetch: (req, self) => (self.upgrade(req) ? undefined : new Response(null, { status: 400 })),
        websocket: {
          open: (ws) => void ws.send(JSON.stringify({ type: 'session.created', session })),
          message(ws, raw) {
            const event = JSON.parse(String(raw));
            if (event.type === 'session.update') {
              wanted[name] = event.session;
              ws.send(JSON.stringify({ type: 'session.updated' }));
            } else if (event.type === 'input_audio_buffer.append') {
              // Two numbers of the call are three of the server
              ws.send(JSON.stringify({ type: 'conversation.item.input_audio_transcription.completed', transcript: `${Buffer.from(event.audio, 'base64').length} bytes` }));
            }
          },
        },
      });
      const heard = Promise.withResolvers<string>();
      const at: ServerAt = {
        who: 'Study', url: new URL(server.url), isExact: false, signal: new AbortController().signal,
        ask: () => Promise.reject(new Error('Nothing is asked for')),
        openSocket: (path) => new WebSocket(new URL(path, `ws://127.0.0.1:${server.port}`)),
      };
      const ear = hearLive(at, { silenceMs: 200, onReady: () => {}, onSpeech: () => {}, onText: heard.resolve, onUnwritten: heard.reject, onLost: heard.reject });
      ear.push(Buffer.alloc(640));
      expect(await heard.promise).toBe('960 bytes');
      ear.close();
    }
    const turns = { type: 'server_vad', silence_duration_ms: 200 };
    expect(wanted).toMatchObject({
      flat: { input_audio_format: 'pcm16', turn_detection: { ...turns, create_response: false } },
      transcription: { type: 'transcription', audio: { input: { format: { rate: 24_000 }, turn_detection: turns } } },
      realtime: { type: 'realtime', audio: { input: { turn_detection: { ...turns, create_response: false, interrupt_response: false } } } },
    });
  });

  test('a server is asked what it has, and reads aloud with the model, voice and language it knows', async () => {
    const asked: string[] = [];
    using server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      async fetch(req) {
        const { pathname } = new URL(req.url);
        if (req.headers.get('authorization') !== 'Bearer made-up') return new Response('no', { status: 401 });
        if (pathname === '/v1/models') return Response.json({ data: [{ id: 'reader', owned_by: 'vllm' }] });
        if (pathname === '/v1/audio/voices') return Response.json({ voices: [{ id: 'emma', name: 'Emma', language: 'en' }] });
        if (pathname !== '/v1/audio/speech') return Response.json({ detail: 'Not Found' }, { status: 404 });
        const body = await req.json() as { readonly input?: string };
        if (!body.input) return Response.json({ detail: 'input is missing' }, { status: 422 });
        asked.push(JSON.stringify(body));
        return new Response(new Uint8Array(4_800), { headers: { 'content-type': 'audio/pcm' } });
      },
    });
    const voice = new VoiceService(
      fetch, {}, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, kept(),
    );
    const id = 'server-0123456789';
    await voice.servers.save({ id, address: `127.0.0.1:${server.port}`, name: 'Study', key: 'made-up' });
    expect((await voice.servers.known(true))[0]).toMatchObject({ can: { readsAloud: true, writesDown: false, hearsLive: false, takesLanguage: true, speakingModels: ['reader'] } });
    const { mimeType } = await voice.synthesize({ text: 'Good morning.', provider: id, language: 'en-US' });
    expect(mimeType).toStartWith('audio/');
    expect(JSON.parse(asked[0]!)).toMatchObject({ model: 'reader', input: 'Good morning.', voice: 'emma', language: 'English' });
    await voice.dispose();
  });
});
