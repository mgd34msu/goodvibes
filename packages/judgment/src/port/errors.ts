import type { JudgmentLineage } from './types.ts';
import { SILENT_MODELS_NOTICE } from './availability-notice.ts';
import { LIMITS } from './limits-table.ts';

/**
 * Why a judgment call failed. Every kind but `aborted` means the decision
 * model gave no usable answer, and the decision takes its declared fallback.
 * Configured failover exhausts after one finite chain, including a single
 * configured target.
 */
export type JudgmentErrorKind =
  /** The request broke a documented limit and was never sent. */
  | 'invalid-request'
  /** The endpoint rejected the request (4xx other than rate limiting). */
  | 'rejected'
  /** The endpoint could not answer: rate limit, overload, 5xx, timeout or network failure. Configured chains can exhaust. */
  | 'unavailable'
  /** The caller cancelled the call. */
  | 'aborted'
  /** The endpoint answered with a body that does not match the questions asked. */
  | 'invalid-response'
  /** The local client failed unexpectedly; retrying another provider cannot repair it. */
  | 'internal'
  /** The decision log could not record the call, so its answer must not be used. */
  | 'unrecorded';

export const ENTER_NEW_ADDRESS = 'Enter the one it has now in the settings, under Decision model.';

/**
 * Why a call was refused or failed, from a closed list. The sentence shown
 * for each is fixed here, so a reason survives the decision log's rule that
 * no text an outside port wrote is kept: the log keeps the code and renders
 * the sentence, never the original message.
 */
export const JUDGMENT_FAILURE_REASONS = {
  'no-questions': 'The judgment request has no questions.',
  'empty-question-name': 'A judgment question has an empty name.',
  'empty-option-name': 'A choice in the judgment request has an empty option name.',
  'too-many-options': `A choice in the judgment request has more than ${LIMITS.maxChoiceOptions} options; shortlist the candidates first.`,
  'too-few-options': `A choice in the judgment request has fewer than ${LIMITS.minChoiceOptions} options.`,
  'too-many-levels': `A score in the judgment request has more than ${LIMITS.maxScoreLevels} levels.`,
  'too-few-levels': `A score in the judgment request has fewer than ${LIMITS.minScoreLevels} levels.`,
  'body-too-large': `This is more than a decision model takes at once, which is ${LIMITS.maxRequestBytes / 1024 ** 2} MB.`,
  'not-serializable': 'The judgment input is not plain JSON.',
  'no-owner-signal': 'The judgment call has no owning AbortSignal on the request or port.',
  'invalid-model': 'The name of the decision model is not one line of text with 1 to 256 characters.',
  'invalid-deadline': 'The judgment deadline must be whole positive milliseconds, set with deadlineMs.',
  'attempt-refused': 'The caller withdrew authority for this judgment attempt.',
  'invalid-attempt-guard': 'The asynchronous judgment attempt guard returned a value; it must return nothing.',
  'input-too-long': 'This is longer than the decision model reads at once. Choose one that reads more.',
  'target-capability': 'This is more than the decision model takes at once. Choose one that takes more.',
  'target-configuration': "The decision model can't be asked with its settings. Check its address, model and format in the settings, under Decision model.",
  'cloud-address': 'GoodVibes never connects to the address of the decision model, because clouds keep passwords and keys for their computers at addresses like this one. Set another one in the settings, under Decision model.',
  'no-credential': "There is no key for the decision model's server. Add one in the settings, under Decision model.",
  'key-refused': "The decision model's server refused its key. Set another one in the settings, under Decision model.",
  'truncated-evidence': 'The decision model read only a part, so its answer was not used. Choose one that reads more at once.',
  'malformed-response': "The decision model's answer can't be read. Check its format in the settings, under Decision model.",
  'candidate-too-large': 'Each part of this is more than a decision model takes at once, so none was asked.',
  'model-mismatch': 'Another model answered than the one that is set. Check its name in the settings, under Decision model.',
  abstained: 'The decision model gave no answer, so nothing was decided.',
  'endpoint-status': "The decision model's server answered with an error. Try again in a moment.",
  'endpoint-moved': `The decision model's server sends requests on to another address. ${ENTER_NEW_ADDRESS}`,
  unreachable: "The decision model's server could not be reached. Check that it is running and that its address is right.",
  'endpoint-timeout': "The decision model's server did not answer in time. Try again in a moment.",
  'deadline-missed': 'The decision model did not answer in time. Try again in a moment.',
  'targets-slow': SILENT_MODELS_NOTICE,
  'rate-limited': 'The decision models take no more requests for now.',
} as const;

export type JudgmentFailureReason = keyof typeof JUDGMENT_FAILURE_REASONS;

export const isJudgmentFailureReason = (value: unknown): value is JudgmentFailureReason =>
  typeof value === 'string' && Object.hasOwn(JUDGMENT_FAILURE_REASONS, value);

const OF_THE_SERVER: ReadonlySet<string> = new Set<JudgmentFailureReason>([
  'key-refused', 'endpoint-status', 'endpoint-moved', 'unreachable', 'endpoint-timeout', 'deadline-missed', 'targets-slow', 'rate-limited',
]);

/** Whether it failed because of the server and not because of what was asked, so that an answer to any other question ends it. */
export const isServerFailure = (reason: string): boolean => OF_THE_SERVER.has(reason);

/** What a server does whose answer leads to another address. That goes on however often it is asked. */
export const sendsElsewhere = (status: number | undefined): string | undefined =>
  (status !== undefined && status >= 300 && status < 400 ? `sends requests on to another address (HTTP ${status})` : undefined);

export class JudgmentError extends Error {
  override readonly name = 'JudgmentError';
  readonly kind: JudgmentErrorKind;
  /** Why, from a closed list; set where the failure was found. */
  readonly reason: JudgmentFailureReason | undefined;
  /** HTTP status when the endpoint answered with one. */
  readonly status: number | undefined;
  /** The endpoint's request id, when it sent one. */
  readonly requestId: string | undefined;

  readonly lineage: JudgmentLineage | undefined;
  /** For `unavailable` failures caused by a provider cooldown: milliseconds until a target may be asked again. */
  readonly retryAfterMs: number | undefined;

  constructor(
    kind: JudgmentErrorKind,
    message: string,
    options: { cause?: unknown; status?: number; requestId?: string; lineage?: JudgmentLineage; retryAfterMs?: number; reason?: JudgmentFailureReason } = {},
  ) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.reason = options.reason;
    this.lineage = options.lineage;
    this.retryAfterMs = options.retryAfterMs;
    this.kind = kind;
    this.status = options.status;
    this.requestId = options.requestId;
  }
}

/** A whitelisted provider refusal, retained without its response body. */
export class JudgmentContextLimitError extends JudgmentError {
  constructor(options: { requestId?: string; lineage?: JudgmentLineage } = {}) {
    super('rejected', 'The judgment request exceeds the endpoint token limit.', { status: 400, ...options });
  }
}

const TOO_LONG: readonly (JudgmentFailureReason | undefined)[] = ['input-too-long', 'body-too-large', 'truncated-evidence'];

/** Whether no decision was made because the request is longer than the decision model reads at once. */
export function isTooLongToRead(error: unknown): boolean {
  return error instanceof JudgmentContextLimitError || (error instanceof JudgmentError && TOO_LONG.includes(error.reason));
}
