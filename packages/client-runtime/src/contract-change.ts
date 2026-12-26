/** A work contract in a screen: its attempts, running it, its criteria as they are typed, and what the service is sent for them. */
import type { DriverId } from '@goodvibes/contracts';

export interface ContractCriterion {
  readonly id: string;
  readonly text: string;
}

export interface ChangeableContract {
  readonly id: string;
  readonly title: string;
  readonly goal: string;
  readonly status: string;
  readonly locked: boolean;
  readonly fixRounds: number;
  readonly maxFixRounds: number;
  readonly structuredCriteria: readonly ContractCriterion[];
}

export interface ContractAttemptState {
  readonly id: string;
  readonly label: string;
  readonly driverId: string;
  readonly sessionId?: string | undefined;
  readonly summary: string;
  readonly verificationStatus?: 'pending' | 'passed' | 'failed' | undefined;
  readonly isPaused?: boolean | undefined;
  readonly winner: boolean;
}

/** How far an attempt is, in a word. */
export function attemptState({ winner, isPaused, verificationStatus }: ContractAttemptState): string {
  return winner ? 'winner' : isPaused ? 'paused' : verificationStatus ?? '';
}

/** How many candidates a run can have, and what each of them can work with. */
export const CANDIDATE_COUNTS = [2, 3, 4] as const;
export const CANDIDATE_DRIVERS: readonly DriverId[] = ['native', 'claude-code', 'codex', 'opencode', 'muse', 'acp'];

/** What `contracts.run` is sent for the first `count` of the drivers chosen. */
export function contractCandidates(count: number, drivers: readonly DriverId[]): Array<{ readonly label: string; readonly driverId: DriverId }> {
  return Array.from({ length: count }, (_, idx) => ({ label: `Attempt ${idx + 1}`, driverId: drivers[idx] ?? 'native' }));
}

/** The criteria of a new contract: one a line, with or without a mark or a number before it. When there are none, the lines of its goal. */
export function parseContractCriteria(goal: string, criteria = ''): string[] {
  const linesOf = (text: string): string[] =>
    text
      .split(/\r?\n/)
      .map((line) => line.trim().replace(/^(?:[-*•]|\d+[.)])\s+/, '').trim())
      .filter((line) => line.length > 0);
  const own = linesOf(criteria);
  return own.length > 0 ? own : linesOf(goal);
}

export interface CriterionDraft {
  /** Missing for one that is new. */
  readonly id?: string | undefined;
  readonly text: string;
  readonly isDropped: boolean;
}

export interface ContractChange {
  readonly instruction: string;
  readonly add: readonly string[];
  readonly reword: Readonly<Record<string, string>>;
  readonly dropIds: readonly string[];
}

export function draftOfCriteria(contract: ChangeableContract): CriterionDraft[] {
  return contract.structuredCriteria.map(({ id, text }) => ({ id, text, isDropped: false }));
}

/** Why the contract can't be changed; nothing when it can. */
export function unchangeableReason({ status, locked }: Pick<ChangeableContract, 'status' | 'locked'>): string | undefined {
  if (status === 'completed') return 'This contract is completed.';
  if (status === 'cancelled') return 'This contract is cancelled.';
  return locked ? 'This contract is locked and can\'t be changed.' : undefined;
}

export function contractRounds({ fixRounds, maxFixRounds }: Pick<ChangeableContract, 'fixRounds' | 'maxFixRounds'>): string {
  return `${fixRounds} of ${maxFixRounds} rounds used`;
}

/** What saving changes. One without words is dropped. */
export function contractChange(contract: ChangeableContract, draft: readonly CriterionDraft[]): ContractChange & {
  readonly isEmpty: boolean;
  readonly problem?: string | undefined;
} {
  const kept = draft.filter((criterion) => !criterion.isDropped && criterion.text.trim());
  const add = kept.filter(({ id }) => id === undefined).map(({ text }) => text.trim());
  const reword: Record<string, string> = {};
  const dropIds: string[] = [];
  for (const { id, text } of contract.structuredCriteria) {
    const now = kept.find((criterion) => criterion.id === id)?.text.trim();
    if (now === undefined) dropIds.push(id);
    else if (now !== text.trim()) reword[id] = now;
  }
  const parts = [
    add.length > 0 ? `added ${add.length}` : '',
    Object.keys(reword).length > 0 ? `reworded ${Object.keys(reword).length}` : '',
    dropIds.length > 0 ? `dropped ${dropIds.length}` : '',
  ].filter(Boolean);
  return {
    instruction: parts.length > 0 ? `Criteria: ${parts.join(', ')}` : 'New rounds, with the same criteria',
    add,
    reword,
    dropIds,
    isEmpty: parts.length === 0,
    ...(kept.length === 0 && contract.structuredCriteria.length > 0 ? { problem: 'Keep or add at least one criterion.' } : {}),
  };
}
