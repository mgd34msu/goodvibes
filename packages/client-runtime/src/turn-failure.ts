/** What a failed reply is about, and what can be done about it: the same in every app. */
import { failureInWords, firstChars, NO_MODEL_YET, saysKeyNotGiven, saysNoKeyYet, saysNoProvider, saysNothingFitted, saysProviderSetting, saysSignInUnusable, saysStoppedByRules, saysToolsFailed, type MessageRecord } from '@goodvibes/contracts';
import { aboutElsewhere } from '@goodvibes/contracts/remote-agent-status';
import { saysNoAnswer } from '@goodvibes/contracts/connection-failure-text';
import { endedForSignIn, endedProgram, saysNoAgent } from '@goodvibes/contracts/programs';

export type TurnFailureCategory =
  | 'auth'
  | 'rate-limit'
  | 'context-length'
  | 'network'
  | 'model'
  | 'policy'
  | 'unknown';

export interface ClassifiedTurnFailure {
  readonly category: TurnFailureCategory;
  readonly title: string;
  readonly guidance: string;
  readonly rawDetail: string;
  /** What has to be known before it is tried again. It stands in the guidance too. */
  readonly beforeRetry?: string | undefined;
  readonly canRetry: boolean;
  readonly canSwitchModel: boolean;
  readonly canSignIn: boolean;
  /** The settings that have to do with it: where the model is reached, the agents there are, or what is allowed. */
  readonly settings?: 'connection' | 'agents' | 'permissions' | undefined;
}

/**
 * The reply a chat ends with, when it failed. Messages that were sent into it while it was written can stand behind it, and so
 * can what the assistant has written by itself since.
 */
export function failedAtTheEnd(messages: readonly MessageRecord[]): MessageRecord | undefined {
  const at = messages.findLastIndex(({ role, unasked }) => role === 'assistant' && !unasked);
  const reply = messages[at];
  if (reply?.deliveryState !== 'failed') return undefined;
  return messages.slice(at + 1).every(({ turnId, unasked }) => unasked || (turnId !== undefined && turnId === reply.turnId)) ? reply : undefined;
}

const MAX_CLASSIFY_CHARS = 8192;
/** More than this of what a program or another computer said is only in the details. */
const MAX_SAID_CHARS = 200;
const isLong = (said: string): boolean => said.includes('\n') || said.length > MAX_SAID_CHARS;
const ASKS_FOR_SIGN_IN = /\b(unauthorized|refused the (?:key|sign-in)|invalid[_\s-]?api[_\s-]?key|api key not valid|authentication|not logged in|oauth|token expired|missing\b[^\n]{0,80}api[_\s-]?key)\b/;
const REFUSED_BY_NUMBER = /\b(401|403)\b/;

export function classifyTurnFailure(rawError: string): ClassifiedTurnFailure {
  const text = failureInWords(rawError.trim()) || 'No reason was given.';
  const beginning = firstChars(text, MAX_CLASSIFY_CHARS);
  const lower = beginning.toLowerCase();

  if (lower.startsWith('your message is too large for')) {
    return {
      category: 'context-length',
      title: 'Message too large',
      guidance: text,
      rawDetail: text,
      canRetry: true,
      canSwitchModel: true,
      canSignIn: false,
    };
  }

  // Before everything about keys and models: those of this computer have nothing to do with it.
  const elsewhere = aboutElsewhere(text);
  if (elsewhere) {
    const { what, more, hasFailed, ifAgain: beforeRetry } = elsewhere;
    const why = hasFailed && isLong(more) ? 'The details say why.' : /[.!?…]$/.test(more) ? more : `${more}.`;
    return {
      category: 'unknown',
      title: what,
      guidance: `${why} ${beforeRetry}`,
      beforeRetry,
      rawDetail: text,
      canRetry: true,
      canSwitchModel: hasFailed,
      canSignIn: false,
    };
  }

  if (text === NO_MODEL_YET) {
    return {
      category: 'model',
      title: 'Nothing can answer yet',
      guidance: text,
      rawDetail: text,
      canRetry: true,
      canSwitchModel: true,
      canSignIn: false,
      settings: 'connection',
    };
  }

  const needsKey = saysNoKeyYet(text);
  if (needsKey || endedForSignIn(text)) {
    return {
      category: 'auth',
      title: 'Sign-in needed',
      guidance: text,
      rawDetail: text,
      canRetry: true,
      canSwitchModel: needsKey,
      canSignIn: true,
    };
  }

  if (saysKeyNotGiven(text)) {
    return {
      category: 'auth',
      title: 'The key was not given',
      guidance: text,
      rawDetail: text,
      canRetry: true,
      canSwitchModel: true,
      canSignIn: false,
      settings: 'connection',
    };
  }

  if (saysNoAgent(text)) {
    return {
      category: 'model',
      title: 'This agent is not set up here',
      guidance: text,
      rawDetail: text,
      canRetry: true,
      // Its other models would be those of the same agent.
      canSwitchModel: false,
      canSignIn: false,
      settings: 'agents',
    };
  }

  // Before the words below: what a program said last can hold any of them.
  const program = endedProgram(beginning);
  if (program !== undefined) {
    const said = text.slice(`${program} has ended. `.length);
    return {
      category: 'unknown',
      title: `${program} has ended`,
      guidance: `Try again, and GoodVibes starts it again. ${isLong(said) ? 'What it said last is in the details.' : said}`,
      rawDetail: text,
      canRetry: true,
      canSwitchModel: true,
      canSignIn: ASKS_FOR_SIGN_IN.test(lower) || REFUSED_BY_NUMBER.test(lower),
    };
  }

  // The same: the reason of the last tool says nothing about the model.
  if (saysToolsFailed(text)) {
    return {
      category: 'unknown',
      title: 'The agent stopped',
      guidance: 'Every tool it used failed, many times in a row. The details say why the last one did. Try again, or tell it what to do instead.',
      rawDetail: text,
      canRetry: true,
      canSwitchModel: true,
      canSignIn: false,
    };
  }

  // The same: what the provider says of its rules can hold any of those words.
  const reason = beginning.split(' (fallbacks failed: ')[0] ?? '';
  const isByRules = saysStoppedByRules(reason);
  if (isByRules || saysNothingFitted(reason)) {
    return {
      category: 'model',
      title: isByRules ? 'Not allowed by the provider' : 'No room left for an answer',
      guidance: isByRules ? `${text} No setting here changes that. Put your message in other words, or take another model.` : text,
      rawDetail: text,
      canRetry: true,
      canSwitchModel: true,
      canSignIn: false,
    };
  }

  const isInSettings = saysProviderSetting(reason);
  if (isInSettings || saysNoProvider(text)) {
    return {
      category: 'model',
      title: saysSignInUnusable(reason) ? 'Sign-in needed'
        : isInSettings ? 'Check the settings of the provider' : 'No provider for this model',
      guidance: text,
      rawDetail: text,
      canRetry: true,
      canSwitchModel: true,
      canSignIn: false,
      settings: 'connection',
    };
  }

  const connectionFailed: ClassifiedTurnFailure = {
    category: 'network',
    title: 'The model could not be reached',
    guidance: 'Check your connection, or whether the model on this computer is running, and try again.',
    rawDetail: text,
    canRetry: true,
    canSwitchModel: true,
    canSignIn: false,
    settings: 'connection',
  };
  // Before the words below, which may be in an address. What the other models said comes after the reason itself.
  if (saysNoAnswer(reason)) return connectionFailed;

  if (lower.includes(' sends requests on to another address')) {
    return {
      ...connectionFailed,
      title: 'The address leads elsewhere',
      guidance: 'GoodVibes does not follow, because the key would go there too. Enter the right address in the settings of this connection.',
    };
  }

  // The provider took the key, but there is nothing left to pay with. Some say that with the number of a refused key.
  const isRequestRefused = lower.includes(' refused the request');
  if ((isRequestRefused || lower.includes(' takes no more requests')) && /\b(credits?|billing|balance|payment|insufficient[_\s-]quota|402)\b/.test(lower)) {
    return {
      category: 'rate-limit',
      title: 'Limit reached',
      guidance: 'What this account may use at the provider is used up. Raise it there, or take another model.',
      rawDetail: text,
      canRetry: true,
      canSwitchModel: true,
      canSignIn: false,
    };
  }

  if (
    ASKS_FOR_SIGN_IN.test(lower)
    || (!isRequestRefused && REFUSED_BY_NUMBER.test(lower))
  ) {
    return {
      category: 'auth',
      title: 'Sign-in needed',
      guidance: 'The API key or the sign-in for this model is missing or no longer valid.',
      rawDetail: text,
      canRetry: true,
      canSwitchModel: true,
      canSignIn: true,
    };
  }

  if (/\b(429|takes no more requests|rate[_\s-]?limit|too many requests|quota|overloaded|capacity)\b/.test(lower)) {
    return {
      category: 'rate-limit',
      title: 'Limit reached',
      guidance: 'The provider takes no more requests for now. Wait a while and try again, or take another model.',
      rawDetail: text,
      canRetry: true,
      canSwitchModel: true,
      canSignIn: false,
    };
  }

  if (/\b(context[_\s-]?(?:length|window)|maximum context|too many tokens|prompt is too long|token limit)\b/.test(lower)) {
    return {
      category: 'context-length',
      title: 'The chat is too long for this model',
      guidance: 'Shorten the chat, or take a model that takes more at once, and try again.',
      rawDetail: text,
      canRetry: true,
      canSwitchModel: true,
      canSignIn: false,
    };
  }

  // Not "blocked" or "policy" by themselves: a provider says that of its own rules, and no setting here changes those.
  if (/\b(never-run|permission level|approval|tainted|exposure)\b/.test(lower)) {
    return {
      category: 'policy',
      title: 'Not allowed',
      guidance: 'If you want it done, change the permission level or the never-run list.',
      rawDetail: text,
      canRetry: false,
      canSwitchModel: false,
      canSignIn: false,
      settings: 'permissions',
    };
  }

  if (/ has a fault of its own| answered with an error| sent an answer that can't be read| ended its answer before | says that its answer is finished, but /.test(lower)) {
    return {
      ...connectionFailed,
      title: 'The provider failed',
      guidance: 'It was reached, but its answer was an error, was empty or could not be read. Try again in a while, or take another model.',
    };
  }

  if (/\b(econnrefused|enotfound|etimedout|timeout|network|fetch failed|socket|disconnected|502|503|504)\b/.test(lower)) {
    return connectionFailed;
  }

  if (/\b(404|model not found|does not exist|unsupported model|invalid model)\b/.test(lower)) {
    return {
      category: 'model',
      title: 'The provider does not have this model',
      guidance: 'Take another model.',
      rawDetail: text,
      canRetry: false,
      canSwitchModel: true,
      canSignIn: false,
    };
  }

  return {
    category: 'unknown',
    title: 'The agent could not finish',
    guidance: 'The details say why. Try again, or take another model.',
    rawDetail: text,
    canRetry: true,
    canSwitchModel: true,
    canSignIn: false,
  };
}
