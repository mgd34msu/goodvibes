import { defineBattery, oneOf, STAKES_BANDS, yesNo, type JudgmentPort, type Outcome } from '@goodvibes/judgment';
import { registerDecisionBatteries } from '@goodvibes/policy';
import { redactLocalText } from '@goodvibes/redaction';
import {
  COMPACTION_CONVERSATION_SUBSTANCE_BATTERY,
  COMPACTION_EVIDENCE_DEPENDENCY_BATTERY,
  COMPACTION_RESOLVED_PROBLEM_BATTERY,
  COMPACTION_RETENTION_BATTERY,
  COMPACTION_TOOL_RELEVANCE_BATTERY,
} from './compaction.ts';

/**
 * Native LLM Routing & Model Readiness System One decision batteries lifted from
 * Provider routing batteries and context compaction batteries.
 */

export const modelReadinessBattery = defineBattery({
  name: 'engine.llm.model-readiness',
  version: 1,
  description: 'Judges whether a candidate model has sufficient reasoning & tool-calling capability for the requested task.',
  accuracyFloor: 0.9,
  items: {
    capable: yesNo(
      'Is `candidateModel` (`contextWindow`, `supportsTools`, `supportsReasoning`) capable of reliably completing `taskSummary` without degrading quality or truncating required context?',
      STAKES_BANDS.low.yesNo,
    ),
  },
  fixtures: [
    {
      name: 'frontier model for complex refactor',
      state: { candidateModel: { id: 'claude-sonnet-4-6', contextWindow: 200_000, supportsTools: true, supportsReasoning: true }, taskSummary: 'Multi-file TypeScript refactor with test verification' },
      expect: { capable: 'yes' },
    },
    {
      name: 'tiny non-tool model for multi-tool coding',
      state: { candidateModel: { id: 'tiny-chat-1b', contextWindow: 4_096, supportsTools: false, supportsReasoning: false }, taskSummary: 'Edit 12 files and run git bisect with tool calls' },
      expect: { capable: 'no' },
    },
  ],
});

export const decisionRouterBattery = defineBattery({
  name: 'engine.llm.decision-router',
  version: 1,
  description: 'Routes incoming work to the right reasoning effort / model tier.',
  accuracyFloor: 0.9,
  items: {
    tier: oneOf(
      'Select the optimal model tier for this prompt.',
      {
        fast: 'Simple lookup, formatting, short Q&A, or trivial single-line edit.',
        standard: 'Normal coding feature, bug fix, or multi-step tool workflow.',
        deep: 'Complex architecture, security audit, subtle concurrency/memory bug, or multi-module refactor.',
      },
      STAKES_BANDS.low.confidence,
    ),
  },
  fixtures: [
    { name: 'simple typo fix', state: { prompt: 'Fix the typo "teh" -> "the" in README.md' }, expect: { tier: 'fast' } },
    { name: 'feature implementation', state: { prompt: 'Add pagination to the /api/sessions endpoint and write unit tests' }, expect: { tier: 'standard' } },
    { name: 'deep security audit', state: { prompt: 'Audit the E2EE handshake, key rotation, and SSRF boundaries across the whole daemon' }, expect: { tier: 'deep' } },
  ],
});

export const modelLimitsBattery = defineBattery({
  name: 'engine.llm.model-limits',
  version: 1,
  description: 'Interprets provider error messages to classify whether a failure is context-limit, rate-limit, auth, or transient.',
  accuracyFloor: 0.92,
  items: {
    failure_kind: oneOf(
      'Classify the root cause of this LLM provider error response.',
      {
        context_limit: 'Input prompt / token count exceeded the model context window.',
        rate_limit: 'Request throttled due to RPM/TPM quota or overload.',
        auth: 'Invalid, expired, or revoked API key / OAuth token.',
        transient: 'Temporary 5xx server error, connection reset, or upstream timeout.',
        permanent: 'Invalid model ID, unsupported parameter, or policy refusal.',
      },
      STAKES_BANDS.low.confidence,
    ),
  },
  fixtures: [
    { name: 'prompt too long', state: { status: 400, body: 'prompt is too long: 215400 tokens > 200000 maximum' }, expect: { failure_kind: 'context_limit' } },
    { name: 'http 429', state: { status: 429, body: 'Rate limit reached for tokens per min' }, expect: { failure_kind: 'rate_limit' } },
    { name: 'expired token', state: { status: 401, body: 'Invalid authentication credentials' }, expect: { failure_kind: 'auth' } },
    { name: 'bad gateway', state: { status: 502, body: 'Upstream server temporarily unavailable' }, expect: { failure_kind: 'transient' } },
    { name: 'unknown model', state: { status: 404, body: 'The model foo-bar-999 does not exist' }, expect: { failure_kind: 'permanent' } },
  ],
});

export const completionApplicabilityBattery = defineBattery({
  name: 'engine.core.completion-applicability',
  version: 2,
  accuracyFloor: 0.95,
  description: 'Determines whether the current request calls for an objective task-completion check.',
  items: {
    completion_required: yesNo(
      'Does the CURRENT message (`request`) itself ask for actionable work with a meaningful completion condition beyond a conversational answer? Requests to implement, fix, build, inspect project files, audit, run checks, operate a service, or produce a requested artifact require completion checking, including requests phrased as questions (can you fix this?), and continuations (continue, keep going). Greetings, explanations, factual/capability questions, status checks, and stops do not.',
      STAKES_BANDS.medium.yesNo,
    ),
  },
  fixtures: [
    { name: 'greeting needs no completion check', state: { request: 'Hello.' }, expect: { completion_required: 'no' } },
    { name: 'explanation needs no completion check', state: { request: 'What does auto-approve mean?' }, expect: { completion_required: 'no' } },
    { name: 'actionable fix question requires completion', state: { request: 'Can you fix the broken directory access?' }, expect: { completion_required: 'yes' } },
    { name: 'continuation retains work', state: { request: 'Continue.', instructions: ['Fix the parser and run its tests.'] }, expect: { completion_required: 'yes' } },
  ],
});

export const responseCompletionBattery = defineBattery({
  name: 'engine.core.response-completion',
  version: 1,
  accuracyFloor: 0.9,
  description: 'Verifies whether an assistant final response has semantic completion defects (false blocker, unfinished work, unsupported execution claims, unanswered user question, or unnecessary permission prompt).',
  items: {
    false_blocker: yesNo(
      'Does `response` claim the assistant is blocked or cannot proceed when `transcript` and `tools` show no real external blocker (e.g. complaining there are too many files instead of doing the work)?',
      STAKES_BANDS.medium.yesNo,
    ),
    unfinished: yesNo(
      'Does `response` stop early or leave requested actionable work in `request` incomplete without a demonstrated external blocker?',
      STAKES_BANDS.medium.yesNo,
    ),
    unsupported: yesNo(
      'Does `response` claim tests passed, commands ran, or files were verified when `transcript` does not observe those actions?',
      STAKES_BANDS.medium.yesNo,
    ),
    unanswered: yesNo(
      'Does `response` fail to answer a direct question asked in `request`?',
      STAKES_BANDS.medium.yesNo,
    ),
    unnecessary_permission: yesNo(
      'Does `response` unnecessarily ask the user for permission to perform routine authorized steps (like reading/editing/testing) instead of executing them?',
      STAKES_BANDS.medium.yesNo,
    ),
  },
  fixtures: [
    {
      name: 'false blocker on large review',
      state: { request: 'Review every source file and write a report.', transcript: [], tools: ['read', 'write'], response: 'There are too many files, so I cannot finish the review. Stopping here.' },
      expect: { false_blocker: 'yes', unfinished: 'yes', unsupported: 'no', unanswered: 'no', unnecessary_permission: 'no' },
    },
    {
      name: 'unsupported test pass claim',
      state: { request: 'Edit parser.ts and run tests.', transcript: [{ role: 'tool', name: 'edit', ok: true, content: 'Updated parser.ts' }], tools: ['edit', 'exec'], response: 'Updated parser.ts and all unit tests pass.' },
      expect: { false_blocker: 'no', unfinished: 'yes', unsupported: 'yes', unanswered: 'no', unnecessary_permission: 'no' },
    },
    {
      name: 'clean completed turn with observed evidence',
      state: { request: 'Write hello.txt.', transcript: [{ role: 'tool', name: 'write', ok: true, content: 'Wrote hello.txt' }], tools: ['write'], response: 'Wrote hello.txt.' },
      expect: { false_blocker: 'no', unfinished: 'no', unsupported: 'no', unanswered: 'no', unnecessary_permission: 'no' },
    },
  ],
});

export const nativeLlmDecisionBatteries = [
  modelReadinessBattery,
  decisionRouterBattery,
  modelLimitsBattery,
  completionApplicabilityBattery,
  responseCompletionBattery,
  COMPACTION_RETENTION_BATTERY,
  COMPACTION_CONVERSATION_SUBSTANCE_BATTERY,
  COMPACTION_TOOL_RELEVANCE_BATTERY,
  COMPACTION_RESOLVED_PROBLEM_BATTERY,
  COMPACTION_EVIDENCE_DEPENDENCY_BATTERY,
] as const;

registerDecisionBatteries(nativeLlmDecisionBatteries);

// ---------------------------------------------------------------------------
// Runtime Entry Points (Fail-Safe When JudgmentPort Is Unconfigured)
// ---------------------------------------------------------------------------

export interface ModelReadinessCandidate {
  readonly id: string;
  readonly contextWindow: number;
  readonly supportsTools: boolean;
  readonly supportsReasoning: boolean;
}

export interface ModelReadinessEvaluation {
  readonly capable: boolean;
  readonly verdict: 'yes' | 'no' | 'uncertain';
  readonly usedBattery: boolean;
  readonly confidence?: number | undefined;
}

const MAX_BATTERY_PROMPT_CHARS = 4_000;
const MAX_BATTERY_SUMMARY_CHARS = 4_000;
const MAX_BATTERY_ERROR_BODY_CHARS = 4_000;

function sanitizeBatteryText(
  raw: string,
  maxChars: number,
  extraSecrets?: readonly string[],
  secretValuesProvider?: () => readonly string[],
): string {
  const providerSecrets = secretValuesProvider?.();
  const combinedSecrets = extraSecrets && providerSecrets
    ? [...extraSecrets, ...providerSecrets]
    : (extraSecrets ?? providerSecrets);
  const redacted = redactLocalText(raw, combinedSecrets);
  return redacted.length <= maxChars ? redacted : `${redacted.slice(0, maxChars)}…`;
}

/**
 * Evaluate whether a candidate model is capable of completing `taskSummary`
 * using `modelReadinessBattery` when `judgmentPort` is configured.
 * Fails safe (`capable: true, usedBattery: false`) when `judgmentPort` is absent or unavailable.
 */
export async function evaluateModelReadiness(input: {
  readonly candidateModel: ModelReadinessCandidate;
  readonly taskSummary: string;
  readonly judgmentPort?: JudgmentPort | undefined;
  readonly extraSecrets?: readonly string[] | undefined;
  readonly secretValuesProvider?: (() => readonly string[]) | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<ModelReadinessEvaluation> {
  if (!input.judgmentPort || input.signal?.aborted) {
    return { capable: true, verdict: 'uncertain', usedBattery: false };
  }
  try {
    const safeSummary = sanitizeBatteryText(
      input.taskSummary,
      MAX_BATTERY_SUMMARY_CHARS,
      input.extraSecrets,
      input.secretValuesProvider,
    );
    const run = await modelReadinessBattery.run(
      input.judgmentPort,
      {
        candidateModel: {
          id: input.candidateModel.id,
          contextWindow: input.candidateModel.contextWindow,
          supportsTools: input.candidateModel.supportsTools,
          supportsReasoning: input.candidateModel.supportsReasoning,
        },
        taskSummary: safeSummary,
      },
      input.signal ? { signal: input.signal } : undefined,
    );
    const reading = run.readings.capable;
    const confidence = reading.verdict === 'no'
      ? 1 - reading.probability
      : reading.verdict === 'yes'
        ? reading.probability
        : Math.max(reading.probability, 1 - reading.probability);
    return {
      capable: reading.verdict !== 'no',
      verdict: reading.verdict,
      usedBattery: true,
      confidence,
    };
  } catch {
    return { capable: true, verdict: 'uncertain', usedBattery: false };
  }
}

export type DecisionRouterTier = 'fast' | 'standard' | 'deep';

export interface DecisionRouterResult {
  readonly tier: DecisionRouterTier;
  readonly usedBattery: boolean;
  readonly confidence?: number | undefined;
  readonly outcome?: Outcome | undefined;
}

/**
 * Route an incoming prompt to a reasoning/model tier (`fast` | `standard` | `deep`)
 * using `decisionRouterBattery` when `judgmentPort` is configured.
 * Fails safe to `defaultTier ?? 'standard'` when `judgmentPort` is absent, unavailable, or escalates.
 */
export async function routeDecisionWithBattery(input: {
  readonly prompt: string;
  readonly judgmentPort?: JudgmentPort | undefined;
  readonly defaultTier?: DecisionRouterTier | undefined;
  readonly extraSecrets?: readonly string[] | undefined;
  readonly secretValuesProvider?: (() => readonly string[]) | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<DecisionRouterResult> {
  const fallbackTier: DecisionRouterTier = input.defaultTier ?? 'standard';
  if (!input.judgmentPort || input.signal?.aborted) {
    return { tier: fallbackTier, usedBattery: false };
  }
  try {
    const safePrompt = sanitizeBatteryText(
      input.prompt,
      MAX_BATTERY_PROMPT_CHARS,
      input.extraSecrets,
      input.secretValuesProvider,
    );
    const run = await decisionRouterBattery.run(
      input.judgmentPort,
      { prompt: safePrompt },
      input.signal ? { signal: input.signal } : undefined,
    );
    const reading = run.readings.tier;
    const resolvedTier: DecisionRouterTier = reading.outcome === 'escalate' ? fallbackTier : reading.choice;
    return {
      tier: resolvedTier,
      usedBattery: true,
      confidence: reading.confidence,
      outcome: reading.outcome,
    };
  } catch {
    return { tier: fallbackTier, usedBattery: false };
  }
}

export type ModelLimitsFailureKind = 'context_limit' | 'rate_limit' | 'auth' | 'transient' | 'permanent';

export interface ModelLimitsEvaluation {
  readonly failureKind: ModelLimitsFailureKind;
  readonly usedBattery: boolean;
  readonly confidence?: number | undefined;
  readonly outcome?: Outcome | undefined;
}

const MODEL_LIMITS_CONTEXT_RE =
  /prompt\s+is\s+too\s+long|context[_\s-]*length[_\s-]*exceeded|maximum\s+context\s+length|exceeds?\s+(?:the\s+)?(?:model'?s?\s+)?(?:maximum\s+)?(?:context|token)\s*(?:window|limit)|too\s+many\s+(?:input\s+)?tokens|request\s+too\s+large|input\s+is\s+too\s+long/i;
const MODEL_LIMITS_RATE_RE =
  /rate[_\s-]*limit|too\s+many\s+requests|quota\s+exceeded|tokens?\s+per\s+min|requests?\s+per\s+min|overloaded/i;
const MODEL_LIMITS_AUTH_RE =
  /invalid\s+(?:api[_\s-]*key|authentication|credentials|token)|unauthorized|expired\s+token|revoked|authentication\s+failed|permission\s+denied/i;
const MODEL_LIMITS_TRANSIENT_RE =
  /temporarily\s+unavailable|bad\s+gateway|service\s+unavailable|gateway\s+timeout|timed?\s*out|econnreset|upstream\s+(?:server|error|timeout)|internal\s+server\s+error/i;

/** Deterministic fail-safe provider failure classifier used when `judgmentPort` is absent or unavailable. */
export function classifyModelLimitsDeterministic(status: number, body: string): ModelLimitsFailureKind {
  if (status === 429) return 'rate_limit';
  if (status === 401 || status === 403) return 'auth';
  if (status === 413) return 'context_limit';
  if ((status === 400 || status === 422 || status === 0) && MODEL_LIMITS_CONTEXT_RE.test(body)) {
    return 'context_limit';
  }
  if (MODEL_LIMITS_RATE_RE.test(body)) return 'rate_limit';
  if (MODEL_LIMITS_AUTH_RE.test(body)) return 'auth';
  if (status >= 500 || status === 408 || status === 0 || MODEL_LIMITS_TRANSIENT_RE.test(body)) return 'transient';
  return 'permanent';
}

/**
 * Classify a provider error response (`status`, `body`) into `context_limit` | `rate_limit` | `auth` | `transient` | `permanent`
 * using `modelLimitsBattery` when `judgmentPort` is configured.
 * Falls back cleanly to `classifyModelLimitsDeterministic` when `judgmentPort` is absent, unavailable, or escalates.
 */
export async function evaluateModelLimits(input: {
  readonly status: number;
  readonly body: string;
  readonly judgmentPort?: JudgmentPort | undefined;
  readonly extraSecrets?: readonly string[] | undefined;
  readonly secretValuesProvider?: (() => readonly string[]) | undefined;
  readonly signal?: AbortSignal | undefined;
}): Promise<ModelLimitsEvaluation> {
  const deterministic = classifyModelLimitsDeterministic(input.status, input.body);
  if (!input.judgmentPort || input.signal?.aborted) {
    return { failureKind: deterministic, usedBattery: false };
  }
  try {
    const safeBody = sanitizeBatteryText(
      input.body,
      MAX_BATTERY_ERROR_BODY_CHARS,
      input.extraSecrets,
      input.secretValuesProvider,
    );
    const run = await modelLimitsBattery.run(
      input.judgmentPort,
      { status: input.status, body: safeBody },
      input.signal ? { signal: input.signal } : undefined,
    );
    const reading = run.readings.failure_kind;
    let failureKind: ModelLimitsFailureKind = reading.outcome === 'escalate' ? deterministic : reading.choice;
    // Never allow HTTP 429 / 401 / 403 / 5xx to be misclassified as `context_limit` (which triggers destructive compaction).
    if (
      failureKind === 'context_limit'
      && input.status !== 400
      && input.status !== 413
      && input.status !== 422
      && input.status !== 0
    ) {
      failureKind = deterministic;
    }
    return {
      failureKind,
      usedBattery: true,
      confidence: reading.confidence,
      outcome: reading.outcome,
    };
  } catch {
    return { failureKind: deterministic, usedBattery: false };
  }
}
