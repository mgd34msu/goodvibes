import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  cantBeRead,
  defineModule,
  joinSpoken,
  notEncrypted,
  notEntered,
  speechLanguage,
  speechRequests,
  spokenText,
  type BeginCall,
  type BegunCall,
  type EnteredKey,
  type GoodVibesModule,
  type OutsideKey,
  type SpeechVoice,
  type SpeechVoices,
} from '@goodvibes/contracts';
import { diagnoseRecorderFailure } from '@goodvibes/contracts/recorder-failure';
import { spokenLanguage } from '@goodvibes/contracts/text-language';
import { redactLocalText } from '@goodvibes/redaction';
import {
  assertSafeServiceBaseUrl,
  isAtHome,
  pinnedHttpRequestAnyAddress,
  readBoundedTextStrict,
  requestUntilSilent,
  resolveSafeServiceDestination,
  type DnsLookupFn,
  type ResolvedDestination,
} from '@goodvibes/sandbox';
import { noiseSuppressionSupport } from './capture/noise-suppression.ts';
import {
  PushToTalkSession,
  discoverRecorderBackends,
  validateAudioCaptureDevice,
  type PushToTalkResult,
  type RecorderBackendKind,
  type RecorderCommandSpec,
} from './capture/recorder.ts';
import { SpokenCalls, type ChatsOfCalls } from './calls.ts';
import { Recordings, samplesOf, type SoundWriter } from './capture/recordings.ts';
import { assertDone, PIPER, readSound, readTranscript, WHISPER, type SpokenSound } from './providers/answers.ts';
import {
  SAFE_VOICE_AUDIO_MIME_RE,
  audioFilenameForMimeType,
  isMp4,
  listAzureSpeechVoices,
  listElevenLabsVoices,
  listGoogleCloudVoices,
  synthesizeAzureSpeech,
  synthesizeElevenLabs,
  synthesizeGemini,
  synthesizeGoogleCloud,
  transcribeAzureSpeech,
  transcribeDeepgram,
  transcribeGoogleCloud,
  whisperLanguage,
} from './providers/cloud-providers.ts';
import { mayKeepConnection } from './providers/kept-connections.ts';
import { OPENAI_SPEECH_MODEL, OPENAI_VOICES, SpeechSockets, synthesizeOpenAiSpeech, type SpeechSocketFactory } from './providers/openai-speech.ts';
import { oggOpusParts } from './providers/opus.ts';
import { piperVoiceFor, readPiperVoices, type PiperVoices } from './providers/piper-voices.ts';
import { piperVoice, voicesByName, voicesOfServer } from './providers/voice-lists.ts';
import { NoSpeechServiceError, NoVoiceError, serviceVoice, type ServiceVoice, type SpeechService } from './providers/voices.ts';
import {
  MAX_SPOKEN_DELTA_CHARS,
  MAX_SPOKEN_SESSION_CHARS,
  StreamingVoiceSessionManager,
  stripMarkdownForSpeech,
  VOICE_SWITCHED_OFF,
  type SpokenTurnStatus,
} from './spoken-turn.ts';

export * from './calls.ts';
export * from './capture/noise-suppression.ts';
export * from './capture/recorder.ts';
export * from './capture/recordings.ts';
export * from './providers/cloud-providers.ts';
export * from './spoken-turn.ts';

export interface VoiceProviderStatus {
  readonly id: 'openai' | 'elevenlabs' | 'deepgram' | 'google' | 'azure' | 'local-whisper' | 'local-piper';
  readonly supportsStt: boolean;
  readonly supportsTts: boolean;
  readonly available: boolean;
}

export interface VoiceCaptureStatus {
  readonly active: boolean;
  readonly backend: RecorderBackendKind | null;
  readonly noiseSuppressionSupported: boolean;
  readonly activeSessionId: string | null;
  readonly startedAt: number | null;
}

export type VoiceFetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

interface ServiceRequestInit {
  readonly headers?: Record<string, string> | undefined;
  readonly body?: string | Uint8Array<ArrayBuffer> | undefined;
  readonly formData?: FormData | undefined;
  readonly signal: AbortSignal;
  /** For a computer that may need long before its answer begins: waits for as long as the connection stands. */
  readonly isOpenEnded?: boolean | undefined;
}

export type SttProvider = 'openai' | 'deepgram' | 'google' | 'azure' | 'local-whisper';

/** What Piper says of its voices. */
const MAX_VOICE_LIST_BYTES = 4 * 1024 * 1024;
/** Google takes 5,000 bytes at once, which can be less than 1,700 characters, and Azure speaks for ten minutes at most. */
const REQUEST_CHARS = 1_600;
const MAX_CONCURRENT_CAPTURES = 4;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const SAFE_VOICE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:@ -]{0,127}$/;
/**
 * External secret references: any non-http(s) URI scheme (`op://`, `vault://`, `aws-sm://`,
 * `secret://`, `goodvibes://`, etc.) or `env:` / `file:` secret refs.
 */
const EXTERNAL_SECRET_REF_RE = /^(?:(?!https?:\/\/)[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;
/**
 * Strict unresolved secret-ref guard for API keys / non-URL secret values: rejects ANY URI scheme
 * (including `http://`/`https://` and custom external schemes) as well as `env:` / `file:` refs.
 */
const UNRESOLVED_SECRET_REF_RE = /(?:^|[\s=,;:'"])(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:env|file):)/i;
const URL_CONFIG_KEYS = new Set(['OPENAI_BASE_URL', 'GOODVIBES_WHISPER_URL', 'GOODVIBES_PIPER_URL']);

function failClosedSecretValue(raw: string | undefined, isUrlKey = false): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return undefined;
  if (isUrlKey) {
    if (EXTERNAL_SECRET_REF_RE.test(trimmed)) return undefined;
    return trimmed;
  }
  if (UNRESOLVED_SECRET_REF_RE.test(trimmed)) return undefined;
  return trimmed;
}

async function resolveProviderDestination(
  raw: string,
  label: string,
  fetchImpl: VoiceFetchLike,
  dnsLookupFn?: DnsLookupFn,
  signal?: AbortSignal,
): Promise<ResolvedDestination> {
  const opts = { allowQuery: true, preserveTrailingSlash: true } as const;
  if (fetchImpl === fetch || dnsLookupFn) {
    return resolveSafeServiceDestination(raw, label, {
      ...opts,
      ...(dnsLookupFn ? { dnsLookupFn } : {}),
      signal,
    });
  }
  return { url: new URL(assertSafeServiceBaseUrl(raw, label, opts)), addresses: [] };
}

/** OpenAI itself or a server like it, which can be one at home. A key goes out unencrypted only there. */
async function resolveOpenAiDestination(raw: string, fetchImpl: VoiceFetchLike, dnsLookupFn?: DnsLookupFn, signal?: AbortSignal): Promise<ResolvedDestination> {
  const dest = await resolveProviderDestination(raw, 'OPENAI_BASE_URL', fetchImpl, dnsLookupFn, signal);
  if (dest.url.protocol === 'http:' && !isAtHome(dest)) throw new Error(notEncrypted('OPENAI_API_KEY', dest.url.hostname));
  return dest;
}

export type VoiceTtsProvider = SpeechService | 'local-piper';

/** When none is chosen, the first one that is set up speaks. */
const TTS_PROVIDERS = ['local-piper', 'elevenlabs', 'google', 'azure', 'openai'] as const satisfies readonly VoiceTtsProvider[];

/** Also its addresses for one part of the world ("eu.api.openai.com"). */
const isOpenAiItself = (url: URL): boolean => /(?:^|\.)api\.openai\.com$/.test(url.hostname);

/** Another server at the address for OpenAI goes by its host. */
const OPENAI = 'OpenAI';

const textOf = (answer: { readonly text?: unknown }): unknown => answer.text;

const thereAreNoChats = (): never => { throw new Error('There are no chats here to call'); };
const NO_CHATS: ChatsOfCalls = { send: async () => thereAreNoChats(), follow: thereAreNoChats };

/** Speaks a text in as many requests as the service needs for it. The sounds are MP3, of which one may follow the other. */
async function inRequests(text: string, speak: (part: string) => Promise<SpokenSound>): Promise<SpokenSound> {
  const parts = speechRequests(text, REQUEST_CHARS);
  if (parts.length <= 1) return speak(text);
  const sounds: SpokenSound[] = [];
  for (const part of parts) sounds.push(await speak(part));
  return { mimeType: sounds[0]!.mimeType, audioBase64: Buffer.concat(sounds.map((sound) => Buffer.from(sound.audioBase64, 'base64'))).toString('base64') };
}

function normalizeVoiceTtsProvider(raw?: string): VoiceTtsProvider | undefined {
  const trimmed = raw?.trim().toLowerCase();
  if (
    trimmed === 'openai'
    || trimmed === 'elevenlabs'
    || trimmed === 'google'
    || trimmed === 'azure'
    || trimmed === 'local-piper'
  ) {
    return trimmed;
  }
  return undefined;
}

/** A recording with the microphone of this computer. */
interface Capture {
  readonly session: PushToTalkSession;
  /** From the first sound on. */
  sound?: SoundWriter | undefined;
  readonly isTimed: boolean;
  backend: RecorderBackendKind | null;
  startedAt: number | null;
  /** It has ended, or is about to. */
  result?: Promise<PushToTalkResult> | undefined;
  /** Why, when it was not the recorder. */
  endedBecause?: string | undefined;
}

export interface StoppedCapture extends PushToTalkResult {
  /** The whole sound, for whoever doesn't want it to stay here. */
  readonly wavBase64?: string | undefined;
  /** For `transcribe`. Missing when nothing was said. */
  readonly recordingId?: string | undefined;
}

export class VoiceService {
  readonly spokenSessions: StreamingVoiceSessionManager;
  readonly recordings: Recordings;
  readonly calls: SpokenCalls;
  private readonly captures = new Map<string, Capture>();
  private readonly extraSecrets?: (() => readonly string[]) | undefined;
  private disposeController = new AbortController();
  private disposed = false;
  /** What the local Piper server has said, `voices` only when it knows how to. */
  private piperVoices: { readonly url: string; readonly voices: PiperVoices | undefined } | undefined;
  private readonly speechSockets = new SpeechSockets();

  constructor(
    private readonly fetchImpl: VoiceFetchLike = fetch,
    private readonly env: Readonly<Record<string, string | undefined>> = process.env,
    extraSecrets?: () => readonly string[],
    private readonly createCaptureSession?: (options: ConstructorParameters<typeof PushToTalkSession>[0]) => PushToTalkSession,
    private readonly dnsLookupFn?: DnsLookupFn,
    private readonly secretResolver?: (key: string) => string | undefined,
    private readonly secretResolverAsync?: (key: string) => Promise<string | undefined>,
    private readonly vaultSecretResolverAsync?: (key: string) => Promise<string | undefined>,
    private readonly hasVaultKey?: (key: string) => boolean,
    /** The language chosen in the voice settings. */
    private readonly chosenLanguage?: () => unknown,
    private readonly socketFactory?: SpeechSocketFactory,
    /** Where dictations are kept, who is told what becomes of them, and which device calls. */
    kept: {
      readonly dir?: string | undefined;
      readonly onChange?: (() => void) | undefined;
      readonly device?: (() => string) | undefined;
      readonly hasOnlyItsOwn?: (() => boolean) | undefined;
    } = {},
    /** What is known of a key that another password manager keeps, without waiting for that one. */
    private readonly outsideKey?: (key: string) => OutsideKey | undefined,
    /** The chats that can be called. */
    chats: ChatsOfCalls = NO_CHATS,
  ) {
    this.recordings = new Recordings(kept.dir, async (part) => (await this.soundToText(part)).text, kept.onChange, kept.device, kept.hasOnlyItsOwn);
    this.extraSecrets = extraSecrets;
    const validateSpokenProvider = (raw?: string): VoiceTtsProvider | undefined => {
      if (raw === undefined) return undefined;
      const trimmed = raw.trim().toLowerCase();
      if (!trimmed || trimmed === 'auto') return undefined;
      const normalized = normalizeVoiceTtsProvider(trimmed);
      if (!normalized) {
        throw new Error(
          `GoodVibes can't read aloud with "${raw}". It can with openai, elevenlabs, google, azure and local-piper; auto takes the first one that is set up.`,
        );
      }
      return normalized;
    };
    this.spokenSessions = new StreamingVoiceSessionManager(
      (text, voice, provider, signal, about) => {
        const resolvedProvider = validateSpokenProvider(provider);
        return this.synthesize({
          text,
          ...(voice ? { voice } : {}),
          ...(resolvedProvider ? { provider: resolvedProvider } : {}),
          ...(signal ? { signal } : {}),
          language: about?.language,
          message: about?.message,
        });
      },
      {
        assertActive: () => this.assertNotDisposed(),
        validateProvider: validateSpokenProvider,
      },
    );
    this.calls = new SpokenCalls({
      writeDown: async (sound) => (await this.soundToText(sound)).text,
      readAloud: ({ provider, ...piece }) => this.synthesize({ ...piece, provider: validateSpokenProvider(provider) }),
      languageOf: (text, ofPerson) => spokenLanguage(text, text, this.languagesOfPerson(ofPerson)).tag,
      keep: (pcm, language) => {
        const id = `call_${randomUUID()}`;
        this.recordings.begin(id, language);
        const sound = this.recordings.soundInto(id);
        sound.write(samplesOf(pcm));
        sound.end();
        this.recordings.end(id);
      },
      device: kept.device ?? ((): string => 'owner'),
      chats,
    });
  }

  /** A call is begun, or taken up again. */
  async startCall(call: BeginCall): Promise<BegunCall> {
    this.assertNotDisposed();
    this.calls.start(call);
    const services = await this.listProvidersAsync();
    return {
      writesDown: services.some(({ supportsStt, available }) => supportsStt && available),
      readsAloud: services.some(({ supportsTts, available }) => supportsTts && available),
    };
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new Error('The voice module is turned off');
    }
  }

  /** Re-arm a reused VoiceService instance when mod-voice is re-enabled after dispose(). */
  reopen(): void {
    if (!this.disposed) return;
    this.disposed = false;
    this.disposeController = new AbortController();
  }

  private async resolveExternalRefAsync(raw: string | undefined, isUrlKey = false): Promise<string | undefined> {
    const trimmed = raw?.trim();
    if (!trimmed) return undefined;
    if (EXTERNAL_SECRET_REF_RE.test(trimmed)) {
      const resolver = this.secretResolverAsync ?? this.vaultSecretResolverAsync;
      // Whoever asked for it says what is missing, and why it was refused.
      const resolved = (await resolver?.(trimmed).catch(() => undefined))?.trim();
      return failClosedSecretValue(resolved, isUrlKey);
    }
    return failClosedSecretValue(trimmed, isUrlKey);
  }

  private async lookupVaultDetailedAsync(
    key: string,
    isUrlKey = URL_CONFIG_KEYS.has(key),
  ): Promise<{ readonly present: boolean; readonly value: string | undefined }> {
    const presentInVault = Boolean(this.hasVaultKey?.(key));
    if (this.vaultSecretResolverAsync) {
      const raw = (await this.vaultSecretResolverAsync(key))?.trim();
      if (raw) {
        const resolved = await this.resolveExternalRefAsync(raw, isUrlKey);
        return { present: true, value: resolved };
      }
    }
    const syncRaw = this.secretResolver?.(key)?.trim();
    if (syncRaw) {
      const resolved = await this.resolveExternalRefAsync(syncRaw, isUrlKey);
      return { present: true, value: resolved };
    }
    if (!this.vaultSecretResolverAsync && this.secretResolverAsync) {
      const rawAsync = (await this.secretResolverAsync(key))?.trim();
      if (rawAsync) {
        const resolved = await this.resolveExternalRefAsync(rawAsync, isUrlKey);
        return { present: true, value: resolved };
      }
    }
    if (presentInVault) {
      return { present: true, value: undefined };
    }
    return { present: false, value: undefined };
  }

  private lookupEnv(key: string): string | undefined {
    const isUrlKey = URL_CONFIG_KEYS.has(key);
    return failClosedSecretValue(this.env[key], isUrlKey);
  }

  private async lookupEnvAsync(key: string): Promise<string | undefined> {
    const isUrlKey = URL_CONFIG_KEYS.has(key);
    return this.resolveExternalRefAsync(this.env[key], isUrlKey);
  }

  private lookup(key: string): string | undefined {
    const isUrlKey = URL_CONFIG_KEYS.has(key);
    const presentInVault = Boolean(this.hasVaultKey?.(key));
    const syncVaultRaw = this.secretResolver?.(key)?.trim();
    if (syncVaultRaw) {
      return failClosedSecretValue(syncVaultRaw, isUrlKey);
    }
    if (presentInVault) {
      return undefined;
    }
    return this.lookupEnv(key);
  }

  private async lookupAsync(key: string): Promise<string | undefined> {
    const isUrlKey = URL_CONFIG_KEYS.has(key);
    const vault = await this.lookupVaultDetailedAsync(key, isUrlKey);
    return vault.present ? vault.value : this.lookupEnvAsync(key);
  }

  /** Why none of these keys gave anything: what is set can't be read, or nothing is set. */
  private async nothingFor(...keys: readonly [string, ...string[]]): Promise<Error> {
    for (const key of keys) {
      if (this.env[key]?.trim() || (await this.lookupVaultDetailedAsync(key, URL_CONFIG_KEYS.has(key))).present) return this.unreadable(key);
    }
    return new Error(notEntered(keys[0]));
  }

  private unreadable(key: string): Error {
    const problem = this.outsideKey?.(key)?.problem;
    return new Error(problem ? `${cantBeRead(key)} ${problem}` : cantBeRead(key));
  }

  private async enteredAsync(key: string): Promise<EnteredKey> {
    const { present, value } = await this.lookupVaultDetailedAsync(key);
    if (present && !value) throw this.unreadable(key);
    return present ? { value, isSaved: true } : { value: await this.lookupEnvAsync(key), isSaved: false };
  }

  private async resolveOpenAiConfigAsync(): Promise<{ readonly apiKey: string; readonly baseUrl: string }> {
    const key = await this.enteredAsync('OPENAI_API_KEY');
    if (!key.value) throw await this.nothingFor('OPENAI_API_KEY');
    const address = await this.enteredAsync('OPENAI_BASE_URL');
    if (!address.value && this.env['OPENAI_BASE_URL']?.trim()) throw this.unreadable('OPENAI_BASE_URL');
    return { apiKey: key.value, baseUrl: address.value ?? 'https://api.openai.com/v1' };
  }

  private async postServiceEndpoint(dest: ResolvedDestination, pathSuffix: string, init: ServiceRequestInit): Promise<Response> {
    const targetUrl = pathSuffix
      ? new URL(`${dest.url.origin}${dest.url.pathname.replace(/\/$/, '')}${pathSuffix}${dest.url.search}`)
      : dest.url;
    return this.requestService('POST', targetUrl, dest, init);
  }

  /** `targetUrl` is at the host of `dest`. */
  private async requestService(method: 'GET' | 'POST', targetUrl: URL, dest: ResolvedDestination, init: ServiceRequestInit): Promise<Response> {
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
        method,
        headers,
        ...(body !== undefined ? { body } : {}),
        signal: init.signal,
        isOpenEnded: init.isOpenEnded,
        keepsConnection: mayKeepConnection(),
      });
      if (resp.status >= 300 && resp.status < 400) {
        await resp.body?.cancel().catch(() => {});
        throw new Error(`${dest.url.origin} sends on to another address, which GoodVibes does not follow.`);
      }
      return resp;
    }
    return this.fetchImpl(targetUrl.toString(), {
      method,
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

  async listProvidersAsync(): Promise<VoiceProviderStatus[]> {
    this.assertNotDisposed();
    /** The list does not wait for another password manager: its key counts as there until that one says it does not give it. */
    const isThere = async (key: string): Promise<boolean> => {
      const kept = this.outsideKey?.(key);
      return kept ? kept.problem === undefined : Boolean(await this.lookupAsync(key));
    };
    const [openai, elevenlabs, deepgram, gSpeech, gApi, azKey, azReg, whisper, piper] = await Promise.all([
      isThere('OPENAI_API_KEY'),
      isThere('ELEVENLABS_API_KEY'),
      isThere('DEEPGRAM_API_KEY'),
      isThere('GOOGLE_CLOUD_SPEECH_API_KEY'),
      isThere('GOOGLE_API_KEY'),
      isThere('AZURE_SPEECH_KEY'),
      isThere('AZURE_SPEECH_REGION'),
      isThere('GOODVIBES_WHISPER_URL'),
      isThere('GOODVIBES_PIPER_URL'),
    ]);
    return [
      { id: 'openai', supportsStt: true, supportsTts: true, available: openai },
      { id: 'elevenlabs', supportsStt: false, supportsTts: true, available: elevenlabs },
      { id: 'deepgram', supportsStt: true, supportsTts: false, available: deepgram },
      { id: 'google', supportsStt: true, supportsTts: true, available: gSpeech || gApi },
      { id: 'azure', supportsStt: true, supportsTts: true, available: azKey && azReg },
      { id: 'local-whisper', supportsStt: true, supportsTts: false, available: whisper },
      { id: 'local-piper', supportsStt: false, supportsTts: true, available: piper },
    ];
  }

  private scrub(text: string, ...additional: Array<string | undefined>): string {
    const extra = [...(this.extraSecrets?.() ?? []), ...additional.filter((s): s is string => Boolean(s))];
    return redactLocalText(text, extra.length > 0 ? extra : undefined);
  }

  /**
   * Without a voice, the service speaks with one for the language of the text. When it has none, another one that is set
   * up speaks, and when none of them can, this ends with a `NoVoiceError`. `language` is that of the browser, `message`
   * what is spoken up to the end of `text` when that is a piece.
   */
  async synthesize(input: {
    readonly text: string;
    readonly voice?: string | undefined;
    readonly provider?: VoiceTtsProvider | 'auto' | undefined;
    readonly language?: string | undefined;
    readonly message?: string | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<{ readonly mimeType: string; readonly audioBase64: string }> {
    this.assertNotDisposed();
    if (input.signal?.aborted) {
      throw new Error('Voice synthesis aborted');
    }
    const text = spokenText(input.text).trim() || input.text;
    const opSignal = input.signal
      ? AbortSignal.any([this.disposeController.signal, input.signal])
      : this.disposeController.signal;
    if (input.voice !== undefined) {
      const trimmedVoice = input.voice.trim();
      if (!trimmedVoice || trimmedVoice.length > 128 || !SAFE_VOICE_NAME_RE.test(trimmedVoice)) {
        throw new Error('This is not the name of a voice');
      }
    }

    const chosen = input.provider === 'auto' ? undefined : input.provider;
    const service = chosen ?? await this.firstSetUpAsync(TTS_PROVIDERS);
    this.assertNotDisposed();
    if (!service) throw new NoSpeechServiceError('reading aloud');
    if (opSignal.aborted) {
      throw new Error('Voice synthesis aborted');
    }
    // The settings stored OpenAI's "alloy" when the field was left empty. No other service has a voice of that name.
    const voice = input.voice?.trim().toLowerCase() === 'alloy' ? undefined : input.voice?.trim();
    const { tag, isAssumed } = spokenLanguage(text, input.message ?? text, this.languagesOfPerson(input.language));
    if (voice !== undefined) {
      // One voice of ElevenLabs speaks every language, as far as the model knows it.
      const model = service === 'elevenlabs' ? serviceVoice(service, tag)?.model : undefined;
      return this.speakWith(service, { name: voice, model }, text, opSignal);
    }
    const own = await this.voiceForAsync(service, tag, opSignal)
      ?? (!isAssumed ? undefined : service === 'local-piper' ? {} : serviceVoice(service, 'en-US'));
    if (own) return this.speakWith(service, own, text, opSignal);
    // What is spoken on this computer because the person chose so doesn't leave it.
    if (chosen === 'local-piper') throw new NoVoiceError(tag, 'Local Piper');
    for (const other of TTS_PROVIDERS) {
      if (other === service || !(await this.isSetUpAsync(other))) continue;
      const found = await this.voiceForAsync(other, tag, opSignal);
      if (found) return this.speakWith(other, found, text, opSignal);
    }
    throw new NoVoiceError(tag);
  }

  private async isSetUpAsync(service: VoiceTtsProvider): Promise<boolean> {
    switch (service) {
      case 'local-piper': return Boolean(await this.lookupAsync('GOODVIBES_PIPER_URL'));
      case 'elevenlabs': return Boolean(await this.lookupAsync('ELEVENLABS_API_KEY'));
      case 'google': return Boolean((await this.lookupAsync('GOOGLE_CLOUD_SPEECH_API_KEY')) || (await this.lookupAsync('GOOGLE_API_KEY')));
      case 'azure': return Boolean((await this.lookupAsync('AZURE_SPEECH_KEY')) && (await this.lookupAsync('AZURE_SPEECH_REGION')));
      case 'openai': return Boolean(await this.lookupAsync('OPENAI_API_KEY'));
    }
  }

  private async firstSetUpAsync(services: readonly VoiceTtsProvider[]): Promise<VoiceTtsProvider | undefined> {
    for (const service of services) if (await this.isSetUpAsync(service)) return service;
    return undefined;
  }

  /** What a service speaks a language with, or nothing when it has no voice for it. */
  private async voiceForAsync(service: VoiceTtsProvider, tag: string, signal: AbortSignal): Promise<ServiceVoice | undefined> {
    if (service === 'local-piper') return this.localVoiceAsync(tag, signal);
    const found = serviceVoice(service, tag);
    if (found || service !== 'openai') return found;
    // A server that is only like OpenAI's may read more languages.
    const baseUrl = await this.lookupAsync('OPENAI_BASE_URL');
    return baseUrl && URL.canParse(baseUrl) && !isOpenAiItself(new URL(baseUrl)) ? {} : undefined;
  }

  private async localVoiceAsync(tag: string, signal: AbortSignal): Promise<ServiceVoice | undefined> {
    const url = await this.lookupAsync('GOODVIBES_PIPER_URL');
    if (!url) return {};
    if (this.piperVoices?.url === url) {
      const { voices } = this.piperVoices;
      const known = voices ? piperVoiceFor(voices, tag) : {};
      if (known) return known;
    }
    let voices: PiperVoices | undefined;
    try {
      // Not asked yet, or a voice may have been added since.
      voices = await this.readLocalVoices(url, signal);
    } catch {
      return {}; // The server doesn't answer. Reading aloud says why.
    }
    return voices ? piperVoiceFor(voices, tag) : {};
  }

  /** Nothing when the server doesn't know how to say which it has. */
  private async readLocalVoices(url: string, signal: AbortSignal): Promise<PiperVoices | undefined> {
    const dest = await resolveProviderDestination(url, 'GOODVIBES_PIPER_URL', this.fetchImpl, this.dnsLookupFn, signal);
    const read = async (name: string): Promise<unknown> => {
      const resp = await requestUntilSilent(PIPER, (within) => this.requestService('GET', new URL(name, dest.url), dest, { signal: within }), signal);
      const answer = await readBoundedTextStrict(resp, MAX_VOICE_LIST_BYTES, 'The list of voices');
      try {
        return resp.ok ? JSON.parse(answer) : undefined;
      } catch {
        return undefined; // Another kind of server
      }
    };    const [ofVoices, ofInfo] = await Promise.all([read('voices'), read('info')]);
    const voices = readPiperVoices(ofVoices, ofInfo);
    this.piperVoices = { url, voices };
    return voices;
  }

  /** The voices of a service that is set up, to choose one from. */
  async listVoices(service: VoiceTtsProvider, given?: AbortSignal): Promise<SpeechVoices> {
    this.assertNotDisposed();
    const signal = AbortSignal.any([this.disposeController.signal, ...(given ? [given] : [])]);
    const access = { fetchImpl: this.fetchImpl, dnsLookupFn: this.dnsLookupFn, signal };
    switch (service) {
      case 'elevenlabs': {
        const apiKey = await this.lookupAsync('ELEVENLABS_API_KEY');
        if (!apiKey) throw await this.nothingFor('ELEVENLABS_API_KEY');
        return { voices: await listElevenLabsVoices(apiKey, access), areAll: true };
      }
      case 'google': {
        const apiKey = (await this.lookupAsync('GOOGLE_CLOUD_SPEECH_API_KEY')) ?? (await this.lookupAsync('GOOGLE_API_KEY'));
        if (!apiKey) throw await this.nothingFor('GOOGLE_CLOUD_SPEECH_API_KEY', 'GOOGLE_API_KEY');
        return { voices: await listGoogleCloudVoices(apiKey, access), areAll: true };
      }
      case 'azure': {
        const apiKey = await this.lookupAsync('AZURE_SPEECH_KEY');
        const region = await this.lookupAsync('AZURE_SPEECH_REGION');
        if (!apiKey || !region) throw await this.nothingFor(apiKey ? 'AZURE_SPEECH_REGION' : 'AZURE_SPEECH_KEY');
        return { voices: await listAzureSpeechVoices(apiKey, region, access), areAll: true };
      }
      case 'local-piper': {
        const url = await this.lookupAsync('GOODVIBES_PIPER_URL');
        if (!url) throw await this.nothingFor('GOODVIBES_PIPER_URL');
        const found = await this.readLocalVoices(url, signal);
        return { voices: found?.voices.map(piperVoice) ?? [], areAll: found !== undefined };
      }
      case 'openai': {
        const { apiKey, baseUrl } = await this.resolveOpenAiConfigAsync();
        const dest = await resolveOpenAiDestination(baseUrl, this.fetchImpl, this.dnsLookupFn, signal);
        if (isOpenAiItself(dest.url)) return { voices: voicesByName(OPENAI_VOICES), areAll: true };
        return { voices: await this.voicesOfOwnServer(dest, apiKey, signal), areAll: false };
      }
    }
  }

  /** Some of the servers that are like OpenAI's say which voices they have. The others at least answer. */
  private async voicesOfOwnServer(dest: ResolvedDestination, apiKey: string, signal: AbortSignal): Promise<readonly SpeechVoice[]> {
    const url = new URL(`${dest.url.origin}${dest.url.pathname.replace(/\/$/, '')}/audio/voices${dest.url.search}`);
    try {
      const resp = await requestUntilSilent(dest.url.host, (within) => (
        this.requestService('GET', url, dest, { headers: { authorization: `Bearer ${apiKey}` }, signal: within })
      ), signal);
      const answer = await readBoundedTextStrict(resp, MAX_VOICE_LIST_BYTES, 'The list of voices');
      if (!resp.ok) return [];
      try {
        return voicesOfServer(JSON.parse(answer));
      } catch {
        return [];
      }
    } catch (err) {
      throw new Error(this.scrub(err instanceof Error ? err.message : String(err), apiKey));
    }
  }

  /** Without a name in `voice` the service speaks with its own one. */
  private async speakWith(
    provider: VoiceTtsProvider,
    voice: ServiceVoice,
    text: string,
    opSignal: AbortSignal,
  ): Promise<SpokenSound> {
    if (provider === 'elevenlabs') {
      const apiKey = await this.lookupAsync('ELEVENLABS_API_KEY');
      this.assertNotDisposed();
      if (opSignal.aborted) throw new Error('Voice synthesis aborted');
      if (!apiKey) throw await this.nothingFor('ELEVENLABS_API_KEY');
      try {
        return await synthesizeElevenLabs({
          apiKey,
          text,
          voiceId: voice.name,
          modelId: voice.model,
          fetchImpl: this.fetchImpl,
          dnsLookupFn: this.dnsLookupFn,
          signal: opSignal,
        });
      } catch (err) {
        throw new Error(this.scrub(err instanceof Error ? err.message : String(err), apiKey));
      }
    }

    if (provider === 'google') {
      const apiKey = (await this.lookupAsync('GOOGLE_CLOUD_SPEECH_API_KEY')) ?? (await this.lookupAsync('GOOGLE_API_KEY'));
      this.assertNotDisposed();
      if (opSignal.aborted) throw new Error('Voice synthesis aborted');
      if (!apiKey) throw await this.nothingFor('GOOGLE_CLOUD_SPEECH_API_KEY', 'GOOGLE_API_KEY');
      if (voice.model) {
        // A key made for speech alone may not be let in here.
        const ofGemini = (await this.lookupAsync('GEMINI_API_KEY')) ?? (await this.lookupAsync('GOOGLE_API_KEY')) ?? apiKey;
        const { fetchImpl, dnsLookupFn } = this;
        return synthesizeGemini({ apiKey: ofGemini, model: voice.model, text, fetchImpl, dnsLookupFn, signal: opSignal });
      }
      try {
        return await inRequests(text, (part) => synthesizeGoogleCloud({
          apiKey,
          text: part,
          voiceName: voice.name,
          languageCode: voice.languageCode,
          fetchImpl: this.fetchImpl,
          dnsLookupFn: this.dnsLookupFn,
          signal: opSignal,
        }));
      } catch (err) {
        throw new Error(this.scrub(err instanceof Error ? err.message : String(err), apiKey));
      }
    }

    if (provider === 'azure') {
      const apiKey = await this.lookupAsync('AZURE_SPEECH_KEY');
      const region = await this.lookupAsync('AZURE_SPEECH_REGION');
      this.assertNotDisposed();
      if (opSignal.aborted) throw new Error('Voice synthesis aborted');
      if (!apiKey || !region) throw await this.nothingFor(apiKey ? 'AZURE_SPEECH_REGION' : 'AZURE_SPEECH_KEY');
      try {
        return await inRequests(text, (part) => synthesizeAzureSpeech({
          apiKey,
          region,
          text: part,
          voiceName: voice.name,
          fetchImpl: this.fetchImpl,
          dnsLookupFn: this.dnsLookupFn,
          signal: opSignal,
        }));
      } catch (err) {
        throw new Error(this.scrub(err instanceof Error ? err.message : String(err), apiKey));
      }
    }

    if (provider === 'local-piper') {
      const rawUrl = await this.lookupAsync('GOODVIBES_PIPER_URL');
      this.assertNotDisposed();
      if (opSignal.aborted) throw new Error('Voice synthesis aborted');
      if (!rawUrl) throw await this.nothingFor('GOODVIBES_PIPER_URL');
      const dest = await resolveProviderDestination(rawUrl, 'GOODVIBES_PIPER_URL', this.fetchImpl, this.dnsLookupFn, opSignal);
      this.assertNotDisposed();
      if (opSignal.aborted) throw new Error('Voice synthesis aborted');
      try {
        const resp = await this.postServiceEndpoint(dest, '', {
          headers: { 'content-type': 'application/json' },
          signal: opSignal,
          isOpenEnded: true,
          body: JSON.stringify({ text, voice: voice.name ?? 'default' }),
        });
        return await readSound(PIPER, resp, 'audio/wav', text);
      } catch (err) {
        throw new Error(this.scrub(err instanceof Error ? err.message : String(err)));
      }
    }

    const { apiKey, baseUrl } = await this.resolveOpenAiConfigAsync();
    this.assertNotDisposed();
    if (opSignal.aborted) throw new Error('Voice synthesis aborted');
    const openaiDest = await resolveOpenAiDestination(baseUrl, this.fetchImpl, this.dnsLookupFn, opSignal);
    this.assertNotDisposed();
    if (opSignal.aborted) throw new Error('Voice synthesis aborted');
    try {
      if (isOpenAiItself(openaiDest.url)) {
        return await synthesizeOpenAiSpeech({
          apiKey,
          baseUrl: openaiDest.url,
          text,
          voiceName: voice.name,
          signal: opSignal,
          socketFactory: this.socketFactory,
          sockets: this.speechSockets,
          whyRefused: () => this.whyNoSpeech(openaiDest, apiKey, opSignal),
        });
      }
      const { host } = openaiDest.url;
      // A server of one's own may be slow, and sends nothing before it has read the text.
      const resp = await this.postServiceEndpoint(openaiDest, '/audio/speech', {
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        signal: opSignal,
        isOpenEnded: true,
        body: JSON.stringify({ model: 'gpt-4o-mini-tts', voice: voice.name ?? 'alloy', input: text }),
      });
      return await readSound(host, resp, 'audio/mpeg', text);
    } catch (err) {
      throw new Error(this.scrub(err instanceof Error ? err.message : String(err), apiKey));
    }
  }

  /** OpenAI refused the connection it speaks over. That says nothing more; a plain question with the same key for the same model does. */
  private async whyNoSpeech(dest: ResolvedDestination, apiKey: string, signal: AbortSignal): Promise<Error> {
    const url = new URL(`${dest.url.origin}${dest.url.pathname.replace(/\/$/, '')}/models/${OPENAI_SPEECH_MODEL}`);
    const resp = await requestUntilSilent(OPENAI, (within) => (
      this.requestService('GET', url, dest, { headers: { authorization: `Bearer ${apiKey}` }, signal: within })
    ), signal);
    await assertDone(OPENAI, resp);
    await resp.body?.cancel().catch(() => {});
    return new Error('OpenAI takes the key and has the model, but refused the connection it speaks over. Try again later.');
  }

  /** The language this computer is set to. */
  private languageHere(): string | undefined {
    return speechLanguage(this.env['LC_ALL'] || this.env['LC_MESSAGES'] || this.env['LANG']);
  }

  /** The languages the person uses: the one chosen in the settings, that of the browser, and that of this computer. */
  private languagesOfPerson(ofBrowser: string | undefined): readonly string[] {
    const languages = [speechLanguage(this.chosenLanguage?.()), speechLanguage(ofBrowser), this.languageHere()];
    return [...new Set(languages.filter((language) => language !== undefined))];
  }

  /** Writes down a kept recording, however long it is, or a short sound. The text of a recording is there until it is thrown away. */
  async transcribe(input: {
    readonly recordingId?: string | undefined;
    readonly audioBase64?: string | undefined;
    readonly mimeType?: string | undefined;
    readonly provider?: 'auto' | SttProvider | undefined;
    readonly language?: string | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<{ readonly text: string }> {
    this.assertNotDisposed();
    const { recordingId, audioBase64, signal } = input;
    if (recordingId !== undefined) {
      if (this.captures.has(recordingId) && this.recordings.isForCaller(recordingId)) await this.endCapture(recordingId);
      signal?.throwIfAborted();
      const stop = (): void => { void this.stopRecording(recordingId); };
      signal?.addEventListener('abort', stop, { once: true });
      try {
        return { text: await this.recordings.textOf(recordingId, input.language) };
      } finally {
        signal?.removeEventListener('abort', stop);
      }
    }
    if (audioBase64 === undefined) throw new Error('Give the sound, or the recording it is in');
    const parts = oggOpusParts(Buffer.from(audioBase64, 'base64'));
    if (!parts) return this.soundToText({ ...input, audioBase64 });
    const texts: string[] = [];
    for (const part of parts) texts.push((await this.soundToText({ ...input, audioBase64: part.toString('base64') })).text);
    return { text: joinSpoken(texts) };
  }

  /** `language` is the one of the browser the person speaks to. The one chosen in the settings goes first. */
  private async soundToText(input: {
    readonly audioBase64: string;
    readonly mimeType?: string | undefined;
    readonly provider?: 'auto' | SttProvider | undefined;
    readonly language?: string | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<{ readonly text: string }> {
    this.assertNotDisposed();
    const signal = AbortSignal.any([this.disposeController.signal, ...(input.signal ? [input.signal] : [])]);
    const cleanB64 = input.audioBase64.replace(/\s+/g, '');
    if (!cleanB64 || cleanB64.length % 4 !== 0 || !BASE64_RE.test(cleanB64)) {
      throw new Error('The sound is not valid Base64');
    }
    if (input.mimeType !== undefined) {
      const trimmedMime = input.mimeType.trim();
      if (!trimmedMime || trimmedMime.length > 128 || /[\r\n\0]/.test(trimmedMime) || !SAFE_VOICE_AUDIO_MIME_RE.test(trimmedMime)) {
        throw new Error('This is not a kind of sound');
      }
    }

    let provider: SttProvider | undefined = input.provider === 'auto' ? undefined : input.provider;
    if (!provider) {
      if (await this.lookupAsync('GOODVIBES_WHISPER_URL')) provider = 'local-whisper';
      else if (await this.lookupAsync('DEEPGRAM_API_KEY')) provider = 'deepgram';
      // The next two can't read it
      else if (isMp4(input.mimeType) && await this.lookupAsync('OPENAI_API_KEY')) provider = 'openai';
      else if ((await this.lookupAsync('GOOGLE_CLOUD_SPEECH_API_KEY')) || (await this.lookupAsync('GOOGLE_API_KEY'))) provider = 'google';
      else if ((await this.lookupAsync('AZURE_SPEECH_KEY')) && (await this.lookupAsync('AZURE_SPEECH_REGION'))) provider = 'azure';
      else if (await this.lookupAsync('OPENAI_API_KEY')) provider = 'openai';
    }
    this.assertNotDisposed();
    if (!provider) throw new NoSpeechServiceError('dictation');
    const chosen = speechLanguage(this.chosenLanguage?.());
    const language = this.languagesOfPerson(input.language)[0] ?? 'en-US';
    // OpenAI and Whisper hear by themselves which language it is, so they are only told a chosen one.
    const toWhisper = whisperLanguage(chosen);

    if (provider === 'google') {
      const apiKey = (await this.lookupAsync('GOOGLE_CLOUD_SPEECH_API_KEY')) ?? (await this.lookupAsync('GOOGLE_API_KEY'));
      this.assertNotDisposed();
      if (!apiKey) throw await this.nothingFor('GOOGLE_CLOUD_SPEECH_API_KEY', 'GOOGLE_API_KEY');
      try {
        const res = await transcribeGoogleCloud({
          apiKey,
          audioBase64: cleanB64,
          languageCode: language,
          ...(input.mimeType ? { mimeType: input.mimeType } : {}),
          fetchImpl: this.fetchImpl,
          dnsLookupFn: this.dnsLookupFn,
          signal,
        });
        return { text: res.text };
      } catch (err) {
        throw new Error(this.scrub(err instanceof Error ? err.message : String(err), apiKey));
      }
    }

    if (provider === 'azure') {
      const apiKey = await this.lookupAsync('AZURE_SPEECH_KEY');
      const region = await this.lookupAsync('AZURE_SPEECH_REGION');
      this.assertNotDisposed();
      if (!apiKey || !region) throw await this.nothingFor(apiKey ? 'AZURE_SPEECH_REGION' : 'AZURE_SPEECH_KEY');
      try {
        const res = await transcribeAzureSpeech({
          apiKey,
          region,
          audioBase64: cleanB64,
          language,
          ...(input.mimeType ? { mimeType: input.mimeType } : {}),
          fetchImpl: this.fetchImpl,
          dnsLookupFn: this.dnsLookupFn,
          signal,
        });
        return { text: res.text };
      } catch (err) {
        throw new Error(this.scrub(err instanceof Error ? err.message : String(err), apiKey));
      }
    }

    if (provider === 'deepgram') {
      const apiKey = await this.lookupAsync('DEEPGRAM_API_KEY');
      this.assertNotDisposed();
      if (!apiKey) throw await this.nothingFor('DEEPGRAM_API_KEY');
      try {
        const res = await transcribeDeepgram({
          apiKey,
          audioBase64: cleanB64,
          language,
          ...(input.mimeType ? { mimeType: input.mimeType } : {}),
          fetchImpl: this.fetchImpl,
          dnsLookupFn: this.dnsLookupFn,
          signal,
        });
        return { text: res.text };
      } catch (err) {
        throw new Error(this.scrub(err instanceof Error ? err.message : String(err), apiKey));
      }
    }

    if (provider === 'local-whisper') {
      const rawWhisper = await this.lookupAsync('GOODVIBES_WHISPER_URL');
      this.assertNotDisposed();
      if (!rawWhisper) throw await this.nothingFor('GOODVIBES_WHISPER_URL');
      const whisperDest = await resolveProviderDestination(rawWhisper, 'GOODVIBES_WHISPER_URL', this.fetchImpl, this.dnsLookupFn, signal);
      this.assertNotDisposed();
      try {
        const resp = await this.postServiceEndpoint(whisperDest, '', {
          headers: { 'content-type': 'application/json' },
          signal,
          isOpenEnded: true,
          body: JSON.stringify({
            audioBase64: cleanB64,
            mimeType: input.mimeType ?? 'audio/wav',
            ...(toWhisper ? { language: toWhisper } : {}),
          }),
        });
        return { text: await readTranscript(WHISPER, resp, textOf) };
      } catch (err) {
        throw new Error(this.scrub(err instanceof Error ? err.message : String(err)));
      }
    }

    if (provider === 'openai') {
      const { apiKey, baseUrl } = await this.resolveOpenAiConfigAsync();
      this.assertNotDisposed();
      const openaiDest = await resolveOpenAiDestination(baseUrl, this.fetchImpl, this.dnsLookupFn, signal);
      this.assertNotDisposed();
      const form = new FormData();
      // OpenAI switches the older models off on February 26, 2027. Other servers may only know those.
      const isOpenAi = isOpenAiItself(openaiDest.url);
      form.append('model', isOpenAi ? 'gpt-transcribe' : 'gpt-4o-mini-transcribe');
      if (toWhisper) form.append(isOpenAi ? 'languages[]' : 'language', toWhisper);
      const uploadMime = input.mimeType?.trim() || 'audio/wav';
      form.append(
        'file',
        new Blob([Buffer.from(cleanB64, 'base64')], { type: uploadMime }),
        audioFilenameForMimeType(uploadMime),
      );
      try {
        const who = isOpenAi ? OPENAI : openaiDest.url.host;
        const resp = await this.postServiceEndpoint(openaiDest, '/audio/transcriptions', {
          headers: { authorization: `Bearer ${apiKey}` },
          signal,
          // The longer the sound, the longer it says nothing
          isOpenEnded: true,
          formData: form,
        });
        return { text: await readTranscript(who, resp, textOf) };
      } catch (err) {
        throw new Error(this.scrub(err instanceof Error ? err.message : String(err), apiKey));
      }
    }
    throw new NoSpeechServiceError('dictation');
  }

  private activeCaptures(): [string, Capture][] {
    return [...this.captures].filter(([, { result }]) => !result);
  }

  /**
   * Records until `stopCapture`. The sound goes to disk as it comes. This answers once the first of it is there: when
   * none can come, there is no recording, and whoever asked can still take another microphone.
   */
  async startCapture(options?: {
    readonly backend?: RecorderBackendKind | undefined;
    readonly device?: string | undefined;
    readonly enableNoiseSuppression?: boolean | undefined;
    readonly maxDurationMs?: number | undefined;
    readonly language?: string | undefined;
    /** Nobody waits for the answer any more. */
    readonly signal?: AbortSignal | undefined;
  }): Promise<{ readonly captureId: string; readonly spec: RecorderCommandSpec }> {
    if (this.disposed) {
      throw new Error('Capture cancelled');
    }
    if (this.activeCaptures().length >= MAX_CONCURRENT_CAPTURES) {
      throw new Error(`${MAX_CONCURRENT_CAPTURES} recordings run already. End one of them first.`);
    }
    const captureId = `vcap_${randomUUID().slice(0, 10)}`;
    const { promise: hasSound, resolve: isHeard, reject: hasNone } = Promise.withResolvers<void>();
    hasSound.catch(() => {});
    const sessionOpts: ConstructorParameters<typeof PushToTalkSession>[0] = {
      enableNoiseSuppression: options?.enableNoiseSuppression,
      maxDurationMs: options?.maxDurationMs,
      onSound: (samples) => {
        if (!capture.sound) {
          this.recordings.begin(captureId, options?.language);
          capture.sound = this.recordings.soundInto(captureId);
          capture.startedAt = Date.now();
          isHeard();
        }
        capture.sound.write(samples);
      },
      onEnded: (why) => {
        if (capture.sound) void this.endCapture(captureId).catch(() => {});
        else hasNone(new Error(why));
      },
    };
    const session = this.createCaptureSession ? this.createCaptureSession(sessionOpts) : new PushToTalkSession(sessionOpts);
    const capture: Capture = { session, isTimed: options?.maxDurationMs !== undefined, backend: null, startedAt: null };
    this.captures.set(captureId, capture);
    const given = AbortSignal.any([this.disposeController.signal, ...(options?.signal ? [options.signal] : [])]);
    const giveUp = (): void => hasNone(new Error('Capture cancelled'));
    given.addEventListener('abort', giveUp, { once: true });
    try {
      const spec = await session.start({ backend: options?.backend, device: options?.device });
      capture.backend = spec.backend;
      await hasSound;
      if (this.captures.get(captureId) !== capture) throw new Error('Capture cancelled');
      this.isWatched(captureId, capture);
      return { captureId, spec };
    } catch (err) {
      this.captures.delete(captureId);
      await session.cancel().catch(() => {});
      if (capture.sound) {
        capture.sound.end();
        this.recordings.discard(captureId);
      }
      throw err;
    } finally {
      given.removeEventListener('abort', giveUp);
    }
  }

  /** Whoever records is still there. Without a sign of that for minutes the page is closed, and the microphone too. */
  private isWatched(captureId: string, capture: Capture): void {
    if (capture.isTimed) return;
    this.recordings.stillThere(captureId, () => {
      capture.endedBecause = 'The page it was started in had no connection for three minutes';
      void this.endCapture(captureId).catch(() => {});
    });
  }

  /** Closes the microphone. What was recorded is a kept recording from then on. */
  private async endCapture(captureId: string): Promise<PushToTalkResult> {
    const capture = this.captures.get(captureId);
    if (!capture) throw new Error('This recording has ended already');
    capture.result ??= capture.session.finish().then((result) => {
      capture.sound?.end();
      this.recordings.end(captureId);
      return capture.endedBecause === undefined ? result : { ...result, endedBecause: capture.endedBecause };
    });
    return capture.result;
  }

  /** Asked again and again, it also tells that whoever records is still there. */
  getCaptureStatus(captureId?: string): VoiceCaptureStatus {
    this.assertNotDisposed();
    const noiseSuppressionSupported = noiseSuppressionSupport().supported;
    const [activeId, capture] = this.activeCaptures().filter(([id]) => captureId === undefined || id === captureId).at(-1) ?? [];
    if (activeId === undefined || !capture) {
      return { active: false, backend: null, noiseSuppressionSupported, activeSessionId: null, startedAt: null };
    }
    if (captureId !== undefined) this.isWatched(captureId, capture);
    const { backend, startedAt } = capture;
    return { active: true, backend, noiseSuppressionSupported, activeSessionId: activeId, startedAt };
  }

  getSpokenStatus(sessionId?: string): SpokenTurnStatus {
    this.assertNotDisposed();
    return this.spokenSessions.getStatus(sessionId);
  }

  /** With `keep` the sound stays here as a recording, which can be of any length. Without, it is in the answer. */
  async stopCapture(captureId: string, keep = false): Promise<StoppedCapture> {
    if (keep && !this.captures.has(captureId) && this.recordings.has(captureId)) {
      const durationMs = this.recordings.list().find(({ id }) => id === captureId)?.durationMs ?? 0;
      return {
        durationMs, sampleCount: 0, rms: 0, isSilent: false, noiseSuppressed: false,
        endedBecause: 'GoodVibes was restarted', recordingId: captureId,
      };
    }
    const result = await this.endCapture(captureId);
    if (keep) return { ...result, ...(this.recordings.has(captureId) ? { recordingId: captureId } : {}) };
    this.captures.delete(captureId);
    const wav = this.recordings.has(captureId) ? this.recordings.wav(captureId).toString('base64') : '';
    this.recordings.discard(captureId);
    return { ...result, wavBase64: wav };
  }

  private isRecording(id: string): boolean {
    return this.activeCaptures().some(([active]) => active === id);
  }

  async stopRecording(id: string): Promise<boolean> {
    if (!this.isRecording(id) || !this.recordings.isForCaller(id)) return this.recordings.stop(id);
    await this.endCapture(id);
    return true;
  }

  /** Throws a recording away, also one that is still going on. */
  async discardRecording(id: string): Promise<boolean> {
    if (!this.recordings.isForCaller(id)) return false;
    if (this.isRecording(id)) return this.cancelCapture(id);
    this.captures.delete(id);
    return this.recordings.discard(id);
  }

  async cancelCapture(captureId: string): Promise<boolean> {
    const capture = this.captures.get(captureId);
    if (!capture) return false;
    this.captures.delete(captureId);
    await capture.session.cancel().catch(() => {});
    capture.sound?.end();
    this.recordings.discard(captureId);
    return true;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    try {
      this.disposeController.abort(new Error(VOICE_SWITCHED_OFF));
    } catch { /* ignore */ }
    this.spokenSessions.dispose();
    this.calls.dispose();
    this.speechSockets.dispose();
    const active = this.activeCaptures();
    this.captures.clear();
    this.recordings.close();
    await Promise.allSettled(active.map(([, { session }]) => session.cancel()));
    for (const [, { sound }] of active) sound?.end();
  }
}

export function createVoiceModule(
  serviceOrFactory: VoiceService | (() => VoiceService) = () => new VoiceService(),
): GoodVibesModule {
  let service: VoiceService | null = typeof serviceOrFactory === 'function' ? null : serviceOrFactory;
  let disposed = true;
  let generation = 0;
  const getService = (): VoiceService => {
    if (disposed) throw new Error(VOICE_SWITCHED_OFF);
    if (!service) service = typeof serviceOrFactory === 'function' ? serviceOrFactory() : serviceOrFactory;
    return service;
  };
  return defineModule({
    manifest: {
      id: 'mod-voice',
      name: 'Voice (STT / TTS / Capture)',
      version: '4.5.0',
      kind: 'tool-pack',
      description: 'Local microphone push-to-talk with SpeexDSP WASM noise suppression, streaming spoken turns, and OpenAI / ElevenLabs / Deepgram / Google / Azure / Whisper / Piper providers',
      capabilities: [
        'voice.providers', 'voice.voices', 'voice.synthesize', 'voice.transcribe',
        'voice.recordings.list', 'voice.recordings.add', 'voice.recordings.stop', 'voice.recordings.discard',
        'voice.capture.backends', 'voice.capture.noiseSuppressionSupport', 'voice.capture.diagnoseFailure', 'voice.capture.status',
        'voice.capture.start', 'voice.capture.stop', 'voice.capture.cancel',
        'voice.spoken.stripMarkdown', 'voice.spoken.status', 'voice.spoken.start', 'voice.spoken.push', 'voice.spoken.interrupt', 'voice.spoken.finish',
        'voice.call.start', 'voice.call.sound', 'voice.call.say', 'voice.call.next', 'voice.call.end',
      ],
    },
    setup(ctx) {
      generation += 1;
      disposed = false;
      const initialSvc = getService();
      initialSvc.reopen();
      ctx.registerRpc({
        method: 'voice.providers',
        riskClass: 'read',
        description: 'List available STT/TTS voice runtimes',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ providers: await getService().listProvidersAsync() }),
      });
      ctx.registerRpc({
        method: 'voice.voices',
        riskClass: 'read',
        description: 'List the voices of a speech service that is set up, each with the languages it speaks',
        inputSchema: z.object({ provider: z.enum(TTS_PROVIDERS) }),
        handler: async (p, call): Promise<SpeechVoices> => {
          const { voices, areAll } = await getService().listVoices(p.provider, call?.signal);
          return { voices: voices.filter(({ voice }) => SAFE_VOICE_NAME_RE.test(voice)), areAll };
        },
      });
      ctx.registerRpc({
        method: 'voice.synthesize',
        riskClass: 'write',
        description: 'Synthesize speech audio from text (OpenAI, ElevenLabs, Google, Azure, or local Piper)',
        inputSchema: z.object({
          text: z.string().trim().min(1).max(4096),
          voice: z.string().trim().min(1).max(128).regex(SAFE_VOICE_NAME_RE, 'Invalid voice identifier').optional(),
          provider: z.enum(['auto', 'openai', 'elevenlabs', 'google', 'azure', 'local-piper']).optional(),
          language: z.string().trim().max(64).optional(),
        }),
        handler: async (p, call) => getService().synthesize({ ...p, signal: call?.signal }),
      });
      ctx.registerRpc({
        method: 'voice.transcribe',
        riskClass: 'write',
        description: 'Transcribe a kept recording of any length (recordingId), or base64 audio, to text (OpenAI, Deepgram, Google, Azure, or local Whisper)',
        inputSchema: z.object({
          recordingId: z.string().min(1).optional(),
          audioBase64: z.string().min(1).optional(),
          mimeType: z.string().trim().min(1).max(128).regex(SAFE_VOICE_AUDIO_MIME_RE, 'Invalid audio MIME type').optional(),
          provider: z.enum(['auto', 'openai', 'deepgram', 'google', 'azure', 'local-whisper']).optional(),
          language: z.string().trim().max(64).optional(),
        }),
        handler: async (p, call) => getService().transcribe({ ...p, signal: call?.signal }),
      });
      ctx.registerRpc({
        method: 'voice.recordings.list',
        riskClass: 'read',
        description: 'List the dictations whose text nobody has taken yet',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ recordings: getService().recordings.list() }),
      });
      ctx.registerRpc({
        method: 'voice.recordings.add',
        riskClass: 'write',
        description: 'Add a piece to a recording that is made elsewhere, such as in a browser. Its parts are numbered from 0 and can each be played on their own, for less than a minute. The answer says how much of the part is here.',
        inputSchema: z.object({
          recordingId: z.string().min(1),
          part: z.number().int().min(0),
          offset: z.number().int().min(0),
          mimeType: z.string().trim().min(1).max(128).regex(SAFE_VOICE_AUDIO_MIME_RE, 'Invalid audio MIME type'),
          dataBase64: z.string().min(1).regex(BASE64_RE, 'Invalid Base64'),
          durationMs: z.number().min(0),
          language: z.string().trim().max(64).optional(),
        }),
        handler: async (p) => getService().recordings.add(p),
      });
      ctx.registerRpc({
        method: 'voice.recordings.stop',
        riskClass: 'write',
        description: 'End a recording, or stop writing it down when it has ended already. What was recorded is kept for voice.transcribe.',
        inputSchema: z.object({ recordingId: z.string().min(1) }),
        handler: async (p) => ({ stopped: await getService().stopRecording(p.recordingId) }),
      });
      ctx.registerRpc({
        method: 'voice.recordings.discard',
        riskClass: 'write',
        description: 'Throw a recording away: its text was taken, or nobody wants it',
        inputSchema: z.object({ recordingId: z.string().min(1) }),
        handler: async (p) => ({ discarded: await getService().discardRecording(p.recordingId) }),
      });
      ctx.registerRpc({
        method: 'voice.capture.start',
        riskClass: 'admin',
        description: 'Record with the microphone of this computer until voice.capture.stop. With maxDurationMs it ends after that time; without, when voice.capture.status was not asked about it for three minutes, because its page is closed then. What was said is kept in any case.',
        inputSchema: z.object({
          backend: z.enum(['pw-record', 'parecord', 'arecord', 'ffmpeg', 'sox']).optional(),
          device: z.string().max(128).optional(),
          enableNoiseSuppression: z.boolean().optional(),
          maxDurationMs: z.number().int().min(1000).optional(),
          language: z.string().trim().max(64).optional(),
        }).superRefine((val, ctx) => {
          if (val.device !== undefined) {
            try {
              validateAudioCaptureDevice(val.device, val.backend);
            } catch (err) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ['device'],
                message: err instanceof Error ? err.message : String(err),
              });
            }
          }
        }).optional(),
        handler: async (p, call) => getService().startCapture({ ...p, signal: call?.signal }),
      });
      ctx.registerRpc({
        method: 'voice.capture.stop',
        riskClass: 'admin',
        description: 'Stop recording and return silence/stderr diagnostics, with the WAV, or with keep the recordingId for voice.transcribe, which is for any length',
        inputSchema: z.object({ captureId: z.string().min(1), keep: z.boolean().optional() }),
        handler: async (p) => getService().stopCapture(p.captureId, p.keep),
      });
      ctx.registerRpc({
        method: 'voice.capture.cancel',
        riskClass: 'admin',
        description: 'Cancel and clean up an active push-to-talk capture session',
        inputSchema: z.object({ captureId: z.string().min(1) }),
        handler: async (p) => ({ cancelled: await getService().cancelCapture(p.captureId) }),
      });
      ctx.registerRpc({
        method: 'voice.capture.status',
        riskClass: 'read',
        description: 'Inspect active host microphone capture session state, backend, and noise-suppression readiness',
        inputSchema: z.object({ captureId: z.string().min(1).optional() }).optional(),
        handler: async (p) => getService().getCaptureStatus(p?.captureId),
      });
      ctx.registerRpc({
        method: 'voice.capture.backends',
        riskClass: 'read',
        description: 'Discover available host audio capture backends (pw-record, parecord, arecord, ffmpeg, sox)',
        inputSchema: z.object({}).optional(),
        handler: async () => {
          getService();
          return { backends: discoverRecorderBackends() };
        },
      });
      ctx.registerRpc({
        method: 'voice.capture.noiseSuppressionSupport',
        riskClass: 'read',
        description: 'Check embedded SpeexDSP 1.2.1 WASM noise-suppression support',
        inputSchema: z.object({}).optional(),
        handler: async () => {
          getService();
          return noiseSuppressionSupport();
        },
      });
      ctx.registerRpc({
        method: 'voice.capture.diagnoseFailure',
        riskClass: 'read',
        description: 'Diagnose a local audio recorder stderr message',
        inputSchema: z.object({ stderr: z.string().max(MAX_SPOKEN_SESSION_CHARS) }),
        handler: async (p) => {
          getService();
          return diagnoseRecorderFailure(p.stderr);
        },
      });
      ctx.registerRpc({
        method: 'voice.spoken.stripMarkdown',
        riskClass: 'read',
        description: 'Convert markdown text into clean spoken-turn prose',
        inputSchema: z.object({ text: z.string().max(MAX_SPOKEN_SESSION_CHARS) }),
        handler: async (p) => {
          getService();
          return { spoken: stripMarkdownForSpeech(p.text) };
        },
      });
      ctx.registerRpc({
        method: 'voice.spoken.status',
        riskClass: 'read',
        description: 'Inspect active streaming spoken-turn synthesis state',
        inputSchema: z.object({ sessionId: z.string().min(1).optional() }).optional(),
        handler: async (p) => getService().getSpokenStatus(p?.sessionId),
      });
      ctx.registerRpc({
        method: 'voice.spoken.start',
        riskClass: 'write',
        description: 'Start a streaming spoken-turn TTS session',
        inputSchema: z.object({
          voice: z.string().trim().min(1).max(128).regex(SAFE_VOICE_NAME_RE, 'Invalid voice identifier').optional(),
          provider: z.enum(['auto', 'openai', 'elevenlabs', 'google', 'azure', 'local-piper']).optional(),
          turnId: z.string().trim().min(1).max(128).optional(),
          language: z.string().trim().max(64).optional(),
        }).optional(),
        handler: async (p) => ({
          sessionId: getService().spokenSessions.start({
            language: p?.language,
            ...(p?.voice ? { voice: p.voice } : {}),
            ...(p?.provider ? { provider: p.provider } : {}),
            ...(p?.turnId ? { turnId: p.turnId } : {}),
          }),
        }),
      });
      ctx.registerRpc({
        method: 'voice.spoken.push',
        riskClass: 'write',
        description: 'Push a streaming text delta into an active spoken-turn session',
        inputSchema: z.object({ sessionId: z.string().min(1), delta: z.string().max(MAX_SPOKEN_DELTA_CHARS) }),
        handler: async (p) => ({ queuedChunks: await getService().spokenSessions.pushDelta(p.sessionId, p.delta) }),
      });
      ctx.registerRpc({
        method: 'voice.spoken.interrupt',
        riskClass: 'write',
        description: 'Immediately barge-in / cancel an active spoken-turn synthesis session',
        inputSchema: z.object({ sessionId: z.string().min(1) }),
        handler: async (p) => ({ interrupted: getService().spokenSessions.interrupt(p.sessionId) }),
      });
      ctx.registerRpc({
        method: 'voice.spoken.finish',
        riskClass: 'write',
        description: 'Flush remaining speech chunks and close a spoken-turn session',
        inputSchema: z.object({ sessionId: z.string().min(1) }),
        handler: async (p) => getService().spokenSessions.finish(p.sessionId),
      });
      const callId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/, 'Invalid call name');
      const count = z.number().int().min(0);
      ctx.registerRpc({
        method: 'voice.call.start',
        riskClass: 'write',
        description: 'Call the agent of a chat: what is said is written down and sent into the chat, and the answers are read aloud while they are being written. There is one call for a chat; an earlier one is over then.',
        inputSchema: z.object({
          callId,
          sessionId: z.string().min(1),
          language: z.string().trim().max(64).optional(),
          provider: z.enum(['auto', 'openai', 'elevenlabs', 'google', 'azure', 'local-piper']).optional(),
          voice: z.string().trim().min(1).max(128).regex(SAFE_VOICE_NAME_RE, 'Invalid voice identifier').optional(),
        }),
        handler: async (p) => getService().startCall(p),
      });
      ctx.registerRpc({
        method: 'voice.call.sound',
        riskClass: 'write',
        description: 'Bring a piece of what is said in a call: 16-bit PCM with 16,000 samples a second. With quietMs nobody has spoken for so long at the end of it.',
        inputSchema: z.object({
          callId,
          utterance: count,
          offset: count,
          dataBase64: z.string().regex(/^[A-Za-z0-9+/]*={0,2}$/, 'Invalid Base64'),
          quietMs: z.number().min(0).optional(),
          isOverSpeech: z.boolean().optional(),
        }),
        handler: async (p) => getService().calls.takeSound(p),
      });
      ctx.registerRpc({
        method: 'voice.call.say',
        riskClass: 'write',
        description: 'Bring what was said in a call as text, from an app that understands speech itself',
        inputSchema: z.object({ callId, utterance: count, text: z.string().trim().min(1), isOverSpeech: z.boolean().optional() }),
        handler: async (p) => ({ taken: getService().calls.takeWords(p) }),
      });
      ctx.registerRpc({
        method: 'voice.call.next',
        riskClass: 'write',
        description: 'Wait for what comes next in a call: what was understood, and what is to be said',
        inputSchema: z.object({ callId, after: count, played: count }),
        handler: async (p, call) => ({ news: await getService().calls.next(p, call?.signal) }),
      });
      ctx.registerRpc({
        method: 'voice.call.end',
        riskClass: 'write',
        description: 'End a call. The chat goes on.',
        inputSchema: z.object({ callId }),
        handler: async (p) => ({ ended: getService().calls.end(p.callId) }),
      });
    },
    async dispose() {
      const myGen = ++generation;
      disposed = true;
      const target = service;
      if (typeof serviceOrFactory === 'function') service = null;
      await target?.dispose();
      if (generation === myGen && typeof serviceOrFactory === 'function') {
        service = null;
      }
    },
  });
}
