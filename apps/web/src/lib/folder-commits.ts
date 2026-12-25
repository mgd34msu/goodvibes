import { commitAndWatch, followCommit, type GoodVibesClient } from '@goodvibes/client-runtime';
import type { CommitOutcome, CommitRun, CommitState } from '@goodvibes/contracts';
import { errMsg } from './rpc-helpers.ts';

export interface CommitView {
  /** The hooks of the repository and whether they run. Null until it is known. */
  readonly state: CommitState | null;
  readonly isCommitting: boolean;
  /** The commit that is being made, also one that was started elsewhere. Null in the first moment. */
  readonly run: CommitRun | null;
  /** How the last commit ended. */
  readonly outcome: CommitOutcome | null;
  /** The message of the last commit when it was refused. */
  readonly refusedMessage: string;
}

/** The commits in one folder. They go on while the panel is closed, and it shows them again when it is opened. */
export class FolderCommits {
  private view: CommitView = { state: null, isCommitting: false, run: null, outcome: null, refusedMessage: '' };
  private readonly listeners = new Set<() => void>();
  private following: AbortController | undefined;

  constructor(private readonly client: GoodVibesClient, private readonly cwd: string) {}

  readonly read = (): CommitView => this.view;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size > 0 || !this.following) return;
      // Nobody looks at the commit that was started elsewhere. The next look finds it again.
      this.following.abort();
      this.following = undefined;
      this.view = { ...this.view, isCommitting: false, run: null };
    };
  };

  private set(change: Partial<CommitView>): void {
    this.view = { ...this.view, ...change };
    for (const listener of this.listeners) listener();
  }

  /** Reads which hooks there are, and follows a commit that is being made already. */
  async load(): Promise<void> {
    const state = await this.client.call<CommitState>('git.commit.state', { cwd: this.cwd }).catch(() => null);
    if (!state?.hooks) return;
    this.set({ state });
    if (!state.run || this.view.isCommitting || this.listeners.size === 0) return;
    const following = new AbortController();
    this.following = following;
    this.set({ isCommitting: true, run: state.run, outcome: null });
    const outcome = await followCommit(this.client, this.cwd, state.run.id, (run) => this.set({ run }), following.signal);
    if (following.signal.aborted) return;
    this.following = undefined;
    this.set({ isCommitting: false, run: null, outcome });
  }

  /** Null when a commit is being made already. */
  async commit(message: string, stageAll: boolean): Promise<CommitOutcome | null> {
    if (this.view.isCommitting) return null;
    this.set({ isCommitting: true, run: null, outcome: null, refusedMessage: '' });
    let outcome: CommitOutcome;
    try {
      if (stageAll) await this.client.call('git.stage', { cwd: this.cwd, paths: ['.'] });
      outcome = { id: '', result: await commitAndWatch(this.client, this.cwd, message, (run) => this.set({ run })) };
    } catch (err) {
      outcome = { id: '', error: errMsg(err) };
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
  const known = folders.get(client) ?? new Map<string, FolderCommits>();
  folders.set(client, known);
  const commits = known.get(cwd) ?? new FolderCommits(client, cwd);
  known.set(cwd, commits);
  return commits;
}
