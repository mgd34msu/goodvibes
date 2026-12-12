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
}

export function classifyTurnFailure(rawError: string): ClassifiedTurnFailure {
  const text = rawError.trim() || 'Unknown turn error';
  const lower = text.toLowerCase();

  if (
    /\b(401|403|unauthorized|invalid[_\s-]?api[_\s-]?key|authentication|not logged in|oauth|token expired|missing.*api.?key)\b/.test(lower)
  ) {
    return {
      category: 'auth',
      title: 'Authentication required',
      guidance: 'Your provider API key or subscription session is missing or expired. Sign in or update credentials in Settings.',
      rawDetail: text,
      canRetry: true,
      canSwitchModel: true,
      canSignIn: true,
    };
  }

  if (/\b(429|rate[_\s-]?limit|too many requests|quota|overloaded|capacity)\b/.test(lower)) {
    return {
      category: 'rate-limit',
      title: 'Rate limit or quota reached',
      guidance: 'Wait a moment and retry, or switch to another configured model/harness.',
      rawDetail: text,
      canRetry: true,
      canSwitchModel: true,
      canSignIn: false,
    };
  }

  if (/\b(context[_\s-]?length|maximum context|too many tokens|prompt is too long|token limit)\b/.test(lower)) {
    return {
      category: 'context-length',
      title: 'Context window exceeded',
      guidance: 'Compact the conversation or switch to a model with a larger context window, then retry.',
      rawDetail: text,
      canRetry: true,
      canSwitchModel: true,
      canSignIn: false,
    };
  }

  if (/\b(policy|denied|never-run|blocked|approval|tainted|exposure)\b/.test(lower)) {
    return {
      category: 'policy',
      title: 'Action blocked by safety policy',
      guidance: 'Adjust your Autonomy level or review exposure / Never-Run rules in Settings if this action was intended.',
      rawDetail: text,
      canRetry: false,
      canSwitchModel: false,
      canSignIn: false,
    };
  }

  if (/\b(econnrefused|enotfound|etimedout|timeout|network|fetch failed|socket|disconnected|502|503|504)\b/.test(lower)) {
    return {
      category: 'network',
      title: 'Upstream connection failed',
      guidance: 'Check your network or local runtime endpoint, then retry the turn.',
      rawDetail: text,
      canRetry: true,
      canSwitchModel: true,
      canSignIn: false,
    };
  }

  if (/\b(404|model not found|does not exist|unsupported model|invalid model)\b/.test(lower)) {
    return {
      category: 'model',
      title: 'Model unavailable',
      guidance: 'The selected model was rejected by the provider. Pick another model and retry.',
      rawDetail: text,
      canRetry: false,
      canSwitchModel: true,
      canSignIn: false,
    };
  }

  return {
    category: 'unknown',
    title: 'Turn failed',
    guidance: 'Inspect the technical details below, retry the request, or switch models.',
    rawDetail: text,
    canRetry: true,
    canSwitchModel: true,
    canSignIn: false,
  };
}
