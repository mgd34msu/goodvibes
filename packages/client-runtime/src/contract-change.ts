/** A work contract in a screen: its attempts, running it, its criteria as they are typed, and what the service is sent for them. */
import type { DriverId } from '@goodvibes/contracts';
import type { GoodVibesClient } from './client.ts';
import { nameOfProgram } from './program-state.ts';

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
  readonly model?: string | undefined;
  /** The start of the answer. */
  readonly summary: string;
  /** All it said at the end, or the error it ended with. */
  readonly answer?: string | undefined;
  readonly unifiedDiff?: string | undefined;
  readonly verificationStatus?: 'pending' | 'passed' | 'failed' | undefined;
  /** Why its result was refused. */
  readonly failureReason?: string | undefined;
  /** What the Judge says about the criteria of the contract. Missing when they were not checked. */
  readonly criteriaCheck?: 'met' | 'unclear' | 'unmet' | undefined;
  /** Why the decision model that is set gave no answer about them. */
  readonly criteriaError?: string | undefined;
  readonly isPaused?: boolean | undefined;
  /** It has ended, and its work is being checked. */
  readonly isChecking?: boolean | undefined;
  /** With a worktree of its own: the branch its work is on. */
  readonly branchName?: string | undefined;
  readonly winner: boolean;
}

const ENDED = { met: 'passed', unclear: 'ended, look at it yourself', unmet: 'ended, criteria not met' } as const;

/** How far an attempt is, in a few words. */
export function attemptState(
  { winner, isPaused, isChecking, verificationStatus, criteriaCheck }: Pick<ContractAttemptState, 'winner' | 'isPaused' | 'isChecking' | 'verificationStatus' | 'criteriaCheck'>,
): string {
  if (winner) return 'winner';
  if (isPaused) return 'paused';
  if (isChecking) return 'being checked';
  if (verificationStatus !== 'passed') return verificationStatus ?? '';
  return criteriaCheck ? ENDED[criteriaCheck] : 'ended, criteria not checked';
}

/** Whether what was found speaks for an attempt or against it. Undefined when neither does. */
export function attemptMark({ verificationStatus, criteriaCheck }: Pick<ContractAttemptState, 'verificationStatus' | 'criteriaCheck'>): 'good' | 'bad' | undefined {
  if (verificationStatus === 'failed' || criteriaCheck === 'unmet') return 'bad';
  return verificationStatus === 'passed' && criteriaCheck === 'met' ? 'good' : undefined;
}

/** What stands under an attempt whose criteria a decision model should have checked. */
export const criteriaNotChecked = ({ criteriaError }: Pick<ContractAttemptState, 'criteriaError'>): string | undefined =>
  (criteriaError === undefined ? undefined : `The criteria were not checked: ${criteriaError}`);

/** What two attempts are compared by: what they changed or, where that is nothing, what they said. */
export const comparableText = ({ unifiedDiff, answer, summary }: Pick<ContractAttemptState, 'unifiedDiff' | 'answer' | 'summary'>): string =>
  (unifiedDiff?.trim() ? unifiedDiff : answer ?? summary);

/** What the marks before the lines of two compared attempts mean. */
export const comparedLine = (left: string, right: string, isSame: boolean): string =>
  (isSame ? 'Both are the same.' : `Lines with - are only in ${left}, lines with + only in ${right}.`);

export interface JudgeVerdict {
  readonly evaluatedBy: string;
  readonly satisfied: boolean;
  /** `escalate`: the decision model is not sure, or with these stakes only the user decides. */
  readonly checkResult?: 'pass' | 'fail' | 'escalate' | undefined;
  /** Why there is no verdict, and what to do. */
  readonly reason?: string | undefined;
  /** A decision model is set and gave no answer. */
  readonly modelFailed?: boolean | undefined;
  /** How many characters of a very long answer the decision model did not get. */
  readonly leftOut?: number | undefined;
}

/** What the Judge says about an attempt. */
export function judgeLine(label: string, { evaluatedBy, satisfied, checkResult, reason, leftOut }: JudgeVerdict): string {
  if (evaluatedBy !== 'system-one') return reason ?? 'No decision model is set up, so look at this one yourself.';
  const left = leftOut === undefined ? '' : ` Its answer and its changes are too long for the decision model: it read the beginning and the end, without ${leftOut.toLocaleString()} characters between them.`;
  return `${label} ${satisfied ? 'does what the contract asks' : checkResult === 'fail' ? 'does not do what the contract asks' : 'needs a look from you'}.${left}`;
}

/** What a verdict is about: how the attempt ended, unless a verdict said that, and the criteria. Once one of them is another, the verdict no longer counts. */
export const judgedWork = (
  { answer, summary, failureReason, criteriaCheck, unifiedDiff }: Pick<ContractAttemptState, 'answer' | 'summary' | 'failureReason' | 'criteriaCheck' | 'unifiedDiff'>,
  criteria: readonly ContractCriterion[] = [],
): string => JSON.stringify([answer, summary, unifiedDiff, criteriaCheck === 'unmet' ? undefined : failureReason, criteria.map(({ text }) => text)]);

/** Why an attempt can't be taken, or can't any more. Undefined when it can. `status` is that of the contract. */
export function whyNotTaken(
  attempt: Pick<ContractAttemptState, 'winner' | 'verificationStatus' | 'criteriaCheck' | 'branchName' | 'isChecking' | 'isPaused'>,
  attempts: readonly { readonly id: string; readonly label: string; readonly winner: boolean }[],
  status: string | undefined,
): string | undefined {
  if (attempt.winner) return 'It is taken already.';
  const taken = attempts.find(({ winner }) => winner);
  if (taken) return `${taken.label} is taken already, and the contract is finished.`;
  if (status === 'cancelled') return 'The contract is cancelled.';
  if (status === 'completed') return 'The contract is finished already.';
  // What is on a branch goes into the project only once it was checked.
  if (attempt.verificationStatus === 'pending' && attempt.branchName !== undefined) {
    if (attempt.isChecking) return 'It is being checked. You can take it after that.';
    return `It is ${attempt.isPaused ? 'paused' : 'still at work'}. You can take it when it is done and was checked.`;
  }
  // When it only doesn't meet the criteria, that is for the user to decide.
  return attempt.verificationStatus === 'failed' && attempt.criteriaCheck !== 'unmet' ? 'It failed, so it can\'t be taken.' : undefined;
}

/** What is asked before an attempt is taken. `attempts` are those of its contract. */
export function aboutTaking(
  { id, label, driverId, criteriaCheck, branchName }: Pick<ContractAttemptState, 'id' | 'label' | 'driverId' | 'criteriaCheck' | 'branchName'>,
  attempts: readonly Pick<ContractAttemptState, 'id' | 'label' | 'sessionId' | 'verificationStatus' | 'isChecking' | 'branchName'>[],
): string {
  const name = `"${label}" (${nameOfProgram(driverId)})`;
  const atWork = attempts.filter((one) => one.id !== id && one.sessionId !== undefined && one.verificationStatus === 'pending' && !one.isChecking);
  const withBranch = attempts.filter((one) => one.branchName !== undefined).length;
  return [
    criteriaCheck === 'unmet' ? 'The Judge says that it doesn\'t do what the contract asks.' : '',
    `${branchName === undefined ? `What ${name} did is the result` : `The changes of ${name} go into your project`}, and the contract is finished.`,
    atWork.length > 0 ? `${atWork.map((one) => `"${one.label}"`).join(', ')} ${atWork.length === 1 ? 'is' : 'are'} still at work and will be stopped.` : '',
    branchName === undefined ? '' : withBranch > 1
      ? `Then the worktrees of ${withBranch === 2 ? 'both' : `all ${withBranch}`} attempts are deleted with their branches, except one with files that are in no commit or with another chat at work in it. Files that Git ignores don't count. The chats go on in the project.`
      : 'Then its worktree is deleted with its branch, unless files in it are in no commit or another chat is at work in it. Files that Git ignores don\'t count. Its chat goes on in the project.',
  ].filter(Boolean).join(' ');
}

const CONFLICTS_NAMED = 5;

/** Takes an attempt, which merges its changes and finishes the contract. Throws when that fails. */
export async function takeAttempt(client: Pick<GoodVibesClient, 'call'>, contractId: string, { id, label }: Pick<ContractAttemptState, 'id' | 'label'>): Promise<string> {
  const { ok, conflicted, conflictFiles = [], error, keptWorktrees = [] } = await client.call<{
    readonly ok?: boolean | undefined;
    readonly conflicted?: boolean | undefined;
    readonly conflictFiles?: readonly string[] | undefined;
    readonly error?: string | undefined;
    readonly keptWorktrees?: readonly string[] | undefined;
  }>('contracts.attempts.pickWinner', { contractId, attemptId: id });
  if (ok === true) return [`${label} is taken, and the contract is finished.`, ...keptWorktrees].join(' ');
  const more = conflictFiles.length - CONFLICTS_NAMED;
  const files = conflicted && conflictFiles.length > 0
    ? ` (${conflictFiles.slice(0, CONFLICTS_NAMED).join(', ')}${more > 0 ? ` and ${more} more` : ''})`
    : '';
  throw new Error(error?.trim() ? `${error.trim()}${files}`
    : conflicted ? `Its changes conflict with files that changed since${files}` : `${label} could not be taken.`);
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

/** What a contract is called, and what is to be reached. */
export type ContractAbout = Pick<ChangeableContract, 'title' | 'goal'>;

export interface ContractChange extends Partial<ContractAbout> {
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

/** What other criteria mean for the attempts that are there. */
export const AFTER_OTHER_CRITERIA = 'When the criteria change, attempts that have ended are checked again by them.';

export function contractRounds({ fixRounds, maxFixRounds }: Pick<ChangeableContract, 'fixRounds' | 'maxFixRounds'>): string {
  return `${fixRounds} of ${maxFixRounds} rounds used`;
}

/** What saving changes. A criterion without words is dropped. */
export function contractChange(contract: ChangeableContract, draft: readonly CriterionDraft[], about: ContractAbout = contract): ContractChange & {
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
  const title = about.title.trim();
  const goal = about.goal.trim();
  const isRenamed = title !== contract.title.trim();
  const hasOtherGoal = goal !== contract.goal.trim();
  const changed = [
    isRenamed ? 'another title' : '',
    hasOtherGoal ? 'another goal' : '',
    parts.length > 0 ? `criteria: ${parts.join(', ')}` : '',
  ].filter(Boolean).join('; ');
  const problem = !title ? 'The title is still empty.'
    : !goal ? 'Say what is to be reached.'
      : kept.length === 0 && contract.structuredCriteria.length > 0 ? 'Keep or add at least one criterion.' : undefined;
  return {
    instruction: changed ? `${changed.charAt(0).toUpperCase()}${changed.slice(1)}` : 'New rounds, with the same criteria',
    ...(isRenamed ? { title } : {}),
    ...(hasOtherGoal ? { goal } : {}),
    add,
    reword,
    dropIds,
    isEmpty: !changed,
    ...(problem ? { problem } : {}),
  };
}

/** Nothing more is done with a contract that is over. */
export const isContractOver = ({ status }: Pick<ChangeableContract, 'status'>): boolean => status === 'completed' || status === 'cancelled';

/** What is asked before a contract is cancelled or deleted. */
export function aboutEnding(contract: Pick<ChangeableContract, 'title' | 'status'>, how: 'cancel' | 'delete'): string {
  const { title } = contract;
  if (how === 'cancel') return `Cancel "${title}"? Its attempts at work are stopped, and it can't be run or changed any more. Their chats stay.`;
  return `Delete "${title}" with its tasks and attempts? ${isContractOver(contract) ? 'The chats of its attempts stay.' : 'Those at work are stopped. Their chats stay.'}`;
}

/** How far a task is. You say so yourself, no attempt does. */
export const TASK_STATES = ['pending', 'running', 'completed', 'failed', 'skipped'] as const;

export interface ContractTask {
  readonly id: string;
  readonly contractId: string;
  readonly title: string;
  /** The tasks it comes after. */
  readonly dependsOn: readonly string[];
  readonly status: string;
}

/** The tasks that one can come after: not itself, and none that waits for it. Those it comes after already stay among them. */
export function possibleBefore(tasks: readonly ContractTask[], { id, dependsOn }: Pick<ContractTask, 'id' | 'dependsOn'>): readonly ContractTask[] {
  const waiting = new Set([id]);
  for (let size = 0; size < waiting.size;) {
    size = waiting.size;
    for (const task of tasks) if (task.dependsOn.some((one) => waiting.has(one))) waiting.add(task.id);
  }
  return tasks.filter((task) => !waiting.has(task.id) || (dependsOn.includes(task.id) && task.id !== id));
}

/** The titles of the tasks that one comes after. */
export const titlesBefore = (tasks: readonly ContractTask[], { dependsOn }: Pick<ContractTask, 'dependsOn'>): string =>
  tasks.filter(({ id }) => dependsOn.includes(id)).map(({ title }) => title).join(', ');

/** What is asked before a task is deleted. */
export function aboutDeletingTask(tasks: readonly ContractTask[], { id, title }: Pick<ContractTask, 'id' | 'title'>): string {
  const waiting = tasks.filter(({ dependsOn }) => dependsOn.includes(id)).map((task) => `"${task.title}"`);
  return `Delete "${title}"?${waiting.length > 0 ? ` ${waiting.join(', ')} will no longer wait for it.` : ''}`;
}

/** What to say when the service changed nothing on a task. */
export const TASK_NOT_CHANGED = 'Nothing was changed. The task was deleted, or its contract is over.';
