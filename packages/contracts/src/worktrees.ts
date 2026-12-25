/** What `git.worktree.inspect` tells: what happens to the contents of a worktree when it is removed. */
export interface WorktreeLoss {
  readonly path: string;
  /** `detached` when it is on none. */
  readonly branch: string;
  /** What is gone for good, a line for each kind. */
  readonly lost: readonly string[];
  /** What else there is to know. */
  readonly notes: readonly string[];
  /** Stands for all of it. It is another one as soon as something else would be lost. */
  readonly state: string;
}

export function worktreeName({ path, branch }: Pick<WorktreeLoss, 'path' | 'branch'>): string {
  return branch === 'detached' ? `the worktree at ${path}` : `the worktree "${branch}" at ${path}`;
}
