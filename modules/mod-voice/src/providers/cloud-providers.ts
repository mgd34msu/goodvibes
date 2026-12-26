import { redactLocalText } from '@goodvibes/redaction';
import {
  pinnedHttpRequestAnyAddress,
  readBoundedBytesStrict,
  resolveSafePublicDestination,
  type DnsLookupFn,
} from '@goodvibes/sandbox';
import { wavHeader } from '../capture/noise-suppression.ts';

export type CloudVoiceFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const MAX_AUDIO_BYTES = 4 * 1024 * 1024;
/** Sound that is not compressed takes about ten times the room. */
export const MAX_WAV_BYTES = 16 * 1024 * 1024;
const GEMINI_SAMPLE_RATE = 24_000;
const MAX_JSON_BYTES = 256 * 1024;
/** What was understood is never as long, with all that is told about each word. It keeps an answer without an end out of the memory. */
export const MAX_STT_ANSWER_BYTES = 64 * 1024 * 1024;
const MAX_GOOGLE_TTS_JSON_BYTES = Math.ceil((MAX_AUDIO_BYTES * 4) / 3) + MAX_JSON_BYTES;
const MAX_CLOUD_AUDIO_B64_CHARS = 5_500_000;
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const UNRESOLVED_CLOUD_SECRET_REF_RE = /(?:^|[\s=,;:'"])(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;
const ELEVENLABS_VOICE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
export const SAFE_VOICE_AUDIO_MIME_RE = /^(?:audio|video)\/[a-z0-9][a-z0-9.+-]{0,63}(?:\s*;\s*(?:codecs?|rate|channels)=[A-Za-z0-9._-]+)*$/i;
const ALLOWED_TTS_AUDIO_MIMES = new Set([
  'audio/mpeg',
  'audio/mp3',
  'audio/wav',
  'audio/wave',
  'audio/x-wav',
  'audio/ogg',
  'audio/opus',
  'audio/webm',
  'audio/flac',
  'audio/aac',
  'audio/mp4',
  'audio/x-m4a',
]);

export function sanitizeTtsResponseMimeType(raw: string | null | undefined, fallback: 'audio/mpeg' | 'audio/wav'): string {
  const trimmed = raw?.trim();
  if (!trimmed) return fallback;
  if (trimmed.length > 128 || /[\r\n\0]/.test(trimmed)) {
    throw new Error('TTS provider returned an invalid Content-Type header');
  }
  const base = trimmed.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  if (ALLOWED_TTS_AUDIO_MIMES.has(base)) {
    return base;
  }
  if (base === 'application/octet-stream') {
    return fallback;
  }
  throw new Error(`TTS provider returned disallowed Content-Type "${base || 'empty'}"`);
}

function validateStrictBase64Audio(raw: string, label: string, maxDecodedBytes = MAX_AUDIO_BYTES): string {
  const clean = raw.replace(/\s+/g, '');
  const maxChars = Math.max(MAX_CLOUD_AUDIO_B64_CHARS, Math.ceil((maxDecodedBytes * 4) / 3) + 4);
  if (!clean || clean.length > maxChars || clean.length % 4 !== 0 || !STRICT_BASE64_RE.test(clean)) {
    throw new Error(`${label} returned or received malformed base64 audio`);
  }
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  const decodedBytes = (clean.length * 3) / 4 - padding;
  if (decodedBytes <= 0 || decodedBytes > maxDecodedBytes) {
    throw new Error(`${label} audio exceeds maximum allowed size (${maxDecodedBytes} bytes)`);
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

function buildVoiceSignal(signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(30_000);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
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
      throw new Error(`Cloud voice provider redirect rejected (HTTP ${resp.status})`);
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
}): Promise<{ readonly mimeType: string; readonly audioBase64: string }> {
  const apiKey = assertResolvedCloudApiKey(params.apiKey, 'ElevenLabs API key');
  const fetchImpl = params.fetchImpl ?? fetch;
  const rawVoiceId = params.voiceId?.trim() || '21m00Tcm4TlvDq8ikWAM';
  if (!ELEVENLABS_VOICE_ID_RE.test(rawVoiceId)) {
    throw new Error('Invalid ElevenLabs voiceId: must contain only alphanumeric characters, underscores, or hyphens');
  }
  const voiceId = encodeURIComponent(rawVoiceId);
  try {
    const resp = await cloudVoicePost(
      `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}`,
      fetchImpl,
      params.dnsLookupFn,
      {
        headers: {
          'xi-api-key': apiKey,
          'content-type': 'application/json',
          accept: 'audio/mpeg',
        },
        body: JSON.stringify({
          text: params.text,
          model_id: params.modelId ?? 'eleven_flash_v2_5',
        }),
        signal: buildVoiceSignal(params.signal),
      },
    );
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      throw new Error(`ElevenLabs TTS failed: HTTP ${resp.status}`);
    }
    const bytes = await readBoundedBytesStrict(resp, MAX_AUDIO_BYTES, 'ElevenLabs audio');
    return {
      mimeType: sanitizeTtsResponseMimeType(resp.headers.get('content-type'), 'audio/mpeg'),
      audioBase64: Buffer.from(bytes).toString('base64'),
    };
  } catch (err) {
    throw new Error(redactLocalText(err instanceof Error ? err.message : String(err), [apiKey]));
  }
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
}): Promise<{ readonly text: string; readonly confidence?: number | undefined }> {
  const apiKey = assertResolvedCloudApiKey(params.apiKey, 'Deepgram API key');
  const fetchImpl = params.fetchImpl ?? fetch;
  const model = encodeURIComponent(params.model ?? 'nova-2');
  const tag = params.language ?? 'en-US';
  const language = twoLetterLanguage(tag);
  // Only for Chinese is it another one from country to country
  const spoken = DEEPGRAM_LANGUAGES.has(language)
    ? `language=${encodeURIComponent(language === 'zh' ? tag : language)}`
    : 'detect_language=true';
  const safeMimeType = sanitizeVoiceAudioMimeType(params.mimeType);
  const cleanB64 = validateStrictBase64Audio(params.audioBase64, 'Deepgram STT', Infinity);
  const audioBytes = Buffer.from(cleanB64, 'base64');
  try {
    const resp = await cloudVoicePost(
      `https://api.deepgram.com/v1/listen?model=${model}&smart_format=true&${spoken}`,
      fetchImpl,
      params.dnsLookupFn,
      {
        headers: {
          authorization: `Token ${apiKey}`,
          'content-type': safeMimeType,
        },
        body: audioBytes,
        signal: params.signal,
        isOpenEnded: true,
      },
    );
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      throw new Error(`Deepgram STT failed: HTTP ${resp.status}`);
    }
    const bytes = await readBoundedBytesStrict(resp, MAX_STT_ANSWER_BYTES, 'Deepgram response');
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    const json = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as { results?: { channels?: Array<{ alternatives?: Array<{ transcript?: unknown; confidence?: unknown }> }> } })
      : {};
    const alt = json.results?.channels?.[0]?.alternatives?.[0];
    const transcript = typeof alt?.transcript === 'string' ? alt.transcript : '';
    const confidence = typeof alt?.confidence === 'number' && Number.isFinite(alt.confidence) ? alt.confidence : undefined;
    return {
      text: transcript,
      ...(confidence !== undefined ? { confidence } : {}),
    };
  } catch (err) {
    throw new Error(redactLocalText(err instanceof Error ? err.message : String(err), [apiKey]));
  }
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
}): Promise<{ readonly mimeType: string; readonly audioBase64: string }> {
  const apiKey = assertResolvedCloudApiKey(params.apiKey, 'Google Cloud TTS API key');
  const fetchImpl = params.fetchImpl ?? fetch;
  const trimmedVoiceName = params.voiceName?.trim();
  const explicitLanguageCode = params.languageCode?.trim();
  const derivedLanguageCode = trimmedVoiceName
    ? /^([a-z]{2,3}(?:-[A-Za-z]{4})?-(?:[A-Za-z]{2}|\d{3}))(?=-|$)/i.exec(trimmedVoiceName)?.[1]
    : undefined;
  const languageCode = explicitLanguageCode || derivedLanguageCode || 'en-US';
  try {
    const resp = await cloudVoicePost(
      'https://texttospeech.googleapis.com/v1/text:synthesize',
      fetchImpl,
      params.dnsLookupFn,
      {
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
        signal: buildVoiceSignal(params.signal),
      },
    );
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      throw new Error(`Google Cloud TTS failed: HTTP ${resp.status}`);
    }
    const bytes = await readBoundedBytesStrict(resp, MAX_GOOGLE_TTS_JSON_BYTES, 'Google Cloud TTS response');
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    const audioContent = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as { audioContent?: unknown }).audioContent
      : undefined;
    if (typeof audioContent !== 'string' || !audioContent) {
      throw new Error('Google Cloud TTS returned empty or invalid audioContent');
    }
    const cleanB64 = validateStrictBase64Audio(audioContent, 'Google Cloud TTS', MAX_AUDIO_BYTES);
    return { mimeType: 'audio/mpeg', audioBase64: cleanB64 };
  } catch (err) {
    throw new Error(redactLocalText(err instanceof Error ? err.message : String(err), [apiKey]));
  }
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
}): Promise<{ readonly mimeType: string; readonly audioBase64: string }> {
  const apiKey = assertResolvedCloudApiKey(params.apiKey, 'Google API key');
  try {
    const resp = await cloudVoicePost(
      'https://generativelanguage.googleapis.com/v1beta/interactions',
      params.fetchImpl ?? fetch,
      params.dnsLookupFn,
      {
        headers: { 'x-goog-api-key': apiKey, 'content-type': 'application/json' },
        body: JSON.stringify({
          model: params.model,
          input: [{ type: 'user_input', content: [{ type: 'text', text: params.text }] }],
          response_format: { type: 'audio' },
          generation_config: { speech_config: [{ voice: 'Kore' }] },
          store: false,
        }),
        signal: buildVoiceSignal(params.signal),
      },
    );
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      throw new Error(`Google Gemini TTS failed: HTTP ${resp.status}`);
    }
    const bytes = await readBoundedBytesStrict(resp, Math.ceil((MAX_WAV_BYTES * 4) / 3) + MAX_JSON_BYTES, 'Google Gemini TTS response');
    const sound = geminiSound(JSON.parse(new TextDecoder().decode(bytes))).at(-1);
    if (!sound) throw new Error('Google Gemini TTS returned no sound');
    const audio = Buffer.from(validateStrictBase64Audio(sound, 'Google Gemini TTS', MAX_WAV_BYTES), 'base64');
    const isWav = audio.toString('latin1', 0, 4) === 'RIFF';
    return {
      mimeType: 'audio/wav',
      audioBase64: (isWav ? audio : Buffer.concat([wavHeader(audio.length, GEMINI_SAMPLE_RATE), audio])).toString('base64'),
    };
  } catch (err) {
    throw new Error(redactLocalText(err instanceof Error ? err.message : String(err), [apiKey]));
  }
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
  const cleanB64 = validateStrictBase64Audio(params.audioBase64, 'Google Cloud STT', Infinity);
  const safeMimeType = params.mimeType !== undefined ? sanitizeVoiceAudioMimeType(params.mimeType) : undefined;
  const encoding = googleSttEncodingForMimeType(safeMimeType);
  const fetchImpl = params.fetchImpl ?? fetch;
  try {
    const resp = await cloudVoicePost(
      'https://speech.googleapis.com/v1/speech:recognize',
      fetchImpl,
      params.dnsLookupFn,
      {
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
        signal: params.signal,
        isOpenEnded: true,
      },
    );
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      throw new Error(`Google Cloud STT failed: HTTP ${resp.status}`);
    }
    const bytes = await readBoundedBytesStrict(resp, MAX_STT_ANSWER_BYTES, 'Google Cloud STT response');
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    const results = parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Array.isArray((parsed as { results?: unknown }).results)
      ? ((parsed as { results: unknown[] }).results)
      : [];
    const transcript = results
      .map((r) => {
        if (!r || typeof r !== 'object' || Array.isArray(r)) return '';
        const alts = (r as { alternatives?: unknown }).alternatives;
        if (!Array.isArray(alts) || !alts[0] || typeof alts[0] !== 'object') return '';
        const t = (alts[0] as { transcript?: unknown }).transcript;
        return typeof t === 'string' ? t : '';
      })
      .filter(Boolean)
      .join(' ')
      .trim();
    return { text: transcript };
  } catch (err) {
    throw new Error(redactLocalText(err instanceof Error ? err.message : String(err), [apiKey]));
  }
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
}): Promise<{ readonly mimeType: string; readonly audioBase64: string }> {
  const apiKey = assertResolvedCloudApiKey(params.apiKey, 'Azure Speech API key');
  const fetchImpl = params.fetchImpl ?? fetch;
  const region = params.region.trim().toLowerCase();
  if (!/^[a-z0-9-]{2,32}$/.test(region)) throw new Error('Invalid Azure Speech region');
  const voice = params.voiceName?.trim() || 'en-US-JennyNeural';
  const langMatch = /^([a-z]{2,3}-[A-Za-z]{2,4})(?=-)/.exec(voice);
  const xmlLang = langMatch?.[1] ?? 'en-US';
  const ssml = `<speak version='1.0' xml:lang='${escapeXmlForSsml(xmlLang)}'><voice name='${escapeXmlForSsml(voice)}'>${escapeXmlForSsml(params.text)}</voice></speak>`;
  try {
    const resp = await cloudVoicePost(
      `https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`,
      fetchImpl,
      params.dnsLookupFn,
      {
        headers: {
          'ocp-apim-subscription-key': apiKey,
          'content-type': 'application/ssml+xml',
          'x-microsoft-outputformat': 'audio-16khz-128kbitrate-mono-mp3',
        },
        body: ssml,
        signal: buildVoiceSignal(params.signal),
      },
    );
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      throw new Error(`Azure Speech TTS failed: HTTP ${resp.status}`);
    }
    const bytes = await readBoundedBytesStrict(resp, MAX_AUDIO_BYTES, 'Azure Speech audio');
    return { mimeType: 'audio/mpeg', audioBase64: Buffer.from(bytes).toString('base64') };
  } catch (err) {
    throw new Error(redactLocalText(err instanceof Error ? err.message : String(err), [apiKey]));
  }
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
  const fetchImpl = params.fetchImpl ?? fetch;
  const region = params.region.trim().toLowerCase();
  if (!/^[a-z0-9-]{2,32}$/.test(region)) throw new Error('Invalid Azure Speech region');
  const lang = encodeURIComponent(params.language ?? 'en-US');
  const safeMimeType = sanitizeVoiceAudioMimeType(params.mimeType);
  const cleanB64 = validateStrictBase64Audio(params.audioBase64, 'Azure Speech STT', Infinity);
  const audioBytes = Buffer.from(cleanB64, 'base64');
  try {
    const resp = await cloudVoicePost(
      `https://${region}.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1?language=${lang}`,
      fetchImpl,
      params.dnsLookupFn,
      {
        headers: {
          'ocp-apim-subscription-key': apiKey,
          'content-type': safeMimeType,
        },
        body: audioBytes,
        signal: params.signal,
        isOpenEnded: true,
      },
    );
    if (!resp.ok) {
      await resp.body?.cancel().catch(() => {});
      throw new Error(`Azure Speech STT failed: HTTP ${resp.status}`);
    }
    const bytes = await readBoundedBytesStrict(resp, MAX_STT_ANSWER_BYTES, 'Azure Speech STT response');
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    const displayText = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      && typeof (parsed as { DisplayText?: unknown }).DisplayText === 'string'
      ? (parsed as { DisplayText: string }).DisplayText
      : '';
    return { text: displayText };
  } catch (err) {
    throw new Error(redactLocalText(err instanceof Error ? err.message : String(err), [apiKey]));
  }
}
