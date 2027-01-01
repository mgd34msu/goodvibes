/** What a person reads when something can't be done with a contract or one of its attempts. */
import { RefusedError } from '@goodvibes/contracts';

export const CANCELLED = 'This contract is cancelled.';
export const COMPLETED = 'This contract is completed.';

/** For a contract that was deleted meanwhile, and for an ID that no contract has. */
export const noSuchContract = (): RefusedError => new RefusedError('CONTRACT_NOT_FOUND', 'There is no such contract here. It may have been deleted.');

/** Nothing more is done with a contract that is over. One without a status is gone. */
export function assertNotOver(status: string | undefined): void {
  if (status === undefined) throw noSuchContract();
  if (status === 'cancelled') throw new Error(CANCELLED);
  if (status === 'completed') throw new Error(COMPLETED);
}

export function noRoundLeft(used: number | null, of: number | null): string {
  const most = of ?? 3;
  return most > 0
    ? `This contract has no round left to fix it (${Math.min(used ?? 0, most)} of ${most} used). Change the contract to give it new ones.`
    : 'This contract has no rounds to fix it. Change the contract to give it some.';
}

const named = (titles: readonly string[]): string => titles.map((title) => `"${title}"`).join(', ');

export const notDoneBefore = (title: string, open: readonly string[]): string =>
  `"${title}" comes after ${named(open)}, which ${open.length > 1 ? 'aren\'t' : 'isn\'t'} completed yet. Complete or skip ${open.length > 1 ? 'those' : 'that'} first.`;

/** @param way from the task it was to come after back to the one that was changed, each after the next */
export function comesAfterAlready(way: readonly string[]): string {
  const [first = '', ...rest] = way;
  const [last = ''] = rest.slice(-1);
  const between = rest.slice(0, -1);
  return `"${last}" can't come after "${first}", because "${first}" comes after "${last}" already${between.length > 0 ? `, by way of ${named(between)}` : ''}.`;
}

/** What stands for an attempt until it ends. */
export const NOTHING_SAID_YET = 'It has said nothing yet.';

export const SWITCHED_OFF = 'The contracts were switched off meanwhile, or GoodVibes stopped.';
export const CHANGED_WHILE_JUDGED = 'The contract was changed while it was judged. Judge it again.';
export const ATTEMPT_CHANGED_WHILE_JUDGED = 'This attempt went on while it was judged. Judge it again.';
export const CHANGED_WHILE_CHECKED = 'This was changed while it was checked. Check it again.';

export const CHANGED_AFTER_JUDGING = 'The work of this attempt changed after it was judged. Judge it again, then take it.';
export const CHANGED_AFTER_CHECK = 'The work of this attempt changed after its check. Check it again, then take it.';
export const MERGED_NOT_COMPLETED = 'The work of this attempt is in the project now, but the contract could not be marked as completed.';

export const CHAT_OF_OTHER_PROJECT = 'That chat is in another project than the contract.';
export const CHAT_HAS_ATTEMPT = 'That chat works on another attempt already.';
export const PASSED_NEEDS_CHECK = 'An attempt with a worktree or expected files passes only when they are checked. It can\'t be entered as passed.';
export const PROJECT_GONE = 'The project of this contract is not in GoodVibes any more.';
export const OTHER_FOLDER = 'That folder is not the one this contract works in.';

export const notChecked = (reason: string): string => `The work of this attempt can't be checked. ${reason}`;
export const notTaken = (reason: string): string => `The work of this attempt can't be taken. ${reason}`;

// What is wrong with the worktree of an attempt. It stands in the chat of the attempt too.
export const BRANCH_NOT_KNOWN = 'Its worktree or the branch of it is not known.';
export const NO_REPOSITORY = 'Its worktree is not a Git repository any more.';
export const NO_COMMIT = 'Its worktree has no commit yet.';
export const WORKTREES_OFF = 'It worked in a worktree, and worktrees can\'t be used here.';
export const NOT_COMMITTED = 'Its worktree has changes that are not committed. Commit them on its branch first.';
export const CHANGED_MEANWHILE = 'Its worktree changed while it was checked. Check it again.';
export const onOtherBranch = (expected: string, now: string | undefined): string =>
  now ? `Its worktree is on the branch ${now} now, not on ${expected}.` : `Its worktree is on no branch any more. It was on ${expected}.`;
export const noSuchDecision = (id: string): string => `It names the decision ${id}, which is not in the list of decisions.`;

// What is wrong with the files that are checked.
export const NO_FILES = 'No files were named that can be checked.';
export const tooManyFiles = (most: number): string => `More files were named than can be checked at once, which is ${most}.`;
export const outsideOfFolder = (path: string): string => `"${path}" is no file in the folder that is checked.`;
export const noPlainFile = (path: string): string => `"${path}" is a link, a folder or something else that is no plain file.`;
export const fileChanged = (path: string): string => `"${path}" changed while it was checked. Check it again.`;
export const otherContent = (path: string, expected: string, now: string): string =>
  `"${path}" has other content than expected (SHA-256 ${now}, expected ${expected}).`;
export const noHash = (path: string): string => `The hash expected for "${path}" is empty.`;
export const twoHashes = (path: string): string => `Two different hashes are expected for "${path}".`;
export const hashWithoutFile = (path: string): string => `A hash is expected for "${path}", but it is not among the files that are checked.`;

export const gitFailed = (what: string, detail: string): string => `Git can't ${what}: ${detail}`;
