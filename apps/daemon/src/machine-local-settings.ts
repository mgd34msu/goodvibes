/**
 * What the user has chosen on this machine among things that it alone has: a speech server at an address of its own, or a
 * model of a connection to one. It counts here until they choose something else here. The other machines keep what they have.
 */
import {
  AnsweringModelsSchema,
  AssistantSettingsSchema,
  isSpeechServerId,
  settingsOfChoice,
  VOICE_SETTINGS,
  type ChosenHere,
  type StartAssistant,
} from '@goodvibes/contracts';
import type { EventSink } from '@goodvibes/kernel';
import type { z } from 'zod';
import type { SharedLists } from './list-replication.ts';

/** The settings in which such a thing can be chosen. The models for the kinds of work are in one setting, and each is a choice of its own. */
const CHOICES = ['model.default', VOICE_SETTINGS.listener, VOICE_SETTINGS.writer, VOICE_SETTINGS.reader, VOICE_SETTINGS.answering] as const;
const TIER_MODELS = 'routing.tierModels';

/** Those that were made for this machine alone. */
const OWN = 'cluster.ownChoices';
/** The same for the assistant, whose settings are copied with its chat. */
const OF_ASSISTANT = 'cluster.ownChoicesOfAssistant';
const ForAssistantSchema = AssistantSettingsSchema.pick({ voice: true, answering: true }).partial();

const LEADS: ReadonlyMap<string, string> = new Map(CHOICES.flatMap((choice) => settingsOfChoice(choice).map((name) => [name, choice] as const)));

export const isChoice = (path: string): boolean => (CHOICES as readonly string[]).includes(path) || path.startsWith(`${TIER_MODELS}.`);

/** The choice that a setting is, or goes with. */
const choiceOf = (path: string): string | undefined => LEADS.get(path) ?? (isChoice(path) ? path : undefined);

export class OwnChoices {
  constructor(
    private readonly sink: Pick<EventSink, 'getSetting' | 'setSetting' | 'deleteSetting' | 'hasSetting'>,
    private readonly lists: Pick<SharedLists, 'placeOf'>,
  ) {}

  /** Where that is which was chosen: on this machine alone, or on all of them. Undefined as long as nobody can say it. */
  placeOf(value: unknown): 'here' | 'everywhere' | undefined {
    if (typeof value === 'string') {
      if (isSpeechServerId(value)) {
        const place = this.lists.placeOf('speech-servers', value);
        return place === 'nowhere' ? 'everywhere' : place;
      }
      const at = value.indexOf('/');
      return at > 0 && this.lists.placeOf('connections', value.slice(0, at).toLowerCase()) === 'here' ? 'here' : 'everywhere';
    }
    const models = Object.values(AnsweringModelsSchema.safeParse(value).data ?? {});
    return models.some(({ model }) => model !== undefined && this.placeOf(model) === 'here') ? 'here' : 'everywhere';
  }

  /** Whether nobody can say yet where that is which this setting is about. */
  isUnclear(path: string): boolean {
    const choice = choiceOf(path);
    return choice !== undefined && this.placeOf(this.valueOf(choice)) === undefined;
  }

  all(): readonly string[] {
    return this.sink.getSetting<readonly string[]>(OWN, []);
  }

  /** Whether what is set here under this path counts for this machine alone. From then on it does until something else is chosen here. */
  has(path: string): boolean {
    const choice = choiceOf(path);
    if (choice === undefined) return false;
    if (this.all().includes(choice)) return true;
    if (this.placeOf(this.valueOf(choice)) !== 'here') return false;
    this.add(choice);
    return true;
  }

  add(choice: string): void {
    const all = this.all();
    if (!all.includes(choice)) this.sink.setSetting(OWN, [...all, choice]);
  }

  /** Whether one of them was. */
  drop(...choices: readonly string[]): boolean {
    const all = this.all();
    const left = all.filter((choice) => !choices.includes(choice));
    if (left.length === all.length) return false;
    if (left.length > 0) this.sink.setSetting(OWN, left);
    else this.clear();
    return true;
  }

  /** Also those that were made before this machine came into the group. */
  look(): void {
    for (const choice of CHOICES) this.has(choice);
  }

  clear(): void {
    if (this.sink.hasSetting(OWN)) this.sink.deleteSetting(OWN);
  }

  /** What the assistant speaks and answers with on this machine alone. */
  ofAssistant(): ChosenHere {
    const { voice, answering } = this.assistantKeeps();
    // Its speech server may have been removed.
    const isThere = voice && this.lists.placeOf('speech-servers', voice.service) !== 'nowhere';
    return { ...(isThere ? { voice } : {}), ...(answering ? { answering } : {}) };
  }

  /** Takes note of what is chosen for the assistant on this machine, and gives what of it counts for all of them. */
  keepOfAssistant(wanted: StartAssistant): StartAssistant {
    const { voice, answering, ...rest } = wanted;
    if (voice === undefined && answering === undefined) return wanted;
    const before = this.assistantKeeps();
    const isOwnVoice = voice ? this.placeOf(voice.service) !== 'everywhere' : false;
    const isOwnAnswering = answering ? this.placeOf(answering) === 'here' : false;
    const ownVoice = voice === undefined ? before.voice : isOwnVoice ? voice : undefined;
    const ownAnswering = answering === undefined ? before.answering : isOwnAnswering ? answering : undefined;
    const own = { ...(ownVoice ? { voice: ownVoice } : {}), ...(ownAnswering ? { answering: ownAnswering } : {}) } satisfies ChosenHere;
    if (Object.keys(own).length > 0) this.sink.setSetting(OF_ASSISTANT, own);
    else if (this.sink.hasSetting(OF_ASSISTANT)) this.sink.deleteSetting(OF_ASSISTANT);
    return { ...rest, ...(voice === undefined || isOwnVoice ? {} : { voice }), ...(answering === undefined || isOwnAnswering ? {} : { answering }) };
  }

  private assistantKeeps(): z.infer<typeof ForAssistantSchema> {
    return ForAssistantSchema.safeParse(this.sink.getSetting<unknown>(OF_ASSISTANT, {})).data ?? {};
  }

  private valueOf(choice: string): unknown {
    if (!choice.startsWith(`${TIER_MODELS}.`)) return this.sink.getSetting<unknown>(choice, undefined);
    return this.sink.getSetting<Readonly<Record<string, unknown>> | null>(TIER_MODELS, null)?.[choice.slice(TIER_MODELS.length + 1)];
  }
}
