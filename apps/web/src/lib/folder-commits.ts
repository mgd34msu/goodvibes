import { useEffect } from 'react';
import {
  COMMIT_NOT_BEGUN, commitAndWatch, commitDoneLine, followCommit, parseBegunCommit, splitCommitError, StoppedWaitingError,
  type BegunCommit, type GoodVibesClient,
} from '@goodvibes/client-runtime';
import type { CommitOutcome, CommitRun, CommitState, StageResult } from '@goodvibes/contracts';
import { COMMITS } from './storage-keys.ts';
import { errMsg } from './rpc-helpers.ts';
import { safeGetLocalStorage, safeRemoveLocalStorage, safeSetLocalStorage } from './safe-browser.ts';
import { unwrapStepUpRawClient } from './step-up-rpc.ts';

export interface CommitView {
  /** The hooks of the repository and whether they run. Null until it is known. */
  readonly state: CommitState | null;
  readonly isCommitting: boolean;
  /** The commit that is being made, also one that was started elsewhere. Null in the first moment. */
  readonly run: CommitRun | null;
  /** How the last commit ended. */
  readonly outcome: CommitOutcome | null;
  /** It was not asked for in this page as it is now, so what is made is said in full. */
  readonly wasFollowed: boolean;
  /** The message of the last commit when it was refused. */
  readonly refusedMessage: string;
}

/** The commits that were begun in this browser and have not ended yet stand there, each under its folder. */
const keysOf = (computer: string): string => `${COMMITS}${encodeURIComponent(computer)}:`;

/** Which computer a client leads to. */
const computers = new WeakMap<GoodVibesClient, string>();

function begunOn(computer: string): readonly { readonly cwd: string; readonly commit: BegunCommit }[] {
  const from = keysOf(computer);
  try {
    return Object.keys(window.localStorage).flatMap((key) => {
      const commit = key.startsWith(from) ? parseBegunCommit(safeGetLocalStorage(key)) : null;
      return commit ? [{ cwd: key.slice(from.length), commit }] : [];
    });
  } catch {
    // No storage, so nothing is kept in it.
    return [];
  }
}

/** The commits in one folder. They go on while the panel is closed, and it shows them again when it is opened. */
export class FolderCommits {
  private view: CommitView = { state: null, isCommitting: false, run: null, outcome: null, wasFollowed: false, refusedMessage: '' };
  private readonly listeners = new Set<() => void>();
  /** Ends the look at a commit that was started elsewhere. */
  private following: AbortController | undefined;

  constructor(private readonly client: GoodVibesClient, private readonly cwd: string) {}

  readonly read = (): CommitView => this.view;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      // Nobody looks at the commit that was started elsewhere. The next look finds it again.
      if (this.listeners.size === 0) this.leave();
    };
  };

  private leave(): void {
    if (!this.following) return;
    this.following.abort();
    this.following = undefined;
    this.view = { ...this.view, isCommitting: false, run: null };
  }

  private set(change: Partial<CommitView>): void {
    this.view = { ...this.view, ...change };
    for (const listener of this.listeners) listener();
  }

  private readonly keep = (commit: BegunCommit | null): void => {
    const computer = computers.get(unwrapStepUpRawClient(this.client));
    if (computer === undefined) return;
    const key = keysOf(computer) + this.cwd;
    if (commit) safeSetLocalStorage(key, JSON.stringify(commit));
    else safeRemoveLocalStorage(key);
  };

  /** Reads which hooks there are, and follows a commit that is being made already. */
  async load(): Promise<void> {
    const state = await this.client.call<CommitState>('git.commit.state', { cwd: this.cwd }).catch(() => null);
    if (!state?.hooks) return;
    this.set({ state });
    if (!state.run || this.view.isCommitting || this.listeners.size === 0) return;
    this.following = new AbortController();
    await this.follow(state.run.id, state.run, this.following.signal);
  }

  private async follow(id: string, run: CommitRun | null, signal: AbortSignal, message = ''): Promise<CommitOutcome | null> {
    this.set({ isCommitting: true, run, outcome: null, refusedMessage: '' });
    const outcome = await followCommit(this.client, this.cwd, id, (now) => this.set({ run: now }), signal);
    if (!outcome) return null;
    this.following = undefined;
    this.set({ isCommitting: false, run: null, outcome, wasFollowed: true, refusedMessage: 'error' in outcome ? message : '' });
    return outcome;
  }

  /** Follows a commit that was begun here before the page was loaded anew or closed. Null when it is known of already. */
  async resume({ id, message }: BegunCommit, signal: AbortSignal): Promise<CommitOutcome | null> {
    this.leave();
    if (this.view.isCommitting) return null;
    const outcome = await this.follow(id, null, signal, message);
    if (outcome) this.keep(null);
    else this.set({ isCommitting: false, run: null });
    return outcome;
  }

  /** Null when a commit is being made already. */
  async commit(message: string, stageAll: boolean): Promise<CommitOutcome | null> {
    if (this.view.isCommitting) return null;
    this.set({ isCommitting: true, run: null, outcome: null, wasFollowed: false, refusedMessage: '' });
    let outcome: CommitOutcome;
    try {
      const staged = stageAll ? await this.client.call<StageResult>('git.stage', { cwd: this.cwd, paths: ['.'], isForCommit: true }) : undefined;
      const result = await commitAndWatch(this.client, this.cwd, message, (run) => this.set({ run }), this.keep);
      outcome = { id: '', result: staged?.leftOut ? { ...result, leftOut: staged.leftOut } : result };
    } catch (err) {
      outcome = { id: '', error: err instanceof StoppedWaitingError ? COMMIT_NOT_BEGUN : errMsg(err) };
    }
    this.set({ isCommitting: false, run: null, outcome, refusedMessage: 'error' in outcome ? message : '' });
    return outcome;
  }

  /** Ends the hook that runs: first like Ctrl+C, the second time at once. */
  async stop(): Promise<void> {
    const { run } = this.view;
    if (!run) return;
    this.set({ run: { ...run, isStopping: true } });
    await this.client.call('git.commit.stop', { cwd: this.cwd, force: run.isStopping });
  }

  readonly dismiss = (): void => this.set({ outcome: null });
}

const folders = new WeakMap<GoodVibesClient, Map<string, FolderCommits>>();

export function folderCommits(client: GoodVibesClient, cwd: string): FolderCommits {
  // The page gets another cover for the same client whenever it comes back to a computer.
  const raw = unwrapStepUpRawClient(client);
  const known = folders.get(raw) ?? new Map<string, FolderCommits>();
  folders.set(raw, known);
  const commits = known.get(cwd) ?? new FolderCommits(client, cwd);
  known.set(cwd, commits);
  return commits;
}

/** Has the commits that are made on this computer kept until they end, and says how those ended that were begun before. */
export function useBegunCommits(
  client: GoodVibesClient | null,
  computer: string,
  notify: (message: string, tone: 'info' | 'success' | 'error') => void,
): void {
  useEffect(() => {
    if (!client) return undefined;
    computers.set(unwrapStepUpRawClient(client), computer);
    const ending = new AbortController();
    for (const { cwd, commit } of begunOn(computer)) {
      void folderCommits(client, cwd).resume(commit, ending.signal).then((outcome) => {
        if (!outcome) return;
        const line = 'error' in outcome ? splitCommitError(outcome.error).head : commitDoneLine(outcome.result);
        notify(`${cwd.split(/[\\/]/).findLast(Boolean) ?? cwd}: ${line}`, 'error' in outcome ? 'error' : outcome.result.afterwards ? 'info' : 'success');
      });
    }
    return () => ending.abort();
  }, [client, computer, notify]);
}
