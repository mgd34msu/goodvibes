import type { GitPush } from '@goodvibes/sandbox';
import { findNotedPushes, type ForgeAddresses, isPushNoted, type NotedPush, type VcsContainmentOptions } from '@goodvibes/vcs-git';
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
  readonly session?: string | undefined;
  /** The folders of its conversation. A script can push from another one than it was started in. */
  readonly otherFolders?: readonly string[] | undefined;
}

/** Where a push can have been noted, and since when. */
interface Place {
  readonly folder: string;
  readonly since: number;
  readonly alsoSubmodules?: boolean | undefined;
}

/** More than can be pushed while one command runs. */
const MAX_SEEN = 10_000;

/** A part of a command goes on by itself, as in `./release.sh &`. In `a && b`, `2>&1` and `&> log` none does. */
const LEAVES_RUNNING = /(?<![&<>|])&(?![&>])/;

/**
 * Finds out what a command has pushed, so that the checks of it are watched. Git notes every branch it has pushed, see
 * `findNotedPushes`, whatever has called it: a script, an alias or another program. Only what Git keeps no notes of is
 * taken from the words of the push.
 */
export class PushWatch<Options extends VcsContainmentOptions> {
  /** Another command can have run at the same time in the same repository. */
  private readonly seen = new Set<string>();
  /** Looks for what still runs of the commands of a conversation, once its reply ends. */
  private readonly later = new Map<string, (() => Promise<void>)[]>();

  constructor(
    private readonly watch: (push: DetectedCiPush, folder: string, options: Options) => Promise<unknown>,
    private readonly forgeAddresses: () => ForgeAddresses,
  ) {}

  async after(
    { text, folder, startedAt, isDone, isBackground, pushes, session, otherFolders = [] }: RunCommand,
    options: Options,
  ): Promise<void> {
    const setUp = this.forgeAddresses();
    if (pushes) {
      const shown = text !== undefined && /\b(?:push|pr)\b/.test(text) ? readCommand(text, folder, setUp).pushes : [];
      await this.look([
        // `began` is in whole seconds.
        ...pushes.map(({ worktree, began }) => ({ folder: worktree, since: Math.max(began * 1000, startedAt) })),
        // Such as `sudo git push`, whose Git reports nothing.
        ...shown.map(({ dir }) => ({ folder: dir ?? folder, since: startedAt })),
      ], [
        ...pushes.flatMap(({ args, worktree, isDone: isPushed }) => (isPushed ? readPushArguments(args, setUp).map((push) => ({ ...push, dir: worktree })) : [])),
        ...shown.filter(({ kind }) => isDone && kind === 'pr'),
      ], folder, options);
      return;
    }
    const shown = readCommand(text ?? '', folder, setUp);
    // Meanwhile the person can have pushed something. So a server in the background that was stopped after hours doesn't count.
    if (!shown.canPush || (isBackground && !isDone && !shown.isToPush)) return;
    const ofSession = new Set([folder, ...otherFolders]);
    const places: readonly Place[] = [
      ...[...ofSession].map((place) => ({ folder: place, since: startedAt, alsoSubmodules: true })),
      ...[...shown.folders].filter((place) => !ofSession.has(place)).map((place) => ({ folder: place, since: startedAt })),
    ];
    if (session !== undefined && text !== undefined && LEAVES_RUNNING.test(text)) {
      this.later.set(session, [...this.later.get(session) ?? [], () => this.look(places, [], folder, options)]);
    }
    await this.look(places, isDone ? shown.pushes : [], folder, options);
  }

  /** The reply of a conversation has ended. */
  async replyEnded(session: string): Promise<void> {
    const looks = this.later.get(session) ?? [];
    this.later.delete(session);
    for (const look of looks) await look();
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
