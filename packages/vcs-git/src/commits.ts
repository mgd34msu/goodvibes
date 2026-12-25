import { randomUUID } from 'node:crypto';
import { type CommitOutcome, type CommitResult, type CommitState, unrefTimer } from '@goodvibes/contracts';
import {
  assertSafeWorkspaceDir, buildSanitizedEnv, CommitHookRun, findCommitHooks, hookLabel, type CommitHookEnd, type CommitHooks,
} from '@goodvibes/sandbox';
import { buildHardenedGitEnv, discoverRepoLayout } from './hardening.ts';
import { commitStaged, isGitContained, type VcsContainmentOptions } from './index.ts';

/** How long hooks have to put things in order when the service itself ends, as long as the programs it runs. */
const LAST_GRACE_MS = 5_000;

export interface UserCommitOptions {
  /** Whether the user trusts a folder, and which folder says so: a worktree goes by its project. */
  readonly trustOf?: ((folder: string) => { readonly folder: string; readonly isTrusted: boolean }) | undefined;
  /** The user has switched the sandbox off. */
  readonly isSandboxOff?: (() => boolean) | undefined;
  /** What hooks get as `/tmp`, see `sessionFolder`. With it, what they write to the home folder is kept. */
  readonly hookFolder?: (() => string | undefined) | undefined;
}

interface Place {
  readonly worktree: string;
  readonly gitDir: string;
  readonly gitFolder: string;
}

interface CommitUnderWay {
  readonly id: string;
  readonly startedAt: number;
  readonly hooks: CommitHooks;
  readonly hookRun: CommitHookRun | undefined;
  stoppedBy: 'You' | 'GoodVibes' | null;
}

const NO_HOOKS: CommitHooks = { folder: '', programs: [], skipped: [] };

/**
 * The commits the user makes in the web app and the terminal app. In a folder that the user trusts, the hooks of the
 * repository and those in the user's own Git settings run around them as they do for `git commit`. Every other use of Git
 * in GoodVibes goes without hooks.
 */
export class UserCommits {
  private readonly underWay = new Map<string, CommitUnderWay>();
  private readonly outcomes = new Map<string, CommitOutcome>();
  private readonly queues = new Map<string, Promise<unknown>>();
  private isEnding = false;

  constructor(
    private readonly containment: VcsContainmentOptions,
    private readonly options: UserCommitOptions,
  ) {}

  private placeOf(cwd: string): Place | undefined {
    const { worktreeRoot, gitDir, commonDir } = discoverRepoLayout(cwd);
    return worktreeRoot && gitDir ? { worktree: worktreeRoot, gitDir, gitFolder: commonDir ?? gitDir } : undefined;
  }

  private findHooks(place: Place): Promise<CommitHooks> {
    return findCommitHooks(place.worktree, place.gitFolder, buildHardenedGitEnv(buildSanitizedEnv(process.env)));
  }

  private trustOf(cwd: string): { readonly folder: string; readonly isTrusted: boolean } {
    return this.options.trustOf?.(cwd) ?? { folder: cwd, isTrusted: false };
  }

  /**
   * Commits what is staged in the folder. Two commits in one worktree go one after the other. Asked again with the same
   * `id`, because the answer got lost, it tells how that commit ended.
   */
  commit(rawCwd: string, message: string, id: string = randomUUID()): Promise<CommitResult> {
    const cwd = assertSafeWorkspaceDir(rawCwd, 'git working directory');
    const place = this.placeOf(cwd);
    if (!place) return commitStaged(cwd, message, this.containment);
    const before = this.queues.get(place.worktree) ?? Promise.resolve();
    const done = before.then(async () => {
      const known = this.outcomes.get(place.worktree);
      const outcome = known?.id === id ? known : await this.commitIn(cwd, place, message, id);
      this.outcomes.set(place.worktree, outcome);
      if ('error' in outcome) throw new Error(outcome.error);
      return outcome.result;
    });
    const settled = done.catch(() => {}).then(() => {
      if (this.queues.get(place.worktree) === settled) this.queues.delete(place.worktree);
    });
    this.queues.set(place.worktree, settled);
    return done;
  }

  private async commitIn(cwd: string, place: Place, message: string, id: string): Promise<CommitOutcome> {
    let under: CommitUnderWay | undefined;
    try {
      const hooks = await this.findHooks(place);
      if (this.isEnding) throw new Error('GoodVibes is ending. Nothing was committed.');
      const { isTrusted } = this.trustOf(cwd);
      if (hooks.fault && isTrusted) {
        throw new Error(`Git can't use the hooks in its settings for this folder. Nothing was committed.\n\n${hooks.fault}`);
      }
      const hookRun = hooks.programs.length > 0 && isTrusted
        ? new CommitHookRun({
            hooks, ...place, contained: isGitContained(this.containment), useSandbox: !this.options.isSandboxOff?.(), sessionFolder: this.options.hookFolder?.(),
          })
        : undefined;
      under = { id, startedAt: Date.now(), hooks, hookRun, stoppedBy: null };
      this.underWay.set(place.worktree, under);
      const made = await commitStaged(cwd, message, { ...this.containment, hookRun });
      const ended = hookRun?.ended() ?? [];
      const hookOutput = printed(ended);
      const failed = ended.filter(({ code }) => code !== 0);
      const result: CommitResult = {
        ...made,
        ...(hookOutput ? { hookOutput } : {}),
        ...(failed.length > 0
          ? { afterwards: under.stoppedBy ? `${under.stoppedBy} stopped ${theHooks(failed.slice(-1))}.` : `${theHooks(failed, 'The')} ended with an error.` }
          : {}),
        ...(!hookRun && hooks.programs.length > 0 ? { hooksLeftOut: hooks.programs.map(hookLabel) } : {}),
      };
      return { id, result };
    } catch (err) {
      return { id, error: (under && describeRefusal(under)) ?? (err instanceof Error ? err.message : String(err)) };
    } finally {
      this.underWay.delete(place.worktree);
      under?.hookRun?.finish();
    }
  }

  /** Which hooks there are, whether they run, and how the commit in this folder goes on. With an `id` also how that commit ended. */
  async state(rawCwd: string, id?: string): Promise<CommitState> {
    const cwd = assertSafeWorkspaceDir(rawCwd, 'git working directory');
    const place = this.placeOf(cwd);
    const under = place && this.underWay.get(place.worktree);
    const hooks = under?.hooks ?? (place ? await this.findHooks(place) : NO_HOOKS);
    const trust = this.trustOf(cwd);
    const outcome = place && this.outcomes.get(place.worktree);
    const running = under?.hookRun?.running();
    return {
      hooks: hooks.programs.map(hookLabel),
      skippedHooks: hooks.skipped,
      isTrusted: trust.isTrusted,
      trustFolder: trust.folder,
      run: under
        ? { id: under.id, hook: running ? hookLabel(running) : null, startedAt: under.startedAt, isStopping: under.stoppedBy !== null }
        : null,
      outcome: outcome && outcome.id === id ? outcome : null,
    };
  }

  /** Ends the hook that runs. It may put things in order first, unless `force` is set. Says whether there was one to stop. */
  stop(rawCwd: string, force: boolean): boolean {
    const place = this.placeOf(assertSafeWorkspaceDir(rawCwd, 'git working directory'));
    const under = place && this.underWay.get(place.worktree);
    if (!under?.hookRun) return false;
    under.stoppedBy ??= 'You';
    under.hookRun.stop(force);
    return true;
  }

  /** Stops the commits that are being made. What they have not committed stays staged. */
  async dispose(): Promise<void> {
    this.isEnding = true;
    const end = (force: boolean): void => {
      for (const under of this.underWay.values()) {
        under.stoppedBy ??= 'GoodVibes';
        under.hookRun?.stop(force);
      }
    };
    end(false);
    const timer = setTimeout(() => end(true), LAST_GRACE_MS);
    unrefTimer(timer);
    await Promise.all(this.queues.values());
    clearTimeout(timer);
  }
}

const printed = (hooks: readonly CommitHookEnd[]): string => hooks.map(({ output }) => output).filter(Boolean).join('\n');

function theHooks(hooks: readonly CommitHookEnd[], the: 'the' | 'The' = 'the'): string {
  const labels = hooks.map(({ program }) => hookLabel(program));
  const last = labels.pop();
  return labels.length === 0 ? `${the} hook ${last}` : `${the} hooks ${labels.join(', ')} and ${last}`;
}

/** Says why there is no commit when hooks are the reason, with what they have printed. */
function describeRefusal({ hookRun, stoppedBy }: CommitUnderWay): string | undefined {
  const refused = hookRun?.ended().filter(({ program, code }) => program.at !== 'post-commit' && code !== 0) ?? [];
  if (refused.length === 0) return undefined;
  const output = printed(refused);
  const what = stoppedBy ? `${stoppedBy} stopped ${theHooks(refused.slice(-1))}` : `${theHooks(refused, 'The')} refused the commit`;
  const noReason = refused.length === 1 ? 'It gave no reason.' : 'They gave no reason.';
  return `${what}. Nothing was committed.${output ? `\n\n${output}` : stoppedBy ? '' : ` ${noReason}`}`;
}
