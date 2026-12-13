import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';
import {
  assertSafePublicHttpsUrl,
  assertSafeServiceBaseUrl,
  pinnedHttpRequestAnyAddress,
  readBoundedBytesStrict,
  resolveSafePublicDestination,
  resolveSafeServiceDestination,
  type DnsLookupFn,
  type ResolvedDestination,
} from '@goodvibes/sandbox';
import { noiseSuppressionSupport } from './capture/noise-suppression.ts';
import {
  PushToTalkSession,
  diagnoseRecorderFailure,
  discoverRecorderBackends,
  type PushToTalkResult,
  type RecorderBackendKind,
  type RecorderCommandSpec,
} from './capture/recorder.ts';
import {
  synthesizeAzureSpeech,
  synthesizeElevenLabs,
  synthesizeGoogleCloud,
  transcribeAzureSpeech,
  transcribeDeepgram,
  transcribeGoogleCloud,
} from './providers/cloud-providers.ts';
import { MAX_SPOKEN_DELTA_CHARS, StreamingVoiceSessionManager, stripMarkdownForSpeech } from './spoken-turn.ts';

export * from './capture/noise-suppression.ts';
export * from './capture/recorder.ts';
export * from './providers/cloud-providers.ts';
export * from './spoken-turn.ts';

export interface VoiceProviderStatus {
  readonly id: 'openai' | 'elevenlabs' | 'deepgram' | 'google' | 'azure' | 'local-whisper' | 'local-piper';
  readonly supportsStt: boolean;
  readonly supportsTts: boolean;
  readonly available: boolean;
}

export type VoiceFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const MAX_AUDIO_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_JSON_RESPONSE_BYTES = 256 * 1024;
const MAX_AUDIO_INPUT_B64_CHARS = 5_500_000;
const MAX_CONCURRENT_CAPTURES = 4;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

async function resolveProviderDestination(
  raw: string,
  label: string,
  fetchImpl: VoiceFetchLike,
  dnsLookupFn?: DnsLookupFn,
): Promise<ResolvedDestination> {
  const opts = { allowQuery: true, preserveTrailingSlash: true } as const;
  if (fetchImpl === fetch || dnsLookupFn) {
    return resolveSafeServiceDestination(raw, label, {
      ...opts,
      ...(dnsLookupFn ? { dnsLookupFn } : {}),
    });
  }
  return { url: new URL(assertSafeServiceBaseUrl(raw, label, opts)), addresses: [] };
}

async function resolvePublicHttpsProviderDestination(
  raw: string,
  fetchImpl: VoiceFetchLike,
  dnsLookupFn?: DnsLookupFn,
): Promise<ResolvedDestination> {
  const parsed = assertSafePublicHttpsUrl(raw.trim());
  if (fetchImpl === fetch || dnsLookupFn) {
    return resolveSafePublicDestination(parsed.toString(), dnsLookupFn, { requireHttps: true });
  }
  return { url: parsed, addresses: [] };
}

export class VoiceService {
  readonly spokenSessions: StreamingVoiceSessionManager;
  private readonly captureSessions = new Map<string, PushToTalkSession>();
  private readonly extraSecrets?: (() => readonly string[]) | undefined;
  private disposed = false;

  constructor(
    private readonly fetchImpl: VoiceFetchLike = fetch,
    private readonly env: Readonly<Record<string, string | undefined>> = process.env,
    extraSecrets?: () => readonly string[],
    private readonly createCaptureSession?: (options: ConstructorParameters<typeof PushToTalkSession>[0]) => PushToTalkSession,
    private readonly dnsLookupFn?: DnsLookupFn,
    private readonly secretResolver?: (key: string) => string | undefined,
  ) {
    this.extraSecrets = extraSecrets;
    this.spokenSessions = new StreamingVoiceSessionManager(
      (text, voice) => this.synthesize({ text, ...(voice ? { voice } : {}) }),
      extraSecrets,
    );
  }

  private lookupVault(key: string): string | undefined {
    return this.secretResolver?.(key)?.trim() || undefined;
  }

  private lookupEnv(key: string): string | undefined {
    return this.env[key]?.trim() || undefined;
  }

  private lookup(key: string): string | undefined {
    return this.lookupVault(key) ?? this.lookupEnv(key);
  }

  private resolveOpenAiConfig(actionLabel: 'TTS' | 'STT'): { readonly apiKey: string; readonly baseUrl: string } {
    const vaultKey = this.lookupVault('OPENAI_API_KEY');
    if (vaultKey) {
      const vaultBaseUrl = this.lookupVault('OPENAI_BASE_URL');
      if (vaultBaseUrl) {
        return { apiKey: vaultKey, baseUrl: vaultBaseUrl };
      }
      if (this.lookupEnv('OPENAI_BASE_URL')) {
        throw new Error(
          `Refused OpenAI ${actionLabel}: vault OPENAI_API_KEY cannot be paired with process.env OPENAI_BASE_URL (store OPENAI_BASE_URL in the vault or unset the environment override)`,
        );
      }
      return { apiKey: vaultKey, baseUrl: 'https://api.openai.com/v1' };
    }
    const envKey = this.lookupEnv('OPENAI_API_KEY');
    if (!envKey) throw new Error(`OPENAI_API_KEY is required for OpenAI ${actionLabel}`);
    return {
      apiKey: envKey,
      baseUrl: this.lookupEnv('OPENAI_BASE_URL') || 'https://api.openai.com/v1',
    };
  }

  private async postServiceEndpoint(
    dest: ResolvedDestination,
    pathSuffix: string,
    init: {
      readonly headers?: Record<string, string> | undefined;
      readonly body?: string | Uint8Array<ArrayBuffer> | undefined;
      readonly formData?: FormData | undefined;
      readonly signal: AbortSignal;
    },
  ): Promise<Response> {
    const targetUrl = pathSuffix
      ? new URL(`${dest.url.origin}${dest.url.pathname.replace(/\/$/, '')}${pathSuffix}${dest.url.search}`)
      : dest.url;
    if (this.fetchImpl === fetch && dest.addresses.length > 0) {
      let headers: Record<string, string> = { ...(init.headers ?? {}) };
      let body: string | Uint8Array | undefined = init.body;
      if (init.formData) {
        const encoded = new Response(init.formData);
        const ct = encoded.headers.get('content-type');
        if (ct) headers = { ...headers, 'content-type': ct };
        body = new Uint8Array(await encoded.arrayBuffer());
      }
      const resp = await pinnedHttpRequestAnyAddress(targetUrl, dest.addresses, {
        method: 'POST',
        headers,
        ...(body !== undefined ? { body } : {}),
        signal: init.signal,
      });
      if (resp.status >= 300 && resp.status < 400) {
        await resp.body?.cancel().catch(() => {});
        throw new Error(`Voice provider redirect rejected (HTTP ${resp.status})`);
      }
      return resp;
    }
    return this.fetchImpl(targetUrl.toString(), {
      method: 'POST',
      redirect: 'error',
      ...(init.headers ? { headers: init.headers } : {}),
      signal: init.signal,
      ...(init.formData ? { body: init.formData } : init.body !== undefined ? { body: init.body } : {}),
    });
  }

  listProviders(): VoiceProviderStatus[] {
    return [
      { id: 'openai', supportsStt: true, supportsTts: true, available: Boolean(this.lookup('OPENAI_API_KEY')) },
      { id: 'elevenlabs', supportsStt: false, supportsTts: true, available: Boolean(this.lookup('ELEVENLABS_API_KEY')) },
      { id: 'deepgram', supportsStt: true, supportsTts: false, available: Boolean(this.lookup('DEEPGRAM_API_KEY')) },
      { id: 'google', supportsStt: true, supportsTts: true, available: Boolean(this.lookup('GOOGLE_CLOUD_SPEECH_API_KEY') || this.lookup('GOOGLE_API_KEY')) },
      { id: 'azure', supportsStt: true, supportsTts: true, available: Boolean(this.lookup('AZURE_SPEECH_KEY') && this.lookup('AZURE_SPEECH_REGION')) },
      { id: 'local-whisper', supportsStt: true, supportsTts: false, available: Boolean(this.lookup('GOODVIBES_WHISPER_URL')) },
      { id: 'local-piper', supportsStt: false, supportsTts: true, available: Boolean(this.lookup('GOODVIBES_PIPER_URL')) },
    ];
  }

  private scrub(text: string, ...additional: Array<string | undefined>): string {
    const extra = [...(this.extraSecrets?.() ?? []), ...additional.filter((s): s is string => Boolean(s))];
    return redactLocalText(text, extra.length > 0 ? extra : undefined);
  }

  async synthesize(input: {
    readonly text: string;
    readonly voice?: string | undefined;
    readonly provider?: 'openai' | 'elevenlabs' | 'google' | 'azure' | 'local-piper' | undefined;
  }): Promise<{ readonly mimeType: string; readonly audioBase64: string }> {
    // P1-5 #1: ALWAYS redact local secrets/PANs before forwarding text to any cloud or local TTS endpoint
    const safeText = redactLocalText(input.text, this.extraSecrets?.());

    const provider = input.provider
      ?? (this.lookup('GOODVIBES_PIPER_URL')
        ? 'local-piper'
        : this.lookup('ELEVENLABS_API_KEY')
          ? 'elevenlabs'
          : (this.lookup('GOOGLE_CLOUD_SPEECH_API_KEY') || this.lookup('GOOGLE_API_KEY'))
            ? 'google'
            : this.lookup('AZURE_SPEECH_KEY') && this.lookup('AZURE_SPEECH_REGION')
              ? 'azure'
              : 'openai');

    if (provider === 'elevenlabs') {
      const apiKey = this.lookup('ELEVENLABS_API_KEY');
      if (!apiKey) throw new Error('ELEVENLABS_API_KEY is required for ElevenLabs TTS');
      try {
        return await synthesizeElevenLabs({
          apiKey,
          text: safeText,
          ...(input.voice ? { voiceId: input.voice } : {}),
          fetchImpl: this.fetchImpl,
          dnsLookupFn: this.dnsLookupFn,
        });
      } catch (err) {
        throw new Error(this.scrub(err instanceof Error ? err.message : String(err), apiKey));
      }
    }

    if (provider === 'google') {
      const apiKey = this.lookup('GOOGLE_CLOUD_SPEECH_API_KEY') ?? this.lookup('GOOGLE_API_KEY');
      if (!apiKey) throw new Error('GOOGLE_CLOUD_SPEECH_API_KEY or GOOGLE_API_KEY is required for Google Cloud TTS');
      try {
        return await synthesizeGoogleCloud({
          apiKey,
          text: safeText,
          ...(input.voice ? { voiceName: input.voice } : {}),
          fetchImpl: this.fetchImpl,
          dnsLookupFn: this.dnsLookupFn,
        });
      } catch (err) {
        throw new Error(this.scrub(err instanceof Error ? err.message : String(err), apiKey));
      }
    }

    if (provider === 'azure') {
      const apiKey = this.lookup('AZURE_SPEECH_KEY');
      const region = this.lookup('AZURE_SPEECH_REGION');
      if (!apiKey || !region) throw new Error('AZURE_SPEECH_KEY and AZURE_SPEECH_REGION are required for Azure Speech TTS');
      try {
        return await synthesizeAzureSpeech({
          apiKey,
          region,
          text: safeText,
          ...(input.voice ? { voiceName: input.voice } : {}),
          fetchImpl: this.fetchImpl,
          dnsLookupFn: this.dnsLookupFn,
        });
      } catch (err) {
        throw new Error(this.scrub(err instanceof Error ? err.message : String(err), apiKey));
      }
    }

    if (provider === 'local-piper') {
      const rawUrl = this.lookup('GOODVIBES_PIPER_URL');
      if (!rawUrl) throw new Error('GOODVIBES_PIPER_URL is not configured');
      const dest = await resolveProviderDestination(rawUrl, 'GOODVIBES_PIPER_URL', this.fetchImpl, this.dnsLookupFn);
      try {
        const resp = await this.postServiceEndpoint(dest, '', {
          headers: { 'content-type': 'application/json' },
          signal: AbortSignal.timeout(30_000),
          body: JSON.stringify({ text: safeText, voice: input.voice ?? 'default' }),
        });
        if (!resp.ok) throw new Error(`Local Piper TTS failed: HTTP ${resp.status}`);
        const bytes = await readBoundedBytesStrict(resp, MAX_AUDIO_RESPONSE_BYTES, 'Voice provider response');
        return { mimeType: resp.headers.get('content-type') ?? 'audio/wav', audioBase64: Buffer.from(bytes).toString('base64') };
      } catch (err) {
        throw new Error(this.scrub(err instanceof Error ? err.message : String(err)));
      }
    }

    const { apiKey, baseUrl } = this.resolveOpenAiConfig('TTS');
    const openaiDest = await resolvePublicHttpsProviderDestination(baseUrl, this.fetchImpl, this.dnsLookupFn);
    try {
      const resp = await this.postServiceEndpoint(openaiDest, '/audio/speech', {
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(30_000),
        body: JSON.stringify({ model: 'gpt-4o-mini-tts', voice: input.voice ?? 'alloy', input: safeText }),
      });
      if (!resp.ok) throw new Error(`OpenAI TTS failed: HTTP ${resp.status}`);
      const bytes = await readBoundedBytesStrict(resp, MAX_AUDIO_RESPONSE_BYTES, 'Voice provider response');
      return { mimeType: 'audio/mpeg', audioBase64: Buffer.from(bytes).toString('base64') };
    } catch (err) {
      throw new Error(this.scrub(err instanceof Error ? err.message : String(err), apiKey));
    }
  }

  async transcribe(input: {
    readonly audioBase64: string;
    readonly mimeType?: string | undefined;
    readonly provider?: 'openai' | 'deepgram' | 'google' | 'azure' | 'local-whisper' | undefined;
  }): Promise<{ readonly text: string }> {
    const cleanB64 = input.audioBase64.replace(/\s+/g, '');
    if (!cleanB64 || cleanB64.length > MAX_AUDIO_INPUT_B64_CHARS || cleanB64.length % 4 !== 0 || !BASE64_RE.test(cleanB64)) {
      throw new Error('Invalid or oversized base64 audio payload');
    }

    const provider = input.provider
      ?? (this.lookup('GOODVIBES_WHISPER_URL')
        ? 'local-whisper'
        : this.lookup('DEEPGRAM_API_KEY')
          ? 'deepgram'
          : (this.lookup('GOOGLE_CLOUD_SPEECH_API_KEY') || this.lookup('GOOGLE_API_KEY'))
            ? 'google'
            : this.lookup('AZURE_SPEECH_KEY') && this.lookup('AZURE_SPEECH_REGION')
              ? 'azure'
              : this.lookup('OPENAI_API_KEY')
                ? 'openai'
                : undefined);

    if (provider === 'google') {
      const apiKey = this.lookup('GOOGLE_CLOUD_SPEECH_API_KEY') ?? this.lookup('GOOGLE_API_KEY');
      if (!apiKey) throw new Error('GOOGLE_CLOUD_SPEECH_API_KEY or GOOGLE_API_KEY is required for Google Cloud STT');
      try {
        const res = await transcribeGoogleCloud({ apiKey, audioBase64: cleanB64, fetchImpl: this.fetchImpl, dnsLookupFn: this.dnsLookupFn });
        return { text: this.scrub(res.text, apiKey) };
      } catch (err) {
        throw new Error(this.scrub(err instanceof Error ? err.message : String(err), apiKey));
      }
    }

    if (provider === 'azure') {
      const apiKey = this.lookup('AZURE_SPEECH_KEY');
      const region = this.lookup('AZURE_SPEECH_REGION');
      if (!apiKey || !region) throw new Error('AZURE_SPEECH_KEY and AZURE_SPEECH_REGION are required for Azure Speech STT');
      try {
        const res = await transcribeAzureSpeech({
          apiKey,
          region,
          audioBase64: cleanB64,
          ...(input.mimeType ? { mimeType: input.mimeType } : {}),
          fetchImpl: this.fetchImpl,
          dnsLookupFn: this.dnsLookupFn,
        });
        return { text: this.scrub(res.text, apiKey) };
      } catch (err) {
        throw new Error(this.scrub(err instanceof Error ? err.message : String(err), apiKey));
      }
    }

    if (provider === 'deepgram') {
      const apiKey = this.lookup('DEEPGRAM_API_KEY');
      if (!apiKey) throw new Error('DEEPGRAM_API_KEY is required for Deepgram STT');
      try {
        const res = await transcribeDeepgram({
          apiKey,
          audioBase64: cleanB64,
          ...(input.mimeType ? { mimeType: input.mimeType } : {}),
          fetchImpl: this.fetchImpl,
          dnsLookupFn: this.dnsLookupFn,
        });
        return { text: this.scrub(res.text, apiKey) };
      } catch (err) {
        throw new Error(this.scrub(err instanceof Error ? err.message : String(err), apiKey));
      }
    }

    if (provider === 'local-whisper') {
      const rawWhisper = this.lookup('GOODVIBES_WHISPER_URL');
      if (!rawWhisper) throw new Error('GOODVIBES_WHISPER_URL is not configured');
      const whisperDest = await resolveProviderDestination(rawWhisper, 'GOODVIBES_WHISPER_URL', this.fetchImpl, this.dnsLookupFn);
      try {
        const resp = await this.postServiceEndpoint(whisperDest, '', {
          headers: { 'content-type': 'application/json' },
          signal: AbortSignal.timeout(30_000),
          body: JSON.stringify({ audioBase64: cleanB64, mimeType: input.mimeType ?? 'audio/wav' }),
        });
        if (!resp.ok) throw new Error(`Local Whisper STT failed: HTTP ${resp.status}`);
        const bytes = await readBoundedBytesStrict(resp, MAX_JSON_RESPONSE_BYTES, 'Voice provider response');
        const json = JSON.parse(new TextDecoder().decode(bytes)) as { text?: unknown };
        return { text: this.scrub(typeof json.text === 'string' ? json.text : '') };
      } catch (err) {
        throw new Error(this.scrub(err instanceof Error ? err.message : String(err)));
      }
    }

    if (provider === 'openai') {
      const { apiKey, baseUrl } = this.resolveOpenAiConfig('STT');
      const openaiDest = await resolvePublicHttpsProviderDestination(baseUrl, this.fetchImpl, this.dnsLookupFn);
      const form = new FormData();
      form.append('model', 'gpt-4o-mini-transcribe');
      form.append('file', new Blob([Buffer.from(cleanB64, 'base64')], { type: input.mimeType ?? 'audio/wav' }), 'audio.wav');
      try {
        const resp = await this.postServiceEndpoint(openaiDest, '/audio/transcriptions', {
          headers: { authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(30_000),
          formData: form,
        });
        if (!resp.ok) throw new Error(`OpenAI STT failed: HTTP ${resp.status}`);
        const bytes = await readBoundedBytesStrict(resp, MAX_JSON_RESPONSE_BYTES, 'Voice provider response');
        const json = JSON.parse(new TextDecoder().decode(bytes)) as { text?: unknown };
        return { text: this.scrub(typeof json.text === 'string' ? json.text : '', apiKey) };
      } catch (err) {
        throw new Error(this.scrub(err instanceof Error ? err.message : String(err), apiKey));
      }
    }
    throw new Error('Configure GOODVIBES_WHISPER_URL, DEEPGRAM_API_KEY, GOOGLE_CLOUD_SPEECH_API_KEY/GOOGLE_API_KEY, AZURE_SPEECH_KEY+AZURE_SPEECH_REGION, or OPENAI_API_KEY for speech transcription');
  }

  async startCapture(options?: {
    readonly backend?: RecorderBackendKind | undefined;
    readonly device?: string | undefined;
    readonly enableNoiseSuppression?: boolean | undefined;
    readonly maxDurationMs?: number | undefined;
  }): Promise<{ readonly captureId: string; readonly spec: RecorderCommandSpec }> {
    if (this.disposed) {
      throw new Error('Capture cancelled');
    }
    if (this.captureSessions.size >= MAX_CONCURRENT_CAPTURES) {
      throw new Error(
        `Maximum concurrent voice capture sessions (${MAX_CONCURRENT_CAPTURES}) reached; stop or cancel an active capture first.`,
      );
    }
    const captureId = `vcap_${randomUUID().slice(0, 10)}`;
    const sessionOpts: ConstructorParameters<typeof PushToTalkSession>[0] = {
      enableNoiseSuppression: options?.enableNoiseSuppression,
      maxDurationMs: options?.maxDurationMs,
      ...(this.extraSecrets ? { extraSecrets: this.extraSecrets } : {}),
    };
    const ptt = this.createCaptureSession ? this.createCaptureSession(sessionOpts) : new PushToTalkSession(sessionOpts);
    this.captureSessions.set(captureId, ptt);
    try {
      const spec = await ptt.start({ backend: options?.backend, device: options?.device });
      if (this.disposed || this.captureSessions.get(captureId) !== ptt) {
        if (this.captureSessions.get(captureId) === ptt) {
          this.captureSessions.delete(captureId);
        }
        await ptt.cancel().catch(() => {});
        throw new Error('Capture cancelled');
      }
      return { captureId, spec };
    } catch (err) {
      if (this.captureSessions.get(captureId) === ptt) {
        this.captureSessions.delete(captureId);
      }
      throw err;
    }
  }

  async stopCapture(captureId: string): Promise<PushToTalkResult> {
    const ptt = this.captureSessions.get(captureId);
    if (!ptt) throw new Error(`Unknown voice capture session: ${captureId}`);
    this.captureSessions.delete(captureId);
    return ptt.finish();
  }

  async cancelCapture(captureId: string): Promise<boolean> {
    const ptt = this.captureSessions.get(captureId);
    if (!ptt) return false;
    this.captureSessions.delete(captureId);
    await ptt.cancel().catch(() => {});
    return true;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.spokenSessions.dispose();
    const active = [...this.captureSessions.values()];
    this.captureSessions.clear();
    await Promise.allSettled(active.map((p) => p.cancel()));
  }
}

export function createVoiceModule(
  serviceOrFactory: VoiceService | (() => VoiceService) = () => new VoiceService(),
): GoodVibesModule {
  let service: VoiceService | null = typeof serviceOrFactory === 'function' ? null : serviceOrFactory;
  const getService = (): VoiceService => {
    if (!service) service = typeof serviceOrFactory === 'function' ? serviceOrFactory() : serviceOrFactory;
    return service;
  };
  return defineModule({
    manifest: {
      id: 'mod-voice',
      name: 'Voice (STT / TTS / Capture)',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'Local microphone push-to-talk with SpeexDSP WASM noise suppression, streaming spoken turns, and OpenAI / ElevenLabs / Deepgram / Google / Azure / Whisper / Piper providers',
      capabilities: [
        'voice.providers', 'voice.synthesize', 'voice.transcribe',
        'voice.capture.backends', 'voice.capture.noiseSuppressionSupport', 'voice.capture.diagnoseFailure',
        'voice.capture.start', 'voice.capture.stop', 'voice.capture.cancel',
        'voice.spoken.stripMarkdown', 'voice.spoken.start', 'voice.spoken.push', 'voice.spoken.interrupt', 'voice.spoken.finish',
      ],
    },
    setup(ctx) {
      const svc = getService();
      ctx.registerRpc({
        method: 'voice.providers',
        riskClass: 'admin',
        description: 'List available STT/TTS voice runtimes',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ providers: svc.listProviders() }),
      });
      ctx.registerRpc({
        method: 'voice.synthesize',
        riskClass: 'admin',
        description: 'Synthesize speech audio from redacted text (OpenAI, ElevenLabs, Google, Azure, or local Piper)',
        inputSchema: z.object({
          text: z.string().trim().min(1).max(4096),
          voice: z.string().optional(),
          provider: z.enum(['openai', 'elevenlabs', 'google', 'azure', 'local-piper']).optional(),
        }),
        handler: async (p) => svc.synthesize(p),
      });
      ctx.registerRpc({
        method: 'voice.transcribe',
        riskClass: 'admin',
        description: 'Transcribe base64 audio to text (OpenAI, Deepgram, Google, Azure, or local Whisper)',
        inputSchema: z.object({
          audioBase64: z.string().min(1).max(MAX_AUDIO_INPUT_B64_CHARS),
          mimeType: z.string().optional(),
          provider: z.enum(['openai', 'deepgram', 'google', 'azure', 'local-whisper']).optional(),
        }),
        handler: async (p) => svc.transcribe(p),
      });
      ctx.registerRpc({
        method: 'voice.capture.start',
        riskClass: 'admin',
        description: 'Start a local push-to-talk microphone capture session',
        inputSchema: z.object({
          backend: z.enum(['pw-record', 'parecord', 'arecord', 'ffmpeg', 'sox']).optional(),
          device: z.string().optional(),
          enableNoiseSuppression: z.boolean().optional(),
          maxDurationMs: z.number().int().min(1000).max(120000).optional(),
        }).optional(),
        handler: async (p) => svc.startCapture(p),
      });
      ctx.registerRpc({
        method: 'voice.capture.stop',
        riskClass: 'admin',
        description: 'Stop an active push-to-talk capture session and return WAV + silence/stderr diagnostics',
        inputSchema: z.object({ captureId: z.string().min(1) }),
        handler: async (p) => svc.stopCapture(p.captureId),
      });
      ctx.registerRpc({
        method: 'voice.capture.cancel',
        riskClass: 'admin',
        description: 'Cancel and clean up an active push-to-talk capture session',
        inputSchema: z.object({ captureId: z.string().min(1) }),
        handler: async (p) => ({ cancelled: await svc.cancelCapture(p.captureId) }),
      });
      ctx.registerRpc({
        method: 'voice.capture.backends',
        riskClass: 'admin',
        description: 'Discover available host audio capture backends (pw-record, parecord, arecord, ffmpeg, sox)',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ backends: discoverRecorderBackends() }),
      });
      ctx.registerRpc({
        method: 'voice.capture.noiseSuppressionSupport',
        riskClass: 'admin',
        description: 'Check embedded SpeexDSP 1.2.1 WASM noise-suppression support',
        inputSchema: z.object({}).optional(),
        handler: async () => noiseSuppressionSupport(),
      });
      ctx.registerRpc({
        method: 'voice.capture.diagnoseFailure',
        riskClass: 'admin',
        description: 'Diagnose a local audio recorder stderr message',
        inputSchema: z.object({ stderr: z.string() }),
        handler: async (p) => diagnoseRecorderFailure(p.stderr),
      });
      ctx.registerRpc({
        method: 'voice.spoken.stripMarkdown',
        riskClass: 'admin',
        description: 'Convert markdown text into clean spoken-turn prose',
        inputSchema: z.object({ text: z.string() }),
        handler: async (p) => ({ spoken: stripMarkdownForSpeech(p.text) }),
      });
      ctx.registerRpc({
        method: 'voice.spoken.start',
        riskClass: 'admin',
        description: 'Start a streaming spoken-turn TTS session',
        inputSchema: z.object({ voice: z.string().optional() }).optional(),
        handler: async (p) => ({ sessionId: svc.spokenSessions.start(p?.voice) }),
      });
      ctx.registerRpc({
        method: 'voice.spoken.push',
        riskClass: 'admin',
        description: 'Push a streaming text delta into an active spoken-turn session',
        inputSchema: z.object({ sessionId: z.string().min(1), delta: z.string().max(MAX_SPOKEN_DELTA_CHARS) }),
        handler: async (p) => ({ queuedChunks: await svc.spokenSessions.pushDelta(p.sessionId, p.delta) }),
      });
      ctx.registerRpc({
        method: 'voice.spoken.interrupt',
        riskClass: 'admin',
        description: 'Immediately barge-in / cancel an active spoken-turn synthesis session',
        inputSchema: z.object({ sessionId: z.string().min(1) }),
        handler: async (p) => ({ interrupted: svc.spokenSessions.interrupt(p.sessionId) }),
      });
      ctx.registerRpc({
        method: 'voice.spoken.finish',
        riskClass: 'admin',
        description: 'Flush remaining speech chunks and close a spoken-turn session',
        inputSchema: z.object({ sessionId: z.string().min(1) }),
        handler: async (p) => svc.spokenSessions.finish(p.sessionId),
      });
    },
    async dispose() {
      await service?.dispose();
      if (typeof serviceOrFactory === 'function') service = null;
    },
  });
}
