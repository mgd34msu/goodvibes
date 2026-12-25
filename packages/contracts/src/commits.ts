/** What `git.commit` and `git.commit.state` say about a commit the user makes and the repository's own hooks around it. */

export interface CommitResult {
  readonly sha: string;
  readonly summary: string;
  /** What the hooks have printed. */
  readonly hookOutput?: string | undefined;
  /** The commit is made, but the hook after it did not go through. */
  readonly afterwards?: string | undefined;
  /** These hooks did not run, because the user has not said that they trust the folder. */
  readonly hooksLeftOut?: readonly string[] | undefined;
}

/** A commit that is being made. */
export interface CommitRun {
  /** From the one who has asked for the commit. */
  readonly id: string;
  /** The hook that runs at the moment. */
  readonly hook: string | null;
  readonly startedAt: number;
  /** The hook was asked to stop and may still put things in order. */
  readonly isStopping: boolean;
}

export type CommitOutcome =
  | { readonly id: string; readonly result: CommitResult }
  | { readonly id: string; readonly error: string };

export interface CommitState {
  /** The hooks Git runs around a commit in this folder. */
  readonly hooks: readonly string[];
  /** Hooks that Git skips because they are not executable. */
  readonly skippedHooks: readonly string[];
  /** Hooks run only when the user trusts the folder. `trustFolder` is the one to trust: a worktree goes by its project. */
  readonly isTrusted: boolean;
  readonly trustFolder: string;
  readonly run: CommitRun | null;
  /** How the commit that was asked about ended. Only the last one of a worktree is known. */
  readonly outcome: CommitOutcome | null;
}
