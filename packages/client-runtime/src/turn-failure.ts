/** What a failed reply is about, and what can be done about it: the same in every app. */
import { firstChars, readableErrorBody, saysNoKeyYet } from '@goodvibes/contracts';
import { saysNoAnswer } from '@goodvibes/contracts/no-answer';
import { endedForSignIn } from '@goodvibes/contracts/programs';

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
  readonly canRetry: boolean;
  readonly canSwitchModel: boolean;
  readonly canSignIn: boolean;
  /** The settings that have to do with it: where the model is reached, or what is allowed. */
  readonly settings?: 'connection' | 'permissions' | undefined;
}

const MAX_CLASSIFY_CHARS = 8192;

/** The reason with what a provider answered as the sentence in that answer, instead of the answer as it was sent. */
export function failureInWords(rawError: string): string {
  const [who, ...answer] = rawError.split(/(?<= HTTP \d{3}): (?=\{)/);
  const said = answer.length > 0 && readableErrorBody(answer.join(': '));
  return said ? `${who}: ${said}` : rawError;
}

export function classifyTurnFailure(rawError: string): ClassifiedTurnFailure {
  const text = rawError.trim() || 'No reason was given.';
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

  const hasNoKey = saysNoKeyYet(text);
  if (hasNoKey || endedForSignIn(text)) {
    return {
      category: 'auth',
      title: 'Sign-in needed',
      guidance: text,
      rawDetail: text,
      canRetry: true,
      canSwitchModel: hasNoKey,
      canSignIn: true,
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
  if (saysNoAnswer(beginning.split(' (fallbacks failed: ')[0] ?? '')) return connectionFailed;

  if (
    /\b(401|403|unauthorized|invalid[_\s-]?api[_\s-]?key|authentication|not logged in|credentials not configured|oauth|token expired|missing\b[^\n]{0,80}api[_\s-]?key)\b/.test(lower)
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

  if (/\b(429|rate[_\s-]?limit|too many requests|quota|overloaded|capacity)\b/.test(lower)) {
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

  if (/\b(context[_\s-]?length|maximum context|too many tokens|prompt is too long|token limit)\b/.test(lower)) {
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
