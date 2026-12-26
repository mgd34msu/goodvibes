/** Which thinking level a model gets for the one that was chosen, and what the user reads when it is not the same. */
import type { ReasoningEffort } from '@goodvibes/contracts';

/** What providers call them, from the least thinking to the most. */
const LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ThinkingLevel = (typeof LEVELS)[number];

/** What the list of all models says of how one thinks. */
export interface KnownThinking {
  readonly canThink: boolean;
  readonly canBeOff: boolean;
  readonly levels: readonly string[];
}

/** The level a request asks for first: the chosen one, or of those the model has the closest, of two the lower one. */
export function levelFor(chosen: ReasoningEffort | undefined, known: KnownThinking | undefined): ThinkingLevel | undefined {
  // A model that isn't in the list says itself whether it takes it.
  if (chosen === undefined || !known || (chosen === 'none' && known.canBeOff)) return chosen;
  const distance = (level: ThinkingLevel): number => Math.abs(LEVELS.indexOf(level) - LEVELS.indexOf(chosen));
  return LEVELS
    // No thinking is only for who chose that.
    .filter((level) => known.levels.includes(level) && (level !== 'none' || chosen === 'none'))
    .sort((a, b) => distance(a) - distance(b))[0];
}

/** What a model took in the place of a level that it had refused, so that the next request asks for that at once. */
const TAKEN = new Map<string, ThinkingLevel | undefined>();
/** The models that take no level at all. */
const WITHOUT = new Set<string>();

export function forgetTakenLevels(): void {
  TAKEN.clear();
  WITHOUT.clear();
}

/** The level of one request, which goes out again without it when it is refused because of it. */
export class LevelOfRequest {
  current: ThinkingLevel | undefined;
  readonly #refused = new Set<ThinkingLevel | undefined>();
  readonly #key: string;
  /** Not only this level was refused. */
  #isAny = false;

  /** `isUnsure`: no list knows the model, and the server may refuse it without a word about the level. */
  constructor(private readonly asked: string, private readonly first: ThinkingLevel | undefined, private readonly isUnsure: boolean) {
    this.#key = `${asked} ${first ?? ''}`;
    this.current = WITHOUT.has(asked) ? undefined : TAKEN.has(this.#key) ? TAKEN.get(this.#key) : first;
  }

  /** Whether a refusal is, or may be, about the level. The one to try next is in `current` then. */
  isRefused(said: string): boolean {
    if (!this.isUnsure && !/reasoning|thinking/i.test(said)) return false;
    this.#refused.add(this.current);
    // Some models take tools only from who turns their thinking off, and say so.
    const next = /reasoning_?effort\W+(?:\w+\W+){0,3}['"`]none\b/i.test(said) && !this.#refused.has('none') ? 'none' : undefined;
    if (this.#refused.has(next)) return false;
    this.current = next;
    this.#isAny = !/\bvalues?\b|_value\b/i.test(said);
    return true;
  }

  taken(): ThinkingLevel | undefined {
    if (this.current === undefined && this.#isAny) WITHOUT.add(this.asked);
    if (this.current !== this.first) TAKEN.set(this.#key, this.current);
    return this.current;
  }
}

/** What the user reads when `sent` went out, or nothing did, in the place of what was chosen. */
export function noteOnLevel(
  model: string,
  provider: string,
  { chosen, sent, known, isRefused }: {
    readonly chosen: ReasoningEffort | undefined;
    readonly sent: ThinkingLevel | undefined;
    readonly known: KnownThinking | undefined;
    /** The provider did not take the first one. */
    readonly isRefused: boolean;
  },
): string | undefined {
  if (sent === chosen) return undefined;
  if (sent === 'none') return `At ${provider}, ${model} can't think and use tools in the same answer. It answers without thinking.`;
  if (chosen === undefined) return undefined;
  if (sent !== undefined) return `${model} has no thinking level "${chosen}". It answers with "${sent}".`;
  if (chosen === 'none') return known?.canThink === false ? undefined : `${provider} doesn't let GoodVibes turn off the thinking of ${model}.`;
  return isRefused
    ? `${provider} takes no thinking level for ${model}. It answers without "${chosen}".`
    : `${model} has no thinking levels. It answers without "${chosen}".`;
}
