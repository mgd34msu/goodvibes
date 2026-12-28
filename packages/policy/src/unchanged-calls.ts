/** Hooks that change a call of a program that takes no other call for an answer, only whether it may make this one. */
import { isDeepStrictEqual } from 'node:util';
import type { RuleWarning } from './policy-types.ts';

/**
 * What the chat says about it, or nothing when `made` leaves the call as it is. The call that runs is the one the program
 * made, so the hooks after this one, the rules and the card have to go by that one.
 */
export function changeLeftOut(
  /** What the program is called, in a sentence. */
  program: string,
  /** Such as `The hook “Paths”`. */
  hook: { readonly id: string; readonly name: string },
  input: Readonly<Record<string, unknown>> | undefined,
  made: Readonly<Record<string, unknown>>,
): RuleWarning | undefined {
  // The summary is only what the card says about the call
  if (Object.entries(made).every(([field, value]) => field === 'summary' || isDeepStrictEqual(input?.[field], value))) return undefined;
  return { id: `${hook.id}_change_${program}`, text: `${hook.name} can't change the calls of ${program}. They run as they are.`, isForChat: true };
}
