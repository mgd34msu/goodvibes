/**
 * Shared types, errors, acceptance records, and pure helpers for contract completion.
 */
import type { JsonValue, YesNoReading } from '@goodvibes/judgment';
import type { CompletionFinding } from '../core/response-completion-findings.js';
import type { AnswerClaimReview } from './final-answer-claims.js';
import { decisionReceipt } from './decision-records.js';
import type { GateSourceInputIdentity } from './gate-input.js';
import type { QualityGateResult } from './gates.js';
import type { CheckTrigger, Contract, Criterion, CriterionVerdict, TreeBaseline, UnitCheck } from './types.js';

/** Decision sites, as the decision log records them. */
export const COMPLETION_SITES = {
  group: 'contract.check.group-judge',
  deliverable: 'contract.check.deliverable-judge',
} as const;

/** The tree the contract's work sits in: the contract worktree, or the project root. */
export function contractTree(contract: Pick<Contract, 'worktreePath' | 'projectRoot'>): string {
  return contract.worktreePath ?? contract.projectRoot;
}

/**
 * The paths a gate's source identity covers: in a shared tree, the files the
 * contract touched, so the owner's unrelated saves do not change it; in a
 * contract worktree, the whole tree (absent).
 */
export function gateScope(contract: Pick<Contract, 'isolation' | 'units'>): readonly string[] | undefined {
  return contract.isolation === 'shared' ? [...new Set(contract.units.flatMap((unit) => unit.touchedPaths))].sort() : undefined;
}

/** The paths the given units changed (every unit when none are named): what a group's or the deliverable's gates have to check. */
export function touchedPathsOf(contract: Pick<Contract, 'units'>, unitIds?: ReadonlySet<string>): string[] {
  return [...new Set(contract.units.filter((unit) => unitIds === undefined || unitIds.has(unit.id))
    .flatMap((unit) => [unit, ...(unit.attemptUnits ?? [])]).flatMap((unit) => unit.touchedPaths))];
}

export function judged(criteria: readonly Criterion[]): Criterion[] {
  return criteria.filter((criterion) => criterion.disposition === 'judged');
}

/** What one group or deliverable check read, folded in code. */
export interface TargetReading {
  readonly check: UnitCheck;
  readonly verdicts: ReadonlyMap<string, CriterionVerdict>;
  readonly passed: boolean;
  readonly output: string;
  /** A deliverable no decision model could check waits for the owner to accept it; nothing goes to correction. */
  readonly awaitingOwner?: true;
}

export interface TargetCheckInput {
  readonly scope: 'group' | 'deliverable';
  readonly targetId: string;
  readonly goal: string;
  readonly criteria: Criterion[];
  readonly checks: UnitCheck[];
  readonly baseline: TreeBaseline | undefined;
  readonly unitIds: ReadonlySet<string>;
  readonly output: string;
  readonly summaries: JsonValue;
  readonly trigger: CheckTrigger;
}

export interface AcceptedSource {
  checkId: string;
  tree: string;
  source: GateSourceInputIdentity;
  gates?: QualityGateResult[];
}

export interface FinalAnswerReviewReceipt {
  readonly schemaVersion: 2;
  readonly fulfillmentDecisionIds: readonly string[];
  readonly stateHash?: string;
  readonly policy: { readonly fulfillment: { readonly name: string; readonly version: number }; readonly content: { readonly name: string; readonly version: number }; readonly stakes: string };
  readonly evidenceDigest?: string;
  readonly negativeHold?: 'native-refusal-check-v1';
  readonly outputDigest: string;
  readonly passed: boolean;
  readonly readings: Readonly<Record<'unfinished' | 'unsupported', Pick<YesNoReading, 'probability' | 'verdict' | 'outcome'>>>;
  readonly decisionIds: readonly string[];
  readonly findings?: readonly CompletionFinding[];
  readonly overviewUnsupported?: Pick<YesNoReading, 'probability' | 'verdict' | 'outcome'>;
  readonly claimReviews?: readonly AnswerClaimReview[];
}

export interface OriginalObligationReceipt {
  readonly schemaVersion: 2;
  readonly policy: { readonly name: string; readonly version: number };
  readonly sourceDigest: string;
  readonly outputDigest: string;
  readonly stateHash?: string;
  readonly reading: Pick<YesNoReading, 'probability' | 'verdict' | 'outcome'>;
  readonly decisionIds: readonly string[];
  readonly passed: boolean;
}

export class PublicationPending extends Error {
  constructor(reason = 'The checked result has not reached the owner workspace.') { super(reason); }
}

/** A publication that waiting and retrying can never complete: the contract fails and says where the result is. */
export class PublicationImpossible extends Error {}

/** The decision target an acceptance record is saved under. */
export const acceptanceTarget = (contractId: string): string => `${contractId}.accepted`;

/** What a passing deliverable check accepted, saved on the contract's decisions so it outlives the process. */
export interface AcceptanceRecord {
  readonly version: 1;
  readonly checkId: string;
  /** Git tree id of the accepted result's content. */
  readonly tree: string;
  /** Fix rounds spent when it was accepted: a later round means the work changed hands since. */
  readonly fixRounds: number;
}

/** The decision target the owner-acceptance question's binding is saved under. */
export const ownerAcceptanceTarget = (contractId: string): string => `${contractId}.owner-acceptance`;

/** Which question asked the owner to accept which exact result, saved so an answer outlives the process. */
export interface OwnerAcceptanceRecord {
  readonly version: 1;
  readonly escalationId: string;
  /** The result's gate source identity when the owner was asked. */
  readonly source: string;
  readonly fixRounds: number;
}

/** Whether the owner accepted exactly this result (same source, no fix round since) when no decision model could check it. */
export function ownerAccepted(contract: Pick<Contract, 'id' | 'decisions' | 'escalations' | 'fixRounds'>, source: string): boolean {
  const saved = contract.decisions.findLast((decision) => decision.action === 'checked' && decision.targetId === ownerAcceptanceTarget(contract.id));
  const record = saved === undefined ? undefined : decisionReceipt(saved) as Partial<OwnerAcceptanceRecord> | null | undefined;
  if (record === undefined || record === null || record.version !== 1 || record.source !== source || record.fixRounds !== contract.fixRounds) return false;
  const asked = contract.escalations.find((escalation) => escalation.id === record.escalationId);
  return asked?.resolvedAt !== undefined && asked.reply?.reading === 'approve';
}

export function readAcceptance(contract: Pick<Contract, 'id' | 'decisions'>): AcceptanceRecord | undefined {
  const saved = contract.decisions.findLast((decision) => decision.action === 'checked' && decision.targetId === acceptanceTarget(contract.id));
  if (saved === undefined) return undefined;
  const parsed = decisionReceipt(saved) as Partial<AcceptanceRecord> | null | undefined;
  return parsed !== undefined && parsed !== null && parsed.version === 1 && typeof parsed.checkId === 'string' && typeof parsed.tree === 'string' && typeof parsed.fixRounds === 'number'
    ? parsed as AcceptanceRecord : undefined;
}

/** The commit message: the goal, the criteria met, gates passed, the units, and what was excluded. */
export function buildContractCommitMessage(contract: Contract): string {
  const firstLine = contract.goal.replace(/\s+/g, ' ').trim();
  const subject = firstLine.length <= 72 ? firstLine : `${firstLine.slice(0, 69)}...`;
  const judgedCriteria = judged(contract.criteria);
  const accepted = contract.checks.at(-1);
  const gates = (accepted?.gates ?? []).filter((gate) => gate.passed && gate.skipped !== true).map((gate) => gate.gate);
  const excluded = contract.criteria.filter((criterion) => criterion.disposition !== 'judged');
  // A result no decision model read was accepted by the owner, not checked against its criteria.
  const unchecked = accepted !== undefined && accepted.decisionIds.length === 0 && accepted.goal.outcome === 'confirm';
  return [
    subject,
    '',
    `Contract ${contract.id}`,
    unchecked ? 'Criteria (accepted by the owner; not independently checked, no decision model was in use):' : 'Criteria met:',
    ...judgedCriteria.map((criterion) => `- [${criterion.id}] ${criterion.text}`),
    ...(gates.length > 0 ? [`Gates passed: ${gates.join(', ')}`] : []),
    'Units:',
    ...contract.units.map((unit) => `- ${unit.id} ${unit.title}`),
    ...(excluded.length > 0 ? ['Not judged:', ...excluded.map((criterion) => `- [${criterion.id}] ${criterion.text} (${criterion.dispositionReason ?? criterion.disposition})`)] : []),
  ].join('\n');
}
