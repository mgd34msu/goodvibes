import { redactLocalText } from '@goodvibes/redaction';
import {
  pinnedHttpRequestAnyAddress,
  readBoundedBytesStrict,
  resolveSafePublicDestination,
  type DnsLookupFn,
} from '@goodvibes/sandbox';

export type CloudVoiceFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const MAX_AUDIO_BYTES = 4 * 1024 * 1024;
const MAX_JSON_BYTES = 256 * 1024;

async function cloudVoicePost(
  url: string,
  fetchImpl: CloudVoiceFetch,
  dnsLookupFn: DnsLookupFn | undefined,
  init: {
    readonly headers: Record<string, string>;
    readonly body: string | Uint8Array<ArrayBuffer>;
    readonly signal: AbortSignal;
  },
): Promise<Response> {
  if (fetchImpl === fetch) {
    const dest = await resolveSafePublicDestination(url, dnsLookupFn, { requireHttps: true });
    const resp = await pinnedHttpRequestAnyAddress(dest.url, dest.addresses, {
      method: 'POST',
      headers: init.headers,
      body: init.body,
      signal: init.signal,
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
    signal: init.signal,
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
}): Promise<{ readonly mimeType: string; readonly audioBase64: string }> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const voiceId = encodeURIComponent(params.voiceId?.trim() || '21m00Tcm4TlvDq8ikWAM');
  try {
    const resp = await cloudVoicePost(
      `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}`,
      fetchImpl,
      params.dnsLookupFn,
      {
        headers: {
          'xi-api-key': params.apiKey,
          'content-type': 'application/json',
          accept: 'audio/mpeg',
        },
        body: JSON.stringify({
          text: params.text,
          model_id: params.modelId ?? 'eleven_turbo_v2_5',
        }),
        signal: AbortSignal.timeout(30_000),
      },
    );
    if (!resp.ok) throw new Error(`ElevenLabs TTS failed: HTTP ${resp.status}`);
    const bytes = await readBoundedBytesStrict(resp, MAX_AUDIO_BYTES, 'ElevenLabs audio');
    return {
      mimeType: resp.headers.get('content-type') ?? 'audio/mpeg',
      audioBase64: Buffer.from(bytes).toString('base64'),
    };
  } catch (err) {
    throw new Error(redactLocalText(err instanceof Error ? err.message : String(err), [params.apiKey]));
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
  readonly fetchImpl?: CloudVoiceFetch | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
}): Promise<{ readonly text: string; readonly confidence?: number | undefined }> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const model = encodeURIComponent(params.model ?? 'nova-2');
  const audioBytes = Buffer.from(params.audioBase64.replace(/\s+/g, ''), 'base64');
  try {
    const resp = await cloudVoicePost(
      `https://api.deepgram.com/v1/listen?model=${model}&smart_format=true`,
      fetchImpl,
      params.dnsLookupFn,
      {
        headers: {
          authorization: `Token ${params.apiKey}`,
          'content-type': params.mimeType ?? 'audio/wav',
        },
        body: audioBytes,
        signal: AbortSignal.timeout(30_000),
      },
    );
    if (!resp.ok) throw new Error(`Deepgram STT failed: HTTP ${resp.status}`);
    const bytes = await readBoundedBytesStrict(resp, MAX_JSON_BYTES, 'Deepgram response');
    const json = JSON.parse(new TextDecoder().decode(bytes)) as {
      results?: { channels?: Array<{ alternatives?: Array<{ transcript?: string; confidence?: number }> }> };
    };
    const alt = json.results?.channels?.[0]?.alternatives?.[0];
    return {
      text: redactLocalText(alt?.transcript ?? '', [params.apiKey]),
      ...(typeof alt?.confidence === 'number' ? { confidence: alt.confidence } : {}),
    };
  } catch (err) {
    throw new Error(redactLocalText(err instanceof Error ? err.message : String(err), [params.apiKey]));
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
}): Promise<{ readonly mimeType: string; readonly audioBase64: string }> {
  const fetchImpl = params.fetchImpl ?? fetch;
  try {
    const resp = await cloudVoicePost(
      'https://texttospeech.googleapis.com/v1/text:synthesize',
      fetchImpl,
      params.dnsLookupFn,
      {
        headers: {
          'x-goog-api-key': params.apiKey,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          input: { text: params.text },
          voice: {
            languageCode: params.languageCode ?? 'en-US',
            ...(params.voiceName ? { name: params.voiceName } : {}),
          },
          audioConfig: { audioEncoding: 'MP3' },
        }),
        signal: AbortSignal.timeout(30_000),
      },
    );
    if (!resp.ok) throw new Error(`Google Cloud TTS failed: HTTP ${resp.status}`);
    const bytes = await readBoundedBytesStrict(resp, MAX_AUDIO_BYTES * 2, 'Google Cloud TTS response');
    const json = JSON.parse(new TextDecoder().decode(bytes)) as { audioContent?: string };
    if (!json.audioContent) throw new Error('Google Cloud TTS returned empty audioContent');
    return { mimeType: 'audio/mpeg', audioBase64: json.audioContent };
  } catch (err) {
    throw new Error(redactLocalText(err instanceof Error ? err.message : String(err), [params.apiKey]));
  }
}

/**
 * Google Cloud Speech-to-Text (`v1/speech:recognize`) provider.
 */
export async function transcribeGoogleCloud(params: {
  readonly apiKey: string;
  readonly audioBase64: string;
  readonly languageCode?: string | undefined;
  readonly fetchImpl?: CloudVoiceFetch | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
}): Promise<{ readonly text: string }> {
  const fetchImpl = params.fetchImpl ?? fetch;
  try {
    const resp = await cloudVoicePost(
      'https://speech.googleapis.com/v1/speech:recognize',
      fetchImpl,
      params.dnsLookupFn,
      {
        headers: {
          'x-goog-api-key': params.apiKey,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          config: { languageCode: params.languageCode ?? 'en-US' },
          audio: { content: params.audioBase64.replace(/\s+/g, '') },
        }),
        signal: AbortSignal.timeout(30_000),
      },
    );
    if (!resp.ok) throw new Error(`Google Cloud STT failed: HTTP ${resp.status}`);
    const bytes = await readBoundedBytesStrict(resp, MAX_JSON_BYTES, 'Google Cloud STT response');
    const json = JSON.parse(new TextDecoder().decode(bytes)) as {
      results?: Array<{ alternatives?: Array<{ transcript?: string }> }>;
    };
    const transcript = (json.results ?? [])
      .map((r) => r.alternatives?.[0]?.transcript ?? '')
      .filter(Boolean)
      .join(' ')
      .trim();
    return { text: redactLocalText(transcript, [params.apiKey]) };
  } catch (err) {
    throw new Error(redactLocalText(err instanceof Error ? err.message : String(err), [params.apiKey]));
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
}): Promise<{ readonly mimeType: string; readonly audioBase64: string }> {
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
          'ocp-apim-subscription-key': params.apiKey,
          'content-type': 'application/ssml+xml',
          'x-microsoft-outputformat': 'audio-16khz-128kbitrate-mono-mp3',
        },
        body: ssml,
        signal: AbortSignal.timeout(30_000),
      },
    );
    if (!resp.ok) throw new Error(`Azure Speech TTS failed: HTTP ${resp.status}`);
    const bytes = await readBoundedBytesStrict(resp, MAX_AUDIO_BYTES, 'Azure Speech audio');
    return { mimeType: 'audio/mpeg', audioBase64: Buffer.from(bytes).toString('base64') };
  } catch (err) {
    throw new Error(redactLocalText(err instanceof Error ? err.message : String(err), [params.apiKey]));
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
}): Promise<{ readonly text: string }> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const region = params.region.trim().toLowerCase();
  if (!/^[a-z0-9-]{2,32}$/.test(region)) throw new Error('Invalid Azure Speech region');
  const lang = encodeURIComponent(params.language ?? 'en-US');
  const audioBytes = Buffer.from(params.audioBase64.replace(/\s+/g, ''), 'base64');
  try {
    const resp = await cloudVoicePost(
      `https://${region}.stt.speech.microsoft.com/speech/recognition/conversation/cognitiveservices/v1?language=${lang}`,
      fetchImpl,
      params.dnsLookupFn,
      {
        headers: {
          'ocp-apim-subscription-key': params.apiKey,
          'content-type': params.mimeType ?? 'audio/wav',
        },
        body: audioBytes,
        signal: AbortSignal.timeout(30_000),
      },
    );
    if (!resp.ok) throw new Error(`Azure Speech STT failed: HTTP ${resp.status}`);
    const bytes = await readBoundedBytesStrict(resp, MAX_JSON_BYTES, 'Azure Speech STT response');
    const json = JSON.parse(new TextDecoder().decode(bytes)) as { DisplayText?: string };
    return { text: redactLocalText(json.DisplayText ?? '', [params.apiKey]) };
  } catch (err) {
    throw new Error(redactLocalText(err instanceof Error ? err.message : String(err), [params.apiKey]));
  }
}
