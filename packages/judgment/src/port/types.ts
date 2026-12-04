import type { JudgmentErrorKind } from './errors.ts';
import type {
  JsonValue,
  ChoiceCriteria,
  ChoiceQuestion,
  EntryType,
  NoulQuestion,
  Questions,
  ResultFor,
  ScoreCriteria,
  ScoreQuestion,
} from '@typesafe-ai/sdk';

export type {
  ChoiceCriteria,
  ChoiceQuestion,
  ChoiceResponse,
  EntryType,
  JsonValue,
  ModelCard,
  NoulQuestion,
  NoulResponse,
  Question,
  Questions,
  ResultFor,
  ScoreCriteria,
  ScoreQuestion,
  ScoreResponse,
} from '@typesafe-ai/sdk';

/**
 * Who is asking and why. The port does not send this to the model; the
 * decision log records it so every reading can be traced to its decision.
 */
export interface DecisionContext {
  /** The battery the questions come from. */
  readonly battery?: string;
  readonly batteryVersion?: number;
  /** The pattern or compound that issued the call. */
  readonly pattern?: string;
  /** The decision site in the product or engine. */
  readonly site?: string;
  /** The calibration fixture a calibration call runs. */
  readonly fixture?: string;
  /**
   * Digests of named parts of the state, kept with the entry so a later proof
   * can match one part (a judge's criteria) without the log keeping its text.
   * Never sent to the model.
   */
  readonly commitments?: Readonly<Record<string, string>>;
}

/** One call: a state and the named questions to ask about it. */
export interface JudgmentRequest<Q extends Questions> {
  /** Text, a JSON object or an array to evaluate. */
  readonly state: EntryType;
  /** Nonempty questions keyed by the names that identify their answers. */
  readonly questions: Q;
  /**
   * Evaluator rules every question of this request shares (a battery's
   * `context`), stated once for the whole request instead of in each
   * question's instructions. The port sends it once per request in the form
   * its backend's wire takes (`placeSharedContext`). It is host text, never
   * evidence.
   */
  readonly sharedContext?: string;
  /**
   * Questions of this request asked without the shared context, because they
   * judge something its rules do not govern (a battery's `withoutContext`).
   * Omitted: every question reads with it.
   */
  readonly withoutSharedContext?: readonly string[];
  /**
   * Request a private-state commitment on a successfully recorded answer.
   * Use only when an independent saved-proof consumer must later match this
   * input after its original state is released. Ordinary audit and failed
   * calls do not retain a state digest.
   */
  readonly inputBinding?: 'state';
  /** Model override; omitted follows the configured port model (jev-latest by default). */
  readonly model?: string;
  /** Cancels the call and any pending retries. Required by the real transport unless its config supplies an owning signal. */
  readonly signal?: AbortSignal;
  /**
   * Total time for the whole call: every target, retry and failover. When it
   * passes, the call fails as `unavailable` and the target in flight counts a
   * missed deadline. An owning signal aborted with a `TimeoutError` reason
   * (`AbortSignal.timeout`) is read the same way. Omitted: only the per-target timeout applies.
   */
  readonly deadlineMs?: number;
  /**
   * Called once with the answered result, before a recording port writes the
   * entry, so the readings and the action code took are stored in the same
   * write as the answer. A port without a decision log ignores it.
   */
  // Method syntax keeps a request for specific questions assignable to one for any questions.
  conclude?(result: JudgmentResult<Q>): JudgmentConclusion;
  /** Synchronous current-authority check before every wire attempt, including retries. */
  readonly beforeAttempt?: () => void;
  /** Optional asynchronous admission before every wire attempt; the synchronous guard runs afterward. */
  readonly beforeAsyncAttempt?: () => void | Promise<void>;
  /**
   * Synchronous permission to retain this call and any requested commitment.
   * The recording port checks before capture and every answered or failed entry. A throw or
   * non-undefined return refuses retention without writing a failure entry.
   * Omitted preserves normal recording, including cancelled-call failures.
   */
  readonly assertLogCurrent?: () => void;
  /**
   * Synchronous complete response admission before a recording decorator
   * projects or records an answer. Return its detached admitted snapshot;
   * throws refuse the answer. It grants no reading or execution authority.
   * Omitted keeps the recording decorator's documented-field projection.
   */
  readonly captureResult?: <T extends JudgmentResult<Q>>(result: T) => T;
  /** Observes temporary unavailability without settling the reading: before
   * the one further attempt on the same target (`nextDelayMs` is the real wait)
   * and before moving to the next target (`nextDelayMs` 0). Async observers
   * finish first; their errors are ignored. Cancellation interrupts the wait
   * and prevents another attempt. */
  readonly onRetry?: (progress: JudgmentRetryProgress) => void;
  /** Attribution for the decision log; never sent to the model. */
  readonly context?: DecisionContext;
}

/** What code concluded from an answer, stored with it in the decision log. */
export interface JudgmentConclusion {
  readonly readings?: JsonValue;
  readonly action?: string;
}

/** Credential-free evidence of one configured target attempt in a logical reading. */
export interface JudgmentAttempt {
  /** True once handed to fetch; false for a locally rejected target. Absent on older records. */
  readonly dispatched?: boolean;
  readonly attempt: number;
  /** Zero is the primary, then the configured fallback order. No addresses are stored. */
  readonly endpointIndex: number;
  readonly endpointKind: 'hosted' | 'local';
  readonly requestedModel: string;
  readonly latencyMs: number;
  readonly outcome: 'answered' | JudgmentErrorKind;
  readonly requestId?: string;
  readonly status?: number;
}

/** Credential-free waiting state for one failed wire attempt, never permission to act. */
export interface JudgmentRetryProgress {
  readonly logicalRequestId: string;
  readonly attempt: JudgmentAttempt;
  readonly elapsedMs: number;
  readonly nextDelayMs: number;
}

export interface JudgmentLineage {
  readonly logicalRequestId: string;
  /** Most recent attempts; earlier detail is bounded for unusually large configured chains. */
  readonly attempts: readonly JudgmentAttempt[];
  readonly omittedAttempts?: number;
}

/** Observed health only; it never authorizes an unconfigured target or changes order. */
export interface JudgmentEndpointHealth {
  readonly endpointIndex: number;
  readonly endpointKind: 'hosted' | 'local';
  readonly model: string;
  readonly attempts: number;
  readonly consecutiveFailures: number;
  readonly lastOutcome?: JudgmentAttempt['outcome'];
  readonly cooldownRemainingMs?: number;
}

/** Typed answers for one call, with what answered and what it cost. */
export interface JudgmentResult<Q extends Questions> {
  readonly answers: { readonly [K in keyof Q]: ResultFor<Q[K]> };
  /** The model id the request named (an alias or a pinned version). */
  readonly requestedModel: string;
  /** The versioned model id that answered. */
  readonly model: string;
  readonly usage: { readonly inputTokens: number; readonly outputTokens: number };
  readonly latencyMs: number;
  /** The endpoint's request id, when it sent one. */
  readonly requestId: string | undefined;
  /** The decision log entry for this call, when the port records decisions. */
  readonly decisionId?: string;
  readonly lineage?: JudgmentLineage;
}

import type { DecisionTruth } from '../log/types.ts';

/**
 * Attaches what happened after a call to its decision log entry: the banded
 * readings a battery drew from the answers, the action code took, and optional
 * post-hoc ground truth (`owner` feedback or deterministic `outcome`) for
 * calibration and online drift monitoring. Recording never alters control flow
 * and never throws: a note it could not write is counted and reported by the
 * composition.
 */
export interface DecisionRecorder {
  recordReadings(decisionId: string, readings: JsonValue): void;
  recordAction(decisionId: string, action: string): void;
  recordTruth?(decisionId: string, truth: DecisionTruth): void;
}

/**
 * The one door every decision site uses. Implementations talk to a System
 * One endpoint; decorators add the decision log and other cross-cutting
 * behaviour without changing the contract.
 */
export interface JudgmentPort {
  /** The model this port asks when a request names none. */
  readonly model: string;
  ask<const Q extends Questions>(request: JudgmentRequest<Q>): Promise<JudgmentResult<Q>>;
  /** Present when the port records decisions. */
  readonly recorder?: DecisionRecorder;
  /** A credential-free snapshot of the currently configured targets. */
  readonly health?: () => readonly JudgmentEndpointHealth[];
  /** Moves up when what decides this port's answers changes (targets, models, credentials); `judge` keys cached answers by it. */
  readonly revision?: (() => number) | undefined;
}

/** Question builders with the same shapes the wire expects. */
export const noul = (
  instructions: EntryType,
  criteria?: { readonly true?: EntryType; readonly false?: EntryType },
): NoulQuestion =>
  criteria === undefined
    ? { type: 'noul', instructions }
    : { type: 'noul', instructions, criteria: { ...criteria } };

export const choice = <const T extends ChoiceCriteria>(
  instructions: EntryType,
  criteria: T,
): ChoiceQuestion<T> => ({ type: 'choice', instructions, criteria });

export const score = <const T extends ScoreCriteria>(
  instructions: EntryType,
  criteria: T,
): ScoreQuestion<T> => ({ type: 'score', instructions, criteria });

/** A JSON snapshot of a value, as the decision log stores questions, answers and readings. */
export function toJson(value: object): JsonValue {
  return JSON.parse(JSON.stringify(value)) as JsonValue;
}
