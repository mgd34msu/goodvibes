/**
 * What the user can set for a model beside its name, in one shape for every program.
 * Without zod, so the web app's first load stays small.
 */
import type { AutonomyLevel } from './autonomy.ts';

/** The ids of options that mean the same in every program, whatever the program calls them. */
export const THINKING_OPTION = 'thinking';
export const SPEED_OPTION = 'speed';
export const CONTEXT_OPTION = 'contextWindow';
/** Picking a mode of an ACP agent. Which ones can be picked depends on the autonomy level. */
export const MODE_OPTION = 'mode';

export interface ModelChoice {
  readonly id: string;
  readonly name: string;
  readonly description?: string | undefined;
  /** Among speeds: a fast one. */
  readonly isFast?: boolean | undefined;
  /** The lowest autonomy level at which it counts. */
  readonly fromLevel?: AutonomyLevel | undefined;
}

interface OptionName {
  readonly id: string;
  readonly name: string;
  readonly description?: string | undefined;
}

export interface ChoiceOption extends OptionName {
  readonly kind: 'choice';
  readonly choices: readonly ModelChoice[];
  /** What runs when nothing is chosen, where the program says so. */
  readonly default?: string | undefined;
  /** What the program had it set to by itself when it last told; no promise for a new conversation. */
  readonly current?: string | undefined;
  /** The highest choice the user's settings of the program allow; those after it run at this one. */
  readonly cap?: string | undefined;
}

export interface SwitchOption extends OptionName {
  readonly kind: 'switch';
  readonly default?: boolean | undefined;
  readonly current?: boolean | undefined;
  /** While it is on, the model thinks at this level whatever is chosen. */
  readonly thinksAt?: string | undefined;
}

export type ModelOption = ChoiceOption | SwitchOption;

/** One thing the user has set: only what they chose themselves is ever in such a list. */
export interface OptionValue {
  readonly id: string;
  readonly value: string | boolean;
}

/** A thinking choice that leaves the level to the program, also where one is kept for all its models. No level of a program is without a name. */
export const LEFT_TO_PROGRAM = '';
/** The level at which a model doesn't think. One that has no such level thinks as its program has it. */
const NO_THINKING = 'none';

/** Whether a thinking choice leaves the level to the program. */
export const isLeftToProgram = (value: string | boolean, option: ModelOption | undefined): boolean =>
  value === LEFT_TO_PROGRAM || (value === NO_THINKING && !(option && takesValue(option, value)));

const LEVEL_NAMES: Readonly<Record<string, string>> = {
  default: 'Default',
  none: 'None',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra high',
  max: 'Max',
  ultra: 'Ultra',
};

/** The levels the programs themselves have. ACP agents, and models set up in OpenCode, can have others. */
export const NAMED_THINKING_LEVELS: readonly string[] = Object.keys(LEVEL_NAMES);

export const thinkingLevelName = (level: string): string => LEVEL_NAMES[level] ?? level;

/** The thinking levels of a model as an option; without any level there is none. */
export function thinkingOption(
  levels: readonly string[],
  more: Pick<ChoiceOption, 'default' | 'current' | 'cap'> & { readonly descriptions?: ReadonlyMap<string, string> | undefined } = {},
): readonly ChoiceOption[] {
  if (levels.length === 0) return [];
  const known = (level: string | undefined): string | undefined => (level !== undefined && levels.includes(level) ? level : undefined);
  return [{
    id: THINKING_OPTION,
    name: 'Thinking',
    kind: 'choice',
    choices: [...new Set(levels)].map((id) => {
      const description = more.descriptions?.get(id);
      return { id, name: thinkingLevelName(id), ...(description ? { description } : {}) };
    }),
    ...(known(more.default) ? { default: more.default } : {}),
    ...(known(more.current) ? { current: more.current } : {}),
    ...(known(more.cap) ? { cap: more.cap } : {}),
  }];
}

export function findOption(options: readonly ModelOption[] | undefined, id: string): ModelOption | undefined {
  return options?.find((option) => option.id === id);
}

/** The thinking levels among a model's options, from the least to the most. */
export function thinkingLevels(options: readonly ModelOption[] | undefined): ChoiceOption | undefined {
  const option = findOption(options, THINKING_OPTION);
  return option?.kind === 'choice' ? option : undefined;
}

export function chosenValue(values: readonly OptionValue[] | undefined, id: string): string | boolean | undefined {
  return values?.find((value) => value.id === id)?.value;
}

/** The chosen values with one changed, or taken back when there is no new value. */
export function withValue(values: readonly OptionValue[] | undefined, id: string, value: string | boolean | null): readonly OptionValue[] {
  const others = (values ?? []).filter((other) => other.id !== id);
  return value === null ? others : [...others, { id, value }];
}

export function sameValues(a: readonly OptionValue[] | undefined, b: readonly OptionValue[] | undefined): boolean {
  const [left, right] = [a ?? [], b ?? []];
  return left.length === right.length && left.every(({ id, value }) => chosenValue(right, id) === value);
}

/** Whether an option can be set to this. */
export function takesValue(option: ModelOption, value: string | boolean | undefined): boolean {
  return option.kind === 'choice' ? option.choices.some(({ id }) => id === value) : typeof value === 'boolean';
}

/**
 * The thinking level kept for all of a program's models, by the name one of them has for it. A model
 * without the level keeps its own default. Unknown levels leave the choice as it is.
 */
export function offeredEffort(wanted: string | undefined, offered: readonly string[] | undefined): string | undefined {
  if (!wanted) return undefined;
  if (offered?.includes(wanted)) return wanted;
  if (wanted === NO_THINKING) return undefined;
  if (!offered) return wanted;
  return wanted === 'max' ? ['xhigh', 'high'].find((level) => offered.includes(level)) : undefined;
}

// --- What runs ---------------------------------------------------------------------------------------

export interface OptionsInUse {
  readonly options: readonly ModelOption[];
  readonly values?: readonly OptionValue[] | undefined;
  /** The thinking level kept for the whole program, which counts while the conversation has none of its own. */
  readonly effort?: string | undefined;
  readonly autonomyLevel?: AutonomyLevel | undefined;
}

const LEVEL_ORDER: readonly AutonomyLevel[] = ['off', 'low', 'medium', 'high', 'max', 'yolo'];

/** Whether a choice counts at an autonomy level. */
export function countsAt(choice: Pick<ModelChoice, 'fromLevel'>, level: AutonomyLevel | undefined): boolean {
  return choice.fromLevel === undefined || level === undefined || LEVEL_ORDER.indexOf(level) >= LEVEL_ORDER.indexOf(choice.fromLevel);
}

/** The switch that is on and sets the thinking level itself. */
export function thinkingSetBy(use: OptionsInUse): SwitchOption | undefined {
  return use.options.find((option): option is SwitchOption =>
    option.kind === 'switch' && option.thinksAt !== undefined && valueInUse(use, option) === true);
}

/** What an option is at for the next message; undefined where only the program knows. */
export function valueInUse(use: OptionsInUse, option: ModelOption): string | boolean | undefined {
  const chosen = chosenValue(use.values, option.id);
  if (option.kind === 'switch') return typeof chosen === 'boolean' ? chosen : option.default ?? option.current;
  if (option.id === THINKING_OPTION) {
    const set = thinkingSetBy(use)?.thinksAt;
    if (set !== undefined) return set;
  }
  const choice = option.choices.find(({ id }) => id === chosen);
  if (choice) return countsAt(choice, use.autonomyLevel) ? choice.id : undefined;
  const kept = option.id === THINKING_OPTION
    ? offeredEffort(typeof chosen === 'string' ? chosen : use.effort, option.choices.map(({ id }) => id))
    : undefined;
  return kept ?? option.default ?? option.current;
}

/** The choice a too high one runs at instead. */
export function runsAt(option: ChoiceOption, choiceId: string): ModelChoice | undefined {
  const position = (id: string | undefined): number => option.choices.findIndex((choice) => choice.id === id);
  const cap = position(option.cap);
  return cap >= 0 && position(choiceId) > cap ? option.choices[cap] : undefined;
}

export function choiceName(option: ChoiceOption, choiceId: string): string {
  const name = option.choices.find(({ id }) => id === choiceId)?.name || choiceId || 'None';
  const capped = runsAt(option, choiceId);
  return capped ? `${name} (runs at ${capped.name})` : name;
}

/** Whether the fast speed is on. */
export function isFast(use: OptionsInUse): boolean {
  const speed = findOption(use.options, SPEED_OPTION);
  if (!speed) return false;
  const value = valueInUse(use, speed);
  return speed.kind === 'switch' ? value === true : speed.choices.some(({ id, isFast }) => id === value && isFast === true);
}

/** The values in force in a few words, for the button that opens the options: "High, 1M". */
export function optionsSummary(use: OptionsInUse): string {
  return use.options.flatMap((option): string[] => {
    const value = valueInUse(use, option);
    if (option.kind === 'switch') {
      if (option.id === SPEED_OPTION || value === undefined) return [];
      if (value === (option.default ?? false)) return [];
      return [value ? option.name : `${option.name} off`];
    }
    if (typeof value !== 'string') return [];
    const isAlwaysNamed = option.id === THINKING_OPTION || option.id === CONTEXT_OPTION;
    const isChosen = chosenValue(use.values, option.id) === value && value !== option.default;
    if (option.id === SPEED_OPTION && isFast(use)) return [];
    return isAlwaysNamed || isChosen ? [runsAt(option, value)?.name ?? choiceName(option, value)] : [];
  }).join(', ');
}

/** The next thinking level up or down from the one in force; undefined at either end. */
export function nextThinkingLevel(use: OptionsInUse, step: 1 | -1): string | undefined {
  const option = thinkingLevels(use.options);
  if (!option || thinkingSetBy(use)) return undefined;
  const at = option.choices.findIndex(({ id }) => id === valueInUse(use, option));
  // Where only the program knows its level, the first step goes to the end one steps towards.
  if (at < 0) return option.choices.at(step > 0 ? -1 : 0)?.id;
  return option.choices[at + step]?.id;
}

// --- Another model -----------------------------------------------------------------------------------

export interface CarriedOptions {
  readonly values: readonly OptionValue[];
  /** What the user had chosen and the new model does not have, in words. */
  readonly dropped: readonly string[];
}

/** An option and what it was set to, in words. */
export function valueInWords(option: ModelOption | undefined, { id, value }: OptionValue): string {
  const name = option?.name ?? id;
  if (typeof value === 'boolean') return value ? name : `${name} off`;
  const choice = option?.kind === 'choice' ? option.choices.find((known) => known.id === value)?.name : undefined;
  return `${name} ${choice ?? value}`;
}

/** The same thing by the name another model has for it: a fast speed stays fast whatever it is called there. */
function translated(value: string | boolean, from: ModelOption | undefined, to: ModelOption): string | boolean | undefined {
  if (takesValue(to, value)) return value;
  if (to.id !== SPEED_OPTION || !from) return undefined;
  const wasFast = from.kind === 'switch' ? value === true : from.choices.some(({ id, isFast }) => id === value && isFast === true);
  if (to.kind === 'switch') return wasFast;
  return wasFast ? to.choices.find(({ isFast }) => isFast === true)?.id : undefined;
}

/**
 * What goes along to another model of the same program. What the user once chose for that model comes
 * first. Without a list of what the new model has, everything goes along and the program decides.
 */
export function carryOptions(move: {
  readonly values: readonly OptionValue[];
  readonly from: readonly ModelOption[] | undefined;
  readonly to: readonly ModelOption[] | undefined;
  readonly remembered?: readonly OptionValue[] | undefined;
}): CarriedOptions {
  const { values, from, to, remembered = [] } = move;
  if (!to) return { values: remembered.reduce((all, { id, value }) => withValue(all, id, value), values), dropped: [] };
  const own = remembered.filter(({ id, value }) => {
    const option = findOption(to, id);
    return option !== undefined && takesValue(option, value);
  });
  const dropped: string[] = [];
  const carried = values.flatMap(({ id, value }): OptionValue[] => {
    if (own.some((known) => known.id === id)) return [];
    const [before, after] = [findOption(from, id), findOption(to, id)];
    const next = after ? translated(value, before, after) : undefined;
    // Of an earlier model that isn't in the list nobody knows whether it can do without thinking.
    if (id === THINKING_OPTION && isLeftToProgram(value, before) && (before || next === undefined)) return [{ id, value: LEFT_TO_PROGRAM }];
    if (next !== undefined) return [{ id, value: next }];
    // What would have run anyway is no loss.
    if (value !== false && value !== before?.default) dropped.push(valueInWords(before, { id, value }));
    return [];
  });
  return { values: [...own, ...carried], dropped };
}

/** The one line that names choices which no longer count. */
export function droppedLine(whose: string, dropped: readonly string[], why: 'does not have' | 'did not take' = 'does not have'): string {
  const all = dropped.length > 2 ? `${dropped.slice(0, -1).join(', ')} or ${dropped.at(-1)}` : dropped.join(' or ');
  return `${whose} ${why} ${all}, so ${dropped.length === 1 ? 'that choice no longer counts' : 'those choices no longer count'}.`;
}
