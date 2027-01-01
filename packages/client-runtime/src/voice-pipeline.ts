/**
 * The parts of speaking with GoodVibes, each chosen for itself: what listens, what writes down, what answers in calls, and
 * what speaks. The same in the web app and the terminal app.
 */
import { acpSelection, programKey, THINKING_OPTION, type DriverId, type OptionValue, type ProgramRef } from '@goodvibes/contracts/programs';
import { SPEECH_LANGUAGE_SETTING } from '@goodvibes/contracts/speech-language';
import { AnsweringModelsSchema, isSpeechServerId, settingsOfChoice, VOICE_SETTINGS, type AnsweringModels } from '@goodvibes/contracts/voice-settings';
import type { ProgramRpcCall } from './program-models.ts';
import { isNotInstalled, nameOfProgram } from './program-state.ts';
import { readSpeechServices, speechServiceName, SPEECH_WORDS, type SpeechService } from './speech-services.ts';
import type { ChosenVoice } from './speech-voices.ts';

export const PART_WORDS = {
  title: 'Speaking With GoodVibes',
  about: 'Each part is chosen for itself. When one can\'t do its part, another one that is ready does it, and the call says why.',
  listener: 'Listening',
  aboutListener: 'Notices in a call when you begin and stop to speak.',
  appListens: 'GoodVibes itself',
  noListener: 'Only a speech server of your own can do this in place of GoodVibes.',
  writer: 'Writing down',
  aboutWriter: 'Turns what you say into text, in calls and when you dictate.',
  answering: 'Answering',
  aboutAnswering: 'The model that answers in calls, for each program. What you type is still answered by the model of the chat.',
  asInChat: 'As in the chat',
  reader: 'Speaking',
  aboutReader: 'Reads answers aloud, in calls and in chats.',
  model: 'Model',
  usualModel: 'Usual model',
  otherModel: 'Another model…',
  language: 'Language You Speak',
  aboutLanguage: 'Automatic takes the language of the browser you speak to. The wake word uses it too.',
  voice: 'Voice',
  anyVoice: 'One for the language of the text',
  anyVoiceAbout: 'The service takes one it has.',
  speed: 'Speed',
  add: 'Add',
  early: 'Begin the answer in the first pause',
  aboutEarly: 'Answers come sooner. When you go on speaking, the answer that was begun is dropped, and with a paid model '
    + 'every such pause costs the beginning of an answer; the usage counts it. It works for GoodVibes\' own agent, not for outside programs.',
} as const;

/** The parts that a service of its own does. */
export type SpeechPart = 'listener' | 'writer' | 'reader';

export interface VoiceParts {
  /** Empty for each as long as nobody has chosen. */
  readonly listener: string;
  readonly writer: string;
  readonly writingModel: string;
  readonly language: string;
  readonly reader: string;
  readonly readingModel: string;
  readonly voice: string;
  /** 1 is as the voice speaks. */
  readonly speed: number;
  readonly answering: AnsweringModels;
  readonly early: boolean;
}

const KEYS: Readonly<Record<keyof VoiceParts, string>> = {
  listener: VOICE_SETTINGS.listener,
  writer: VOICE_SETTINGS.writer,
  writingModel: VOICE_SETTINGS.writingModel,
  language: SPEECH_LANGUAGE_SETTING,
  reader: VOICE_SETTINGS.reader,
  readingModel: VOICE_SETTINGS.readingModel,
  voice: VOICE_SETTINGS.voice,
  speed: VOICE_SETTINGS.speed,
  answering: VOICE_SETTINGS.answering,
  early: VOICE_SETTINGS.early,
};

export async function readVoiceParts(call: ProgramRpcCall): Promise<VoiceParts> {
  const stored = async (part: keyof VoiceParts): Promise<unknown> => (await call('settings.get', { key: KEYS[part] }) as { readonly value?: unknown }).value;
  const text = async (part: keyof VoiceParts): Promise<string> => {
    const value = await stored(part);
    return typeof value === 'string' ? value : '';
  };
  const [listener, writer, writingModel, language, reader, readingModel, voice, speed, answering, early] = await Promise.all([
    text('listener'), text('writer'), text('writingModel'), text('language'), text('reader'), text('readingModel'), text('voice'),
    stored('speed'), stored('answering'), stored('early'),
  ]);
  return {
    listener, writer, writingModel, language, reader, readingModel, voice,
    speed: typeof speed === 'number' && speed > 0 ? speed : 1,
    answering: AnsweringModelsSchema.safeParse(answering).data ?? {},
    early: early === true,
  };
}

/** What goes back to how it is at first is not stored. */
const isUsual = (value: VoiceParts[keyof VoiceParts]): boolean =>
  value === '' || value === 1 || value === false || (typeof value === 'object' && Object.keys(value).length === 0);

/** What belonged to another service goes before that one, or in the same moment, so that nothing is asked of the next one that it doesn't have. */
export async function saveVoiceParts(call: ProgramRpcCall, change: Partial<VoiceParts>): Promise<void> {
  const changes = (Object.keys(change) as (keyof VoiceParts)[]).flatMap((part) => {
    const value = change[part];
    return value === undefined ? [] : [{ key: KEYS[part], value, isTakenBack: isUsual(value) }];
  });
  const set = changes.filter(({ isTakenBack }) => !isTakenBack);
  const goAlong = set.flatMap(({ key }) => settingsOfChoice(key));
  for (const { key } of changes.filter(({ key, isTakenBack }) => isTakenBack && !goAlong.includes(key)).reverse()) await call('settings.delete', { key });
  for (const { key, value } of set) await call('settings.set', { key, value, ...(settingsOfChoice(key).length > 0 ? { isOtherService: true } : {}) });
}

/** Another service for a part. The model and the voice of the one before are not its own. */
export function otherService(part: SpeechPart, id: string): Partial<VoiceParts> {
  if (part === 'listener') return { listener: id };
  return part === 'writer' ? { writer: id, writingModel: '' } : { reader: id, readingModel: '', voice: '' };
}

/** A voice that was chosen, with its service. Null is one for the language of the text. */
export function otherVoice({ reader }: VoiceParts, chosen: ChosenVoice | null): Partial<VoiceParts> {
  if (!chosen) return { voice: '', speed: 1 };
  const { service, voice, speed = 1 } = chosen;
  return { ...(service === reader ? {} : otherService('reader', service)), voice, speed };
}

const DOES: Readonly<Record<SpeechPart, (service: SpeechService) => boolean>> = {
  listener: ({ hearsLive }) => hearsLive === true,
  writer: ({ supportsStt }) => supportsStt,
  reader: ({ supportsTts }) => supportsTts,
};

export const doesPart = (part: SpeechPart, service: SpeechService): boolean => DOES[part](service);

/** Those that are ready for a part, by name, and the one that is chosen though it isn't. The first, without a name, is what does it as long as none is chosen. */
export function choicesFor(part: SpeechPart, services: readonly SpeechService[], chosen: string, unset: string): readonly { readonly id: string; readonly name: string }[] {
  const ready = services.filter((service) => service.available && doesPart(part, service)).map(({ id }) => ({ id, name: speechServiceName(id, services) }));
  const isMissing = chosen !== '' && !ready.some(({ id }) => id === chosen);
  const isReady = services.some(({ id, available }) => id === chosen && available);
  return [
    { id: '', name: part === 'listener' ? PART_WORDS.appListens : ready.length > 0 ? SPEECH_WORDS.anyReader : unset },
    ...ready,
    ...(isMissing ? [{ id: chosen, name: `${speechServiceName(chosen, services)} (${isReady ? 'can\'t do this' : isSpeechServerId(chosen) ? 'not ready' : 'not set up'})` }] : []),
  ];
}

/** The ones that could be set up for a part. */
export const missingFor = (part: SpeechPart, services: readonly SpeechService[]): readonly SpeechService[] =>
  services.filter((service) => !service.available && !service.server && doesPart(part, service));

/** The models to choose from for a part; missing when its service has only one, or none was chosen. */
export function modelsFor(part: 'writer' | 'reader', services: readonly SpeechService[], chosen: string): readonly string[] | undefined {
  const service = services.find(({ id }) => id === chosen);
  return part === 'writer' ? service?.writingModels : service?.speakingModels;
}

/** Why something that was just set up can't do the part it was set up for; undefined when it can. It is asked first. */
export async function whyNotFor(call: ProgramRpcCall, part: SpeechPart, id: string): Promise<string | undefined> {
  if (isSpeechServerId(id)) await call('voice.servers', { look: true });
  const services = await readSpeechServices(call);
  const service = services.find((one) => one.id === id);
  if (service?.available && doesPart(part, service)) return undefined;
  const name = speechServiceName(id, services);
  if (service?.server?.problem !== undefined) return service.server.problem;
  return { listener: `${name} doesn't hear live.`, writer: `${name} doesn't write down speech.`, reader: `${name} doesn't read aloud.` }[part];
}

/** A program that answers in chats, whose model for calls can be chosen. */
export interface AnsweringProgram {
  /** As `programKey` names it. */
  readonly key: string;
  readonly program: ProgramRef;
  readonly name: string;
}

interface AcpAgents {
  readonly agents: readonly { readonly id: string; readonly displayName?: string | undefined; readonly installed: boolean }[];
}

/** The names of the agents over ACP whose program is there. */
export async function readAcpAgents(call: ProgramRpcCall): Promise<ReadonlyMap<string, string>> {
  const { agents } = await call('acp.agents.list', {}) as AcpAgents;
  return new Map(agents.filter(({ installed }) => installed).map(({ id, displayName }) => [id, displayName?.trim() || id]));
}

type Drivers = readonly { readonly id: DriverId; readonly installed?: boolean | undefined }[];

/** GoodVibes' own agent, the programs that are installed, and those that a model was chosen for. */
export function answeringPrograms(
  drivers: Drivers,
  agents: ReadonlyMap<string, string>,
  answering: AnsweringModels,
): readonly AnsweringProgram[] {
  const keys = new Set([
    'native',
    ...drivers.filter(({ id }) => id !== 'native' && id !== 'acp' && !isNotInstalled(drivers, id)).map(({ id }) => id),
    ...[...agents.keys()].map((id) => programKey('acp', id)),
    ...Object.keys(answering),
  ]);
  return [...keys].flatMap((key) => {
    const { acpAgentId } = acpSelection(key);
    if (acpAgentId) return [{ key, program: { driverId: 'acp', acpAgentId }, name: agents.get(acpAgentId) ?? acpAgentId }];
    const driverId = key === 'native' ? key : drivers.find(({ id }) => id === key)?.id;
    return driverId ? [{ key, program: { driverId }, name: nameOfProgram(driverId) }] : [];
  });
}

/** The program that answers in a chat, and those that a model was chosen for. */
export function programsOfChat(
  drivers: Drivers,
  chat: { readonly driverId: DriverId; readonly model?: string | undefined } | undefined,
  answering: AnsweringModels,
): readonly AnsweringProgram[] {
  const own = chat && programKey(chat.driverId, acpSelection(chat.model).acpAgentId);
  const all = answeringPrograms(drivers, new Map(), own === undefined ? answering : { [own]: {}, ...answering });
  return all.filter(({ key }) => key === own || answering[key]);
}

/** With another model or effort for one of the programs; undefined for either is as in the chat. */
export function otherAnswer(answering: AnsweringModels, key: string, change: { readonly model?: string | undefined; readonly effort?: string | undefined }): AnsweringModels {
  const { model, effort } = { ...answering[key], ...change };
  const { [key]: _before, ...others } = answering;
  return model === undefined && effort === undefined ? others : { ...others, [key]: { ...(model === undefined ? {} : { model }), ...(effort === undefined ? {} : { effort }) } };
}

/** What answers in calls, in a few words: "gpt-5.5, high", or how it is without a choice. */
export function answeringLine(chosen: AnsweringModels[string] | undefined, unset: string, nameOf: (model: string) => string = (model) => model): string {
  if (!chosen || (chosen.model === undefined && chosen.effort === undefined)) return unset;
  const model = chosen.model === undefined ? undefined : nameOf(chosen.model);
  return [model ?? unset, chosen.effort && `thinking: ${chosen.effort}`].filter(Boolean).join(', ');
}

/** The chosen effort as the options of a model hold it, for a list that shows what can be set. */
export const effortAsOption = (effort: string | undefined): readonly OptionValue[] => (effort === undefined ? [] : [{ id: THINKING_OPTION, value: effort }]);
