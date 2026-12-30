/** Speech servers somebody runs themselves: what GoodVibes knows of them. */
import { z } from 'zod';

/** One for each file in `modules/mod-voice/src/servers`. */
export const SPEECH_SERVER_KINDS = ['openai', 'whisper-cpp', 'whisper', 'piper'] as const;
export type SpeechServerKind = (typeof SPEECH_SERVER_KINDS)[number];

/** The settings of the parts of speech. Each is chosen for itself, and what was not chosen is found by itself. */
export const VOICE_SETTINGS = {
  /** What notices when somebody begins and stops to speak in a call: a server that hears live, or else the app itself. */
  listener: 'voice.listening',
  writer: 'voice.sttProvider',
  writingModel: 'voice.sttModel',
  reader: 'voice.ttsProvider',
  readingModel: 'voice.ttsModel',
  voice: 'voice.ttsVoice',
  speed: 'voice.ttsSpeed',
  /** The models that answer in calls. */
  answering: 'voice.answering',
  /** Begins the answer at the first short silence. */
  early: 'voice.early',
} as const;

/** The models that answer in calls, for each program by its `programKey`: what is missing there is as in the chat. */
export const AnsweringModelsSchema = z.record(z.string().min(1), z.object({
  model: z.string().min(1).optional(),
  /** How much it thinks, as the program names it. */
  effort: z.string().min(1).optional(),
}));
export type AnsweringModels = z.infer<typeof AnsweringModelsSchema>;

/** What was chosen could not do it, and what did it in its place. All are names to read. */
export interface InsteadOf {
  readonly of: string;
  readonly by: string;
  readonly why: string;
}

const names = z.array(z.string().min(1));

/** What a server has answered when it was asked what it can do. */
export const SpeechServerSkillsSchema = z.object({
  kind: z.enum(SPEECH_SERVER_KINDS),
  writesDown: z.boolean(),
  /** It takes the sound while somebody still speaks, and says when they begin and stop. */
  hearsLive: z.boolean(),
  readsAloud: z.boolean(),
  /** Empty when it doesn't say, or has only the one it was started with. */
  writingModels: names,
  speakingModels: names,
  /** Whether it takes the name of a language, as the models of Qwen do. */
  takesLanguage: z.boolean().optional(),
});
export type SpeechServerSkills = z.infer<typeof SpeechServerSkillsSchema>;

export const SpeechServerSchema = z.object({
  /** Also the name of the service, wherever one of them is chosen: "server-1f2e3d". */
  id: z.string().regex(/^server-[a-z0-9]{4,32}$/),
  name: z.string().trim().min(1),
  address: z.string().trim().min(1),
  /** As it answered last. Missing until it has answered once. */
  can: SpeechServerSkillsSchema.optional(),
});
export type SpeechServer = z.infer<typeof SpeechServerSchema>;

/** The setting they are kept in. Their keys are in the encrypted store, under `speechServerKey`. */
export const SPEECH_SERVERS_SETTING = 'speech.servers';
export const speechServerKey = (id: string): string => `speech.server.${id}`;

export const isSpeechServerId = (service: string): boolean => service.startsWith('server-');

/** What `voice.servers` tells of each. */
export interface KnownSpeechServer extends SpeechServer {
  readonly hasKey: boolean;
  /** Why it can't be used right now. */
  readonly problem?: string | undefined;
}

/** An address as somebody types it, as one that can be asked: "192.168.1.5:8000" is "http://192.168.1.5:8000". */
export function speechServerAddress(typed: string): string {
  const address = typed.trim().replace(/^ws(s?):\/\//i, 'http$1://');
  const whole = /^[a-z][a-z0-9+.-]*:\/\//i.test(address) ? address : `http://${address}`;
  return whole.replace(/\/+$/, '');
}

/** In words, for its row: "Writes down speech, hears live and reads aloud" */
export function speechServerDoes({ writesDown, hearsLive, readsAloud }: Pick<SpeechServerSkills, 'writesDown' | 'hearsLive' | 'readsAloud'>): string {
  const all = [writesDown ? 'writes down speech' : '', hearsLive ? 'hears live' : '', readsAloud ? 'reads aloud' : ''].filter(Boolean);
  const said = all.length > 1 ? `${all.slice(0, -1).join(', ')} and ${all.at(-1)}` : all.join('');
  return said && said[0]!.toUpperCase() + said.slice(1);
}
