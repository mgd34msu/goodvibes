/** How answers end that are none: stopped by the rules of the provider, broken off, or empty. */
import { endedTooSoon, stoppedByRules, wroteNothing } from '@goodvibes/contracts';
import { redactKnownValues } from '@goodvibes/redaction';
import { providerName } from './provider-error.ts';
import { ProviderHttpError } from './retry.ts';
import { isSummary } from './user-messages.ts';
import { isTruncatedStopReason, type ConversationMessage, type NativeProviderEndpoint, type ParsedLlmResponse } from './wire-shared.ts';

/** The reasons that stand for rules, in all formats, and what each means. Claude says it in its own words. */
const RULES: ReadonlyMap<string, string> = new Map([
  ['refusal', ''],
  ['content_filter', 'it did not pass the content filter'],
  ['sensitive', 'it did not pass the content filter'],
  ['safety', 'it was taken for harmful'],
  ['prohibited_content', 'its content is not allowed there'],
  ['blocklist', 'there are forbidden words in it'],
  ['recitation', 'it came too close to a text that exists already'],
  ['spii', 'it seemed to have personal data in it'],
  ['language', 'its language is not supported there'],
  ['escalation', 'a filter stopped it'],
  ['model_armor', 'a filter stopped it'],
]);

/** The reasons that stand for a failure. */
const FAILURES: ReadonlyMap<string, string> = new Map([
  ['error', ''],
  ['other', 'it gives no reason'],
  ['network_error', 'it lost the connection to the model'],
  ['insufficient_system_resource', 'it has no room for it at the moment'],
  ['too_many_tool_calls', 'the model used too many tools one after another'],
  ['malformed_response', 'the model wrote something that cannot be read'],
]);

const BROKEN_CALLS: ReadonlySet<string> = new Set(['malformed_function_call', 'unexpected_tool_call']);
const FINISHED: ReadonlySet<string> = new Set(['', 'stop', 'end_turn', 'stop_sequence', 'tool_calls', 'tool_use', 'function_call']);

const plain = (reason = ''): string => reason.trim().toLowerCase();

/** Goes on after a colon. Empty for a reason that says no more than that there is one. */
export function reasonInWords(reason: string): string {
  const words = RULES.get(plain(reason)) ?? FAILURES.get(plain(reason));
  if (words === '') return '';
  return words ? `${words} (${reason.trim()}).` : `the reason it gives is "${reason.trim()}".`;
}

/** The model called a tool in a way the provider could not read, and the call did not come. */
export const isCallMissing = ({ finishReason, toolCalls }: ParsedLlmResponse): boolean => toolCalls.length === 0 && BROKEN_CALLS.has(plain(finishReason));

export class StoppedByRules extends ProviderHttpError {
  /** The rules are against the message: every later request that holds it is refused as well. */
  readonly isOfMessage: boolean;

  constructor(message: string, { isOfMessage, ...options }: { readonly isOfMessage: boolean; readonly errorCode: string; readonly body?: string }) {
    super(message, { ...options, statusCode: 400 });
    this.isOfMessage = isOfMessage;
  }
}

/** Azure refuses such a message by the status of its answer. */
const isMessageRefused = (error: unknown): boolean =>
  error instanceof StoppedByRules ? error.isOfMessage : error instanceof ProviderHttpError && error.statusCode === 400 && error.errorCode === 'content_filter';

/** Whether the user wrote something the model has yet to answer. After the results of tools, or when it goes on, it may have nothing to say. */
export const isAsked = (messages: ReadonlyArray<Pick<ConversationMessage, 'role' | 'written' | 'takenIn'>>): boolean =>
  messages.findLast((m) => m.role !== 'user' || (m.written !== '' && m.takenIn !== 'answered'))?.role === 'user';

/**
 * Ends the request when what came is no answer. It goes out again only when the provider failed or wrote nothing, and
 * nothing of the answer was shown yet (`canAskAgain`). `said` is the reason in the provider's own words.
 */
export function endOfAnswer(
  endpoint: NativeProviderEndpoint,
  messages: ReadonlyArray<Pick<ConversationMessage, 'role' | 'written' | 'takenIn'>>,
  answer: ParsedLlmResponse,
  { said, secrets, canAskAgain }: { readonly said?: string | undefined; readonly secrets: readonly string[]; readonly canAskAgain: boolean },
): ParsedLlmResponse {
  const who = providerName(endpoint);
  const reason = plain(answer.finishReason);
  const rule = RULES.get(reason);
  const failure = FAILURES.get(reason);
  const why = redactKnownValues(said?.trim() ?? '', secrets) || reasonInWords(answer.finishReason ?? '');
  if (rule !== undefined) {
    throw new StoppedByRules(stoppedByRules(who, 'stopped this answer', why), { isOfMessage: reason === 'refusal', errorCode: reason });
  }
  if (failure !== undefined) throw new ProviderHttpError(endedTooSoon(who, why), { statusCode: 502 });
  if (answer.text.trim() || answer.toolCalls.length > 0 || BROKEN_CALLS.has(reason) || isTruncatedStopReason(reason)) return answer;
  if (!FINISHED.has(reason)) throw new ProviderHttpError(endedTooSoon(who, why), { statusCode: 502 });
  if (canAskAgain && isAsked(messages)) throw new ProviderHttpError(wroteNothing(who), { statusCode: 502 });
  return answer;
}

const LEFT_OUT = '[A message stood here that the rules of your provider do not allow. It is left out, with what was done for it, so files may have changed since.]';

/** What the conversation keeps of a turn that `error` ended for `model`. */
export function noteStopped(before: ReadonlySet<string> | undefined, error: unknown, model: string): ReadonlySet<string> | undefined {
  if (isMessageRefused(error)) return new Set([...before ?? [], model]);
  return error instanceof StoppedByRules ? before ?? new Set() : before;
}

/** The conversation for `model`. One that refused a message refuses everything that holds it, so it gets none that a model refused. */
export function withoutStopped(messages: readonly ConversationMessage[], model: string): readonly ConversationMessage[] {
  if (!messages.some((m) => m.stoppedFor)) return messages;
  const isLeftOut = messages.some((m) => m.stoppedFor?.includes(model));
  const given: ConversationMessage[] = [];
  for (const m of messages) {
    if (!m.stoppedFor) {
      given.push(m);
      continue;
    }
    if (!isLeftOut || m.stoppedFor.length === 0) continue;
    const isOfReply = (other: ConversationMessage): boolean => other.turnMessageId === m.turnMessageId || (other.role === 'user' && other.written === '');
    const before = given.findLastIndex((other) => !isOfReply(other));
    const asked = given[before];
    given.splice(asked?.role === 'user' && !isSummary(asked) ? before : before + 1);
    given.push({ role: 'user', written: '', content: LEFT_OUT });
  }
  return given;
}
