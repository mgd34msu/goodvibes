/**
 * The server of whisper.cpp (github.com/ggml-org/whisper.cpp/tree/master/examples/server, looked up on 2026-12-29):
 * `POST /inference`, a form with the field `file`, answers `{ "text": … }`. It has the one model it was started with, and
 * reads WAV, unless it was started with `--convert`.
 */
import { readTranscript } from '../providers/speech-response.ts';
import { audioFilenameForMimeType } from '../providers/cloud-providers.ts';
import { listIn } from '../providers/voice-lists.ts';
import { askNowhere, askShort, isThere, silentWav } from './server-probe.ts';
import type { ServerKind } from './server-kinds.ts';

const PATH = '/inference';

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

  async writeDown(at, { sound, mimeType, language }) {
    return readTranscript(at.who, await at.ask('POST', PATH, { formData: formOf(sound, mimeType, language) }), (answer) => listIn(answer, 'text'));
  },
};
