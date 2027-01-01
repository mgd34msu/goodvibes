/** What a program asks for with a request beside the conversation. A model that doesn't take a part of it is asked without. */
import { isContextSizeExceededError, ProviderHttpError } from './retry.ts';

/** How the model is to pick its words. */
export interface Sampling {
  readonly temperature?: number | undefined;
  readonly topP?: number | undefined;
  readonly seed?: number | undefined;
  readonly presencePenalty?: number | undefined;
  readonly frequencyPenalty?: number | undefined;
}

export interface WishedFields extends Sampling {
  /** The longest answer, in tokens. */
  readonly longest?: number | undefined;
  /** The provider takes the request, with this as the longest answer; without one when it doesn't let itself be told. */
  readonly onTaken?: ((longest: number | undefined) => void) | undefined;
}

/** What the models refused: a field, or only one value of it. */
const REFUSED = new Set<string>();

export function forgetRefusedWishes(): void {
  REFUSED.clear();
}

/** The value a request says in `field`, unless this model is known to refuse it. `asked` names the model and its address. */
export const wishFor = (asked: string, field: string, value: number | undefined): number | undefined =>
  (REFUSED.has(`${asked} ${field}`) || REFUSED.has(`${asked} ${field} ${value}`) ? undefined : value);

/** Whether a refusal is about `field`, and not about how long the request is with its answer. */
export function isAboutField(refusal: unknown, field: string): refusal is ProviderHttpError {
  return refusal instanceof ProviderHttpError && (refusal.statusCode === 400 || refusal.statusCode === 422)
    && new RegExp(`\\b${field}\\b`, 'i').test(`${refusal.message} ${refusal.body}`) && !isContextSizeExceededError(refusal);
}

/** The same, for a request that says `value` there: the next ones leave it out at once. */
export function isWishRefused(refusal: unknown, asked: string, field: string, value: number | undefined): boolean {
  if (value === undefined || !isAboutField(refusal, field)) return false;
  const said = `${refusal.message} ${refusal.body}`;
  const isOnlyValue = /\bvalues?\b|_value\b/i.test(said) || said.match(/\d+(?:\.\d+)?/g)?.includes(String(value)) === true;
  if (REFUSED.size >= 1_000) REFUSED.clear();
  REFUSED.add(isOnlyValue ? `${asked} ${field} ${value}` : `${asked} ${field}`);
  return true;
}

/** How providers name them when they refuse one. Some speak of both penalties together. */
const SAID: Readonly<Record<keyof Sampling, string>> = {
  temperature: 'temperature', topP: 'top_?p', seed: 'seed', presencePenalty: '(?:presence_?)?penalty', frequencyPenalty: '(?:frequency_?)?penalty',
};

interface Wish {
  readonly name: string;
  readonly said: string;
  readonly value: number;
}

/** What of `wished` goes into the requests to one model, whose provider has `names` for that. */
export class SentSampling {
  readonly #wishes: readonly Wish[];

  constructor(private readonly asked: string, wished: Sampling | undefined, names: Partial<Readonly<Record<keyof Sampling, string>>>) {
    this.#wishes = (['temperature', 'topP', 'seed', 'presencePenalty', 'frequencyPenalty'] as const).flatMap((wish) => {
      const [name, value] = [names[wish], wished?.[wish]];
      return name === undefined || value === undefined ? [] : [{ name, said: SAID[wish], value }];
    });
  }

  get #sent(): readonly Wish[] {
    const taken = this.#wishes.filter(({ said, value }) => wishFor(this.asked, said, value) !== undefined);
    return taken.filter(({ said }) => !taken.some((other) => REFUSED.has(this.#beside(said, other.said))));
  }

  #beside(said: string, other: string): string {
    return `${this.asked} ${said} beside ${other}`;
  }

  /** All that were asked for; those the model doesn't take are undefined. */
  fields(): Readonly<Record<string, number | undefined>> {
    const sent = this.#sent;
    return Object.fromEntries(this.#wishes.map((wish) => [wish.name, sent.includes(wish) ? wish.value : undefined]));
  }

  /** Whether a request was refused because of one of them, which the next ones then leave out. */
  isRefused(refusal: unknown): boolean {
    const [first, second] = this.#sent.filter(({ said }) => isAboutField(refusal, said));
    if (!first) return false;
    // Claude takes the temperature or `top_p`, and names both when it gets both.
    if (second) REFUSED.add(this.#beside(second.said, first.said));
    else isWishRefused(refusal, this.asked, first.said, first.value);
    return true;
  }
}

/** The shorter of two limits, where one is set. */
export const shorter = (a: number | undefined, b: number | undefined): number | undefined =>
  (a === undefined || b === undefined ? a ?? b : Math.min(a, b));
