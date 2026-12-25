import {
  findOption,
  offeredEffort,
  takesValue,
  thinkingLevels,
  THINKING_OPTION,
  type ModelOption,
  type OptionValue,
} from '@goodvibes/contracts';

/** What the user has set for a model. */
export interface DriverChoice {
  /** One of GoodVibes' thinking levels, or one the program has for this model. */
  readonly reasoningEffort?: string | undefined;
  /** All else, by the ids the program's list gives the options. */
  readonly options?: readonly OptionValue[] | undefined;
}

export interface UsableChoice {
  readonly effort?: string | undefined;
  readonly values: readonly OptionValue[];
  /** What the model does not have, or no longer. */
  readonly refused: readonly OptionValue[];
}

/** What of a choice the model has. Without a list of what it has all of it counts, and the program decides. */
export function usableChoice({ reasoningEffort, options: values = [] }: DriverChoice, options: readonly ModelOption[] | undefined): UsableChoice {
  if (!options) return { effort: offeredEffort(reasoningEffort, undefined), values, refused: [] };
  const effort = offeredEffort(reasoningEffort, thinkingLevels(options)?.choices.map(({ id }) => id) ?? []);
  const isUsable = ({ id, value }: OptionValue): boolean => {
    const option = findOption(options, id);
    return option !== undefined && takesValue(option, value);
  };
  return {
    effort,
    values: values.filter(isUsable),
    refused: [
      ...(reasoningEffort && reasoningEffort !== 'none' && !effort ? [{ id: THINKING_OPTION, value: reasoningEffort }] : []),
      ...values.filter((value) => !isUsable(value)),
    ],
  };
}
