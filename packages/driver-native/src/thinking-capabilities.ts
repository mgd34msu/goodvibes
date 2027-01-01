import { REASONING_BUDGET_TOKENS } from './provider-catalog.ts';
import { ProviderHttpError } from './retry.ts';

/**
 * How a model thinks, as the `models.dev` list has it: whether it can, whether that can be switched off, and what a
 * request may ask for, one of its levels or a number of tokens.
 */

const THINKING_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

/** With `none` a request says that the model is not to think. A program can ask for each of these, and the user picks one of a few. */
export type AskedLevel = 'none' | ThinkingLevel;

export const askedLevel = (value: unknown): AskedLevel | undefined =>
  (value === 'none' ? value : THINKING_LEVELS.find((level) => level === value));

export interface ListedThinking {
  readonly canThink: boolean;
  readonly canBeOff: boolean;
  /** From the least to the most. */
  readonly levels: readonly ThinkingLevel[];
  /** It takes a number of tokens to think with. */
  readonly budget?: { readonly min?: number | undefined; readonly max?: number | undefined } | undefined;
}

export const NO_THINKING: ListedThinking = { canThink: false, canBeOff: true, levels: [] };

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

const tokens = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

const levelsIn = (values: unknown): ThinkingLevel[] =>
  Array.isArray(values) ? THINKING_LEVELS.filter((level) => values.includes(level)) : [];

function budgetOf(min: unknown, max: unknown): NonNullable<ListedThinking['budget']> {
  const least = tokens(min);
  const most = tokens(max);
  return { ...(least !== undefined ? { min: least } : {}), ...(most !== undefined ? { max: most } : {}) };
}

/** Out of a model's entry in the list; `undefined` for one that doesn't think. */
export function readListedThinking(model: Readonly<Record<string, unknown>>): ListedThinking | undefined {
  if (model['reasoning'] !== true) return undefined;
  const options = Array.isArray(model['reasoning_options']) ? model['reasoning_options'].map(record) : [];
  const values = options.find(({ type }) => type === 'effort')?.['values'];
  const budget = options.find(({ type }) => type === 'budget_tokens');
  return {
    canThink: true,
    canBeOff: options.some(({ type }) => type === 'toggle') || (Array.isArray(values) && values.includes('none')),
    levels: levelsIn(values),
    ...(budget ? { budget: budgetOf(budget['min'], budget['max']) } : {}),
  };
}

/** Read back from the saved list. */
export function savedThinking(value: unknown): ListedThinking | undefined {
  const saved = record(value);
  if (saved['canThink'] !== true) return undefined;
  const budget = saved['budget'] === undefined ? undefined : record(saved['budget']);
  return {
    canThink: true,
    canBeOff: saved['canBeOff'] === true,
    levels: levelsIn(saved['levels']),
    ...(budget ? { budget: budgetOf(budget['min'], budget['max']) } : {}),
  };
}

/** The level of a model that comes nearest to the chosen one; the most of GoodVibes is the most of the model. */
export function nearestLevel(levels: readonly ThinkingLevel[], chosen: AskedLevel): ThinkingLevel | undefined {
  if (chosen === 'max') return levels.at(-1);
  if (chosen === 'none') return levels[0];
  const wanted = THINKING_LEVELS.indexOf(chosen);
  const away = (level: ThinkingLevel): number => Math.abs(THINKING_LEVELS.indexOf(level) - wanted);
  return levels.reduce<ThinkingLevel | undefined>((best, level) => (best === undefined || away(level) < away(best) ? level : best), undefined);
}

/** Whether a provider refuses a request because the model doesn't take what it says about thinking. */
export function isLevelRefused(error: unknown): boolean {
  if (!(error instanceof ProviderHttpError) || (error.statusCode !== 400 && error.statusCode !== 422)) return false;
  const text = `${error.message} ${error.body}`;
  return /thinking|effort|output_config/i.test(text)
    && /not support|n't support|unsupported|not permitted|not allowed|unknown|unrecognized|unexpected/i.test(text);
}

/** The tokens a model may think with at the chosen level. */
export function budgetFor(budget: NonNullable<ListedThinking['budget']>, chosen: AskedLevel): number {
  return Math.min(budget.max ?? Number.POSITIVE_INFINITY, Math.max(budget.min ?? 0, REASONING_BUDGET_TOKENS[chosen]));
}
