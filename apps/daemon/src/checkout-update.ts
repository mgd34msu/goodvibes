import { Database } from 'bun:sqlite';
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { shortTitle } from '@goodvibes/contracts';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import { runCommand, type CommandOptions, type CommandRunner } from '@goodvibes/driver-core';
import { acquireHomeSingleWriterLock, HomeLockBusyError, type HeldHomeLock } from '@goodvibes/kernel';
import {
  isDiskFull, readServerAddress, removeTree, removeTreeSync, roomAndWhy, SILENCE_MS, STUCK_AFTER_MS, waitsForRoom, whatHelpsSsh, whyDiskFull, whyNoRoom, writeFileAtomic,
} from '@goodvibes/sandbox';
import { BootRollbackCoordinator, failedAgain, type BootReceipt, type UndoReason, type Undone } from './boot-rollback.ts';
import { holdUntil, REST_AFTER_TRY } from './startup-hold.ts';
import { whatIsKept } from './database-downgrade.ts';
import { logProblem } from './log-problem.ts';
import {
  byHand,
  CHECK_START_ENV,
  PLAN_FILE,
  PREPARED_FOLDER,
  readPlan,
  startArgs,
  startFiles,
  unfinishedPlan,
  UPDATE_FOLDER,
  type CheckoutVersion,
  type UpdatePlan,
} from './checkout-integrity.ts';

export type { CheckoutVersion };

/** The Git checkout the service runs from, and how it was started. Only the programs themselves name it. */
export interface CheckoutPlace {
  readonly root: string;
  readonly startCommand: readonly string[];
}

const MAX_NAMED_FILES = 3;
/** Where the web app of this checkout is built, below its root. */
const WEB_APP = join('apps', 'web', 'dist');
/** Where Bun keeps each package, whole. */
const PACKAGES = join('node_modules', '.bun');
const LOCK_LOOK_MS = 100;

function named(files: readonly string[]): string {
  const rest = files.length - MAX_NAMED_FILES;
  return files.slice(0, MAX_NAMED_FILES).join(', ') + (rest > 0 ? ` and ${rest} more` : '');
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Git ends with these whatever went wrong with SSH. What did stands before them. */
const SAYS_NOTHING = /^(?:fatal: Could not read from remote repository\.|Please make sure you have the correct access rights|and the repository exists\.)$/;

/** The line of a failed command that says what went wrong. */
export function reasonIn(output: string): string | undefined {
  const all = Bun.stripANSI(output).split(/[\r\n]+/).map((line) => line.trim()).filter(Boolean);
  const helpful = all.filter((line) => !SAYS_NOTHING.test(line));
  const lines = helpful.length > 0 ? helpful : all;
  const said = lines.find((line) => /^(?:\w*error|fatal)\b[^:]*:/i.test(line)) ?? lines.at(-1);
  return said === undefined ? undefined : shortTitle(said.replace(/^(?:error|fatal):\s*/i, '').replace(/\.$/, ''), 300);
}

/** The data folder, unless a service runs on it. */
function takeHome(dataDir: string): HeldHomeLock | undefined {
  try {
    return acquireHomeSingleWriterLock(dataDir);
  } catch (err) {
    if (err instanceof HomeLockBusyError) return undefined;
    throw err;
  }
}

/**
 * Brings a Git checkout GoodVibes runs from to its newest version, and back. What can fail without the
 * service (packages, the web app) is done beside the checkout first. Before the first change of the checkout
 * itself the plan is written down: when the change is cut off, the next start finishes it.
 */
export class CheckoutUpdate {
  readonly root: string;
  private readonly workFolder: string;
  private readonly prepared: string;
  /** The web apps, new and replaced, wait here. */
  private readonly newWebApp: string;
  private readonly oldWebApp: string;
  /** Files of the user's that were in the way, and where they are now. */
  private readonly kept: string[] = [];
  /** Why there was no room on the disk to go back, when that has failed for it. */
  private noRoom: string | undefined;

  constructor(
    private readonly place: CheckoutPlace,
    private readonly run: CommandRunner = runCommand,
  ) {
    this.root = realpathSync(place.root);
    this.workFolder = join(this.root, UPDATE_FOLDER);
    this.prepared = join(this.workFolder, PREPARED_FOLDER);
    this.newWebApp = join(this.workFolder, 'web-new');
    this.oldWebApp = join(this.workFolder, 'web-old');
  }

  private env(more: Readonly<Record<string, string>> = {}): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
    // The service may have been started without the folder Bun is in.
    env['PATH'] = [dirname(process.execPath), env['PATH']].filter(Boolean).join(delimiter);
    env['GIT_TERMINAL_PROMPT'] = '0';
    // `reasonIn` finds nothing in another language.
    env['LANGUAGE'] = 'C';
    // It would open a window for the question.
    env['SSH_ASKPASS_REQUIRE'] = 'never';
    // Any command of Git may load what a partial clone has left out. Neither tells then how far it is.
    env['GIT_HTTP_LOW_SPEED_LIMIT'] ??= '1';
    env['GIT_HTTP_LOW_SPEED_TIME'] ??= String(SILENCE_MS / 1_000);
    env['BUN_CONFIG_HTTP_IDLE_TIMEOUT'] ??= String(SILENCE_MS / 1_000);
    return { ...env, ...more };
  }

  /** What to do about it when the branch is updated over SSH, and that got nowhere. */
  private async whatHelpsSsh(said: string): Promise<string | undefined> {
    const server = readServerAddress((await this.git('ls-remote', '--get-url').catch(() => '')).trim());
    return server?.protocol === 'ssh' ? whatHelpsSsh(said, server)?.replace(/\.$/, '') : undefined;
  }

  private async do(
    argv: readonly string[], { whatHelps, ...options }: Partial<CommandOptions> & { readonly whatHelps?: ((said: string) => Promise<string | undefined>) | undefined } = {},
  ): Promise<string> {
    const { exitCode, stdout, stderr, stopped } = await this.run(argv, { cwd: this.root, ...options, env: this.env(options.env) });
    if (stopped === 'timeout') throw new Error(`${argv[0] === 'git' ? 'the Git server' : 'the server with the packages'} has not answered for a minute`);
    if (stopped) throw new Error('GoodVibes was ended');
    if (exitCode !== 0) throw new Error(await whatHelps?.(stderr) ?? reasonIn(stderr) ?? reasonIn(stdout) ?? `${argv.slice(0, 2).join(' ')} ended with ${exitCode}`);
    return stdout;
  }

  private git(...args: string[]): Promise<string> {
    return this.do(['git', ...args]);
  }

  private async installPackages(options: Partial<CommandOptions> = {}): Promise<void> {
    // Bun ends a silent connection after a minute and asks again, for each package five times and after the first few only
    // for four at a time. With many packages that takes hours, and what it says about it comes at the end.
    await this.do([process.execPath, 'install', '--frozen-lockfile'], { ...options, unansweredAfterMs: SILENCE_MS * 1.5 }).catch((err: unknown) => {
      // It ends at once when that happens in the middle of a package.
      const cutOff = /^Fail extracting tarball for "?([^"]+)"?$/i.exec(messageOf(err))?.[1];
      throw cutOff === undefined ? err : new Error(`the package ${cutOff} did not arrive whole from the server with the packages`);
    });
  }

  /** Why the disk took nothing more, when that is why something failed. The packages also come into a folder of Bun's in the home. */
  private noRoomFor(err: unknown, dataDir?: string): string | undefined {
    for (const folder of [this.root, dataDir, homedir()]) {
      const problem = folder && whyNoRoom(folder);
      if (problem) return problem;
    }
    return isDiskFull(err) ? whyDiskFull(err, this.root) : undefined;
  }

  /** Throws when the change, or the first start after it, would not find the room it needs. `copy` is what that one's copy of the data takes. */
  expectRoom(dataDir: string, copy: number): void {
    const problem = whyNoRoom(this.root) ?? whyNoRoom(dataDir, copy || undefined);
    if (problem !== undefined) throw new Error(problem);
  }

  /** All of them, also when the list is longer than what is kept of an output. */
  private async changedFiles(...args: string[]): Promise<string[]> {
    const files: string[] = [];
    await this.do(['git', '-c', 'core.quotePath=false', 'diff', '--name-only', '--no-renames', ...args], { onLine: (line) => files.push(line) });
    return files;
  }

  private async version(ref: string): Promise<CheckoutVersion> {
    const commit = (await this.git('rev-parse', '--verify', `${ref}^{commit}`)).trim();
    const { version } = JSON.parse(await this.git('show', `${commit}:package.json`)) as { version?: unknown };
    return { commit, label: `${typeof version === 'string' ? version : 'unknown version'} (${commit.slice(0, 7)})` };
  }

  /** What is there now. */
  async installed(): Promise<CheckoutVersion> {
    const top = await this.git('rev-parse', '--show-toplevel').catch(() => '');
    if (!top.trim() || realpathSync(top.trim()) !== this.root) {
      throw new Error(`${this.root} has no Git history, so it cannot be updated from here`);
    }
    return this.version('HEAD');
  }

  /** What is there now, and what its branch has. */
  async look(signal?: AbortSignal): Promise<{ readonly installed: CheckoutVersion; readonly newest: CheckoutVersion; readonly isNewer: boolean }> {
    const installed = await this.installed();
    await this.git('rev-parse', '--verify', '--quiet', '@{upstream}').catch(() => {
      throw new Error(`the checkout in ${this.root} is not on a branch that is updated from a server`);
    });
    await this.do(['git', 'fetch', '--progress'], { signal, silentAfterMs: SILENCE_MS, whatHelps: (said) => this.whatHelpsSsh(said) });
    const [own, missing] = (await this.git('rev-list', '--left-right', '--count', 'HEAD...@{upstream}')).trim().split(/\s+/).map(Number);
    if (!missing) return { installed, newest: installed, isNewer: false };
    const newest = await this.version('@{upstream}');
    if (own) {
      throw new Error(`the checkout in ${this.root} has ${own === 1 ? 'a commit' : `${own} commits`} of its own. Nothing there was touched. ${newest.label} is out`);
    }
    return { installed, newest, isNewer: true };
  }

  /** Throws when something in the checkout is the user's own work. */
  async expectUntouched(newest: CheckoutVersion): Promise<void> {
    const changed = await this.changedFiles('HEAD');
    if (changed.length > 0) {
      throw new Error(`files in ${this.root} were changed: ${named(changed)}. Nothing there was touched`);
    }
    const added = await this.changedFiles('--diff-filter=A', 'HEAD', newest.commit);
    const inTheWay = added.filter((path) => existsSync(join(this.root, path)));
    if (inTheWay.length > 0) {
      throw new Error(`the update would write over files in ${this.root} that are not from GoodVibes: ${named(inTheWay)}. Nothing there was touched`);
    }
  }

  /** Fetches the packages of the newest version and builds its web app, beside the checkout. */
  async prepare(newest: CheckoutVersion, signal: AbortSignal): Promise<void> {
    await this.cleanUp();
    try {
      mkdirSync(this.workFolder, { recursive: true });
      await this.do(['git', '-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '--force', '--detach', '--quiet', this.prepared, newest.commit], { signal });
      await this.installPackages({ cwd: this.prepared, signal });
      if (existsSync(join(this.root, WEB_APP))) {
        await this.do([process.execPath, 'run', 'build:web'], { cwd: this.prepared, signal });
        renameSync(join(this.prepared, WEB_APP), this.newWebApp);
      }
      await this.flush();
    } catch (err) {
      // While what was written still takes up the room.
      const noRoom = this.noRoomFor(err);
      await this.cleanUp();
      throw noRoom === undefined ? err : new Error(noRoom);
    }
  }

  /**
   * Changes the checkout to the prepared version, and back when that does not start. The service must have ended.
   * What came of it is in the receipts. Throws when nothing was changed.
   */
  async change(what: Pick<UpdatePlan, 'old' | 'newest' | 'dataDir' | 'modulesBefore'>, bootRollback: BootRollbackCoordinator): Promise<void> {
    let unlock: (() => void) | undefined;
    try {
      unlock = this.lock();
      if (!unlock) throw new Error('another update is running');
      // Held so that nobody starts the service meanwhile.
      const home = acquireHomeSingleWriterLock(what.dataDir);
      try {
        await this.expectUntouched(what.newest);
        const { startCommand } = this.place;
        const packages = existsSync(join(this.root, PACKAGES)) ? readdirSync(join(this.root, PACKAGES)) : [];
        const plan: UpdatePlan = { ...what, step: 'forward', begun: Date.now(), startCommand, cwd: process.cwd(), packages };
        this.write(plan);
        await this.carryOut(plan, bootRollback, home, false);
      } finally {
        home.release();
      }
    } catch (err) {
      const noRoom = this.noRoomFor(err, what.dataDir);
      throw noRoom === undefined ? err : new Error(noRoom);
    } finally {
      unlock?.();
    }
  }

  isHalfChanged(): boolean {
    return unfinishedPlan(this.root) !== undefined;
  }

  /** Finishes a change that was cut off, or waits for whoever is at it. Says what came of it when it was done here. */
  async finish(): Promise<string | undefined> {
    let unlock: (() => void) | undefined;
    while (unfinishedPlan(this.root) && !(unlock = this.lock())) await Bun.sleep(LOCK_LOOK_MS);
    if (!unlock) return undefined;
    try {
      while (true) {
        const plan = unfinishedPlan(this.root);
        if (!plan) return undefined;
        const head = await this.git('rev-parse', '--verify', 'HEAD').then((commit) => commit.trim(), () => undefined);
        if (head !== undefined && head !== plan.old.commit && head !== plan.newest.commit) {
          // The user has brought it to another version since.
          await this.cleanUp();
          return undefined;
        }
        const { dataDir } = plan;
        const begun = performance.now();
        this.noRoom = undefined;
        const told = await this.finishOnce(plan).catch((err: unknown) => {
          this.noRoom = this.noRoomFor(err, dataDir);
          if (this.noRoom === undefined) throw err;
          return undefined;
        });
        // With files of two versions nothing can start.
        if (this.noRoom === undefined || !this.isHalfChanged()) return told;
        const next = performance.now() + REST_AFTER_TRY * (performance.now() - begun);
        await holdUntil(dataDir, waitsForRoom(this.noRoom), () => performance.now() >= next && this.noRoomFor(undefined, dataDir) === undefined);
      }
    } finally {
      unlock();
    }
  }

  private async finishOnce(plan: UpdatePlan): Promise<string> {
    const { dataDir } = plan;
    const home = takeHome(dataDir);
    try {
      const bootRollback = new BootRollbackCoordinator({ dataDir, currentVersion: GOODVIBES_VERSION, dbPath: join(dataDir, 'goodvibes.db') });
      return await this.carryOut(plan, bootRollback, home, true);
    } finally {
      home?.release();
    }
  }

  /**
   * Goes back from a version that is in place and has failed to start again and again since, counted as for a release, or
   * that the last start wanted gone.
   */
  async goBackFromFailure(dataDir: string, bootRollback: BootRollbackCoordinator): Promise<Undone | undefined> {
    const plan = this.planOnTrial(dataDir);
    if (!plan) return undefined;
    const noted = bootRollback.notedUndo();
    if (noted) return this.undo(dataDir, bootRollback, noted, 1);
    const failures = bootRollback.failuresSince(plan.begun);
    if (failures === undefined) return undefined;
    return this.undo(dataDir, bootRollback, failedAgain(plan.newest.label, failures), failures);
  }

  /** The version in place and the one it can go back to, while that is so. */
  async versionsOnTrial(dataDir: string): Promise<{ readonly now: string; readonly before: string } | undefined> {
    const plan = await this.undoablePlan(dataDir);
    return plan && { now: plan.newest.label, before: plan.old.label };
  }

  /** The modules that ran before the update to the version in place, while that one has yet to show that it runs. */
  modulesBefore(dataDir: string): readonly string[] {
    return this.planOnTrial(dataDir)?.modulesBefore ?? [];
  }

  /** Not when the user has brought the checkout to another version since. */
  private async undoablePlan(dataDir: string): Promise<UpdatePlan | undefined> {
    const plan = this.planOnTrial(dataDir);
    return plan && (await this.git('rev-parse', '--verify', 'HEAD')).trim() === plan.newest.commit ? plan : undefined;
  }

  /** Goes back from the version in place. The caller has the data folder, and nothing in it is open. */
  private async undo(dataDir: string, bootRollback: BootRollbackCoordinator, { message: failed, reason, needsRoom }: UndoReason, failedStarts: number): Promise<Undone | undefined> {
    const plan = await this.undoablePlan(dataDir);
    const unlock = plan && this.lock();
    if (!unlock) return undefined;
    try {
      const why = { kind: 'rollback', message: failed, reason, needsRoom } as const;
      const message = await this.goBack({ ...plan, step: 'back', why }, bootRollback, true, false);
      return {
        rolledBack: true,
        failedStarts,
        restored: [plan.old.label],
        rejectedVersion: plan.newest.label,
        receipt: { at: Date.now(), kind: 'rollback', message },
      };
    } finally {
      unlock();
    }
  }

  /** The version in place has shown that it keeps running: what is there to go back from it is not needed any more. */
  async settle(dataDir: string): Promise<void> {
    if (this.planOnTrial(dataDir)) await this.cleanUp();
  }

  /** The plan of an update that has ended with the new version in place, until that one has shown that it runs. */
  private planOnTrial(dataDir: string): UpdatePlan | undefined {
    const plan = readPlan(this.root);
    return plan?.step === 'new' && plan.dataDir === dataDir ? plan : undefined;
  }

  /** Removes what was only needed for the update, the plan first. */
  async cleanUp(): Promise<void> {
    if (!existsSync(this.workFolder)) return;
    if (readPlan(this.root)) {
      rmSync(join(this.workFolder, PLAN_FILE), { force: true });
      await this.flush();
    }
    await this.git('worktree', 'remove', '--force', '--force', this.prepared).catch(() => {});
    await removeTree(this.workFolder);
    try {
      rmdirSync(dirname(this.workFolder));
    } catch {
      // Something else is in it
    }
  }

  private write(plan: UpdatePlan): void {
    writeFileAtomic(join(this.workFolder, PLAN_FILE), JSON.stringify(plan), { ensurePrivateParent: false });
  }

  /** Taken while the checkout is changed. The system lets go of it when the process ends, however it ends. */
  private lock(): (() => void) | undefined {
    let db: Database | undefined;
    try {
      const held = db = new Database(join(this.workFolder, 'lock'));
      held.exec('BEGIN IMMEDIATE');
      return () => held.close();
    } catch (err) {
      db?.close();
      // Whoever had it may have ended the update meanwhile, and removed the folder.
      if (/locked|busy/i.test(messageOf(err)) || !existsSync(this.workFolder)) return undefined;
      throw err;
    }
  }

  /** Has the disk keep what was written: a power cut can take back what is only a few seconds old. */
  private async flush(...folders: readonly string[]): Promise<void> {
    // Elsewhere `sync` can only be told to write everything of the whole machine.
    const only = process.platform === 'linux' ? ['-f', this.root, ...folders] : [];
    await this.run(['sync', ...only], { cwd: this.root, env: this.env() }).catch(() => {});
  }

  /** Each step can be done again from its beginning. Without `home` somebody else runs a service on the data. */
  private async carryOut(plan: UpdatePlan, bootRollback: BootRollbackCoordinator, home: HeldHomeLock | undefined, wasCutOff: boolean): Promise<string> {
    if (plan.step === 'back') return this.goBack(plan, bootRollback, home !== undefined, wasCutOff);
    const { old, newest, begun, dataDir } = plan;
    let failure: string | undefined;
    let again: HeldHomeLock | undefined;
    try {
      // A first start of the new version, before the cut, may have changed it already.
      if (home) bootRollback.restoreDbBackupSince(begun);
      await this.moveTo(plan, wasCutOff);
      if (home) {
        home.release();
        failure = await this.whyNotStarting(plan).catch(messageOf);
        // When somebody else has the folder, a terminal has started the new version in the meantime: it does start.
        if (failure !== undefined && !(again = takeHome(dataDir))) failure = undefined;
      }
    } catch (err) {
      failure = this.noRoomFor(err, dataDir) ?? messageOf(err);
      // That makes room to go back. When this is cut off, the next start begins with it, too.
      await this.removeNewPackages(plan.packages, false).catch(() => {});
    }
    if (failure === undefined) {
      await this.flush(dataDir);
      this.write({ ...plan, step: 'new' });
      return this.tell(bootRollback, 'update', `Updated from ${old.label} to ${newest.label}.`);
    }
    try {
      const why = { kind: 'update-error', message: `The update to ${newest.label} failed: ${failure}`, reason: failure } as const;
      return await this.goBack({ ...plan, step: 'back', why }, bootRollback, home !== undefined, wasCutOff);
    } finally {
      again?.release();
    }
  }

  private async goBack(plan: UpdatePlan, bootRollback: BootRollbackCoordinator, mayTouchData: boolean, wasCutOff: boolean): Promise<string> {
    const { old, newest, begun, why } = plan;
    const failed = { version: newest.label, reason: why?.reason ?? why?.message ?? 'it did not run', stayed: old.label };
    const isRollback = why?.kind === 'rollback';
    let kept = '';
    try {
      this.write(plan);
      await this.goBackTo(plan, wasCutOff);
      if (mayTouchData) {
        if (isRollback) kept = ` ${whatIsKept(bootRollback.putDbBackSince(begun, newest.label), old.label)}`;
        // A trial start has done nothing that has to stay.
        else bootRollback.restoreDbBackupSince(begun);
      }
      await this.flush(plan.dataDir);
    } catch (err) {
      this.noRoom = this.noRoomFor(err, plan.dataDir);
      const next = this.noRoom === undefined
        ? `Going back failed too: ${messageOf(err)}. ${byHand(this.root, plan)}`
        : `${old.label} comes back as soon as there is ${why?.reason === this.noRoom ? 'room' : roomAndWhy(this.noRoom)}.`;
      return this.tell(bootRollback, 'update-error', `${why?.message}. ${next}`, failed);
    }
    if (isRollback) bootRollback.noteCheckoutBack(why.needsRoom ? undefined : newest.label);
    const told = this.tell(bootRollback, why?.kind ?? 'update-error', `${why?.message}. ${old.label} is back.${kept}`, failed);
    await this.cleanUp();
    return told;
  }

  private tell(bootRollback: BootRollbackCoordinator, kind: BootReceipt['kind'], message: string, failed?: BootReceipt['failed']): string {
    const kept = this.kept.splice(0);
    const told = kept.length > 0 ? `${message} What you had changed is in ${named(kept)}.` : message;
    // Each start tries again to finish it, and may fail for the same reason.
    try {
      if (bootRollback.getReceipts().at(-1)?.message !== told) bootRollback.appendReceipt({ at: Date.now(), kind, message: told, failed });
    } catch (err) {
      logProblem(`${told} That could not be written down`, err, dirname(bootRollback.markerPath));
    }
    return told;
  }

  /** The files, packages, web app and commands of the new version. */
  private async moveTo({ old, newest, packages }: UpdatePlan, wasCutOff: boolean): Promise<void> {
    await this.bringFilesTo(newest, old, wasCutOff);
    if (wasCutOff) await this.removeNewPackages(packages, true);
    await this.installPackages();
    if (existsSync(this.newWebApp)) {
      const webApp = join(this.root, WEB_APP);
      // It is missing when the change was cut off between the two.
      if (existsSync(webApp)) renameSync(webApp, this.oldWebApp);
      renameSync(this.newWebApp, webApp);
    }
    await this.installCommands();
  }

  private async goBackTo({ old, newest, packages }: UpdatePlan, wasCutOff: boolean): Promise<void> {
    // First what makes room for the rest, as the disk may be full.
    await this.removeNewPackages(packages, wasCutOff);
    removeTreeSync(this.newWebApp);
    await this.bringFilesTo(old, newest, wasCutOff);
    await this.installPackages();
    if (existsSync(this.oldWebApp)) {
      removeTreeSync(join(this.root, WEB_APP));
      renameSync(this.oldWebApp, join(this.root, WEB_APP));
    }
    await this.installCommands();
  }

  /** Bun takes a package that is only half there for installed, so what an install that did not end has left goes. */
  private async removeNewPackages(old: readonly string[], wasCutOff: boolean): Promise<void> {
    const folder = join(this.root, PACKAGES);
    if (existsSync(folder)) {
      const had = new Set(old);
      for (const name of readdirSync(folder)) if (!had.has(name)) await removeTree(join(folder, name));
    } else if (wasCutOff) {
      // Where the user has set Bun to another layout, nothing tells the old packages from the new ones.
      await removeTree(join(this.root, 'node_modules'));
    }
  }

  /**
   * Brings the files and the branch from one version to the other. Each file takes the place of the old one in a
   * single step, so wherever a power cut comes, every file is whole, of the one version or the other.
   */
  private async bringFilesTo(to: CheckoutVersion, from: CheckoutVersion, wasCutOff: boolean): Promise<void> {
    if (wasCutOff) await this.repairGit();
    // One that `from` does not have, or not as it is there, may be the user's.
    const mayBeUsers = new Set([
      ...await this.changedFiles(from.commit),
      ...await this.changedFiles('--diff-filter=A', from.commit, to.commit),
    ]);
    const written = await this.changedFiles('--diff-filter=d', from.commit, to.commit);
    const removed = await this.changedFiles('--diff-filter=D', from.commit, to.commit);
    const folder = join(this.workFolder, 'files');
    const files = join(folder, 'tree');
    removeTreeSync(folder);
    mkdirSync(files, { recursive: true });
    if (written.length > 0) {
      const env = { GIT_INDEX_FILE: join(folder, 'index') };
      await this.do(['git', 'read-tree', to.commit], { env });
      await this.do(['git', 'checkout-index', `--prefix=${files}/`, '--', ...written], { env });
    }
    await this.flush();
    for (const path of removed) {
      if (mayBeUsers.has(path)) this.keep(path);
      rmSync(join(this.root, path), { force: true });
      this.removeEmptyFolders(dirname(path));
    }
    for (const path of written) {
      const file = join(this.root, path);
      if (mayBeUsers.has(path)) this.keep(path, join(files, path));
      mkdirSync(dirname(file), { recursive: true });
      renameSync(join(files, path), file);
    }
    await this.git('-c', 'core.fsync=all', 'reset', '--quiet', to.commit);
    removeTreeSync(folder);
  }

  /** Copies a file of the user's before it goes, unless it is the same as the one that takes its place. */
  private keep(path: string, next?: string): void {
    const file = join(this.root, path);
    if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) return;
    if (next && lstatSync(next).isFile() && readFileSync(file).equals(readFileSync(next))) return;
    let copy = `${path}.yours`;
    for (let count = 2; existsSync(join(this.root, copy)); count += 1) copy = `${path}.yours${count}`;
    cpSync(file, join(this.root, copy));
    this.kept.push(copy);
  }

  /** Git keeps none, either. */
  private removeEmptyFolders(from: string): void {
    for (let folder = from; folder !== '.'; folder = dirname(folder)) {
      try {
        rmdirSync(join(this.root, folder));
      } catch {
        return;
      }
    }
  }

  /** When Git is cut off it leaves its locks, and its list of files may be damaged. */
  private async repairGit(): Promise<void> {
    const branch = await this.git('symbolic-ref', '--quiet', 'HEAD').then((name) => name.trim(), () => 'HEAD');
    const [index = '', ...others] = await Promise.all(['index', 'HEAD', branch].map(async (name) => resolve(this.root, (await this.git('rev-parse', '--git-path', name)).trim())));
    for (const file of [index, ...others]) rmSync(`${file}.lock`, { force: true });
    rmSync(index, { force: true });
    await this.git('reset', '--quiet');
  }

  /** Starts what is in the checkout now once, as the service is started. Says why it does not come up. */
  private async whyNotStarting({ startCommand: [bun = process.execPath, ...args], cwd, dataDir }: UpdatePlan): Promise<string | undefined> {
    const { exitCode, stderr, stopped } = await this.run([bun, ...startArgs(args)], {
      env: this.env({ [CHECK_START_ENV]: '1', GOODVIBES_HOME: dataDir }),
      cwd: existsSync(cwd) ? cwd : this.root,
      stuckAfterMs: STUCK_AFTER_MS,
    });
    if (stopped) return 'the new version does not come up';
    return exitCode === 0 ? undefined : `the new version does not start: ${reasonIn(stderr) ?? `it ended with ${exitCode}`}`;
  }

  /** Writes the commands again, where they are ones of this checkout. */
  private async installCommands(): Promise<void> {
    const files = startFiles(this.root);
    if (files) await this.do(['bash', join(this.root, 'scripts', 'install-from-checkout.sh')], { env: { GOODVIBES_BIN_DIR: files.folder } });
  }
}
