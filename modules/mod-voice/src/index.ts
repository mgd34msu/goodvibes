import { z } from 'zod';
import { defineModule, type GoodVibesModule } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';

export interface VoiceProviderStatus {
  readonly id: 'openai' | 'local-whisper' | 'local-piper';
  readonly supportsStt: boolean;
  readonly supportsTts: boolean;
  readonly available: boolean;
}

export type VoiceFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const MAX_AUDIO_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_JSON_RESPONSE_BYTES = 256 * 1024;
const MAX_AUDIO_INPUT_B64_CHARS = 1_500_000;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function validateProviderUrl(raw: string, label: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error(`${label} is empty`);
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`${label} must use http:// or https://`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Embedded URL credentials are not allowed in ${label}`);
  }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (
    host === '169.254.169.254'
    || host.startsWith('169.254.')
    || host.includes('169.254.')
    || host.includes('a9fe:')
    || host === 'metadata.google.internal'
    || host === 'metadata.goog'
    || host === 'metadata'
    || host === 'fd00:ec2::254'
  ) {
    throw new Error(`Blocked cloud metadata host in ${label}`);
  }
  return parsed.toString();
}

async function readBoundedBytes(resp: Response, maxBytes: number): Promise<Uint8Array> {
  if (!resp.body) return new Uint8Array(0);
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Voice provider response exceeded ${maxBytes} byte limit`);
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { combined.set(c, off); off += c.byteLength; }
  return combined;
}

export class VoiceService {
  constructor(
    private readonly fetchImpl: VoiceFetchLike = fetch,
    private readonly env: Readonly<Record<string, string | undefined>> = process.env,
  ) {}

  listProviders(): VoiceProviderStatus[] {
    return [
      { id: 'openai', supportsStt: true, supportsTts: true, available: Boolean(this.env['OPENAI_API_KEY']) },
      { id: 'local-whisper', supportsStt: true, supportsTts: false, available: Boolean(this.env['GOODVIBES_WHISPER_URL']?.trim()) },
      { id: 'local-piper', supportsStt: false, supportsTts: true, available: Boolean(this.env['GOODVIBES_PIPER_URL']?.trim()) },
    ];
  }

  async synthesize(input: { readonly text: string; readonly voice?: string | undefined; readonly provider?: 'openai' | 'local-piper' | undefined }): Promise<{ readonly mimeType: string; readonly audioBase64: string }> {
    const provider = input.provider ?? (this.env['GOODVIBES_PIPER_URL']?.trim() ? 'local-piper' : 'openai');
    if (provider === 'local-piper') {
      const rawUrl = this.env['GOODVIBES_PIPER_URL'];
      if (!rawUrl?.trim()) throw new Error('GOODVIBES_PIPER_URL is not configured');
      const url = validateProviderUrl(rawUrl, 'GOODVIBES_PIPER_URL');
      try {
        const resp = await this.fetchImpl(url, {
          method: 'POST',
          redirect: 'error',
          headers: { 'content-type': 'application/json' },
          signal: AbortSignal.timeout(30_000),
          body: JSON.stringify({ text: input.text, voice: input.voice ?? 'default' }),
        });
        if (!resp.ok) throw new Error(`Local Piper TTS failed: HTTP ${resp.status}`);
        const bytes = await readBoundedBytes(resp, MAX_AUDIO_RESPONSE_BYTES);
        return { mimeType: resp.headers.get('content-type') ?? 'audio/wav', audioBase64: Buffer.from(bytes).toString('base64') };
      } catch (err) {
        throw new Error(redactLocalText(err instanceof Error ? err.message : String(err)));
      }
    }
    const apiKey = this.env['OPENAI_API_KEY']?.trim();
    if (!apiKey) throw new Error('OPENAI_API_KEY is required for OpenAI TTS');
    const base = validateProviderUrl(this.env['OPENAI_BASE_URL']?.trim() || 'https://api.openai.com/v1', 'OPENAI_BASE_URL').replace(/\/$/, '');
    try {
      const resp = await this.fetchImpl(`${base}/audio/speech`, {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        signal: AbortSignal.timeout(30_000),
        body: JSON.stringify({ model: 'gpt-4o-mini-tts', voice: input.voice ?? 'alloy', input: input.text }),
      });
      if (!resp.ok) throw new Error(`OpenAI TTS failed: HTTP ${resp.status}`);
      const bytes = await readBoundedBytes(resp, MAX_AUDIO_RESPONSE_BYTES);
      return { mimeType: 'audio/mpeg', audioBase64: Buffer.from(bytes).toString('base64') };
    } catch (err) {
      throw new Error(redactLocalText(err instanceof Error ? err.message : String(err), [apiKey]));
    }
  }

  async transcribe(input: { readonly audioBase64: string; readonly mimeType?: string | undefined }): Promise<{ readonly text: string }> {
    const cleanB64 = input.audioBase64.replace(/\s+/g, '');
    if (!cleanB64 || cleanB64.length > MAX_AUDIO_INPUT_B64_CHARS || cleanB64.length % 4 !== 0 || !BASE64_RE.test(cleanB64)) {
      throw new Error('Invalid or oversized base64 audio payload');
    }
    const rawWhisper = this.env['GOODVIBES_WHISPER_URL']?.trim();
    if (rawWhisper) {
      const whisperUrl = validateProviderUrl(rawWhisper, 'GOODVIBES_WHISPER_URL');
      try {
        const resp = await this.fetchImpl(whisperUrl, {
          method: 'POST',
          redirect: 'error',
          headers: { 'content-type': 'application/json' },
          signal: AbortSignal.timeout(30_000),
          body: JSON.stringify({ audioBase64: cleanB64, mimeType: input.mimeType ?? 'audio/wav' }),
        });
        if (!resp.ok) throw new Error(`Local Whisper STT failed: HTTP ${resp.status}`);
        const bytes = await readBoundedBytes(resp, MAX_JSON_RESPONSE_BYTES);
        const json = JSON.parse(new TextDecoder().decode(bytes)) as { text?: unknown };
        return { text: redactLocalText(typeof json.text === 'string' ? json.text : '') };
      } catch (err) {
        throw new Error(redactLocalText(err instanceof Error ? err.message : String(err)));
      }
    }
    const apiKey = this.env['OPENAI_API_KEY']?.trim();
    if (apiKey) {
      const base = validateProviderUrl(this.env['OPENAI_BASE_URL']?.trim() || 'https://api.openai.com/v1', 'OPENAI_BASE_URL').replace(/\/$/, '');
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
        const bytes = await readBoundedBytes(resp, MAX_JSON_RESPONSE_BYTES);
        const json = JSON.parse(new TextDecoder().decode(bytes)) as { text?: unknown };
        return { text: redactLocalText(typeof json.text === 'string' ? json.text : '', [apiKey]) };
      } catch (err) {
        throw new Error(redactLocalText(err instanceof Error ? err.message : String(err), [apiKey]));
      }
    }
    throw new Error('Configure GOODVIBES_WHISPER_URL or OPENAI_API_KEY for speech transcription');
  }
}

export function createVoiceModule(service = new VoiceService()): GoodVibesModule {
  return defineModule({
    manifest: {
      id: 'mod-voice',
      name: 'Voice (STT / TTS)',
      version: '4.0.0-alpha.1',
      kind: 'tool-pack',
      description: 'Local & cloud speech-to-text and text-to-speech synthesis',
      capabilities: ['voice.providers', 'voice.synthesize', 'voice.transcribe'],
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
        description: 'Synthesize speech audio from text',
        inputSchema: z.object({
          text: z.string().trim().min(1).max(4096),
          voice: z.string().optional(),
          provider: z.enum(['openai', 'local-piper']).optional(),
        }),
        handler: async (p) => service.synthesize(p),
      });
      ctx.registerRpc({
        method: 'voice.transcribe',
        riskClass: 'network',
        description: 'Transcribe base64 audio to text',
        inputSchema: z.object({ audioBase64: z.string().min(1).max(MAX_AUDIO_INPUT_B64_CHARS), mimeType: z.string().optional() }),
        handler: async (p) => service.transcribe(p),
      });
    },
  });
}
