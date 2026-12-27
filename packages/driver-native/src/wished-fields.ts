/** What a program asks for with a request beside the conversation. A model that doesn't take a part of it is asked without. */
import { isContextSizeExceededError, ProviderHttpError } from './retry.ts';

export interface WishedFields {
  readonly temperature?: number | undefined;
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

/** The shorter of two limits, where one is set. */
export const shorter = (a: number | undefined, b: number | undefined): number | undefined =>
  (a === undefined || b === undefined ? a ?? b : Math.min(a, b));
