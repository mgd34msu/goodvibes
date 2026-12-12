import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';
import { assertSafeServiceBaseUrlResolved, readBoundedBytesStrict } from '@goodvibes/sandbox';
import { noiseSuppressionSupport } from './capture/noise-suppression.ts';
import { diagnoseRecorderFailure, discoverRecorderBackends } from './capture/recorder.ts';
import { synthesizeElevenLabs, transcribeDeepgram } from './providers/cloud-providers.ts';
import { StreamingVoiceSessionManager, stripMarkdownForSpeech } from './spoken-turn.ts';

export * from './capture/noise-suppression.ts';
export * from './capture/recorder.ts';
export * from './providers/cloud-providers.ts';
export * from './spoken-turn.ts';

export interface VoiceProviderStatus {
  readonly id: 'openai' | 'elevenlabs' | 'deepgram' | 'local-whisper' | 'local-piper';
  readonly supportsStt: boolean;
  readonly supportsTts: boolean;
  readonly available: boolean;
}

export type VoiceFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const MAX_AUDIO_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_JSON_RESPONSE_BYTES = 256 * 1024;
const MAX_AUDIO_INPUT_B64_CHARS = 1_500_000;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

async function validateProviderUrl(raw: string, label: string, fetchImpl: VoiceFetchLike): Promise<string> {
  return assertSafeServiceBaseUrlResolved(raw, label, {
    allowQuery: true,
    preserveTrailingSlash: true,
    ...(fetchImpl !== fetch ? { dnsLookupFn: async () => [] } : {}),
  });
}

export class VoiceService {
  readonly spokenSessions: StreamingVoiceSessionManager;

  constructor(
    private readonly fetchImpl: VoiceFetchLike = fetch,
    private readonly env: Readonly<Record<string, string | undefined>> = process.env,
    extraSecrets?: () => readonly string[],
  ) {
    this.spokenSessions = new StreamingVoiceSessionManager(
      (text, voice) => this.synthesize({ text, ...(voice ? { voice } : {}) }),
      extraSecrets,
    );
  }

  listProviders(): VoiceProviderStatus[] {
    return [
      { id: 'openai', supportsStt: true, supportsTts: true, available: Boolean(this.env['OPENAI_API_KEY']) },
      { id: 'elevenlabs', supportsStt: false, supportsTts: true, available: Boolean(this.env['ELEVENLABS_API_KEY']) },
      { id: 'deepgram', supportsStt: true, supportsTts: false, available: Boolean(this.env['DEEPGRAM_API_KEY']) },
      { id: 'local-whisper', supportsStt: true, supportsTts: false, available: Boolean(this.env['GOODVIBES_WHISPER_URL']?.trim()) },
      { id: 'local-piper', supportsStt: false, supportsTts: true, available: Boolean(this.env['GOODVIBES_PIPER_URL']?.trim()) },
    ];
  }

  async synthesize(input: {
    readonly text: string;
    readonly voice?: string | undefined;
    readonly provider?: 'openai' | 'elevenlabs' | 'local-piper' | undefined;
  }): Promise<{ readonly mimeType: string; readonly audioBase64: string }> {
    const provider = input.provider
      ?? (this.env['GOODVIBES_PIPER_URL']?.trim()
        ? 'local-piper'
        : this.env['ELEVENLABS_API_KEY']?.trim()
          ? 'elevenlabs'
          : 'openai');

    if (provider === 'elevenlabs') {
      const apiKey = this.env['ELEVENLABS_API_KEY']?.trim();
      if (!apiKey) throw new Error('ELEVENLABS_API_KEY is required for ElevenLabs TTS');
      return synthesizeElevenLabs({
        apiKey,
        text: input.text,
        ...(input.voice ? { voiceId: input.voice } : {}),
        fetchImpl: this.fetchImpl,
      });
    }

    if (provider === 'local-piper') {
      const rawUrl = this.env['GOODVIBES_PIPER_URL'];
      if (!rawUrl?.trim()) throw new Error('GOODVIBES_PIPER_URL is not configured');
      const url = await validateProviderUrl(rawUrl, 'GOODVIBES_PIPER_URL', this.fetchImpl);
      try {
        const resp = await this.fetchImpl(url, {
          method: 'POST',
          redirect: 'error',
          headers: { 'content-type': 'application/json' },
          signal: AbortSignal.timeout(30_000),
          body: JSON.stringify({ text: input.text, voice: input.voice ?? 'default' }),
        });
        if (!resp.ok) throw new Error(`Local Piper TTS failed: HTTP ${resp.status}`);
        const bytes = await readBoundedBytesStrict(resp, MAX_AUDIO_RESPONSE_BYTES, 'Voice provider response');
        return { mimeType: resp.headers.get('content-type') ?? 'audio/wav', audioBase64: Buffer.from(bytes).toString('base64') };
      } catch (err) {
        throw new Error(redactLocalText(err instanceof Error ? err.message : String(err)));
      }
    }

    const apiKey = this.env['OPENAI_API_KEY']?.trim();
    if (!apiKey) throw new Error('OPENAI_API_KEY is required for OpenAI TTS');
    const base = (await validateProviderUrl(this.env['OPENAI_BASE_URL']?.trim() || 'https://api.openai.com/v1', 'OPENAI_BASE_URL', this.fetchImpl)).replace(/\/$/, '');
    try {
      const resp = await this.fetchImpl(`${base}/audio/speech`, {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(30_000),
        body: JSON.stringify({ model: 'gpt-4o-mini-tts', voice: input.voice ?? 'alloy', input: input.text }),
      });
      if (!resp.ok) throw new Error(`OpenAI TTS failed: HTTP ${resp.status}`);
      const bytes = await readBoundedBytesStrict(resp, MAX_AUDIO_RESPONSE_BYTES, 'Voice provider response');
      return { mimeType: 'audio/mpeg', audioBase64: Buffer.from(bytes).toString('base64') };
    } catch (err) {
      throw new Error(redactLocalText(err instanceof Error ? err.message : String(err), [apiKey]));
    }
  }

  async transcribe(input: {
    readonly audioBase64: string;
    readonly mimeType?: string | undefined;
    readonly provider?: 'openai' | 'deepgram' | 'local-whisper' | undefined;
  }): Promise<{ readonly text: string }> {
    const cleanB64 = input.audioBase64.replace(/\s+/g, '');
    if (!cleanB64 || cleanB64.length > MAX_AUDIO_INPUT_B64_CHARS || cleanB64.length % 4 !== 0 || !BASE64_RE.test(cleanB64)) {
      throw new Error('Invalid or oversized base64 audio payload');
    }

    if (input.provider === 'deepgram' || (!input.provider && !this.env['GOODVIBES_WHISPER_URL']?.trim() && this.env['DEEPGRAM_API_KEY']?.trim())) {
      const apiKey = this.env['DEEPGRAM_API_KEY']?.trim();
      if (!apiKey) throw new Error('DEEPGRAM_API_KEY is required for Deepgram STT');
      const res = await transcribeDeepgram({
        apiKey,
        audioBase64: cleanB64,
        ...(input.mimeType ? { mimeType: input.mimeType } : {}),
        fetchImpl: this.fetchImpl,
      });
      return { text: res.text };
    }

    const rawWhisper = this.env['GOODVIBES_WHISPER_URL']?.trim();
    if (input.provider === 'local-whisper' || (!input.provider && rawWhisper)) {
      if (!rawWhisper) throw new Error('GOODVIBES_WHISPER_URL is not configured');
      const whisperUrl = await validateProviderUrl(rawWhisper, 'GOODVIBES_WHISPER_URL', this.fetchImpl);
      try {
        const resp = await this.fetchImpl(whisperUrl, {
          method: 'POST',
          redirect: 'error',
          headers: { 'content-type': 'application/json' },
          signal: AbortSignal.timeout(30_000),
          body: JSON.stringify({ audioBase64: cleanB64, mimeType: input.mimeType ?? 'audio/wav' }),
        });
        if (!resp.ok) throw new Error(`Local Whisper STT failed: HTTP ${resp.status}`);
        const bytes = await readBoundedBytesStrict(resp, MAX_JSON_RESPONSE_BYTES, 'Voice provider response');
        const json = JSON.parse(new TextDecoder().decode(bytes)) as { text?: unknown };
        return { text: redactLocalText(typeof json.text === 'string' ? json.text : '') };
      } catch (err) {
        throw new Error(redactLocalText(err instanceof Error ? err.message : String(err)));
      }
    }

    const apiKey = this.env['OPENAI_API_KEY']?.trim();
    if (apiKey) {
      const base = (await validateProviderUrl(this.env['OPENAI_BASE_URL']?.trim() || 'https://api.openai.com/v1', 'OPENAI_BASE_URL', this.fetchImpl)).replace(/\/$/, '');
      const form = new FormData();
      form.append('model', 'gpt-4o-mini-transcribe');
      form.append('file', new Blob([Buffer.from(cleanB64, 'base64')], { type: input.mimeType ?? 'audio/wav' }), 'audio.wav');
      try {
        const resp = await this.fetchImpl(`${base}/audio/transcriptions`, {
          method: 'POST',
          redirect: 'error',
          headers: { authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(30_000),
          body: form,
        });
        if (!resp.ok) throw new Error(`OpenAI STT failed: HTTP ${resp.status}`);
        const bytes = await readBoundedBytesStrict(resp, MAX_JSON_RESPONSE_BYTES, 'Voice provider response');
        const json = JSON.parse(new TextDecoder().decode(bytes)) as { text?: unknown };
        return { text: redactLocalText(typeof json.text === 'string' ? json.text : '', [apiKey]) };
      } catch (err) {
        throw new Error(redactLocalText(err instanceof Error ? err.message : String(err), [apiKey]));
      }
    }
    throw new Error('Configure GOODVIBES_WHISPER_URL, DEEPGRAM_API_KEY, or OPENAI_API_KEY for speech transcription');
  }

  dispose(): void {
    this.spokenSessions.dispose();
  }
}

export function createVoiceModule(service = new VoiceService()): GoodVibesModule {
  return defineModule({
    manifest: {
      id: 'mod-voice',
      name: 'Voice (STT / TTS / Capture)',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'Local microphone push-to-talk with SpeexDSP WASM noise suppression, streaming spoken turns, and OpenAI / ElevenLabs / Deepgram / Whisper / Piper providers',
      capabilities: [
        'voice.providers', 'voice.synthesize', 'voice.transcribe',
        'voice.capture.backends', 'voice.capture.noiseSuppressionSupport', 'voice.capture.diagnoseFailure',
        'voice.spoken.stripMarkdown', 'voice.spoken.start', 'voice.spoken.push', 'voice.spoken.interrupt', 'voice.spoken.finish',
      ],
    },
    setup(ctx) {
      ctx.registerRpc({
        method: 'voice.providers',
        riskClass: 'read',
        description: 'List available STT/TTS voice runtimes',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ providers: service.listProviders() }),
      });
      ctx.registerRpc({
        method: 'voice.synthesize',
        riskClass: 'network',
        description: 'Synthesize speech audio from text (OpenAI, ElevenLabs, or local Piper)',
        inputSchema: z.object({
          text: z.string().trim().min(1).max(4096),
          voice: z.string().optional(),
          provider: z.enum(['openai', 'elevenlabs', 'local-piper']).optional(),
        }),
        handler: async (p) => service.synthesize(p),
      });
      ctx.registerRpc({
        method: 'voice.transcribe',
        riskClass: 'network',
        description: 'Transcribe base64 audio to text (OpenAI, Deepgram, or local Whisper)',
        inputSchema: z.object({
          audioBase64: z.string().min(1).max(MAX_AUDIO_INPUT_B64_CHARS),
          mimeType: z.string().optional(),
          provider: z.enum(['openai', 'deepgram', 'local-whisper']).optional(),
        }),
        handler: async (p) => service.transcribe(p),
      });
      ctx.registerRpc({
        method: 'voice.capture.backends',
        riskClass: 'read',
        description: 'Discover available host audio capture backends (pw-record, parecord, arecord, ffmpeg, sox)',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ backends: discoverRecorderBackends() }),
      });
      ctx.registerRpc({
        method: 'voice.capture.noiseSuppressionSupport',
        riskClass: 'read',
        description: 'Check embedded SpeexDSP 1.2.1 WASM noise-suppression support',
        inputSchema: z.object({}).optional(),
        handler: async () => noiseSuppressionSupport(),
      });
      ctx.registerRpc({
        method: 'voice.capture.diagnoseFailure',
        riskClass: 'read',
        description: 'Diagnose a local audio recorder stderr message',
        inputSchema: z.object({ stderr: z.string() }),
        handler: async (p) => diagnoseRecorderFailure(p.stderr),
      });
      ctx.registerRpc({
        method: 'voice.spoken.stripMarkdown',
        riskClass: 'read',
        description: 'Convert markdown text into clean spoken-turn prose',
        inputSchema: z.object({ text: z.string() }),
        handler: async (p) => ({ spoken: stripMarkdownForSpeech(p.text) }),
      });
      ctx.registerRpc({
        method: 'voice.spoken.start',
        riskClass: 'write',
        description: 'Start a streaming spoken-turn TTS session',
        inputSchema: z.object({ voice: z.string().optional() }).optional(),
        handler: async (p) => ({ sessionId: service.spokenSessions.start(p?.voice) }),
      });
      ctx.registerRpc({
        method: 'voice.spoken.push',
        riskClass: 'network',
        description: 'Push a streaming text delta into an active spoken-turn session',
        inputSchema: z.object({ sessionId: z.string().min(1), delta: z.string() }),
        handler: async (p) => ({ queuedChunks: await service.spokenSessions.pushDelta(p.sessionId, p.delta) }),
      });
      ctx.registerRpc({
        method: 'voice.spoken.interrupt',
        riskClass: 'write',
        description: 'Immediately barge-in / cancel an active spoken-turn synthesis session',
        inputSchema: z.object({ sessionId: z.string().min(1) }),
        handler: async (p) => ({ interrupted: service.spokenSessions.interrupt(p.sessionId) }),
      });
      ctx.registerRpc({
        method: 'voice.spoken.finish',
        riskClass: 'network',
        description: 'Flush remaining speech chunks and close a spoken-turn session',
        inputSchema: z.object({ sessionId: z.string().min(1) }),
        handler: async (p) => service.spokenSessions.finish(p.sessionId),
      });
    },
    dispose() {
      service.dispose();
    },
  });
}
