/** The services that write down speech or read text aloud: what each needs, and which one reads. The same in the web app and the terminal. */
import type { ProgramRpcCall } from './program-models.ts';
import { filledIn, type AccessField } from './sign-in-fields.ts';
import { storeKeys } from './stored-keys.ts';

export const VOICE_MODULE = 'mod-voice';

export interface SpeechService {
  readonly id: string;
  readonly supportsStt: boolean;
  readonly supportsTts: boolean;
  readonly available: boolean;
}

export const SPEECH_WORDS = {
  title: 'Speech Services',
  about: 'They write down what you say into the microphone and read answers aloud. Without the name of a voice, a service takes one for the language of the text.',
  isOff: 'Voice is switched off.',
  reader: 'Service that reads aloud',
  anyReader: 'First one that is ready',
  voice: 'Name of the voice',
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

export const speechServiceName = (id: string): string => SERVICES[id]?.name ?? id;

export const speechServiceNeeds = (id: string): readonly AccessField[] => SERVICES[id]?.needs ?? [];

export const speechServiceDoes = ({ supportsStt, supportsTts }: SpeechService): string =>
  [supportsStt ? 'writes down speech' : '', supportsTts ? 'reads aloud' : ''].filter(Boolean).join(', ');

export const speechServiceStands = ({ available }: SpeechService): string => (available ? 'ready' : 'not set up');

export async function readSpeechServices(call: ProgramRpcCall): Promise<readonly SpeechService[]> {
  const { providers } = await call('voice.providers', {}) as { readonly providers: readonly SpeechService[] };
  return providers;
}

export async function saveSpeechService(call: ProgramRpcCall, id: string, typed: Readonly<Record<string, string>>): Promise<string> {
  const note = await storeKeys(call, filledIn(typed));
  return [`Saved for ${speechServiceName(id)}.`, note].filter(Boolean).join(' ');
}

/** Which service reads aloud, and with which voice. Both are empty as long as nobody has chosen. */
export interface ReadingVoice {
  readonly service: string;
  readonly voice: string;
}

const SETTINGS = { service: 'voice.ttsProvider', voice: 'voice.ttsVoice' } as const satisfies Record<keyof ReadingVoice, string>;

export async function readReadingVoice(call: ProgramRpcCall): Promise<ReadingVoice> {
  const stored = async (key: string): Promise<string> => {
    const { value } = await call('settings.get', { key }) as { readonly value?: unknown };
    return typeof value === 'string' ? value : '';
  };
  const [service, voice] = await Promise.all([stored(SETTINGS.service), stored(SETTINGS.voice)]);
  return { service, voice };
}

export const chooseReadingVoice = (call: ProgramRpcCall, which: keyof ReadingVoice, value: string): Promise<unknown> =>
  call('settings.set', { key: SETTINGS[which], value });
