import type { GitPush } from '@goodvibes/sandbox';
import { findNotedPushes, isPushNoted, type NotedPush, type VcsContainmentOptions } from '@goodvibes/vcs-git';
import { fillInPush, readCommand, readPushArguments, type DetectedCiPush } from './auto-watch.ts';

/** A command that has ended. */
export interface RunCommand {
  /** As the shell got it, when that is known. */
  readonly text?: string | undefined;
  /** Where it was started. */
  readonly folder: string;
  readonly startedAt: number;
  readonly isDone: boolean;
  /** The agent went on meanwhile, so it can have run for hours. */
  readonly isBackground?: boolean | undefined;
  /** What every Git of it has reported, where that is known. */
  readonly pushes?: readonly GitPush[] | undefined;
}

/** Where a push can have been noted, and since when. */
interface Place {
  readonly folder: string;
  readonly since: number;
  readonly alsoSubmodules?: boolean | undefined;
}

/** More than can be pushed while one command runs. */
const MAX_SEEN = 10_000;

/**
 * Finds out what a command has pushed, so that the checks of it are watched. Git notes every branch it has pushed, see
 * `findNotedPushes`, whatever has called it: a script, an alias or another program. Only what Git keeps no notes of is
 * taken from the words of the push.
 */
export class PushWatch<Options extends VcsContainmentOptions> {
  /** Another command can have run at the same time in the same repository. */
  private readonly seen = new Set<string>();

  constructor(private readonly watch: (push: DetectedCiPush, folder: string, options: Options) => Promise<unknown>) {}

  async after({ text, folder, startedAt, isDone, isBackground, pushes }: RunCommand, options: Options): Promise<void> {
    if (pushes) {
      const shown = text !== undefined && /\b(?:push|pr)\b/.test(text) ? readCommand(text, folder).pushes : [];
      await this.look([
        // `began` is in whole seconds.
        ...pushes.map(({ worktree, began }) => ({ folder: worktree, since: Math.max(began * 1000, startedAt) })),
        // Such as `sudo git push`, whose Git reports nothing.
        ...shown.map(({ dir }) => ({ folder: dir ?? folder, since: startedAt })),
      ], [
        ...pushes.flatMap(({ args, worktree, isDone: isPushed }) => (isPushed ? readPushArguments(args).map((push) => ({ ...push, dir: worktree })) : [])),
        ...shown.filter(({ kind }) => isDone && kind === 'pr'),
      ], folder, options);
      return;
    }
    const shown = readCommand(text ?? '', folder);
    // Meanwhile the person can have pushed something. So one in the background counts only when it is to push.
    if (!shown.canPush || (isBackground && !shown.isToPush)) return;
    const others = [...shown.folders].filter((other) => other !== folder);
    await this.look(
      [{ folder, since: startedAt, alsoSubmodules: true }, ...others.map((other) => ({ folder: other, since: startedAt }))],
      isDone ? shown.pushes : [],
      folder,
      options,
    );
  }

  private async look(places: readonly Place[], said: readonly DetectedCiPush[], folder: string, options: Options): Promise<void> {
    const c: VcsContainmentOptions = { requireOsContainment: options.requireOsContainment };
    const noted = await Promise.all(places.map(({ folder: place, since, alsoSubmodules }) => findNotedPushes(place, since, { ...c, alsoSubmodules })));
    const found = new Map<string, NotedPush>();
    for (const push of noted.flat()) {
      if (this.seen.has(push.id)) continue;
      this.seen.add(push.id);
      const [oldest] = this.seen;
      if (oldest !== undefined && this.seen.size > MAX_SEEN) this.seen.delete(oldest);
      found.set([push.folder, push.remote, push.branch].join('\0'), push);
    }
    for (const { folder: from, remote, branch } of found.values()) await this.watch({ kind: 'push', remote, branch }, from, options);
    for (const push of said) {
      const meant = await fillInPush(folder, push, c);
      if (!meant?.branch) continue;
      if (meant.kind === 'push' && meant.remote !== undefined && await isPushNoted(meant.dir ?? folder, meant.remote, meant.branch, c)) continue;
      await this.watch(meant, folder, options);
    }
  }
}
