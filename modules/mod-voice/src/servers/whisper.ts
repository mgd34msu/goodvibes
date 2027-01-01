/**
 * The way GoodVibes asks the server behind `GOODVIBES_WHISPER_URL`: a `POST` to its address with
 * `{ "audioBase64", "mimeType", "language" }`, answered with `{ "text": … }`.
 */
import { readTranscript } from '../providers/speech-response.ts';
import { listIn } from '../providers/voice-lists.ts';
import { askShort, silentWav } from './server-probe.ts';
import type { ServerKind, ServerRequest, SoundToWrite } from './server-kinds.ts';

const requestFor = ({ sound, mimeType, language }: SoundToWrite): ServerRequest => ({
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ audioBase64: sound.toString('base64'), mimeType, ...(language ? { language } : {}) }),
});

export const WHISPER_SERVER: ServerKind = {
  async look(at) {
    const { isOk, said } = await askShort(at, 'POST', '', requestFor({ sound: silentWav(), mimeType: 'audio/wav' }));
    if (!isOk || typeof listIn(said, 'text') !== 'string') return undefined;
    return { kind: 'whisper', writesDown: true, hearsLive: false, readsAloud: false, writingModels: [], speakingModels: [] };
  },

  async writeDown(at, sound) {
    return readTranscript(at.who, await at.ask('POST', '', requestFor(sound)), (answer) => listIn(answer, 'text'));
  },
};
