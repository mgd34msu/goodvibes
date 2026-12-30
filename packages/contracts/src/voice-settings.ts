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

/** The settings that belong to a service: where it was chosen, and what was chosen of it. They go when it is taken away. */
export function settingsOfService(service: string, read: (key: string) => unknown): readonly string[] {
  const { listener, writer, writingModel, reader, readingModel, voice } = VOICE_SETTINGS;
  return [
    ...(read(listener) === service ? [listener] : []),
    ...(read(writer) === service ? [writer, writingModel] : []),
    ...(read(reader) === service ? [reader, readingModel, voice] : []),
  ];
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

/** What was chosen could not do it, and what did it in its place. All are names to read. */
export interface InsteadOf {
  readonly of: string;
  readonly by: string;
  readonly why: string;
}
