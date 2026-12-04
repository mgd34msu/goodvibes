/**
 * Shared recorded semantic evaluator. It selects host-owned operations; it
 * executes none.
 *
 * It is the privacy boundary for everything it sends: callers pass their own
 * data as it is, and the state, every offered continuation's input, every
 * description and the protocol references are screened here, once.
 *
 * Currentness: the caller's `assertCurrent` runs before every attempt (the
 * port's `beforeAttempt`) and after every answer, and once more when the act
 * is claimed. Nothing in between can change it: there is no other await.
 */
import { JudgmentError, type EntryType, type JsonValue, type JudgmentPort, type JudgmentRetryProgress, type Outcome } from '@goodvibes/judgment';
import { captureJevDecisionContext, JEV_DECISION_BINDING_KEYS, validateJevDecision, type JevContinuation, type JevDecision, type JevDecisionBinding, type JevDecisionContext, type JevVersionRef } from '@goodvibes/judgment/decisions';
import { snapshotJudgmentEntry, snapshotJudgmentInput } from './judgment-input.js';
import { autonomousCriteria, autonomousDisposition, autonomousDispositionState, autonomousRefusal, autonomousRefusalState } from './batteries/autonomous.js';

export interface AutonomousContinuation {
  readonly ref: JevContinuation;
  readonly description: string;
  /** Owned data explaining this operation, never executable model text. */
  readonly input: EntryType;
}
export interface AutonomousCondition {
  readonly ref: JevVersionRef;
  readonly description: string;
}
export interface AutonomousDecisionInput {
  readonly port: JudgmentPort;
  readonly site: string;
  readonly instructions: string;
  readonly actionDescription: string;
  readonly binding: JevDecisionBinding;
  readonly state: EntryType;
  readonly evidence: readonly JevVersionRef[];
  readonly supportingDecisionIds?: readonly string[] | undefined;
  readonly continuations: readonly AutonomousContinuation[];
  readonly conditions: readonly AutonomousCondition[];
  readonly allowAct: boolean;
  /** Decision confidence band: 'high' (default) for side-effecting tool execution; 'low'/'medium' for internal budgeted orchestration. */
  readonly stakes?: 'low' | 'medium' | 'high' | undefined;
  readonly assertCurrent: () => void;
  readonly signal?: AbortSignal | undefined;
  readonly onRetry?: ((progress: JudgmentRetryProgress) => void) | undefined;
}
export interface AutonomousDecision {
  readonly decision: JevDecision;
  readonly context: JevDecisionContext;
  assertCurrent(): void;
  recordClaim(): void;
}

function protocolReference(value: JevVersionRef) {
  return { id: value.id, revision: value.revision };
}

/** Screens every protocol reference of a decision context (ids, binding, evidence, offered references). */
export function inspectDecisionProtocolReferences(context: JevDecisionContext): void {
  snapshotJudgmentInput({
    decisionId: context.decisionId,
    binding: Object.fromEntries(JEV_DECISION_BINDING_KEYS.map(key => [key, context.binding[key]])),
    judgmentDecisionIds: context.judgmentDecisionIds, evidence: context.evidence.map(protocolReference),
    continuations: context.continuations.map(value => ({ ...protocolReference(value), kind: value.kind })),
    resumeConditions: context.resumeConditions.map(protocolReference),
  });
}

/** Complete native protocol validation; equality checks do not create admission. */
export function captureCurrentAutonomousCatalogContext(continuations: readonly JevContinuation[], resumeConditions: readonly JevVersionRef[]): JevDecisionContext {
  return captureJevDecisionContext({
    decisionId: 'catalog', binding: Object.fromEntries(JEV_DECISION_BINDING_KEYS.map(key => [key, 'catalog'])),
    judgmentDecisionIds: [], evidence: [], continuations, resumeConditions,
  });
}

/** Capture and screen every supplied reference under the fixed local catalog context. */
export function captureAutonomousCatalogContext(continuations: readonly JevContinuation[], resumeConditions: readonly JevVersionRef[]): JevDecisionContext {
  const context = captureCurrentAutonomousCatalogContext(continuations, resumeConditions);
  snapshotJudgmentInput({
    continuations: context.continuations.map(value => ({ ...protocolReference(value), kind: value.kind })),
    resumeConditions: context.resumeConditions.map(protocolReference),
  });
  return context;
}

export interface PrimaryAutonomousJudgment {
  readonly decisionId: string;
  readonly confidence: number;
  readonly bandOutcome: Outcome;
}

const primaryJudgmentByReceipt = new WeakMap<JevDecision, PrimaryAutonomousJudgment>();

/** Read the primary `autonomousDisposition` judgment metadata recorded for a live `JevDecision` receipt. */
export function readPrimaryAutonomousJudgment(decision: JevDecision): PrimaryAutonomousJudgment | undefined {
  return primaryJudgmentByReceipt.get(decision);
}

/** One semantic reading, with at most one non-executing resolution of an uncertain act candidate. */
export async function decideAutonomous(input: AutonomousDecisionInput): Promise<AutonomousDecision> {
  const { port, signal, onRetry, assertCurrent, allowAct } = input;
  if (typeof allowAct !== 'boolean' || !input.site || !input.actionDescription) throw new JudgmentError('invalid-request', 'autonomous action eligibility and attribution must be explicit');
  const metadata = captureJevDecisionContext({
    decisionId: crypto.randomUUID(), binding: input.binding, judgmentDecisionIds: input.supportingDecisionIds ?? [],
    evidence: input.evidence, continuations: input.continuations.map(item => item.ref), resumeConditions: input.conditions.map(item => item.ref),
  });
  inspectDecisionProtocolReferences(metadata);
  const state = snapshotJudgmentEntry(input.state);
  const continuations = input.continuations.map((item, index) => Object.freeze({ ref: Object.freeze({ ...metadata.continuations[index]! }),
    description: inspectedDescription(item.description), input: snapshotJudgmentEntry(item.input) }));
  const conditions = input.conditions.map((item, index) => Object.freeze({ ref: Object.freeze({ ...metadata.resumeConditions[index]! }), description: inspectedDescription(item.description) }));
  const evidence = metadata.evidence.map(ref => Object.freeze({ ...ref }));
  Object.freeze(continuations);
  Object.freeze(conditions);
  Object.freeze(evidence);
  const binding = Object.freeze({ ...metadata.binding });
  if (continuations.length + conditions.length > 253 || new Set(continuations.map(item => item.ref.id)).size !== continuations.length) throw new JudgmentError('invalid-request', 'autonomous host catalog is invalid');
  const options = autonomousCriteria({ act: allowAct ? input.actionDescription : undefined,
    continuations: continuations.map(item => item.description), conditions: conditions.map(item => item.description) });
  const ids: string[] = [...metadata.judgmentDecisionIds];
  const active = () => { signal?.throwIfAborted(); assertCurrent(); };
  const recorder = port.recorder;
  if (!recorder) throw new JudgmentError('unrecorded', 'autonomous decisions require the recorded judgment port');
  let primaryJudgment: PrimaryAutonomousJudgment | undefined;
  // `beforeAttempt` checks currentness before each attempt, the first included.
  const ask = async (criteria: Record<string, string>, resolving = false) => {
    if (Object.keys(criteria).length === 1) {
      const result = await autonomousRefusal.ask(port, { state: autonomousRefusalState(state),
        instructions: input.instructions }, { site: input.site, beforeAttempt: active,
        ...(signal === undefined ? {} : { signal }), ...(onRetry === undefined ? {} : { onRetry }) });
      active();
      if (!result.decisionId) throw new JudgmentError('unrecorded', 'autonomous refusal requires recorded provenance');
      ids.push(result.decisionId);
      const reading = autonomousRefusal.read(result);
      recorder.recordReadings(result.decisionId, { refusal: reading.verdict, probability: reading.probability, bandOutcome: reading.outcome });
      if (primaryJudgment === undefined) {
        primaryJudgment = Object.freeze({ decisionId: result.decisionId, confidence: reading.probability, bandOutcome: reading.outcome });
      }
      // `act` was already ruled out and no continuation or defer condition exists;
      // fail closed to `reject` rather than throwing `JudgmentError('invalid-response')`,
      // which would falsely trip operation-wide Hybrid `unavailable` fallback.
      return { choice: 'reject', confidence: reading.probability, outcome: reading.outcome };
    }
    const result = await autonomousDisposition.ask(port, {
      state: autonomousDispositionState({ input: state, binding, evidence, continuations, resumeConditions: conditions, resolving }),
      instructions: input.instructions, criteria,
    }, { site: input.site, beforeAttempt: active, ...(signal === undefined ? {} : { signal }), ...(onRetry === undefined ? {} : { onRetry }),
    });
    active();
    if (!result.decisionId) throw new JudgmentError('unrecorded', 'autonomous decisions require recorded call provenance');
    ids.push(result.decisionId);
    const reading = autonomousDisposition.read(result, criteria, input.stakes ?? 'high');
    recorder.recordReadings(result.decisionId, { choice: reading.choice, confidence: reading.confidence, bandOutcome: reading.outcome });
    if (primaryJudgment === undefined) {
      primaryJudgment = Object.freeze({ decisionId: result.decisionId, confidence: reading.confidence, bandOutcome: reading.outcome });
    }
    return reading;
  };
  let selected = await ask(options);
  if (selected.choice === 'act' && selected.outcome !== 'act') {
    const { act: _act, ...nonExecuting } = options;
    // When refusal is the only option, ask a recorded yes/no refusal rather than an invalid singleton choice.
    selected = await ask(nonExecuting, true);
  }
  const continuation = selected.choice.startsWith('revise_') ? continuations[Number(selected.choice.slice(7))] : undefined;
  const condition = selected.choice.startsWith('defer_') ? conditions[Number(selected.choice.slice(6))] : undefined;
  const outcome = continuation ? 'revise' : condition ? 'defer' : selected.choice;
  if (outcome !== 'act' && outcome !== 'revise' && outcome !== 'defer' && outcome !== 'reject') throw new JudgmentError('invalid-response', 'invalid autonomous outcome');
  // The metadata was captured and screened at entry; only the ids are new.
  const context: JevDecisionContext = Object.freeze({ ...metadata, judgmentDecisionIds: Object.freeze([...ids]) });
  const decision = validateJevDecision({ schemaVersion: 1, decisionId: context.decisionId, binding: context.binding, judgmentDecisionIds: ids,
    evidence: context.evidence, summary: `Jev selected ${outcome} for the bound action.`, outcome,
    ...(continuation ? { next: continuation.ref } : {}), ...(condition ? { until: condition.ref } : {}) }, context);
  if (primaryJudgment !== undefined) {
    primaryJudgmentByReceipt.set(decision, primaryJudgment);
  }
  const recordedDecision = decisionRecord(decision);
  for (const id of ids) {
    recorder.recordReadings(id, recordedDecision);
    recorder.recordAction(id, `autonomous:${outcome}:${context.decisionId}`);
  }
  // This object is the live capability; parsing a stored receipt never mints
  // another one. Consume before calling recorder hooks so re-entry and partial
  // storage failures cannot admit a second execution of this decision.
  let claimed = false;
  // The decision and its context are frozen values built above; only the
  // owner's facts can move, so currentness is the caller's check alone.
  return Object.freeze({ decision, context,
    assertCurrent: active,
    recordClaim() {
      active();
      if (decision.outcome !== 'act') throw new JudgmentError('invalid-request', 'only an act decision records a claim');
      if (claimed) throw new JudgmentError('invalid-request', 'autonomous decision was already claimed');
      claimed = true;
      for (const id of ids) recorder.recordAction(id, `autonomous:claim:${context.decisionId}`);
    },
  });
}

function inspectedDescription(value: string): string {
  const description = snapshotJudgmentInput(value);
  if (typeof description !== 'string') throw new JudgmentError('invalid-request', 'autonomous description must be text');
  return description;
}

function decisionRecord(decision: JevDecision): JsonValue {
  const judgmentDecisionIds = [...decision.judgmentDecisionIds];
  const evidence = decision.evidence.map(ref => Object.freeze({ ...ref }));
  Object.freeze(judgmentDecisionIds);
  Object.freeze(evidence);
  return Object.freeze({ autonomousDecision: Object.freeze({
    schemaVersion: decision.schemaVersion,
    decisionId: decision.decisionId,
    binding: Object.freeze({ ...decision.binding }),
    judgmentDecisionIds,
    evidence,
    summary: decision.summary,
    outcome: decision.outcome,
    ...(decision.outcome === 'revise' ? { next: Object.freeze({ ...decision.next }) } : {}),
    ...(decision.outcome === 'defer' ? { until: Object.freeze({ ...decision.until }) } : {}),
  }) });
}
