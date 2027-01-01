/** The services that write down speech or read text aloud, and what each needs. The same in the web app and the terminal. */
import type { SpeechServerStands } from '@goodvibes/contracts/speech-servers';
import { isSpeechServerId } from '@goodvibes/contracts/voice-settings';
import type { ProgramRpcCall } from './program-models.ts';
import { filledIn, type AccessField } from './sign-in-fields.ts';
import { storeKeys } from './credential-form-save.ts';

export const VOICE_MODULE = 'mod-voice';

export interface SpeechService {
  readonly id: string;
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
  readonly server?: SpeechServerStands | undefined;
}

export const SPEECH_WORDS = {
  title: 'Speech Services',
  about: 'They write down what you say into the microphone and read answers aloud.',
  isOff: 'Voice is switched off.',
  anyReader: 'First one that is ready',
  own: 'Your own speech server',
  aboutOwn: 'One you run yourself, on this computer or at home. GoodVibes asks it what it can do.',
  ownAddress: 'Address',
  ownAddressExample: '192.168.1.20:8000',
  ownName: 'Name',
  aboutOwnName: 'Without one, it goes by its address.',
  aboutOwnKey: 'Only when the server wants one.',
  asking: 'is being asked what it can do…',
} as const;

const ON_THIS_COMPUTER = 'Of the program you run yourself.';

/** Each with what it needs, by the names GoodVibes keeps it under. */
const SERVICES: Readonly<Record<string, { readonly name: string; readonly needs: readonly AccessField[] }>> = {
  openai: { name: 'OpenAI', needs: [{ key: 'OPENAI_API_KEY', label: 'Key', isSecret: true, help: "It is also the one for OpenAI's models." }] },
  elevenlabs: { name: 'ElevenLabs', needs: [{ key: 'ELEVENLABS_API_KEY', label: 'Key', isSecret: true }] },
  deepgram: { name: 'Deepgram', needs: [{ key: 'DEEPGRAM_API_KEY', label: 'Key', isSecret: true }] },
  google: { name: 'Google Cloud', needs: [{ key: 'GOOGLE_CLOUD_SPEECH_API_KEY', label: 'Key', isSecret: true }] },
  azure: {
    name: 'Azure',
    needs: [
      { key: 'AZURE_SPEECH_KEY', label: 'Key', isSecret: true },
      { key: 'AZURE_SPEECH_REGION', label: 'Region', help: 'As Azure writes it, such as westeurope.' },
    ],
  },
  'local-whisper': { name: 'Whisper (local)', needs: [{ key: 'GOODVIBES_WHISPER_URL', label: 'Address', help: ON_THIS_COMPUTER }] },
  'local-piper': { name: 'Piper (local)', needs: [{ key: 'GOODVIBES_PIPER_URL', label: 'Address', help: ON_THIS_COMPUTER }] },
};

/** Only those who know the services can name one of the user's own. */
export const speechServiceName = (id: string, services: readonly SpeechService[] = []): string => (
  SERVICES[id]?.name ?? services.find((one) => one.id === id)?.name ?? (isSpeechServerId(id) ? 'your own speech server' : id)
);

export const speechServiceNeeds = (id: string): readonly AccessField[] => SERVICES[id]?.needs ?? [];

export const speechServiceDoes = ({ supportsStt, hearsLive, supportsTts }: SpeechService): string =>
  [supportsStt ? 'writes down speech' : '', hearsLive ? 'hears live' : '', supportsTts ? 'reads aloud' : ''].filter(Boolean).join(', ');

/** Nothing for one that can be used. */
export const speechServiceStands = ({ available }: SpeechService): string | undefined => (available ? undefined : 'not set up');

export async function readSpeechServices(call: ProgramRpcCall): Promise<readonly SpeechService[]> {
  const { providers } = await call('voice.providers', {}) as { readonly providers: readonly SpeechService[] };
  return providers;
}

export async function saveSpeechService(call: ProgramRpcCall, id: string, typed: Readonly<Record<string, string>>): Promise<string> {
  const note = await storeKeys(call, filledIn(typed));
  return [`Saved for ${speechServiceName(id)}.`, note].filter(Boolean).join(' ');
}

/** What a server of the user's own can do, after its name. Empty when it can't be used, as its problem says why. */
export const ownServerLine = (service: SpeechService): string =>
  service.available ? speechServiceDoes(service) : service.server?.problem === undefined ? SPEECH_WORDS.asking : '';

/** The servers of the user's own are asked again what they can do. What is new comes as a change of the list `speech`. */
export const askOwnServers = (call: ProgramRpcCall): Promise<unknown> => call('voice.servers', { look: true });

/** Without a key it keeps the one it has; null removes that. Gives its id. */
export async function saveOwnServer(call: ProgramRpcCall, server: {
  readonly id?: string | undefined;
  readonly address: string;
  readonly name: string;
  readonly key?: string | null | undefined;
}): Promise<string> {
  const { id, address, name, key } = server;
  const saved = await call('voice.server.save', { ...(id ? { id } : {}), address, name, ...(key === undefined ? {} : { key }) }) as { readonly id: string };
  return saved.id;
}

export const removeOwnServer = (call: ProgramRpcCall, id: string): Promise<unknown> => call('voice.server.remove', { id });
