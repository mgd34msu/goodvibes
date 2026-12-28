/** What can be set for a conversation's model, as the web app, the phone and the terminal show it. */
import {
  acpSelection,
  choiceName,
  chosenValue,
  countsAt,
  findProgramModel,
  isFast,
  LEFT_TO_PROGRAM,
  MODE_OPTION,
  namedOption,
  nextThinkingLevel,
  offeredEffort,
  optionsOf,
  optionsSummary,
  thinkingSetBy,
  THINKING_OPTION,
  valueInUse,
  valueInWords,
  valuesOf,
  withValue,
  type ChoiceOption,
  type DriverId,
  type OptionsInUse,
  type OptionValue,
  type ProgramModels,
} from '@goodvibes/contracts/programs';
import type { ProgramRpcCall } from './program-models.ts';

interface AnsweredConversation {
  readonly driverId: DriverId;
  readonly model?: string | undefined;
  readonly options?: readonly OptionValue[] | undefined;
  /** The thinking level it was started or brought along with; it counts before the one among the options. */
  readonly reasoningEffort?: string | undefined;
}

const withOwnThinking = ({ reasoningEffort }: AnsweredConversation, values: readonly OptionValue[]): readonly OptionValue[] =>
  (reasoningEffort ? withValue(values, THINKING_OPTION, reasoningEffort) : values);

export interface OptionChoiceRow {
  /** What to set; `null` leaves it to the program. */
  readonly value: string | null;
  readonly label: string;
  readonly detail?: string | undefined;
  readonly isOn: boolean;
  readonly isDefault: boolean;
  /** Why it cannot be picked now. */
  readonly blocked?: string | undefined;
}

export interface OptionGroup {
  readonly id: string;
  readonly name: string;
  readonly detail?: string | undefined;
  /** Why nothing in it can be picked now. */
  readonly blocked?: string | undefined;
  readonly rows: readonly OptionChoiceRow[];
}

export interface OptionSwitchRow {
  readonly id: string;
  readonly name: string;
  readonly detail?: string | undefined;
  readonly isOn: boolean;
}

export interface ModelOptionsView {
  /** The values in force in a few words; empty when none of them is worth a word. */
  readonly summary: string;
  readonly isFast: boolean;
  readonly groups: readonly OptionGroup[];
  readonly switches: readonly OptionSwitchRow[];
  /** Why there is nothing to change, with what is set all the same. */
  readonly note?: string | undefined;
  readonly thinkingUp: string | undefined;
  readonly thinkingDown: string | undefined;
}

const LEVEL_NAMES: Readonly<Record<string, string>> = { low: 'Low', medium: 'Medium', high: 'High', max: 'Max', yolo: 'YOLO' };

/** Claude Code thinks its hardest about a message with this word in it. */
const THINK_HARDEST = /\bultrathink\b/i;

export function modelOptionsView(input: {
  readonly list: ProgramModels | undefined;
  readonly conversation: AnsweredConversation;
  readonly programName: string;
  readonly autonomyLevel?: OptionsInUse['autonomyLevel'];
  /** What is in the message box. */
  readonly message?: string | undefined;
}): ModelOptionsView | undefined {
  const { list, conversation, programName, autonomyLevel, message = '' } = input;
  if (!list || list.checkedAt === undefined || conversation.driverId === 'native') return undefined;
  const { model } = conversation;
  const options = optionsOf(list, model);
  if (!options) return unknownOptions(list, conversation, programName);
  if (options.length === 0) return undefined;
  const use: OptionsInUse = { options, values: withOwnThinking(conversation, valuesOf(conversation, options)), effort: list.effort, autonomyLevel };
  const thinksHardest = conversation.driverId === 'claude-code' && THINK_HARDEST.test(message);
  const thinksAnyway = thinkingSetBy(use);
  const thinkingBlocked = thinksHardest
    ? 'The word "ultrathink" in your message asks for the hardest thinking, for this message only.'
    : thinksAnyway && `${thinksAnyway.name} is on and sets this itself.`;
  return {
    summary: optionsSummary(use),
    isFast: isFast(use),
    groups: options.flatMap((option): OptionGroup[] => option.kind === 'switch' ? [] : [{
      id: option.id,
      name: option.name,
      detail: option.description,
      blocked: option.id === THINKING_OPTION ? thinkingBlocked : undefined,
      rows: choiceRows(option, use, programName),
    }]),
    switches: options.flatMap((option): OptionSwitchRow[] => option.kind === 'switch'
      ? [{ id: option.id, name: option.name, detail: option.description, isOn: valueInUse(use, option) === true }]
      : []),
    thinkingUp: thinkingBlocked ? undefined : nextThinkingLevel(use, 1),
    thinkingDown: thinkingBlocked ? undefined : nextThinkingLevel(use, -1),
  };
}

function choiceRows(option: ChoiceOption, use: OptionsInUse, programName: string): readonly OptionChoiceRow[] {
  const inUse = valueInUse(use, option);
  const chosen = chosenValue(use.values, option.id);
  const isLeft = !option.choices.some(({ id }) => id === chosen)
    && !(option.id === THINKING_OPTION && offeredEffort(typeof chosen === 'string' ? chosen : use.effort, option.choices.map(({ id }) => id)));
  const now = option.choices.find(({ id }) => id === inUse)?.name;
  const isMode = option.id === MODE_OPTION;
  return [
    // The program does not say what it does by itself, so there is no choice to mark as the default.
    ...(option.default === undefined
      ? [{
          value: null,
          label: isMode ? 'As the autonomy level sets it' : `As ${programName} has it`,
          ...(isLeft && now && !isMode ? { detail: `Now ${now}` } : {}),
          isOn: isLeft || inUse === undefined,
          isDefault: true,
        }]
      : []),
    ...option.choices.map((choice): OptionChoiceRow => ({
      value: choice.id,
      label: choiceName(option, choice.id),
      detail: choice.description,
      isOn: choice.id === inUse && (option.default !== undefined || !isLeft),
      isDefault: choice.id === option.default,
      blocked: countsAt(choice, use.autonomyLevel)
        ? undefined
        : `Only from the autonomy level ${LEVEL_NAMES[choice.fromLevel ?? ''] ?? choice.fromLevel} on`,
    })),
  ];
}

/** A model that is not, or no longer, in the program's list, or one whose options nobody has told yet. */
function unknownOptions(list: ProgramModels, conversation: AnsweredConversation, programName: string): ModelOptionsView | undefined {
  const { model, options: chosen = [] } = conversation;
  const values = withOwnThinking(conversation, chosen);
  const listed = findProgramModel(list.models, model);
  if (!listed && values.length === 0) return undefined;
  const set = values
    .filter(({ id, value }) => !(id === THINKING_OPTION && value === LEFT_TO_PROGRAM))
    .map((value) => valueInWords(namedOption(list, model, value.id), value));
  const name = listed?.displayName ?? acpSelection(model).model ?? programName;
  return {
    summary: set.join(', '),
    isFast: false,
    groups: [],
    switches: [],
    note: `${listed
      ? `The options of ${name} are known after the first message.`
      : `${programName} no longer lists ${name}, so its options cannot be changed.`}${set.length > 0 ? ` Set: ${set.join(', ')}.` : ''}`,
    thinkingUp: undefined,
    thinkingDown: undefined,
  };
}

/**
 * Sets the level of every conversation without one of its own, as one of `REASONING_CHOICES`. The conversation it is picked
 * in follows it too: a level of its own goes.
 */
export async function chooseReasoningEffort(
  call: ProgramRpcCall,
  choice: string,
  pickedIn?: { readonly id: string; readonly reasoningEffort?: string | undefined } | undefined,
): Promise<void> {
  const key = 'model.reasoningEffort';
  await (choice === 'auto' ? call('settings.delete', { key }) : call('settings.set', { key, value: choice }));
  if (pickedIn?.reasoningEffort) await call('session.setOverrides', { sessionId: pickedIn.id, reasoningEffort: null });
}

/**
 * Sets something for a conversation's model, from the next message on; `null` leaves it to the program.
 * Gives all that is set then.
 */
export async function chooseModelOption(
  call: ProgramRpcCall,
  sessionId: string,
  id: string,
  value: string | boolean | null,
): Promise<readonly OptionValue[] | undefined> {
  const updated = await call('session.update', { sessionId, options: [{ id, value }] }) as { readonly options?: readonly OptionValue[] };
  return updated.options;
}
