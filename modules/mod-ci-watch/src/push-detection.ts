import { Pace, type GitPush } from '@goodvibes/sandbox';
import { findNotedPushes, type ForgeAddresses, isPushNoted, listRemotes, type NotedPush, type VcsContainmentOptions } from '@goodvibes/vcs-git';
import { fillInPush, findPushedRepository, readCommand, readPushArguments, type DetectedCiPush, type PushedRepository } from './auto-watch.ts';
import { readPrintedPushes, type PrintedPush } from './push-output.ts';

/** A command that has ended. */
export interface RunCommand {
  /** As the shell got it, when that is known. */
  readonly text?: string | undefined;
  /** What it has written. Only used when its text isn't known. */
  readonly output?: string | undefined;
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
  /** For a helper: the commands it has run, as far as they are known. */
  readonly ran?: readonly HelpersCommand[] | undefined;
}

export type HelpersCommand = Required<Pick<RunCommand, 'folder' | 'startedAt' | 'isDone'>> & { readonly text: string };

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

/** What the commands of a helper show: the folders they can have pushed from, each since the first of them, and the pushes that went well. */
async function readHelpers(ran: readonly HelpersCommand[], setUp: ForgeAddresses): Promise<{
  readonly since: ReadonlyMap<string, number>;
  readonly pushes: readonly DetectedCiPush[];
  readonly isToPush: boolean;
}> {
  const since = new Map<string, number>();
  const pushes = new Map<string, DetectedCiPush>();
  let isToPush = false;
  const pace = new Pace();
  for (const { text, folder, startedAt, isDone } of ran) {
    const shown = readCommand(text, folder, setUp);
    if (shown.canPush) {
      isToPush ||= shown.isToPush;
      for (const place of [folder, ...shown.folders]) since.set(place, Math.min(startedAt, since.get(place) ?? startedAt));
      for (const push of isDone ? shown.pushes : []) {
        const { kind, dir = folder, remote, remoteUrl, branch } = push;
        pushes.set(JSON.stringify([kind, dir, remote, remoteUrl, branch]), { ...push, dir });
      }
    }
    if (pace.isDue()) await pace.rest();
  }
  return { since, pushes: [...pushes.values()], isToPush };
}

/**
 * Finds out what a command has pushed, so that the checks of it are watched. Git notes every branch it has pushed, see
 * `findNotedPushes`, whatever has called it: a script, an alias or another program. Only what Git keeps no notes of is
 * taken from the words of the push, or from what Git has printed when nobody says what ran.
 */
export class PushWatch<Options extends VcsContainmentOptions> {
  /** Another command can have run at the same time in the same repository. */
  private readonly seen = new Set<string>();
  /** Looks for what still runs of the commands of a conversation, once its reply ends. */
  private readonly later = new Map<string, (() => Promise<unknown>)[]>();

  constructor(
    private readonly watch: (push: DetectedCiPush, folder: string, options: Options) => Promise<unknown>,
    private readonly forgeAddresses: () => ForgeAddresses,
    /** Asks the forge whether a branch is at this commit, or whether it is there at all. Undefined when it doesn't say. */
    private readonly isAtForge: (repository: PushedRepository, branch: string, commit: string | undefined) => Promise<boolean | undefined>,
  ) {}

  async after(
    { text, output, folder, startedAt, isDone, isBackground, pushes, session, otherFolders = [], ran = [] }: RunCommand,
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
    const printed = text === undefined && output !== undefined ? readPrintedPushes(output) : [];
    const helpers = await readHelpers(ran, setUp);
    // Meanwhile the person can have pushed something. So a server in the background that was stopped after hours doesn't count.
    if (!shown.canPush || (isBackground && !isDone && !shown.isToPush && !helpers.isToPush && printed.length === 0)) return;
    const ofSession = new Set([folder, ...otherFolders]);
    const elsewhere = new Map(helpers.since);
    for (const place of shown.folders) elsewhere.set(place, startedAt);
    for (const place of ofSession) elsewhere.delete(place);
    const places: readonly Place[] = [
      ...[...ofSession].map((place) => ({ folder: place, since: startedAt, alsoSubmodules: true })),
      ...[...elsewhere].map(([place, since]) => ({ folder: place, since })),
    ];
    if (session !== undefined && [text, ...ran.map((command) => command.text)].some((said) => said !== undefined && LEAVES_RUNNING.test(said))) {
      this.later.set(session, [...this.later.get(session) ?? [], () => this.look(places, [], folder, options)]);
    }
    const noted = await this.look(places, [...(isDone ? shown.pushes : []), ...helpers.pushes], folder, options);
    if (printed.length > 0) await this.lookAtPrinted(printed, noted, [...ofSession, ...elsewhere.keys()], folder, options);
  }

  /** The reply of a conversation has ended. */
  async replyEnded(session: string): Promise<void> {
    const looks = this.later.get(session) ?? [];
    this.later.delete(session);
    for (const look of looks) await look();
  }

  /** Gives what Git has noted. */
  private async look(places: readonly Place[], said: readonly DetectedCiPush[], folder: string, options: Options): Promise<readonly NotedPush[]> {
    const c: VcsContainmentOptions = { requireOsContainment: options.requireOsContainment };
    const noted = (await Promise.all(places.map(({ folder: place, since, alsoSubmodules }) => findNotedPushes(place, since, { ...c, alsoSubmodules })))).flat();
    const found = new Map<string, NotedPush>();
    for (const push of noted) {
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
    return noted;
  }

  /** Watches what Git says it has pushed, except what it has noted as well. `folders`: where it can have pushed from, as far as known. */
  private async lookAtPrinted(
    printed: readonly PrintedPush[],
    noted: readonly NotedPush[],
    folders: Iterable<string>,
    folder: string,
    options: Options,
  ): Promise<void> {
    const c: VcsContainmentOptions = { requireOsContainment: options.requireOsContainment };
    const setUp = this.forgeAddresses();
    const leadsTo = async ({ forge, owner, repo }: PushedRepository, from: string, remote: string): Promise<boolean> => {
      const there = await findPushedRepository(from, { remote }, c, setUp);
      return there?.forge === forge && `${there.owner}/${there.repo}`.toLowerCase() === `${owner}/${repo}`.toLowerCase();
    };
    const isNoted = async (repository: PushedRepository, branch: string): Promise<boolean> => {
      for (const push of noted) if (push.branch === branch && await leadsTo(repository, push.folder, push.remote)) return true;
      return false;
    };
    const wouldBeNoted = async (repository: PushedRepository, branch: string): Promise<boolean> => {
      for (const from of folders) {
        for (const { name } of await listRemotes(from, c).catch(() => [])) {
          if (await leadsTo(repository, from, name) && await isPushNoted(from, name, branch, c)) return true;
        }
      }
      return false;
    };
    for (const { address, branch, commit } of printed) {
      const repository = await findPushedRepository(folder, { remoteUrl: address }, c, setUp);
      if (!repository || await isNoted(repository, branch)) continue;
      const push = await fillInPush(folder, { kind: 'push', remoteUrl: address, branch }, c);
      if (!push) continue;
      // `git push --dry-run` prints the same. Where the forge doesn't say, a push that Git would have noted was only tried.
      if (await this.isAtForge(repository, branch, commit) ?? !await wouldBeNoted(repository, branch)) await this.watch(push, folder, options);
    }
  }
}
