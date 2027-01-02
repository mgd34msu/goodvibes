import type { CommitOutcome, CommitResult, CommitRun, CommitState } from '@goodvibes/contracts';
import { GoodVibesRpcError, newIdempotencyKey, type GoodVibesRpcCallOptions } from './rpc-error.ts';

/** The part of `GoodVibesClient` that is needed here. */
export interface CommitClient {
  call<T>(method: string, params?: unknown, options?: GoodVibesRpcCallOptions): Promise<T>;
}

/** Most commits are made by then, and nothing is asked about them. */
const FIRST_LOOK_MS = 250;
const NEXT_LOOK_MS = 1_000;

const pause = (ms: number): Promise<void> => new Promise((go) => { setTimeout(go, ms); });

/** A commit that was begun in an app. The app keeps it until it is known how it ended, also when it is closed meanwhile. */
export interface BegunCommit {
  readonly id: string;
  readonly message: string;
}

/** What an app has kept of a commit, or null when it isn't one. */
export function parseBegunCommit(raw: string | null | undefined): BegunCommit | null {
  try {
    const kept: unknown = JSON.parse(raw ?? 'null');
    if (typeof kept !== 'object' || kept === null || !('id' in kept) || !('message' in kept)) return null;
    const { id, message } = kept;
    return typeof id === 'string' && typeof message === 'string' ? { id, message } : null;
  } catch {
    return null;
  }
}

/** Whether the service has said how it ended. Otherwise the app was closed, or the connection never came back. */
const isAnswer = (err: unknown): boolean => err instanceof GoodVibesRpcError && err.code !== undefined;

/**
 * Commits what is staged in `cwd` and tells meanwhile how it goes on. The hooks of the repository may take as long as they
 * like. When the connection breaks, the answer comes over the next one. `keep` gets the commit when it begins, and null
 * once its end is known.
 */
export async function commitAndWatch(
  client: CommitClient,
  cwd: string,
  message: string,
  onRun: (run: CommitRun | null) => void,
  keep: (commit: BegunCommit | null) => void = () => {},
): Promise<CommitResult> {
  const commitId = newIdempotencyKey();
  keep({ id: commitId, message });
  const answer = client.call<CommitResult>('git.commit', { cwd, message, commitId }, { idempotencyKey: commitId, isShown: true });
  answer.then(() => keep(null), (err: unknown) => { if (isAnswer(err)) keep(null); });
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

/**
 * Follows a commit that was started elsewhere, or before the screen or the app was closed, and gives how it ended, also
 * when the service was started again meanwhile. Null only when `signal` ends it.
 */
export async function followCommit(
  client: CommitClient,
  cwd: string,
  commitId: string,
  onRun: (run: CommitRun) => void,
  signal: AbortSignal,
): Promise<CommitOutcome | null> {
  let misses = 0;
  for (let ms = FIRST_LOOK_MS; ; ms = NEXT_LOOK_MS) {
    await pause(ms);
    if (signal.aborted) return null;
    let state: CommitState | null = null;
    let reason = '';
    try {
      state = await client.call<CommitState>('git.commit.state', { cwd, commitId }, { signal });
    } catch (err) {
      // Without a connection, it goes on with the next one.
      if (!isAnswer(err)) continue;
      reason = `: ${err instanceof Error ? err.message : String(err)}`;
    }
    if (signal.aborted) return null;
    if (state?.run?.id === commitId) onRun(state.run);
    else if (state?.outcome) return state.outcome;
    // One that waits for another commit is nowhere to be seen for a moment before it begins.
    misses = state?.run ? 0 : misses + 1;
    if (misses === 3) return { id: commitId, error: `GoodVibes can't tell how this commit ended${reason || '.'}` };
  }
}

export function commitRunLine(run: CommitRun | null): string {
  if (!run?.hook) return run?.isStopping ? 'Stopping…' : 'Committing…';
  return run.isStopping ? `Stopping the hook ${run.hook}…` : `Running the hook ${run.hook}…`;
}

/** What the user has to know before they commit in this folder: about its Git hooks, and about signing. */
export function beforeCommitLine(state: Pick<CommitState, 'hooks' | 'skippedHooks' | 'isTrusted' | 'signatureLeftOut'>): string {
  const lines: string[] = state.signatureLeftOut ? ["GoodVibes doesn't sign commits, although your Git does."] : [];
  const [hook, isOne] = [state.hooks.join(', '), state.hooks.length === 1];
  if (hook && !state.isTrusted) {
    lines.push(`This folder isn't trusted, so the Git ${isOne ? 'hook' : 'hooks'} ${hook} ${isOne ? "doesn't" : "don't"} run on commits.`);
  }
  const skipped = state.skippedHooks.join(', ');
  if (skipped) {
    lines.push(state.skippedHooks.length === 1
      ? `Git skips the hook ${skipped}, because the file isn't executable.`
      : `Git skips the hooks ${skipped}, because the files aren't executable.`);
  }
  return lines.join(' ');
}

/** Said when only the waiting for what comes before a commit was ended, such as staging. That goes on, but no commit follows. */
export const COMMIT_NOT_BEGUN = 'Not committed: you stopped waiting before the commit began. Its files may be staged now.';

/** Why there is no commit, in one line, and apart from it what the hook or Git has printed. */
export function splitCommitError(error: string): { readonly head: string; readonly output: string } {
  const [first = '', ...rest] = error.trim().split(/\n[ \t]*\n/);
  return { head: first.replace(/\s*\n\s*/g, ' '), output: rest.join('\n\n') };
}

/** What there is to say about a commit that was made. */
export function commitDoneLine({ summary, afterwards, hooksLeftOut, signatureLeftOut, leftOut }: CommitResult, done = `Committed ${summary}`): string {
  const withoutHooks = hooksLeftOut?.length
    ? `This folder isn't trusted, so the ${hooksLeftOut.length === 1 ? 'hook' : 'hooks'} ${hooksLeftOut.join(', ')} did not run.`
    : undefined;
  const unsigned = signatureLeftOut ? "It isn't signed: GoodVibes doesn't sign commits, although your Git does." : undefined;
  const more = [leftOut, afterwards, withoutHooks, unsigned].filter(Boolean).join(' ');
  return more ? `${done}. ${more}` : done;
}
