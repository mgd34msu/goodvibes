import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  cantBeRead,
  defineModule,
  isSpeechServerId,
  SpeechServerSchema,
  SPEECH_LANGUAGE_SETTING,
  joinSpoken,
  notEncrypted,
  notEntered,
  speechLanguage,
  speechRequests,
  spokenText,
  VOICE_SETTINGS,
  type BeginCall,
  type BegunCall,
  type EnteredKey,
  type GoodVibesModule,
  type InsteadOf,
  type OutsideKey,
  type SharedListHandle,
  type ShareList,
  type SpeechServerStands,
  type SpeechVoices,
} from '@goodvibes/contracts';
import { diagnoseRecorderFailure } from '@goodvibes/contracts/recorder-failure';
import { spokenLanguage } from '@goodvibes/contracts/text-language';
import { redactLocalText } from '@goodvibes/redaction';
import {
  assertSafeServiceBaseUrl,
  isAtHome,
  pinnedHttpRequestAnyAddress,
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
import { SpokenCalls, type ChatsOfCalls, type VoiceOfChat } from './calls.ts';
import { Recordings, samplesOf, type SoundWriter } from './capture/recordings.ts';
import { assertDone, PIPER, readTranscript, WHISPER, type SpokenSound } from './providers/speech-response.ts';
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
import { mayKeepConnection } from './providers/connection-keepalive.ts';
import {
  OPENAI_SPEECH_MODEL, OPENAI_VOICES, openSocket, SpeechSockets, synthesizeOpenAiSpeech, type SpeechSocketFactory,
} from './providers/openai-speech.ts';
import { oggOpusParts } from './providers/opus.ts';
import type { TakesPiece } from './providers/audio-stream.ts';
import { piperVoiceFor, type PiperVoices } from './providers/piper-voices.ts';
import { voicesByName } from './providers/voice-lists.ts';
import { MODELS_TO_CHOOSE, NoSpeechServiceError, NoVoiceError, serviceVoice, type ServiceVoice, type SpeechService } from './providers/voices.ts';
import type { ServerAt } from './servers/server-kinds.ts';
import { OPENAI_LIKE } from './servers/openai-like.ts';
import type { ServerEar } from './realtime-transcription.ts';
import { KEEPS_NO_SERVERS, OwnServers, type KeepsServers } from './servers/custom-servers.ts';
import { sharedServers } from './servers/shared-servers.ts';
import { PIPER_SERVER, piperVoicesAt } from './servers/piper.ts';
import { WHISPER_SERVER } from './servers/whisper.ts';
import {
  MAX_SPOKEN_DELTA_CHARS,
  MAX_SPOKEN_SESSION_CHARS,
  StreamingVoiceSessionManager,
  stripMarkdownForSpeech,
  VOICE_SWITCHED_OFF,
  type SpokenTurnStatus,
} from './reply-speech.ts';

export * from './calls.ts';
export * from './capture/noise-suppression.ts';
export * from './capture/recorder.ts';
export * from './capture/recordings.ts';
export * from './providers/cloud-providers.ts';
export * from './reply-speech.ts';

/** A speech server of the user's own, as `voice.servers` names it. */
export type OwnServerId = `server-${string}`;
const isOwnServer = (service: string): service is OwnServerId => isSpeechServerId(service);

export interface VoiceProviderStatus {
  readonly id: 'openai' | 'elevenlabs' | 'deepgram' | 'google' | 'azure' | 'local-whisper' | 'local-piper' | OwnServerId;
  readonly supportsStt: boolean;
  readonly supportsTts: boolean;
  readonly available: boolean;
  /** Of a server of the user's own. */
  readonly name?: string | undefined;
  /** It says when somebody begins and stops to speak. */
  readonly hearsLive?: boolean | undefined;
  /** To choose from. Empty when it takes one and doesn't say which it has, and missing when there is nothing to choose. */
  readonly writingModels?: readonly string[] | undefined;
  readonly speakingModels?: readonly string[] | undefined;
  /** Of a server of the user's own. It is `available` once it has said what it can do. */
  readonly server?: SpeechServerStands | undefined;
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

export type SttProvider = 'openai' | 'deepgram' | 'google' | 'azure' | 'local-whisper' | OwnServerId;

/** When none is chosen, the first one that is set up writes down. */
const STT_PROVIDERS = ['local-whisper', 'deepgram', 'google', 'azure', 'openai'] as const satisfies readonly SttProvider[];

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

export type VoiceTtsProvider = SpeechService | 'local-piper' | OwnServerId;

/** What `synthesize` is asked for. Without a `provider` what was chosen reads, for the chat or in the voice settings. */
export interface SpokenRequest {
  readonly text: string;
  readonly provider?: VoiceTtsProvider | 'auto' | undefined;
  readonly model?: string | undefined;
  readonly voice?: string | undefined;
  /** That of the browser. */
  readonly language?: string | undefined;
  /** What is spoken up to the end of `text`, when that is a piece. */
  readonly message?: string | undefined;
  /** The chat it is said in. */
  readonly sessionId?: string | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** What is spoken or heard on this computer because the user chose so doesn't leave it. */
const STAYS_HERE: ReadonlySet<string> = new Set(['local-piper', 'local-whisper']);

const SERVICE_NAMES: Readonly<Record<string, string>> = {
  openai: 'OpenAI', elevenlabs: 'ElevenLabs', deepgram: 'Deepgram', google: 'Google Cloud', azure: 'Azure Speech', 'local-whisper': WHISPER, 'local-piper': PIPER,
};

/** When none is chosen, the first one that is set up speaks. */
const TTS_PROVIDERS = ['local-piper', 'elevenlabs', 'google', 'azure', 'openai'] as const satisfies readonly VoiceTtsProvider[];

/** Also its addresses for one part of the world ("eu.api.openai.com"). */
const isOpenAiItself = (url: URL): boolean => /(?:^|\.)api\.openai\.com$/.test(url.hostname);

/** Another server at the address for OpenAI goes by its host. */
const OPENAI = 'OpenAI';

/** Those that are told one language, not several: developers.openai.com/api/docs/guides/speech-to-text */
const OLDER_WRITERS = /^(?:whisper-|gpt-4o-)/;

const textOf = (answer: { readonly text?: unknown }): unknown => answer.text;

const thereAreNoChats = (): never => { throw new Error('There are no chats here to call'); };
const NO_CHATS: ChatsOfCalls = {
  send: async () => thereAreNoChats(),
  canGoOn: () => false,
  beginAhead: () => {},
  dropAhead: () => {},
  follow: thereAreNoChats,
  ownVoiceOf: () => undefined,
};

/**
 * Speaks a text in as many requests as the service needs for it. The sounds are MP3, of which one may follow the other,
 * or were handed on in pieces.
 */
async function inRequests(text: string, speak: (part: string) => Promise<SpokenSound | undefined>): Promise<SpokenSound | undefined> {
  const parts = speechRequests(text, REQUEST_CHARS);
  if (parts.length <= 1) return speak(text);
  const sounds: SpokenSound[] = [];
  for (const part of parts) {
    const sound = await speak(part);
    if (sound) sounds.push(sound);
  }
  return sounds[0]
    && { mimeType: sounds[0].mimeType, audioBase64: Buffer.concat(sounds.map((sound) => Buffer.from(sound.audioBase64, 'base64'))).toString('base64') };
}

function normalizeVoiceTtsProvider(raw?: string): VoiceTtsProvider | undefined {
  const trimmed = raw?.trim().toLowerCase() ?? '';
  return isOwnServer(trimmed) ? trimmed : TTS_PROVIDERS.find((id) => id === trimmed);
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
  readonly servers: OwnServers;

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
    /** What was chosen in the voice settings, by the names in `VOICE_SETTINGS`. */
    private readonly setting: (key: string) => unknown = () => undefined,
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
    private readonly chats: ChatsOfCalls = NO_CHATS,
    /** The speech servers of the user's own. */
    ownServers: KeepsServers = KEEPS_NO_SERVERS,
  ) {
    this.recordings = new Recordings(kept.dir, async (part) => (await this.soundToText(part)).text, kept.onChange, kept.device, kept.hasOnlyItsOwn);
    this.extraSecrets = extraSecrets;
    this.servers = new OwnServers(ownServers, async ({ name, address }, key, signal) => {
      const within = AbortSignal.any([this.disposeController.signal, ...(signal ? [signal] : [])]);
      const dest = await resolveProviderDestination(address, `the address of ${name}`, this.fetchImpl, this.dnsLookupFn, within);
      if (key && dest.url.protocol === 'http:' && !isAtHome(dest)) {
        throw new Error(`The key is not sent to ${dest.url.hostname} without encryption. Use an https:// address.`);
      }
      return this.serverAt(name, dest, within, key);
    }, kept.hasOnlyItsOwn);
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
          sessionId: about?.chatId,
        });
      },
      {
        assertActive: () => this.assertNotDisposed(),
        validateProvider: validateSpokenProvider,
      },
    );
    this.calls = new SpokenCalls({
      writeDown: async (sound, onInstead) => {
        const { text, instead } = await this.soundToText(sound);
        if (instead) onInstead(instead);
        return text;
      },
      readAloud: ({ voice, ...sentence }) => this.speak({ ...sentence, chosen: voice }),
      voiceOf: (sessionId) => this.voiceOfChat(sessionId),
      isAhead: () => this.setting(VOICE_SETTINGS.early) === true,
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
    // One that is off is known before the first word then
    for (const { id } of this.servers.all()) void this.servers.look(id);
    const server = this.calls.isHeardByServer(call.callId) === undefined ? await this.openEar(call.language) : undefined;
    this.calls.start(call, server?.ear);
    const services = await this.listProvidersAsync();
    return {
      writesDown: services.some(({ supportsStt, available }) => supportsStt && available),
      readsAloud: services.some(({ supportsTts, available }) => supportsTts && available),
      listens: this.calls.isHeardByServer(call.callId) ? 'server' : 'app',
      instead: server?.instead,
      quietMs: this.calls.quietMs,
    };
  }

  /** The server that was chosen to listen. Without one, or while it can't, the app listens itself. */
  private async openEar(ofBrowser: string | undefined): Promise<{ readonly ear?: ServerEar; readonly instead?: InsteadOf } | undefined> {
    const id = this.chosen(VOICE_SETTINGS.listener);
    if (id === undefined || !isOwnServer(id)) return undefined;
    try {
      this.assertAnswers(id);
      const { server, at, kind } = await this.servers.use(id, undefined);
      const { hearLive } = kind;
      if (!hearLive || !server.can?.hearsLive) throw new Error(`${server.name} doesn't hear live`);
      const writer = this.chosen(VOICE_SETTINGS.writer);
      const model = (writer === id ? this.chosen(VOICE_SETTINGS.writingModel) : undefined) ?? server.can.writingModels[0];
      const language = whisperLanguage(speechLanguage(this.setting(SPEECH_LANGUAGE_SETTING)) ?? speechLanguage(ofBrowser));
      return { ear: {
        open: (wanted) => hearLive(at, { ...wanted, model, language }),
        writesDown: writer === undefined || writer === id,
        writeWhole: server.can.writesDown ? (sound) => this.writeDownWith(id, { ...sound, model }) : undefined,
      } };
    } catch (err) {
      return { instead: { of: this.nameOf(id), by: 'the app itself', why: err instanceof Error ? err.message : String(err) } };
    }
  }

  /** What reads a chat aloud: its own voice, as the assistant's has one, or the one of the voice settings. */
  private voiceOfChat(sessionId: string | undefined): VoiceOfChat {
    const own = sessionId === undefined ? undefined : this.chats.ownVoiceOf(sessionId);
    return own ? { model: this.modelChosenFor(own.provider), ...own } : this.chosenVoice();
  }

  /** The model that was chosen in the settings, when this is the service it was chosen for. */
  private modelChosenFor(service: string | undefined): string | undefined {
    const { provider, model } = this.chosenVoice();
    return service !== undefined && normalizeVoiceTtsProvider(service) === provider ? model : undefined;
  }

  private chosen(key: string): string | undefined {
    const value = this.setting(key);
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
  }

  /** What reads aloud, as it was chosen in the voice settings. */
  private chosenVoice(): VoiceOfChat {
    const speed = Number(this.setting(VOICE_SETTINGS.speed) ?? NaN);
    return {
      provider: normalizeVoiceTtsProvider(this.chosen(VOICE_SETTINGS.reader)),
      model: this.chosen(VOICE_SETTINGS.readingModel),
      voice: this.chosen(VOICE_SETTINGS.voice),
      ...(speed >= 0.5 && speed <= 2 ? { speed } : {}),
    };
  }

  /** A server that is asked for what stands below its address. */
  private serverAt(who: string, dest: ResolvedDestination, signal: AbortSignal, key?: string, isExact = false): ServerAt {
    const headers = key ? { authorization: `Bearer ${key}` } : undefined;
    const urlOf = (path: string): URL => {
      if (!path) return dest.url;
      const url = new URL(`${dest.url.origin}${dest.url.pathname.replace(/\/+$/, '')}${path}`);
      for (const [name, value] of dest.url.searchParams) url.searchParams.append(name, value);
      return url;
    };
    return {
      who,
      url: dest.url,
      key,
      signal,
      isExact,
      ask: async (method, path, { isShort, ...request } = {}) => {
        const ask = (within: AbortSignal): Promise<Response> => this.requestService(method, urlOf(path), dest, {
          ...request, headers: { ...headers, ...request.headers }, signal: within, isOpenEnded: isShort !== true,
        });
        return isShort ? requestUntilSilent(who, ask, signal) : ask(signal);
      },
      openSocket: (path) => (this.socketFactory ?? openSocket)(urlOf(path).href.replace(/^http/, 'ws'), headers ?? {}),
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
      ...this.ownServices(),
    ];
  }

  private ownServices(): VoiceProviderStatus[] {
    return this.servers.told().flatMap(({ id, name, can, address, hasKey, problem }) => {
      // Only this kind goes by the model it is asked for
      const modelsOf = (models: readonly string[] = []) => (models.length > 0 || can?.kind === 'openai' ? models : undefined);
      return isOwnServer(id) ? [{
        id,
        name,
        supportsStt: can?.writesDown === true,
        supportsTts: can?.readsAloud === true,
        available: can !== undefined,
        hearsLive: can?.hearsLive === true,
        writingModels: modelsOf(can?.writingModels),
        speakingModels: modelsOf(can?.speakingModels),
        server: { address, hasKey, problem },
      }] : [];
    });
  }

  async listProvidersAsync(): Promise<VoiceProviderStatus[]> {
    this.assertNotDisposed();
    /** The list does not wait for another password manager: its key counts as there until that one says it does not give it. */
    const isThere = async (key: string): Promise<boolean> => {
      const kept = this.outsideKey?.(key);
      return kept ? kept.problem === undefined : Boolean(await this.lookupAsync(key));
    };
    const [openai, elevenlabs, deepgram, gSpeech, gApi, azKey, azReg, whisper, piper, ofOpenAi] = await Promise.all([
      isThere('OPENAI_API_KEY'),
      isThere('ELEVENLABS_API_KEY'),
      isThere('DEEPGRAM_API_KEY'),
      isThere('GOOGLE_CLOUD_SPEECH_API_KEY'),
      isThere('GOOGLE_API_KEY'),
      isThere('AZURE_SPEECH_KEY'),
      isThere('AZURE_SPEECH_REGION'),
      isThere('GOODVIBES_WHISPER_URL'),
      isThere('GOODVIBES_PIPER_URL'),
      this.lookupAsync('OPENAI_BASE_URL'),
    ]);
    const { writing, speaking } = MODELS_TO_CHOOSE;
    // Which models another server at that address has, nobody has asked it
    const isItself = !ofOpenAi || (URL.canParse(ofOpenAi) && isOpenAiItself(new URL(ofOpenAi)));
    return [
      { id: 'openai', supportsStt: true, supportsTts: true, available: openai, ...(isItself ? { writingModels: writing.openai } : { writingModels: [], speakingModels: [] }) },
      { id: 'elevenlabs', supportsStt: false, supportsTts: true, available: elevenlabs, speakingModels: speaking.elevenlabs },
      { id: 'deepgram', supportsStt: true, supportsTts: false, available: deepgram, writingModels: writing.deepgram },
      { id: 'google', supportsStt: true, supportsTts: true, available: gSpeech || gApi },
      { id: 'azure', supportsStt: true, supportsTts: true, available: azKey && azReg },
      { id: 'local-whisper', supportsStt: true, supportsTts: false, available: whisper },
      { id: 'local-piper', supportsStt: false, supportsTts: true, available: piper },
      ...this.ownServices(),
    ];
  }

  private scrub(text: string, ...additional: Array<string | undefined>): string {
    const extra = [...(this.extraSecrets?.() ?? []), ...additional.filter((s): s is string => Boolean(s))];
    return redactLocalText(text, extra.length > 0 ? extra : undefined);
  }

  /**
   * Without a voice, the service speaks with one for the language of the text. When it has none, another one that is set
   * up speaks, and when none of them can, this ends with a `NoVoiceError`.
   */
  async synthesize(input: SpokenRequest): Promise<SpokenSound & {
    readonly instead?: InsteadOf;
    /** How fast it is to be played, as it was chosen. */
    readonly speed?: number;
  }> {
    let instead: InsteadOf | undefined;
    const sound = await this.speak({ ...input, onInstead: (one) => { instead = one; } });
    // Only what goes out in pieces has none
    if (!sound) throw new NoSpeechServiceError('reading aloud');
    const { speed } = input.provider === undefined ? this.speedOf(input.sessionId) : {};
    return { ...sound, ...(instead ? { instead } : {}), ...(speed === undefined ? {} : { speed }) };
  }

  /** How fast what is read aloud of a chat is to be played, as it was chosen. */
  speedOf(sessionId: string | undefined): { readonly speed?: number } {
    const { speed } = this.voiceOfChat(sessionId);
    return speed === undefined ? {} : { speed };
  }

  /**
   * The same for whoever takes the sound while it is still being spoken: then there is no answer. Another service speaks
   * for one that isn't there, and `onInstead` hears why.
   */
  private async speak(input: SpokenRequest & {
    readonly chosen?: VoiceOfChat | undefined;
    readonly onPiece?: TakesPiece | undefined;
    readonly onInstead?: ((instead: InsteadOf) => void) | undefined;
    /** Services that aren't asked, and why. One that fails is put into it. */
    readonly without?: Map<string, Error> | undefined;
  }): Promise<SpokenSound | undefined> {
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

    // Whoever names a service wants to hear that one, or why it can't be heard
    const isExact = input.chosen === undefined && input.provider !== undefined && input.provider !== 'auto';
    const wanted: VoiceOfChat = input.chosen ?? (input.provider === undefined
      ? { ...this.voiceOfChat(input.sessionId), ...(input.voice === undefined ? {} : { voice: input.voice }) }
      : { provider: input.provider === 'auto' ? undefined : input.provider, voice: input.voice, model: input.model ?? this.modelChosenFor(input.provider) });
    const chosen = normalizeVoiceTtsProvider(wanted.provider);
    const first = chosen ?? await this.firstSetUpAsync(this.readers());
    this.assertNotDisposed();
    if (!first) throw new NoSpeechServiceError('reading aloud');
    const { tag, isAssumed } = spokenLanguage(text, input.message ?? text, this.languagesOfPerson(input.language));
    let fault: { readonly of: VoiceTtsProvider; readonly why: Error } | undefined;
    let hasBegun = false;
    let service = first;
    const onPiece = input.onPiece && ((piece: SpokenSound): void => {
      if (!hasBegun && fault) input.onInstead?.(this.insteadOf(fault, service));
      hasBegun = true;
      input.onPiece?.(piece);
    });
    for (service of [first, ...this.readers().filter((other) => other !== first)]) {
      if (opSignal.aborted) throw new Error('Voice synthesis aborted');
      const hasFailed = input.without?.get(service);
      if (hasFailed) fault ??= { of: service, why: hasFailed };
      if (hasFailed || (service !== first && !(await this.isSetUpAsync(service)))) continue;
      try {
        if (isOwnServer(service)) this.assertAnswers(service);
        const voice = await this.voiceToRead(service, service === first ? wanted : {}, tag, isAssumed, opSignal);
        if (!voice) {
          if (chosen && STAYS_HERE.has(chosen)) throw new NoVoiceError(tag, 'Local Piper');
          continue;
        }
        const sound = await this.speakWith(service, voice, text, opSignal, { tag, onPiece });
        if (sound && fault) input.onInstead?.(this.insteadOf(fault, service));
        return sound;
      } catch (err) {
        if (opSignal.aborted || isExact || (chosen && STAYS_HERE.has(chosen))) throw err;
        const why = err instanceof Error ? err : new Error(String(err));
        input.without?.set(service, why);
        if (isOwnServer(service)) this.servers.failed(service, why.message);
        // Where it broke off nobody knows, so nobody can go on with it
        if (hasBegun) throw why;
        fault ??= { of: service, why };
      }
    }
    throw fault?.why ?? new NoVoiceError(tag);
  }

  private insteadOf({ of, why }: { readonly of: VoiceTtsProvider | SttProvider; readonly why: Error }, by: VoiceTtsProvider | SttProvider): InsteadOf {
    return { of: this.nameOf(of), by: this.nameOf(by), why: why.message };
  }

  private nameOf(service: string): string {
    return isOwnServer(service) ? this.servers.nameOf(service) : SERVICE_NAMES[service] ?? service;
  }

  /** One that did not answer is asked in the background until it does, so nobody waits for it each time. */
  private assertAnswers(id: OwnServerId): void {
    const problem = this.servers.problemOf(id);
    if (problem !== undefined) throw new Error(problem);
  }

  /** The services that read aloud, in the order in which they are taken when none is chosen. */
  private readers(): readonly VoiceTtsProvider[] {
    const own = this.servers.all().filter(({ can }) => can?.readsAloud).map(({ id }) => id).filter(isOwnServer);
    const [here, ...others] = TTS_PROVIDERS;
    return [here, ...own, ...others];
  }

  /** The voice that was chosen, or else one for the language. Nothing when the service has none for it. */
  private async voiceToRead(
    service: VoiceTtsProvider,
    { voice: name, model: chosenModel }: VoiceOfChat,
    tag: string,
    isAssumed: boolean,
    signal: AbortSignal,
  ): Promise<ServiceVoice | undefined> {
    // The settings stored OpenAI's "alloy" when the field was left empty. No other service has a voice of that name.
    const voice = name?.trim().toLowerCase() === 'alloy' ? undefined : name?.trim();
    const isOwn = isOwnServer(service);
    const model = chosenModel ?? (isOwn ? this.servers.find(service)?.can?.speakingModels[0]
      // One voice of ElevenLabs speaks every language, as far as the model knows it.
      : service === 'elevenlabs' ? serviceVoice(service, tag)?.model : undefined);
    if (voice) return { name: voice, model };
    const own = await this.voiceForAsync(service, tag, signal);
    if (own) return { ...own, ...(chosenModel || isOwn ? { model } : {}) };
    if (!isAssumed) return undefined;
    return isOwn ? { name: (await this.servers.voices(service)).voices[0]?.voice, model } : service === 'local-piper' ? {} : serviceVoice(service, 'en-US');
  }

  private async isSetUpAsync(service: VoiceTtsProvider): Promise<boolean> {
    if (isOwnServer(service)) return this.servers.find(service)?.can?.readsAloud === true;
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
    if (isOwnServer(service)) return this.servers.voiceFor(service, tag);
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
    const voices = await piperVoicesAt(this.serverAt(PIPER, { ...dest, url: new URL('.', dest.url) }, signal));
    this.piperVoices = { url, voices };
    return voices;
  }

  /** The voices of a service that is set up, to choose one from. */
  async listVoices(service: VoiceTtsProvider, given?: AbortSignal): Promise<SpeechVoices> {
    this.assertNotDisposed();
    const signal = AbortSignal.any([this.disposeController.signal, ...(given ? [given] : [])]);
    const access = { fetchImpl: this.fetchImpl, dnsLookupFn: this.dnsLookupFn, signal };
    if (isOwnServer(service)) return this.servers.voices(service);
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
        const dest = await resolveProviderDestination(url, 'GOODVIBES_PIPER_URL', this.fetchImpl, this.dnsLookupFn, signal);
        return PIPER_SERVER.voices!(this.serverAt(PIPER, { ...dest, url: new URL('.', dest.url) }, signal), undefined);
      }
      case 'openai': {
        const { apiKey, baseUrl } = await this.resolveOpenAiConfigAsync();
        const dest = await resolveOpenAiDestination(baseUrl, this.fetchImpl, this.dnsLookupFn, signal);
        if (isOpenAiItself(dest.url)) return { voices: voicesByName(OPENAI_VOICES), areAll: true };
        try {
          return await OPENAI_LIKE.voices!(this.serverAt(dest.url.host, dest, signal, apiKey, true), undefined);
        } catch (err) {
          throw new Error(this.scrub(err instanceof Error ? err.message : String(err), apiKey));
        }
      }
    }
  }

  /** Without a name in `voice` the service speaks with its own one. */
  private async speakWith(
    provider: VoiceTtsProvider,
    voice: ServiceVoice,
    text: string,
    opSignal: AbortSignal,
    { tag, onPiece }: { readonly tag: string; readonly onPiece: TakesPiece | undefined },
  ): Promise<SpokenSound | undefined> {
    if (isOwnServer(provider)) {
      const { server, at, kind } = await this.servers.use(provider, opSignal);
      if (!kind.readAloud) throw new Error(`${server.name} doesn't read aloud`);
      try {
        return await kind.readAloud(at, {
          text, voice: voice.name, model: voice.model, language: tag, takesLanguage: server.can?.takesLanguage, onPiece,
        });
      } catch (err) {
        throw new Error(this.scrub(err instanceof Error ? err.message : String(err), at.key));
      }
    }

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
          onPiece,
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
          onPiece,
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
        return await PIPER_SERVER.readAloud!(this.serverAt(PIPER, dest, opSignal), { text, voice: voice.name });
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
          onPiece,
        });
      }
      return await OPENAI_LIKE.readAloud!(this.serverAt(openaiDest.url.host, openaiDest, opSignal, apiKey, true), {
        text, voice: voice.name ?? 'alloy', model: voice.model ?? 'gpt-4o-mini-tts', onPiece,
      });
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
    const languages = [speechLanguage(this.setting(SPEECH_LANGUAGE_SETTING)), speechLanguage(ofBrowser), this.languageHere()];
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

  /**
   * `language` is the one of the browser the person speaks to. The one chosen in the settings goes first. Another service
   * writes down for one that was chosen there and can't.
   */
  private async soundToText(input: {
    readonly audioBase64: string;
    readonly mimeType?: string | undefined;
    readonly provider?: 'auto' | SttProvider | undefined;
    readonly language?: string | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<{ readonly text: string; readonly instead?: InsteadOf }> {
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

    const isExact = input.provider !== undefined && input.provider !== 'auto';
    const wanted = isExact ? input.provider : this.chosenWriter();
    const writers = this.writers(isMp4(input.mimeType));
    let fault: { readonly of: SttProvider; readonly why: Error } | undefined;
    for (const service of wanted ? [wanted, ...writers.filter((other) => other !== wanted)] : writers) {
      if (service !== wanted && !(await this.writesDownAsync(service))) continue;
      this.assertNotDisposed();
      try {
        if (isOwnServer(service)) this.assertAnswers(service);
        const model = service === wanted && !isExact ? this.chosen(VOICE_SETTINGS.writingModel) : undefined;
        const text = await this.writeDownWith(service, { ...input, audioBase64: cleanB64, signal, model });
        return { text, ...(fault ? { instead: this.insteadOf(fault, service) } : {}) };
      } catch (err) {
        if (signal.aborted || isExact || (wanted && STAYS_HERE.has(wanted))) throw err;
        const why = err instanceof Error ? err : new Error(String(err));
        if (isOwnServer(service)) this.servers.failed(service, why.message);
        fault ??= { of: service, why };
      }
    }
    this.assertNotDisposed();
    throw fault?.why ?? new NoSpeechServiceError('dictation');
  }

  private chosenWriter(): SttProvider | undefined {
    const id = this.chosen(VOICE_SETTINGS.writer) ?? '';
    return isOwnServer(id) ? id : STT_PROVIDERS.find((one) => one === id);
  }

  /** The services that write down, in the order in which they are taken when none is chosen. */
  private writers(isForMp4: boolean): readonly SttProvider[] {
    const own = this.servers.all().filter(({ can }) => can?.writesDown).map(({ id }) => id).filter(isOwnServer);
    const [here, deepgram, ...others] = STT_PROVIDERS;
    // Google and Azure can't read that kind of file
    return [here, ...own, deepgram, ...(isForMp4 ? others.toReversed() : others)];
  }

  private async writesDownAsync(service: SttProvider): Promise<boolean> {
    if (isOwnServer(service)) return this.servers.find(service)?.can?.writesDown === true;
    switch (service) {
      case 'local-whisper': return Boolean(await this.lookupAsync('GOODVIBES_WHISPER_URL'));
      case 'deepgram': return Boolean(await this.lookupAsync('DEEPGRAM_API_KEY'));
      default: return this.isSetUpAsync(service);
    }
  }

  private async writeDownWith(provider: SttProvider, input: {
    readonly audioBase64: string;
    readonly mimeType?: string | undefined;
    readonly language?: string | undefined;
    readonly model?: string | undefined;
    readonly signal: AbortSignal;
  }): Promise<string> {
    const { signal, audioBase64: cleanB64 } = input;
    const chosen = speechLanguage(this.setting(SPEECH_LANGUAGE_SETTING));
    const language = this.languagesOfPerson(input.language)[0] ?? 'en-US';
    // OpenAI and Whisper hear by themselves which language it is, so they are only told a chosen one.
    const toWhisper = whisperLanguage(chosen);
    const mimeType = input.mimeType?.trim() || 'audio/wav';
    const sound = (): Buffer<ArrayBuffer> => Buffer.from(cleanB64, 'base64');

    if (isOwnServer(provider)) {
      const { server, at, kind } = await this.servers.use(provider, signal);
      if (!kind.writeDown) throw new Error(`${server.name} doesn't write down speech`);
      try {
        return await kind.writeDown(at, { sound: sound(), mimeType, language: toWhisper, model: input.model ?? server.can?.writingModels[0] });
      } catch (err) {
        throw new Error(this.scrub(err instanceof Error ? err.message : String(err), at.key));
      }
    }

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
        return res.text;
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
        return res.text;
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
          model: input.model,
          language,
          ...(input.mimeType ? { mimeType: input.mimeType } : {}),
          fetchImpl: this.fetchImpl,
          dnsLookupFn: this.dnsLookupFn,
          signal,
        });
        return res.text;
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
        return await WHISPER_SERVER.writeDown!(this.serverAt(WHISPER, whisperDest, signal), { sound: sound(), mimeType, language: toWhisper });
      } catch (err) {
        throw new Error(this.scrub(err instanceof Error ? err.message : String(err)));
      }
    }

    const { apiKey, baseUrl } = await this.resolveOpenAiConfigAsync();
    this.assertNotDisposed();
    const openaiDest = await resolveOpenAiDestination(baseUrl, this.fetchImpl, this.dnsLookupFn, signal);
    this.assertNotDisposed();
    try {
      // OpenAI switches the older models off on February 26, 2027. Other servers may only know those.
      if (!isOpenAiItself(openaiDest.url)) {
        return await OPENAI_LIKE.writeDown!(this.serverAt(openaiDest.url.host, openaiDest, signal, apiKey, true), {
          sound: sound(), mimeType, language: toWhisper, model: input.model ?? 'gpt-4o-mini-transcribe',
        });
      }
      const form = new FormData();
      const model = input.model ?? 'gpt-transcribe';
      form.append('model', model);
      if (toWhisper) form.append(OLDER_WRITERS.test(model) ? 'language' : 'languages[]', toWhisper);
      form.append('file', new Blob([sound()], { type: mimeType }), audioFilenameForMimeType(mimeType));
      const resp = await this.serverAt(OPENAI, openaiDest, signal, apiKey, true).ask('POST', '/audio/transcriptions', { formData: form });
      return await readTranscript(OPENAI, resp, textOf);
    } catch (err) {
      throw new Error(this.scrub(err instanceof Error ? err.message : String(err), apiKey));
    }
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
  shareList?: ShareList,
): GoodVibesModule {
  let shared: SharedListHandle | undefined;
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
      version: '4.6.1',
      kind: 'tool-pack',
      description: 'Local microphone push-to-talk with SpeexDSP WASM noise suppression, streaming spoken turns, and OpenAI / ElevenLabs / Deepgram / Google / Azure / Whisper / Piper providers',
      capabilities: [
        'voice.providers', 'voice.voices', 'voice.synthesize', 'voice.transcribe',
        'voice.recordings.list', 'voice.recordings.add', 'voice.recordings.stop', 'voice.recordings.discard',
        'voice.capture.backends', 'voice.capture.noiseSuppressionSupport', 'voice.capture.diagnoseFailure', 'voice.capture.status',
        'voice.capture.start', 'voice.capture.stop', 'voice.capture.cancel',
        'voice.spoken.stripMarkdown', 'voice.spoken.status', 'voice.spoken.start', 'voice.spoken.push', 'voice.spoken.interrupt', 'voice.spoken.finish',
        'voice.call.start', 'voice.call.sound', 'voice.call.say', 'voice.call.next', 'voice.call.end',
        'voice.servers', 'voice.server.save', 'voice.server.remove',
      ],
    },
    setup(ctx) {
      generation += 1;
      disposed = false;
      const initialSvc = getService();
      initialSvc.reopen();
      shared = shareList?.(sharedServers(() => getService().servers));
      initialSvc.servers.onChange = () => {
        ctx.listChanged?.('speech');
        shared?.changed();
      };
      const ownServer = z.custom<OwnServerId>((id) => SpeechServerSchema.shape.id.safeParse(id).success, 'This is no speech server of yours');
      const reader = z.union([z.enum(TTS_PROVIDERS), ownServer]);
      const readerOrAny = z.union([z.enum(['auto', ...TTS_PROVIDERS]), ownServer]);
      const writerOrAny = z.union([z.enum(['auto', ...STT_PROVIDERS]), ownServer]);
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
        inputSchema: z.object({ provider: reader }),
        handler: async (p, call): Promise<SpeechVoices> => {
          const { voices, areAll } = await getService().listVoices(p.provider, call?.signal);
          return { voices: voices.filter(({ voice }) => SAFE_VOICE_NAME_RE.test(voice)), areAll };
        },
      });
      ctx.registerRpc({
        method: 'voice.synthesize',
        riskClass: 'write',
        description: 'Read a text aloud. Without a provider the service, model and voice of the chat (sessionId) or of the voice settings do it, and another one when that one can\'t.',
        inputSchema: z.object({
          text: z.string().trim().min(1).max(4096),
          voice: z.string().trim().min(1).max(128).regex(SAFE_VOICE_NAME_RE, 'Invalid voice identifier').optional(),
          provider: readerOrAny.optional(),
          model: z.string().trim().min(1).max(256).optional(),
          sessionId: z.string().min(1).optional(),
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
          provider: writerOrAny.optional(),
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
        description: 'Start a streaming spoken-turn TTS session. Without a provider the service, model and voice of the chat (chatId) or of the voice settings read, and the answer says how fast that is to be played.',
        inputSchema: z.object({
          chatId: z.string().min(1).optional(),
          voice: z.string().trim().min(1).max(128).regex(SAFE_VOICE_NAME_RE, 'Invalid voice identifier').optional(),
          provider: readerOrAny.optional(),
          turnId: z.string().trim().min(1).max(128).optional(),
          language: z.string().trim().max(64).optional(),
        }).optional(),
        handler: async (p) => ({
          sessionId: getService().spokenSessions.start({
            language: p?.language,
            chatId: p?.chatId,
            ...(p?.voice ? { voice: p.voice } : {}),
            ...(p?.provider ? { provider: p.provider } : {}),
            ...(p?.turnId ? { turnId: p.turnId } : {}),
          }),
          ...(p?.provider === undefined ? getService().speedOf(p?.chatId) : {}),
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
        description: 'Bring what was said in a call as text, from an app that understands speech itself. Without a text the answer only falls silent.',
        inputSchema: z.object({ callId, utterance: count, text: z.string(), isOverSpeech: z.boolean().optional(), begunMsAgo: count.optional() }),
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
      ctx.registerRpc({
        method: 'voice.servers',
        riskClass: 'read',
        description: 'List the speech servers of your own, and what each could do when it was asked last. With look each is asked again first.',
        inputSchema: z.object({ look: z.boolean().optional() }).optional(),
        handler: async (p) => ({ servers: await getService().servers.known(p?.look === true) }),
      });
      ctx.registerRpc({
        method: 'voice.server.save',
        riskClass: 'admin',
        description: 'Add a speech server of your own, or change one: its address, a name, and a key when it wants one',
        inputSchema: z.object({
          id: ownServer.optional(),
          name: z.string().trim().max(80).optional(),
          address: z.string().trim().min(1).max(2048),
          key: z.string().trim().min(1).max(8192).nullable().optional(),
        }),
        handler: async (p) => ({ id: await getService().servers.save(p) }),
      });
      ctx.registerRpc({
        method: 'voice.server.remove',
        riskClass: 'admin',
        description: 'Remove a speech server of your own, with its key',
        inputSchema: z.object({ id: ownServer }),
        handler: async (p) => ({ removed: await getService().servers.remove(p.id) }),
      });
    },
    async dispose() {
      const myGen = ++generation;
      disposed = true;
      shared?.stop();
      shared = undefined;
      const target = service;
      if (typeof serviceOrFactory === 'function') service = null;
      await target?.dispose();
      if (generation === myGen && typeof serviceOrFactory === 'function') {
        service = null;
      }
    },
  });
}
