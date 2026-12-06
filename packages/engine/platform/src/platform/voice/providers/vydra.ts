import { DEFAULT_MAX_RESPONSE_BYTES, readBoundedResponseJson } from '../../utils/bounded-response.js';
import type { VoiceDescriptor, VoiceProvider } from '../types.js';
import { encodeSafeMultiSegmentPath } from '../../utils/path-segment.js';
import { checkDestination, DestinationRefusedError, egress, type CheckedDestination } from '../../runtime/network/destination.js';
import {
  buildStatus,
  MAX_VOICE_AUDIO_BYTES,
  normalizeBaseUrl,
  readBoundedResponseBytes,
  readFirstEnv,
  signalInit,
  VOICE_REQUEST_TIMEOUT_MS,
  voiceFetch,
  voiceHttpError,
} from './shared.js';


export function createVydraProvider(): VoiceProvider {
  const envVars = ['VYDRA_API_KEY'] as const;
  const baseUrlEnvVars = ['VYDRA_BASE_URL'] as const;
  return {
    id: 'vydra',
    label: 'Vydra',
    capabilities: ['tts', 'voice-list'],
    status() {
      const configured = readFirstEnv(envVars) !== null;
      return buildStatus(
        'vydra',
        'Vydra',
        ['tts', 'voice-list'],
        configured,
        configured
          ? 'Vydra speech API key available.'
          : 'Set VYDRA_API_KEY to enable Vydra speech synthesis.',
        {
          baseUrl: normalizeBaseUrl(readFirstEnv(baseUrlEnvVars), 'https://www.vydra.ai/api/v1'),
        },
      );
    },
    async listVoices(): Promise<readonly VoiceDescriptor[]> {
      return [{
        id: '21m00Tcm4TlvDq8ikWAM',
        label: 'Rachel',
        metadata: {},
      }];
    },
    async synthesize(request) {
      const apiKey = readFirstEnv(envVars);
      if (!apiKey) throw new Error('Vydra API key missing');
      const baseUrl = normalizeBaseUrl(readFirstEnv(baseUrlEnvVars), 'https://www.vydra.ai/api/v1');
      const model = request.modelId?.trim() || 'elevenlabs/tts';
      const response = await voiceFetch(`${baseUrl}/models/${encodeSafeMultiSegmentPath(model, 'Vydra model id')}`, {
        ...signalInit(request.signal),
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          text: request.text,
          voice_id: request.voiceId?.trim() || '21m00Tcm4TlvDq8ikWAM',
        }),
      });
      if (!response.ok) throw await voiceHttpError('Vydra', 'synthesis', response);
      const payload = await readBoundedResponseJson<Record<string, unknown>>(response, DEFAULT_MAX_RESPONSE_BYTES, 'Vydra synthesis');
      const urls = [
        typeof payload['audio_url'] === 'string' ? payload['audio_url'] : null,
        ...(Array.isArray(payload['output'])
          ? (payload['output'] as unknown[]).filter((entry): entry is string => typeof entry === 'string')
          : []),
        ...(Array.isArray(payload['results'])
          ? (payload['results'] as Array<Record<string, unknown>>)
              .map((entry) => typeof entry['url'] === 'string' ? entry['url'] : null)
              .filter((entry): entry is string => Boolean(entry))
          : []),
      ].filter((value): value is string => Boolean(value && value.trim()));
      const audioUrl = urls[0]?.trim();
      if (!audioUrl) throw new Error('Vydra speech synthesis response missing audio URL');
      let destination: CheckedDestination;
      try {
        destination = await checkDestination(audioUrl, 'voice-audio', request.signal ? { signal: request.signal } : {});
      } catch (error) {
        if (error instanceof DestinationRefusedError) {
          throw new Error(`Vydra audio URL was not fetched: ${error.message.replace(/^Request blocked: /, '')}. ${error.next}`);
        }
        throw error;
      }
      const timeout = AbortSignal.timeout(VOICE_REQUEST_TIMEOUT_MS);
      const audioResponse = await egress(destination, {
        signal: request.signal ? AbortSignal.any([request.signal, timeout]) : timeout,
      });
      if (audioResponse.status >= 300 && audioResponse.status < 400) {
        await audioResponse.body?.cancel().catch(() => undefined);
        throw new Error(`Vydra audio URL answered with a redirect (HTTP ${audioResponse.status}), which is not followed.`);
      }
      if (!audioResponse.ok) throw await voiceHttpError('Vydra', 'audio download', audioResponse);
      const mimeType = audioResponse.headers.get('content-type')?.trim() || 'audio/mpeg';
      const audioBytes = await readBoundedResponseBytes(audioResponse, MAX_VOICE_AUDIO_BYTES, 'Vydra synthesis audio');
      return {
        providerId: 'vydra',
        audio: {
          mimeType,
          format: mimeType.includes('wav') ? 'wav' : 'mp3',
          dataBase64: Buffer.from(audioBytes).toString('base64'),
          metadata: { sourceUrl: audioUrl, baseUrl },
        },
        metadata: { sourceUrl: audioUrl, baseUrl },
      };
    },
  };
}
