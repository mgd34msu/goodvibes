import type { CommitOutcome, CommitResult, CommitRun, CommitState } from '@goodvibes/contracts';
import { newIdempotencyKey, type GoodVibesRpcCallOptions } from './rpc-error.ts';

/** The part of `GoodVibesClient` that is needed here. */
export interface CommitClient {
  call<T>(method: string, params?: unknown, options?: GoodVibesRpcCallOptions): Promise<T>;
}

/** Most commits are made by then, and nothing is asked about them. */
const FIRST_LOOK_MS = 250;
const NEXT_LOOK_MS = 1_000;

const pause = (ms: number): Promise<void> => new Promise((go) => { setTimeout(go, ms); });

/**
 * Commits what is staged in `cwd` and tells meanwhile how it goes on. The hooks of the repository may take as long as they
 * like. When the connection breaks, the answer comes over the next one.
 */
export async function commitAndWatch(
  client: CommitClient,
  cwd: string,
  message: string,
  onRun: (run: CommitRun | null) => void,
): Promise<CommitResult> {
  const commitId = newIdempotencyKey();
  const answer = client.call<CommitResult>('git.commit', { cwd, message, commitId }, { idempotencyKey: commitId, timeoutMs: 0 });
  let isOver = false;
  const over = answer.catch(() => {}).then(() => { isOver = true; });
  void (async () => {
    await Promise.race([over, pause(FIRST_LOOK_MS)]);
    while (!isOver) {
      const state = await client.call<CommitState>('git.commit.state', { cwd }).catch(() => null);
      if (!isOver && state) onRun(state.run);
      await Promise.race([over, pause(NEXT_LOOK_MS)]);
    }
  })();
  return answer;
}

/** Follows a commit that was started elsewhere, or before the screen was closed, and gives how it ended. */
export async function followCommit(
  client: CommitClient,
  cwd: string,
  commitId: string,
  onRun: (run: CommitRun) => void,
  signal: AbortSignal,
): Promise<CommitOutcome | null> {
  for (;;) {
    await pause(NEXT_LOOK_MS);
    if (signal.aborted) return null;
    const state = await client.call<CommitState>('git.commit.state', { cwd, commitId }, { signal }).catch(() => null);
    if (signal.aborted) return null;
    if (state && state.run?.id !== commitId) return state.outcome;
    if (state?.run) onRun(state.run);
  }
}

export function commitRunLine(run: CommitRun | null): string {
  if (!run?.hook) return run?.isStopping ? 'Stopping…' : 'Committing…';
  return run.isStopping ? `Stopping the hook ${run.hook}…` : `Running the hook ${run.hook}…`;
}

/** What the user has to know about the hooks of this repository before they commit. */
export function commitHooksLine(state: Pick<CommitState, 'hooks' | 'skippedHooks' | 'isTrusted'>): string {
  const lines: string[] = [];
  const [hook, isOne] = [state.hooks.join(', '), state.hooks.length === 1];
  if (hook && !state.isTrusted) {
    lines.push(`This folder isn't trusted, so the repository's ${isOne ? 'hook' : 'hooks'} ${hook} ${isOne ? "doesn't" : "don't"} run on commits.`);
  }
  const skipped = state.skippedHooks.join(', ');
  if (skipped) {
    lines.push(state.skippedHooks.length === 1
      ? `Git skips the hook ${skipped}, because the file isn't executable.`
      : `Git skips the hooks ${skipped}, because the files aren't executable.`);
  }
  return lines.join(' ');
}

/** Why there is no commit, in one line, and apart from it what the hook or Git has printed. */
export function splitCommitError(error: string): { readonly head: string; readonly output: string } {
  const [first = '', ...rest] = error.trim().split(/\n[ \t]*\n/);
  return { head: first.replace(/\s*\n\s*/g, ' '), output: rest.join('\n\n') };
}

/** What there is to say about a commit that was made. */
export function commitDoneLine(done: string, { afterwards, hooksLeftOut }: CommitResult): string {
  const leftOut = hooksLeftOut?.length
    ? `This folder isn't trusted, so the ${hooksLeftOut.length === 1 ? 'hook' : 'hooks'} ${hooksLeftOut.join(', ')} did not run.`
    : undefined;
  const more = [afterwards, leftOut].filter(Boolean).join(' ');
  return more ? `${done}. ${more}` : done;
}
