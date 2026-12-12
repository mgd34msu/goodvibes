import { redactLocalText } from '@goodvibes/redaction';
import { readBoundedBytesStrict } from '@goodvibes/sandbox';

export type CloudVoiceFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const MAX_AUDIO_BYTES = 4 * 1024 * 1024;
const MAX_JSON_BYTES = 256 * 1024;

/**
 * ElevenLabs TTS synthesis provider lifted from v3 `platform/voice/providers/elevenlabs.ts`.
 */
export async function synthesizeElevenLabs(params: {
  readonly apiKey: string;
  readonly text: string;
  readonly voiceId?: string | undefined;
  readonly modelId?: string | undefined;
  readonly fetchImpl?: CloudVoiceFetch | undefined;
}): Promise<{ readonly mimeType: string; readonly audioBase64: string }> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const voiceId = encodeURIComponent(params.voiceId?.trim() || '21m00Tcm4TlvDq8ikWAM');
  try {
    const resp = await fetchImpl(`https://api.elevenlabs.io/v1/text-to-speech/${voiceId}`, {
      method: 'POST',
      redirect: 'error',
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
    });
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
}): Promise<{ readonly text: string; readonly confidence?: number | undefined }> {
  const fetchImpl = params.fetchImpl ?? fetch;
  const model = encodeURIComponent(params.model ?? 'nova-2');
  const audioBytes = Buffer.from(params.audioBase64.replace(/\s+/g, ''), 'base64');
  try {
    const resp = await fetchImpl(`https://api.deepgram.com/v1/listen?model=${model}&smart_format=true`, {
      method: 'POST',
      redirect: 'error',
      headers: {
        authorization: `Token ${params.apiKey}`,
        'content-type': params.mimeType ?? 'audio/wav',
      },
      body: audioBytes,
      signal: AbortSignal.timeout(30_000),
    });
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
