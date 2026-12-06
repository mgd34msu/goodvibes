export type {
  DaemonErrorSource,
  StructuredDaemonErrorBody,
} from './daemon-error-contract.js';
export { DaemonErrorCategory, MEMORY_RECORD_NOT_FOUND_CODE } from './daemon-error-contract.js';
// Re-exported unchanged from error-codes.ts (split out to stay under the file's
// 800-line cap, see that file's header comment).
export { EngineErrorCodes, isErrorCode, isKnownErrorCode, type EngineErrorCode } from './error-codes.js';
export {
  ConfigurationError,
  ContractError,
  createHttpStatusError,
  GoodVibesError,
  HttpStatusError,
  isStructuredDaemonErrorBody,
  RefusalError,
  RETRYABLE_STATUS_CODES,
  type EngineErrorKind,
  type ErrorCategory,
  type ErrorSource,
  type GoodVibesErrorOptions,
} from './goodvibes-error.js';

export {
  commandOk, commandRefused, formatRefusal, isRefusal, readNextSteps, readRefusal, readTargetChanges, refusal, refusalErrorBody, toRefusal,
  type CommandResult, type Refusal, type RefusalInit, type TargetChange,
} from './refusal.js';
export {
  assertNeverOutcome, done, exitCodeOfTally, failedOutcome, isObservation, isOperationKey, MAX_OPERATION_KEY_LENGTH, observe,
  OPERATION_KEY_RULE, OPERATION_KEY_SCHEMA, pending, tally, unknownOutcome,
  type EffectOutcome, type Observation, type Seen, type Tally,
} from './outcome.js';
export {
  absent, assertNeverObserved, failedRead, present, presentOr,
  type Observed, type Page, type Selection,
} from './observed.js';
export { installJudgmentPort, installJudgmentRuntimeScope, judgmentPort, restoreJudgmentPort, retireJudgmentPort, JudgmentPortMissingError, JudgmentRuntimeRetiredError } from './judgment-port.js';
export { assertDecisionModelsEnabled, decisionModelPolicyState, installDecisionModelPolicyObserver, DecisionModelsDisabledError,
  tryClassicDecisionFallback, runDecisionOrClassic, DECISION_MODEL_POLICIES, DECISION_MODEL_POLICY_LABELS, DEFAULT_DECISION_MODEL_POLICY, decisionModelFailingLine, decisionModelPolicyLabel, decisionModelUse, parseDecisionModelPolicy, DECISION_MODEL_POLICY_HEADER,
  readDecisionModelPolicyHeader, type NoDecisionModelReason, type DecisionModelFailureState, type DecisionModelUse, type DecisionModelPolicy, type DecisionModelPolicyState } from './decision-policy.js';
export { bindJudgmentPortAuthority, captureJudgmentPort, JudgmentAuthorityRetiredError,
  type JudgmentAuthorityFrame, type JudgmentEffectRestriction, type JudgmentPortCapture, type JudgmentReadingOptions } from './judgment-authority.js';
export {
  categoryDependsOnWording,
  categoryForCode,
  categoryForStatus,
  connectionForCode,
  connectionSummary,
  failureReading,
  failureState,
  settleCategory,
  summaryDependsOnWording,
  forgetFailureReadings,
  readFailure,
  structuralFailureConclusions,
  type ConnectionFailure,
  type FailureCategory,
  type FailureConclusions,
  type FailureEvidence,
  type FailureReadOptions,
  type FailureQuestion,
} from './failure-reading.js';
export {
  classifyFailure,
  httpStatusOf,
  readFailureTransience,
  statedRetryable,
  structuredTransience,
  transienceFromReading,
  TRANSIENT_STATUS_CODES,
  type FailureClass,
  type FailureClassification,
  type FailureTransience,
  type TransienceBasis,
  type TransienceOptions,
} from './failure-transience.js';

export { admitRegex, compileLegacyRegex, createSharedRegexTester, RegexAdmissionError,
  type AdmittedRegex, type SharedRegexTester, type RegexAdmissionOptions, type RegexMatch } from './regex-admission.js';
export { registry as errorsJudgmentRegistry } from './judgment-registry.js';
