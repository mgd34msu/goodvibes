import { cantBeRead, joinSpoken, refusal, type SpeechVoice } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';
import {
  pinnedHttpRequestAnyAddress,
  requestUntilSilent,
  resolveSafePublicDestination,
  type DnsLookupFn,
} from '@goodvibes/sandbox';
import { wavHeader } from '@goodvibes/contracts/wav';
import { readSound, readSoundInJson, readTranscript, readVoices, type SpokenSound } from './speech-response.ts';
import { readSoundInPieces, type TakesPiece } from './audio-stream.ts';
import { mayKeepConnection } from './connection-keepalive.ts';
import { oggOpus, readWebmOpus } from './opus.ts';
import { azureVoices, elevenLabsVoices, googleVoices, listIn } from './voice-lists.ts';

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

/*
 * What the services read, by their own documentation, against what GoodVibes records. Browsers make WebM with Opus.
 * The microphones of the service and of the desktop app give WAV with 16,000 Hz, and so does a browser that makes
 * neither WebM nor Ogg. Recordings in MP4 are from before GoodVibes 4.5.
 *
 * OpenAI:        WebM, Ogg, WAV, MP4 and others (developers.openai.com/api/docs/guides/speech-to-text)
 * Deepgram:      WebM, Ogg, WAV, MP4 and others (developers.deepgram.com/docs/supported-audio-formats)
 * Google Cloud:  WebM, Ogg, WAV, and no MP4 (docs.cloud.google.com/speech-to-text/docs/reference/rest/v1/RecognitionConfig)
 * Azure Speech:  Ogg and WAV only (learn.microsoft.com/azure/ai-services/speech-service/rest-speech-to-text-short)
 */

const FORMATS: Readonly<Record<string, string>> = { 'audio.webm': 'WebM', 'audio.ogg': 'Ogg', 'audio.m4a': 'MP4', 'audio.mp3': 'MP3', 'audio.flac': 'FLAC', 'audio.wav': 'WAV' };

const unreadable = (who: string, mimeType: string | undefined): Error =>
  new Error(`${who} can't read ${FORMATS[audioFilenameForMimeType(mimeType)]} recordings. OpenAI and Deepgram can: set one of them up, and this one can be written down.`);

/** Whether Google Cloud and Azure can't read it, and all the others can. */
export const isMp4 = (mimeType: string | undefined): boolean => audioFilenameForMimeType(mimeType) === 'audio.m4a';

/** Google has to be told the rate that stands in the file, unless it is WAV. */
const GOOGLE_RATES: readonly (number | undefined)[] = [8_000, 12_000, 16_000, 24_000, 48_000];

function opusRate(sound: Buffer, encoding: string | undefined): number | undefined {
  const rate = encoding === 'WEBM_OPUS' ? readWebmOpus(sound)?.sampleRate
    : encoding === 'OGG_OPUS' && sound.toString('latin1', 28, 36) === 'OpusHead' ? sound.readUInt32LE(40) : undefined;
  return GOOGLE_RATES.includes(rate) ? rate : undefined;
}

/** The sound as Azure reads it, under the only two names it knows. */
function forAzure(sound: Buffer<ArrayBuffer>, mimeType: string): { readonly body: Uint8Array<ArrayBuffer>; readonly contentType: string } {
  const format = audioFilenameForMimeType(mimeType);
  if (format === 'audio.wav') return { body: sound, contentType: 'audio/wav; codecs=audio/pcm; samplerate=16000' };
  const contentType = 'audio/ogg; codecs=opus';
  if (format === 'audio.ogg') return { body: sound, contentType };
  if (format !== 'audio.webm') throw unreadable(AZURE, mimeType);
  const opus = readWebmOpus(sound);
  if (!opus) throw new Error('No sound was found in the recording');
  return { body: oggOpus(opus), contentType };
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

/** `key` is the name the value is kept under. */
function assertResolvedCloudApiKey(apiKey: string, key: string): string {
  const trimmed = apiKey.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed) || UNRESOLVED_CLOUD_SECRET_REF_RE.test(trimmed)) throw new Error(cantBeRead(key));
  return trimmed;
}

function azureRegion(raw: string): string {
  const region = raw.trim().toLowerCase();
  if (!/^[a-z0-9-]{2,32}$/.test(region)) throw new Error('Invalid Azure Speech region');
  return region;
}

/** What comes in pieces comes as plain numbers, so many in a second. */
const PIECES_RATE = 24_000;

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
    /** Nothing, to read something. */
    readonly body?: string | Uint8Array<ArrayBuffer> | undefined;
    /** Sound is written down, which the service answers nothing to before it is done: that lasts longer the more there is. */
    readonly isListening?: boolean | undefined;
  },
  read: (resp: Response) => Promise<T>,
): Promise<T> {
  const { url, headers, body, isListening } = request;
  const send = (within?: AbortSignal): Promise<Response> => cloudVoiceRequest(url, fetchImpl, dnsLookupFn, {
    headers, body, signal: within, isOpenEnded: isListening,
  });
  try {
    return await read(isListening ? await send(signal) : await requestUntilSilent(who, send, signal));
  } catch (err) {
    throw new Error(redactLocalText(err instanceof Error ? err.message : String(err), [apiKey]));
  }
}

async function cloudVoiceRequest(
  url: string,
  fetchImpl: CloudVoiceFetch,
  dnsLookupFn: DnsLookupFn | undefined,
  init: {
    readonly headers: Record<string, string>;
    readonly body?: string | Uint8Array<ArrayBuffer> | undefined;
    readonly signal?: AbortSignal | undefined;
    /** It waits for as long as the service is there. */
    readonly isOpenEnded?: boolean | undefined;
  },
): Promise<Response> {
  const method = init.body === undefined ? 'GET' : 'POST';
  if (fetchImpl === fetch) {
    const dest = await resolveSafePublicDestination(url, dnsLookupFn, { requireHttps: true, signal: init.signal });
    const resp = await pinnedHttpRequestAnyAddress(dest.url, dest.addresses, {
      method,
      headers: init.headers,
      body: init.body,
      signal: init.signal,
      isOpenEnded: init.isOpenEnded,
      keepsConnection: mayKeepConnection(),
    });
    if (resp.status >= 300 && resp.status < 400) {
      await resp.body?.cancel().catch(() => {});
      throw new Error(`${dest.url.origin} sends on to another address, which GoodVibes does not follow with a key.`);
    }
    return resp;
  }
  if (dnsLookupFn) {
    await resolveSafePublicDestination(url, dnsLookupFn, { requireHttps: true, signal: init.signal });
  }
  return fetchImpl(url, {
    method,
    redirect: 'error',
    headers: init.headers,
    ...(init.body === undefined ? {} : { body: init.body }),
    ...(init.signal ? { signal: init.signal } : {}),
  });
}

/**
 * ElevenLabs TTS synthesis provider.
 */
export async function synthesizeElevenLabs(params: {
  readonly apiKey: string;
  readonly text: string;
  readonly voiceId?: string | undefined;
  readonly modelId?: string | undefined;
  readonly fetchImpl?: CloudVoiceFetch | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
  readonly signal?: AbortSignal | undefined;
  /** Takes the sound while it is still being spoken. Then there is no answer. */
  readonly onPiece?: TakesPiece | undefined;
}): Promise<SpokenSound | undefined> {
  const apiKey = assertResolvedCloudApiKey(params.apiKey, 'ELEVENLABS_API_KEY');
  const rawVoiceId = params.voiceId?.trim() || '21m00Tcm4TlvDq8ikWAM';
  if (!ELEVENLABS_VOICE_ID_RE.test(rawVoiceId)) {
    throw new Error('Invalid ElevenLabs voiceId: must contain only alphanumeric characters, underscores, or hyphens');
  }
  const { text, onPiece } = params;
  return askService(ELEVENLABS, apiKey, params, {
    url: `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(rawVoiceId)}${onPiece ? `/stream?output_format=pcm_${PIECES_RATE}` : ''}`,
    headers: {
      'xi-api-key': apiKey,
      'content-type': 'application/json',
      ...(onPiece ? {} : { accept: 'audio/mpeg' }),
    },
    body: JSON.stringify({
      text: params.text,
      model_id: params.modelId ?? 'eleven_flash_v2_5',
    }),
  }, (resp) => (onPiece ? readSoundInPieces(ELEVENLABS, resp, { text, rate: PIECES_RATE, onPiece }) : readSound(ELEVENLABS, resp, 'audio/mpeg', text)));
}

/** So many pages of a hundred voices are read at most, should a service never come to its last one. */
const MAX_VOICE_PAGES = 100;

export async function listElevenLabsVoices(given: string, access: ServiceAccess): Promise<SpeechVoice[]> {
  const apiKey = assertResolvedCloudApiKey(given, 'ELEVENLABS_API_KEY');
  const voices: SpeechVoice[] = [];
  let next: string | undefined;
  for (let page = 0; page < MAX_VOICE_PAGES; page += 1) {
    const answer = await askService(ELEVENLABS, apiKey, access, {
      url: `https://api.elevenlabs.io/v2/voices?page_size=100${next ? `&next_page_token=${encodeURIComponent(next)}` : ''}`,
      headers: { 'xi-api-key': apiKey, accept: 'application/json' },
    }, (resp) => readVoices(ELEVENLABS, resp));
    voices.push(...elevenLabsVoices(answer));
    const token = listIn(answer, 'has_more') === true ? listIn(answer, 'next_page_token') : undefined;
    if (typeof token !== 'string' || !token || token === next) break;
    next = token;
  }
  return voices;
}

export async function listGoogleCloudVoices(given: string, access: ServiceAccess): Promise<SpeechVoice[]> {
  const apiKey = assertResolvedCloudApiKey(given, 'GOOGLE_CLOUD_SPEECH_API_KEY');
  return googleVoices(await askService(GOOGLE, apiKey, access, {
    url: 'https://texttospeech.googleapis.com/v1/voices',
    headers: { 'x-goog-api-key': apiKey },
  }, (resp) => readVoices(GOOGLE, resp)));
}

export async function listAzureSpeechVoices(given: string, inRegion: string, access: ServiceAccess): Promise<SpeechVoice[]> {
  const apiKey = assertResolvedCloudApiKey(given, 'AZURE_SPEECH_KEY');
  return azureVoices(await askService(AZURE, apiKey, access, {
    url: `https://${azureRegion(inRegion)}.tts.speech.microsoft.com/cognitiveservices/voices/list`,
    headers: { 'ocp-apim-subscription-key': apiKey },
  }, (resp) => readVoices(AZURE, resp)));
}

/**
 * Deepgram Nova-2/3 STT transcription provider.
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
  const apiKey = assertResolvedCloudApiKey(params.apiKey, 'DEEPGRAM_API_KEY');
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
  const apiKey = assertResolvedCloudApiKey(params.apiKey, 'GOOGLE_CLOUD_SPEECH_API_KEY');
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
  const apiKey = assertResolvedCloudApiKey(params.apiKey, 'GOOGLE_API_KEY');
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
  const apiKey = assertResolvedCloudApiKey(params.apiKey, 'GOOGLE_CLOUD_SPEECH_API_KEY');
  const cleanB64 = validateStrictBase64Audio(params.audioBase64, 'Google Cloud STT');
  const safeMimeType = params.mimeType !== undefined ? sanitizeVoiceAudioMimeType(params.mimeType) : undefined;
  if (isMp4(safeMimeType)) throw unreadable(GOOGLE, safeMimeType);
  const encoding = googleSttEncodingForMimeType(safeMimeType);
  const sampleRateHertz = opusRate(Buffer.from(cleanB64, 'base64'), encoding);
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
        ...(sampleRateHertz !== undefined ? { sampleRateHertz } : {}),
      },
      audio: { content: cleanB64 },
    }),
    isListening: true,
  }, (resp) => readTranscript(GOOGLE, resp, ({ results }: GoogleAnswer) => (Array.isArray(results)
    ? joinSpoken(results.map((r) => r?.alternatives?.[0]?.transcript).filter((t) => typeof t === 'string'))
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
  /** Takes the sound while it is still being spoken. Then there is no answer. */
  readonly onPiece?: TakesPiece | undefined;
}): Promise<SpokenSound | undefined> {
  const { text, onPiece } = params;
  const apiKey = assertResolvedCloudApiKey(params.apiKey, 'AZURE_SPEECH_KEY');
  const region = azureRegion(params.region);
  const voice = params.voiceName?.trim() || 'en-US-JennyNeural';
  const langMatch = /^([a-z]{2,3}-[A-Za-z]{2,4})(?=-)/.exec(voice);
  const xmlLang = langMatch?.[1] ?? 'en-US';
  const ssml = `<speak version='1.0' xml:lang='${escapeXmlForSsml(xmlLang)}'><voice name='${escapeXmlForSsml(voice)}'>${escapeXmlForSsml(params.text)}</voice></speak>`;
  return askService(AZURE, apiKey, params, {
    url: `https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`,
    headers: {
      'ocp-apim-subscription-key': apiKey,
      'content-type': 'application/ssml+xml',
      'x-microsoft-outputformat': onPiece ? `raw-${PIECES_RATE / 1000}khz-16bit-mono-pcm` : 'audio-16khz-128kbitrate-mono-mp3',
    },
    body: ssml,
  }, (resp) => (onPiece ? readSoundInPieces(AZURE, resp, { text, rate: PIECES_RATE, onPiece }) : readSound(AZURE, resp, 'audio/mpeg', text)));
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
  const apiKey = assertResolvedCloudApiKey(params.apiKey, 'AZURE_SPEECH_KEY');
  const region = azureRegion(params.region);
  const lang = encodeURIComponent(params.language ?? 'en-US');
  const safeMimeType = sanitizeVoiceAudioMimeType(params.mimeType);
  const cleanB64 = validateStrictBase64Audio(params.audioBase64, 'Azure Speech STT');
  const { body, contentType } = forAzure(Buffer.from(cleanB64, 'base64'), safeMimeType);
  const text = await askService(AZURE, apiKey, params, {
    url: `https://${region}.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1?language=${lang}`,
    headers: {
      'ocp-apim-subscription-key': apiKey,
      'content-type': contentType,
      accept: 'application/json',
    },
    body,
    isListening: true,
  }, (resp) => readTranscript(AZURE, resp, ({ RecognitionStatus, DisplayText }: AzureAnswer) => {
    // It says so in an answer that counts as a success
    if (RecognitionStatus === 'Error') throw refusal(AZURE, 500, 'it could not go on with the recording');
    return DisplayText ?? null;
  }));
  return { text };
}
