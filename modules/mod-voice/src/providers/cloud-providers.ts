import { redactLocalText } from '@goodvibes/redaction';
import {
  pinnedHttpRequestAnyAddress,
  requestUntilSilent,
  resolveSafePublicDestination,
  type DnsLookupFn,
} from '@goodvibes/sandbox';
import { wavHeader } from '../capture/noise-suppression.ts';
import { readSound, readSoundInJson, readTranscript, refusal, type SpokenSound } from './answers.ts';

export type CloudVoiceFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const GEMINI_SAMPLE_RATE = 24_000;
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const UNRESOLVED_CLOUD_SECRET_REF_RE = /(?:^|[\s=,;:'"])(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;
const ELEVENLABS_VOICE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
export const SAFE_VOICE_AUDIO_MIME_RE = /^(?:audio|video)\/[a-z0-9][a-z0-9.+-]{0,63}(?:\s*;\s*(?:codecs?|rate|channels)=[A-Za-z0-9._-]+)*$/i;

function validateStrictBase64Audio(raw: string, label: string): string {
  const clean = raw.replace(/\s+/g, '');
  if (!clean || clean.length % 4 !== 0 || !STRICT_BASE64_RE.test(clean)) {
    throw new Error(`${label} received malformed base64 audio`);
  }
  return clean;
}

function sanitizeVoiceAudioMimeType(raw?: string): string {
  const candidate = raw?.trim();
  if (!candidate) return 'audio/wav';
  if (candidate.length > 128 || /[\r\n\0]/.test(candidate) || !SAFE_VOICE_AUDIO_MIME_RE.test(candidate)) {
    throw new Error('Invalid audio mimeType parameter');
  }
  return candidate;
}

export function audioFilenameForMimeType(rawMime?: string): string {
  const base = rawMime?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  switch (base) {
    case 'audio/webm':
    case 'video/webm':
      return 'audio.webm';
    case 'audio/ogg':
    case 'audio/opus':
      return 'audio.ogg';
    case 'audio/mp4':
    case 'video/mp4':
    case 'audio/m4a':
    case 'audio/x-m4a':
      return 'audio.m4a';
    case 'audio/mpeg':
    case 'audio/mp3':
      return 'audio.mp3';
    case 'audio/flac':
    case 'audio/x-flac':
      return 'audio.flac';
    case 'audio/wav':
    case 'audio/wave':
    case 'audio/x-wav':
    default:
      return 'audio.wav';
  }
}

export function googleSttEncodingForMimeType(rawMime?: string): string | undefined {
  const base = rawMime?.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  switch (base) {
    case 'audio/webm':
    case 'video/webm':
      return 'WEBM_OPUS';
    case 'audio/ogg':
    case 'audio/opus':
      return 'OGG_OPUS';
    case 'audio/flac':
    case 'audio/x-flac':
      return 'FLAC';
    case 'audio/mpeg':
    case 'audio/mp3':
      return 'MP3';
    case 'audio/amr':
      return 'AMR';
    case 'audio/amr-wb':
      return 'AMR_WB';
    default:
      return undefined;
  }
}

/** Google's own names for some of the languages. */
const GOOGLE_LANGUAGES: Readonly<Record<string, string>> = {
  'zh-CN': 'cmn-Hans-CN', 'zh-TW': 'cmn-Hant-TW', 'zh-HK': 'yue-Hant-HK', 'he-IL': 'iw-IL', 'nb-NO': 'no-NO', 'pa-IN': 'pa-Guru-IN',
};
/** What the model of Deepgram used here understands. It finds out any other language by itself. */
const DEEPGRAM_LANGUAGES = new Set('bg ca zh cs da nl en et fi fr de el hi hu id it ja ko lv lt ms no pl pt ro ru sk es sv th tr uk vi'.split(' '));

/** What OpenAI and Whisper can be told. They find out any other language by themselves. */
const WHISPER_LANGUAGES = new Set(
  ('af ar hy az be bs bg ca zh hr cs da nl en et fi fr gl de el he hi hu is id it ja kn kk ko lv lt mk ms mr mi ne no fa pl pt ro ru sr sk sl '
    + 'es sw sv tl ta th tr uk ur vi cy').split(' '),
);

/** The language without its country, in two letters: "de-DE" is "de". */
function twoLetterLanguage(tag: string): string {
  const language = tag.split('-', 1)[0]!;
  if (language === 'nb') return 'no';
  return language === 'fil' ? 'tl' : language;
}

export function whisperLanguage(tag: string | undefined): string | undefined {
  const language = tag ? twoLetterLanguage(tag) : '';
  return WHISPER_LANGUAGES.has(language) ? language : undefined;
}

function assertResolvedCloudApiKey(apiKey: string, label: string): string {
  const trimmed = apiKey.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed) || UNRESOLVED_CLOUD_SECRET_REF_RE.test(trimmed)) {
    throw new Error(`${label} is missing, malformed, or contains an unresolved secret reference`);
  }
  return trimmed;
}

/** How the services are named in what the person reads. */
const GOOGLE = 'Google Cloud';
const GEMINI = 'Google Gemini';
const AZURE = 'Azure Speech';
const ELEVENLABS = 'ElevenLabs';
const DEEPGRAM = 'Deepgram';

interface DeepgramAnswer {
  readonly results?: { readonly channels?: ReadonlyArray<{ readonly alternatives?: ReadonlyArray<{ readonly transcript?: unknown }> }> };
}

interface GoogleAnswer {
  readonly results?: ReadonlyArray<{ readonly alternatives?: ReadonlyArray<{ readonly transcript?: unknown }> } | null>;
}

interface AzureAnswer {
  readonly RecognitionStatus?: unknown;
  readonly DisplayText?: unknown;
}

interface ServiceAccess {
  readonly fetchImpl?: CloudVoiceFetch | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** Asks a service and reads its answer. What goes wrong comes as a sentence, without the key. */
async function askService<T>(
  who: string,
  apiKey: string,
  { fetchImpl = fetch, dnsLookupFn, signal }: ServiceAccess,
  request: {
    readonly url: string;
    readonly headers: Record<string, string>;
    readonly body: string | Uint8Array<ArrayBuffer>;
    /** Sound is written down, which the service answers nothing to before it is done: that lasts longer the more there is. */
    readonly isListening?: boolean | undefined;
  },
  read: (resp: Response) => Promise<T>,
): Promise<T> {
  const { url, headers, body, isListening } = request;
  const post = (within?: AbortSignal): Promise<Response> => cloudVoicePost(url, fetchImpl, dnsLookupFn, {
    headers, body, signal: within, isOpenEnded: isListening,
  });
  try {
    return await read(isListening ? await post(signal) : await requestUntilSilent(who, post, signal));
  } catch (err) {
    throw new Error(redactLocalText(err instanceof Error ? err.message : String(err), [apiKey]));
  }
}

async function cloudVoicePost(
  url: string,
  fetchImpl: CloudVoiceFetch,
  dnsLookupFn: DnsLookupFn | undefined,
  init: {
    readonly headers: Record<string, string>;
    readonly body: string | Uint8Array<ArrayBuffer>;
    readonly signal?: AbortSignal | undefined;
    /** It waits for as long as the service is there. */
    readonly isOpenEnded?: boolean | undefined;
  },
): Promise<Response> {
  if (fetchImpl === fetch) {
    const dest = await resolveSafePublicDestination(url, dnsLookupFn, { requireHttps: true });
    const resp = await pinnedHttpRequestAnyAddress(dest.url, dest.addresses, {
      method: 'POST',
      headers: init.headers,
      body: init.body,
      signal: init.signal,
      isOpenEnded: init.isOpenEnded,
    });
    if (resp.status >= 300 && resp.status < 400) {
      await resp.body?.cancel().catch(() => {});
      throw new Error(`${dest.url.origin} sends on to another address, which GoodVibes does not follow with a key.`);
    }
    return resp;
  }
  if (dnsLookupFn) {
    await resolveSafePublicDestination(url, dnsLookupFn, { requireHttps: true });
  }
  return fetchImpl(url, {
    method: 'POST',
    redirect: 'error',
    headers: init.headers,
    body: init.body,
    ...(init.signal ? { signal: init.signal } : {}),
  });
}

/**
 * ElevenLabs TTS synthesis provider lifted from v3 `platform/voice/providers/elevenlabs.ts`.
 */
export async function synthesizeElevenLabs(params: {
  readonly apiKey: string;
  readonly text: string;
  readonly voiceId?: string | undefined;
  readonly modelId?: string | undefined;
  readonly fetchImpl?: CloudVoiceFetch | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<SpokenSound> {
  const apiKey = assertResolvedCloudApiKey(params.apiKey, 'ElevenLabs API key');
  const rawVoiceId = params.voiceId?.trim() || '21m00Tcm4TlvDq8ikWAM';
  if (!ELEVENLABS_VOICE_ID_RE.test(rawVoiceId)) {
    throw new Error('Invalid ElevenLabs voiceId: must contain only alphanumeric characters, underscores, or hyphens');
  }
  return askService(ELEVENLABS, apiKey, params, {
    url: `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(rawVoiceId)}`,
    headers: {
      'xi-api-key': apiKey,
      'content-type': 'application/json',
      accept: 'audio/mpeg',
    },
    body: JSON.stringify({
      text: params.text,
      model_id: params.modelId ?? 'eleven_flash_v2_5',
    }),
  }, (resp) => readSound(ELEVENLABS, resp, 'audio/mpeg', params.text));
}

/**
 * Deepgram Nova-2/3 STT transcription provider lifted from v3 `platform/voice/providers/deepgram.ts`.
 */
export async function transcribeDeepgram(params: {
  readonly apiKey: string;
  readonly audioBase64: string;
  readonly mimeType?: string | undefined;
  readonly model?: string | undefined;
  readonly language?: string | undefined;
  readonly fetchImpl?: CloudVoiceFetch | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<{ readonly text: string }> {
  const apiKey = assertResolvedCloudApiKey(params.apiKey, 'Deepgram API key');
  const model = encodeURIComponent(params.model ?? 'nova-2');
  const tag = params.language ?? 'en-US';
  const language = twoLetterLanguage(tag);
  // Only for Chinese is it another one from country to country
  const spoken = DEEPGRAM_LANGUAGES.has(language)
    ? `language=${encodeURIComponent(language === 'zh' ? tag : language)}`
    : 'detect_language=true';
  const safeMimeType = sanitizeVoiceAudioMimeType(params.mimeType);
  const cleanB64 = validateStrictBase64Audio(params.audioBase64, 'Deepgram STT');
  const audioBytes = Buffer.from(cleanB64, 'base64');
  const text = await askService(DEEPGRAM, apiKey, params, {
    url: `https://api.deepgram.com/v1/listen?model=${model}&smart_format=true&${spoken}`,
    headers: {
      authorization: `Token ${apiKey}`,
      'content-type': safeMimeType,
    },
    body: audioBytes,
    isListening: true,
  }, (resp) => readTranscript(DEEPGRAM, resp, (answer: DeepgramAnswer) => (
    answer.results?.channels?.[0]?.alternatives?.[0]?.transcript ?? null
  )));
  return { text };
}

/**
 * Google Cloud Text-to-Speech (`v1/text:synthesize`) provider.
 */
export async function synthesizeGoogleCloud(params: {
  readonly apiKey: string;
  readonly text: string;
  readonly voiceName?: string | undefined;
  readonly languageCode?: string | undefined;
  readonly fetchImpl?: CloudVoiceFetch | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<SpokenSound> {
  const apiKey = assertResolvedCloudApiKey(params.apiKey, 'Google Cloud TTS API key');
  const trimmedVoiceName = params.voiceName?.trim();
  const explicitLanguageCode = params.languageCode?.trim();
  const derivedLanguageCode = trimmedVoiceName
    ? /^([a-z]{2,3}(?:-[A-Za-z]{4})?-(?:[A-Za-z]{2}|\d{3}))(?=-|$)/i.exec(trimmedVoiceName)?.[1]
    : undefined;
  const languageCode = explicitLanguageCode || derivedLanguageCode || 'en-US';
  const sound = await askService(GOOGLE, apiKey, params, {
    url: 'https://texttospeech.googleapis.com/v1/text:synthesize',
    headers: {
      'x-goog-api-key': apiKey,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      input: { text: params.text },
      voice: {
        languageCode,
        ...(trimmedVoiceName ? { name: trimmedVoiceName } : {}),
      },
      audioConfig: { audioEncoding: 'MP3' },
    }),
  }, (resp) => readSoundInJson(GOOGLE, resp, params.text, (answer: { readonly audioContent?: unknown }) => answer.audioContent));
  return { mimeType: 'audio/mpeg', audioBase64: sound.toString('base64') };
}

/** The pieces of sound in an answer of the Gemini API: `{ steps: [{ type: 'model_output', content: [{ type: 'audio', data }] }] }`. */
function geminiSound(answer: unknown): string[] {
  const listAt = (raw: unknown, name: string): readonly unknown[] => {
    const value = raw && typeof raw === 'object' ? Object.entries(raw).find(([key]) => key === name)?.[1] : undefined;
    return Array.isArray(value) ? value : [];
  };
  return listAt(answer, 'steps').flatMap((step) => listAt(step, 'content')).flatMap((item) =>
    item && typeof item === 'object' && 'type' in item && item.type === 'audio' && 'data' in item && typeof item.data === 'string' ? [item.data] : []);
}

/**
 * Reads aloud with a voice of Gemini, for the languages Google Cloud has no voice for. It takes the language from the text.
 * Inside Google Cloud the same voices don't go with a plain API key.
 */
export async function synthesizeGemini(params: {
  readonly apiKey: string;
  readonly model: string;
  readonly text: string;
  readonly fetchImpl?: CloudVoiceFetch | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<SpokenSound> {
  const apiKey = assertResolvedCloudApiKey(params.apiKey, 'Google API key');
  const sound = await askService(GEMINI, apiKey, params, {
    url: 'https://generativelanguage.googleapis.com/v1beta/interactions',
    headers: { 'x-goog-api-key': apiKey, 'content-type': 'application/json' },
    body: JSON.stringify({
      model: params.model,
      input: [{ type: 'user_input', content: [{ type: 'text', text: params.text }] }],
      response_format: { type: 'audio' },
      generation_config: { speech_config: [{ voice: 'Kore' }] },
      store: false,
    }),
  }, (resp) => readSoundInJson(GEMINI, resp, params.text, (answer) => geminiSound(answer).at(-1)));
  const isWav = sound.toString('latin1', 0, 4) === 'RIFF';
  return {
    mimeType: 'audio/wav',
    audioBase64: (isWav ? sound : Buffer.concat([wavHeader(sound.length, GEMINI_SAMPLE_RATE), sound])).toString('base64'),
  };
}

/**
 * Google Cloud Speech-to-Text (`v1/speech:recognize`) provider.
 */
export async function transcribeGoogleCloud(params: {
  readonly apiKey: string;
  readonly audioBase64: string;
  readonly mimeType?: string | undefined;
  readonly languageCode?: string | undefined;
  readonly fetchImpl?: CloudVoiceFetch | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<{ readonly text: string }> {
  const apiKey = assertResolvedCloudApiKey(params.apiKey, 'Google Cloud STT API key');
  const cleanB64 = validateStrictBase64Audio(params.audioBase64, 'Google Cloud STT');
  const safeMimeType = params.mimeType !== undefined ? sanitizeVoiceAudioMimeType(params.mimeType) : undefined;
  const encoding = googleSttEncodingForMimeType(safeMimeType);
  const text = await askService(GOOGLE, apiKey, params, {
    url: 'https://speech.googleapis.com/v1/speech:recognize',
    headers: {
      'x-goog-api-key': apiKey,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      config: {
        languageCode: GOOGLE_LANGUAGES[params.languageCode ?? ''] ?? params.languageCode ?? 'en-US',
        ...(encoding ? { encoding } : {}),
      },
      audio: { content: cleanB64 },
    }),
    isListening: true,
  }, (resp) => readTranscript(GOOGLE, resp, ({ results }: GoogleAnswer) => (Array.isArray(results)
    ? results.map((r) => r?.alternatives?.[0]?.transcript).filter((t) => typeof t === 'string' && t).join(' ').trim()
    : null)));
  return { text };
}

function escapeXmlForSsml(raw: string): string {
  return raw.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

/**
 * Microsoft Azure Cognitive Services Speech TTS provider.
 */
export async function synthesizeAzureSpeech(params: {
  readonly apiKey: string;
  readonly region: string;
  readonly text: string;
  readonly voiceName?: string | undefined;
  readonly fetchImpl?: CloudVoiceFetch | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<SpokenSound> {
  const apiKey = assertResolvedCloudApiKey(params.apiKey, 'Azure Speech API key');
  const region = params.region.trim().toLowerCase();
  if (!/^[a-z0-9-]{2,32}$/.test(region)) throw new Error('Invalid Azure Speech region');
  const voice = params.voiceName?.trim() || 'en-US-JennyNeural';
  const langMatch = /^([a-z]{2,3}-[A-Za-z]{2,4})(?=-)/.exec(voice);
  const xmlLang = langMatch?.[1] ?? 'en-US';
  const ssml = `<speak version='1.0' xml:lang='${escapeXmlForSsml(xmlLang)}'><voice name='${escapeXmlForSsml(voice)}'>${escapeXmlForSsml(params.text)}</voice></speak>`;
  return askService(AZURE, apiKey, params, {
    url: `https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`,
    headers: {
      'ocp-apim-subscription-key': apiKey,
      'content-type': 'application/ssml+xml',
      'x-microsoft-outputformat': 'audio-16khz-128kbitrate-mono-mp3',
    },
    body: ssml,
  }, (resp) => readSound(AZURE, resp, 'audio/mpeg', params.text));
}

/**
 * Microsoft Azure Cognitive Services Speech STT provider.
 */
export async function transcribeAzureSpeech(params: {
  readonly apiKey: string;
  readonly region: string;
  readonly audioBase64: string;
  readonly language?: string | undefined;
  readonly mimeType?: string | undefined;
  readonly fetchImpl?: CloudVoiceFetch | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<{ readonly text: string }> {
  const apiKey = assertResolvedCloudApiKey(params.apiKey, 'Azure Speech API key');
  const region = params.region.trim().toLowerCase();
  if (!/^[a-z0-9-]{2,32}$/.test(region)) throw new Error('Invalid Azure Speech region');
  const lang = encodeURIComponent(params.language ?? 'en-US');
  const safeMimeType = sanitizeVoiceAudioMimeType(params.mimeType);
  const cleanB64 = validateStrictBase64Audio(params.audioBase64, 'Azure Speech STT');
  const audioBytes = Buffer.from(cleanB64, 'base64');
  const text = await askService(AZURE, apiKey, params, {
    url: `https://${region}.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1?language=${lang}`,
    headers: {
      'ocp-apim-subscription-key': apiKey,
      'content-type': safeMimeType,
    },
    body: audioBytes,
    isListening: true,
  }, (resp) => readTranscript(AZURE, resp, ({ RecognitionStatus, DisplayText }: AzureAnswer) => {
    // It says so in an answer that counts as a success
    if (RecognitionStatus === 'Error') throw refusal(AZURE, 500, 'it could not go on with the recording');
    return DisplayText ?? null;
  }));
  return { text };
}
