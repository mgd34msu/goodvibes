/**
 * The HTTP server of Piper (github.com/OHF-Voice/piper1-gpl/blob/main/docs/API_HTTP.md): a `POST` to its address with
 * `{ "text", "voice" }` is answered with a WAV file, and `GET /voices` and `GET /info` say which voices it has.
 */
import { readSound } from '../providers/speech-response.ts';
import { readPiperVoices, type PiperVoices } from '../providers/piper-voices.ts';
import { piperVoice } from '../providers/voice-lists.ts';
import { askShort } from './server-probe.ts';
import type { ServerAt, ServerKind } from './server-kinds.ts';

/** Nothing when the server doesn't know how to say which it has. */
export async function piperVoicesAt(at: ServerAt): Promise<PiperVoices | undefined> {
  const [ofVoices, ofInfo] = await Promise.all(['/voices', '/info'].map((path) => askShort(at, 'GET', path)));
  return readPiperVoices(ofVoices?.isOk ? ofVoices.said : undefined, ofInfo?.isOk ? ofInfo.said : undefined);
}

export const PIPER_SERVER: ServerKind = {
  async look(at) {
    if (!(await piperVoicesAt(at))) return undefined;
    return { kind: 'piper', writesDown: false, hearsLive: false, readsAloud: true, writingModels: [], speakingModels: [] };
  },

  async voices(at) {
    const found = await piperVoicesAt(at);
    return { voices: found?.voices.map(piperVoice) ?? [], areAll: found !== undefined };
  },

  async readAloud(at, { text, voice }) {
    const resp = await at.ask('POST', '', { headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text, voice: voice ?? 'default' }) });
    return readSound(at.who, resp, 'audio/wav', text);
  },
};
