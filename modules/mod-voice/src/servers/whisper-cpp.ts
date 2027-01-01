/**
 * The server of whisper.cpp (github.com/ggml-org/whisper.cpp/tree/master/examples/server, looked up on 2026-12-29):
 * `POST /inference`, a form with the field `file`, answers `{ "text": … }`. It has the one model it was started with, and
 * reads WAV, unless it was started with `--convert`.
 */
import { readTranscript } from '../providers/speech-response.ts';
import { audioFilenameForMimeType } from '../providers/cloud-providers.ts';
import { listIn } from '../providers/voice-lists.ts';
import { asWav, isWav, UnreadSoundError } from './as-wav.ts';
import { askNowhere, askShort, isThere, silentWav } from './server-probe.ts';
import type { ServerKind } from './server-kinds.ts';

const PATH = '/inference';
/** A request it can't do anything with. Its versions up to now say so with a success. */
const REFUSES_SOUND: ReadonlySet<number> = new Set([400, 415, 422]);

function formOf(sound: Buffer<ArrayBuffer>, mimeType: string, language?: string): FormData {
  const form = new FormData();
  form.append('file', new Blob([sound], { type: mimeType }), audioFilenameForMimeType(mimeType));
  form.append('response_format', 'json');
  // Without it the server takes everything for English
  form.append('language', language ?? 'auto');
  return form;
}

export const WHISPER_CPP: ServerKind = {
  async look(at) {
    const [nowhere, asked] = await Promise.all([askNowhere(at, ''), askShort(at, 'POST', PATH, { formData: formOf(silentWav(), 'audio/wav') })]);
    if (!isThere(asked, nowhere)) return undefined;
    return { kind: 'whisper-cpp', writesDown: true, hearsLive: false, readsAloud: false, writingModels: [], speakingModels: [] };
  },

  readsOnlyWav: true,

  async writeDown(at, { sound, mimeType, language }) {
    const wav = isWav(sound) ? sound : await asWav(sound, at.signal);
    // Without that it gets the recording as it is, for it may have been started with `--convert`
    const resp = await at.ask('POST', PATH, { formData: wav ? formOf(wav, 'audio/wav', language) : formOf(sound, mimeType, language) });
    try {
      return await readTranscript(at.who, resp, (answer) => listIn(answer, 'text'));
    } catch (err) {
      throw wav || at.signal.aborted || !(resp.ok || REFUSES_SOUND.has(resp.status)) ? err : new UnreadSoundError(at.who);
    }
  },
};
