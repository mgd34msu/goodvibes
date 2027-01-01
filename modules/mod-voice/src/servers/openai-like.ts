/**
 * Servers that take the interface of OpenAI for speech, or a part of it: `/audio/transcriptions`, `/audio/speech`,
 * `/realtime`, and the lists `/models` and `/audio/voices`. Looked up on 2026-12-29:
 *
 * Speaches (speaches.ai, src/speaches/routers): all of it. A model has a `task`. `voice` and `model` must be given.
 * vLLM (docs.vllm.ai/projects/vllm-omni/en/latest/serving/speech_api): writes down or reads aloud, by its one model. It
 *   streams plain numbers with `stream_format: "audio"`, older ones with `stream: true`, only at the speed 1, and takes the
 *   `language` by its English name. It finds the `task_type` out by itself.
 * Kokoro-FastAPI (github.com/remsky/Kokoro-FastAPI): reads aloud, with `stream: true`.
 * LocalAI (localai.io/docs/features): writes down and reads aloud, mostly as a whole file.
 *
 * What a server doesn't know it leaves aside, so all of them are asked in the same way.
 */
import type { SpeechVoices } from '@goodvibes/contracts';
import { languageName } from '@goodvibes/contracts/text-language';
import { readTranscript } from '../providers/speech-response.ts';
import { audioFilenameForMimeType } from '../providers/cloud-providers.ts';
import { readSoundInPieces, readWholeSound } from '../providers/audio-stream.ts';
import { listIn, voicesOfServer } from '../providers/voice-lists.ts';
import { askNowhere, askShort, isThere } from './server-probe.ts';
import type { ServerAt, ServerKind } from './server-kinds.ts';
import { hearLive, whetherHearsLive } from './realtime.ts';

/** What such servers send when they don't say how many numbers there are in a second. */
const USUAL_RATE = 24_000;

/** Only the address of the computer was typed when nothing stands behind it. */
export const belowVersion = ({ url, isExact }: ServerAt, path: string): string => (!isExact && /^\/*$/.test(url.pathname) ? `/v1${path}` : path);

const json = { 'content-type': 'application/json' };

interface ListedModel {
  readonly id: string;
  /** Speaches says what each is for. */
  readonly task: string | undefined;
  /** vLLM names itself here. */
  readonly from: string | undefined;
}

function listedModels(answer: unknown): ListedModel[] {
  const list = listIn(answer, 'data');
  if (!Array.isArray(list)) return [];
  const textIn = (one: unknown, name: string): string | undefined => {
    const text = listIn(one, name);
    return typeof text === 'string' && text ? text : undefined;
  };
  return list.flatMap((one: unknown) => {
    const id = textIn(one, 'id');
    return id === undefined ? [] : [{ id, task: textIn(one, 'task'), from: textIn(one, 'owned_by') }];
  });
}

/** The names of the languages the models of Qwen take. */
const QWEN_LANGUAGES = new Set(['Chinese', 'English', 'Japanese', 'Korean', 'German', 'French', 'Russian', 'Portuguese', 'Spanish', 'Italian']);

async function voicesAt(at: ServerAt): Promise<SpeechVoices> {
  const { isOk, said } = await askShort(at, 'GET', belowVersion(at, '/audio/voices'));
  return { voices: isOk ? voicesOfServer(said) : [], areAll: false };
}

export const OPENAI_LIKE: ServerKind = {
  async look(at) {
    const nowhere = await askNowhere(at, belowVersion(at, '/audio'));
    const [listed, writes, reads] = await Promise.all([
      askShort(at, 'GET', belowVersion(at, '/models')),
      askShort(at, 'POST', belowVersion(at, '/audio/transcriptions'), { formData: new FormData() }),
      askShort(at, 'POST', belowVersion(at, '/audio/speech'), { headers: json, body: '{}' }),
    ]);
    const models = listed.isOk ? listedModels(listed.said) : [];
    const forTask = (task: string): string[] => (models.some((model) => model.task) ? models.filter((model) => model.task === task) : models).map(({ id }) => id);
    const writingModels = forTask('automatic-speech-recognition');
    const speakingModels = forTask('text-to-speech');
    const writesDown = isThere(writes, nowhere);
    const readsAloud = isThere(reads, nowhere);
    const hearsLive = await whetherHearsLive(at, writingModels[0]);
    if (!writesDown && !readsAloud && !hearsLive) return undefined;
    return {
      kind: 'openai',
      writesDown,
      hearsLive,
      readsAloud,
      writingModels: writesDown || hearsLive ? writingModels : [],
      speakingModels: readsAloud ? speakingModels : [],
      ...(models.some(({ from }) => from === 'vllm') ? { takesLanguage: true } : {}),
    };
  },

  voices: voicesAt,

  async writeDown(at, { sound, mimeType, language, model }) {
    const form = new FormData();
    if (model) form.append('model', model);
    if (language) form.append('language', language);
    form.append('response_format', 'json');
    form.append('file', new Blob([sound], { type: mimeType }), audioFilenameForMimeType(mimeType));
    const resp = await at.ask('POST', belowVersion(at, '/audio/transcriptions'), { formData: form });
    return readTranscript(at.who, resp, (answer) => listIn(answer, 'text'));
  },

  async readAloud(at, { text, voice, model, language, takesLanguage, onPiece }) {
    const named = language && takesLanguage ? languageName(language) : undefined;
    const resp = await at.ask('POST', belowVersion(at, '/audio/speech'), {
      headers: json,
      body: JSON.stringify({
        ...(model ? { model } : {}),
        input: text,
        ...(voice ? { voice } : {}),
        ...(named && QWEN_LANGUAGES.has(named) ? { language: named } : {}),
        ...(onPiece ? { response_format: 'pcm', stream: true, stream_format: 'audio' } : {}),
      }),
    });
    return onPiece ? readSoundInPieces(at.who, resp, { text, rate: USUAL_RATE, onPiece }) : readWholeSound(at.who, resp, { text, rate: USUAL_RATE });
  },

  hearLive,
};
