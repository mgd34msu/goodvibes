/** The services that write down speech or read text aloud, in the words of the settings. */
export interface SpeechService {
  readonly id: string;
  readonly supportsStt: boolean;
  readonly supportsTts: boolean;
  readonly available: boolean;
}

const NAMES: Readonly<Record<string, string>> = {
  openai: 'OpenAI',
  elevenlabs: 'ElevenLabs',
  deepgram: 'Deepgram',
  google: 'Google Cloud',
  azure: 'Azure',
  'local-whisper': 'Whisper (local)',
  'local-piper': 'Piper (local)',
};

export const speechServiceName = (id: string): string => NAMES[id] ?? id;

export const speechServiceDoes = ({ supportsStt, supportsTts }: SpeechService): string =>
  [supportsStt ? 'writes down speech' : '', supportsTts ? 'reads aloud' : ''].filter(Boolean).join(', ');

export const speechServiceStands = ({ available }: SpeechService): string => (available ? 'ready' : 'not set up');
