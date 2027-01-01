/** Tells the errors of a turn apart that have nothing to do with what the model was asked. */
import { isRateLimitOrQuotaError } from '@goodvibes/driver-core';
import { classifyProviderFailure, type ProviderFailureCategory } from '@goodvibes/driver-native';
import { NoAnswerError } from '@goodvibes/sandbox';

/** The key is refused, nothing is left to pay with, or too much was asked just now. */
const TAKES_NOTHING: ReadonlySet<ProviderFailureCategory> = new Set<ProviderFailureCategory>(['authentication', 'billing', 'rate_limit']);

/**
 * Whether the model could not be reached or takes nothing from this account now. Not when the connection broke off or the
 * provider had a fault of its own: what was asked can be the reason for that.
 */
export function isUnanswered(error: unknown): boolean {
  if (error instanceof NoAnswerError) return error.code !== 'ECONNRESET';
  return TAKES_NOTHING.has(classifyProviderFailure(error).category) || isRateLimitOrQuotaError(error);
}
