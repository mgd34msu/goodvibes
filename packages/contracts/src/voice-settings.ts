/** What is set for speaking with GoodVibes, each part for itself. */
import { z } from 'zod';
import { SPEECH_LANGUAGE_SETTING } from './speech-language.ts';

/** What was not chosen is found by itself. */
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

/** Whether the screens for speech show this setting. */
export const isSpeechSetting = (key: string): boolean => key === SPEECH_LANGUAGE_SETTING || Object.values<string>(VOICE_SETTINGS).includes(key);

/** What is chosen of the service that this setting names, and belongs to that one alone: its model and its voice. */
export function settingsOfChoice(key: string): readonly string[] {
  const { writer, writingModel, reader, readingModel, voice } = VOICE_SETTINGS;
  if (key === writer) return [writingModel];
  return key === reader ? [readingModel, voice] : [];
}

/** The settings that belong to a service: where it was chosen, and what was chosen of it. They go when it is taken away. */
export function settingsOfService(service: string, read: (key: string) => unknown): readonly string[] {
  const { listener, writer, reader } = VOICE_SETTINGS;
  return [listener, writer, reader].filter((key) => read(key) === service).flatMap((key) => [key, ...settingsOfChoice(key)]);
}

/** The models that answer in calls, for each program by its `programKey`: what is missing there is as in the chat. */
export const AnsweringModelsSchema = z.record(z.string().min(1), z.object({
  model: z.string().min(1).optional(),
  /** How much it thinks, as the program names it. */
  effort: z.string().min(1).optional(),
}));
export type AnsweringModels = z.infer<typeof AnsweringModelsSchema>;

/** Whether the service with this name is a speech server of the user's own. */
export const isSpeechServerId = (service: string): boolean => service.startsWith('server-');

/** The services that write down a dictation now, each by its id, as `voice.providers` tells. */
export interface WritingNow {
  /** The one that was chosen for it. */
  readonly chosen?: string | undefined;
  /** The one that does it: the chosen one, another one in its place, or the first one when none is chosen. Nothing when none is ready. */
  readonly by?: string | undefined;
  /** It needs plain sound. */
  readonly readsOnlyWav: boolean;
}

/** What was chosen could not do it, and what did it in its place. All are names to read. */
export interface InsteadOf {
  readonly of: string;
  readonly by: string;
  readonly why: string;
}
