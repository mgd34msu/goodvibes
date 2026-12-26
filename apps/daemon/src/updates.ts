import type { UpdateJob, UpdateOverview, UpdateProblem } from '@goodvibes/contracts';
import { compareVersions, type DaemonAutoUpdater, type DaemonUpdateStatus } from './auto-updater.ts';
import type { BootReceipt, BootRollbackCoordinator } from './boot-rollback.ts';
import type { CheckoutUpdate, CheckoutVersion } from './checkout-update.ts';

/** How long the newest version holds. */
const KNOWN_FOR_MS = 60 * 60_000;
/** How long the end of an update from before a restart still stands there once somebody has seen it. */
const RESULT_SHOWN_MS = 5 * 60_000;
/** An end that says nothing about whether it was shown is new when this start came so soon after it. */
const JUST_ENDED_MS = 5 * 60_000;
const IDLE_LOOK_MS = 1_000;

export interface UpdatesHost {
  readonly version: string;
  readonly dataDir: string;
  readonly updater: DaemonAutoUpdater;
  readonly bootRollback: BootRollbackCoordinator;
  /** Set when the service runs from a Git checkout. */
  readonly checkout?: CheckoutUpdate | undefined;
  /** The opt-in modules that run. */
  runningModules(): readonly string[];
  isIdle(): boolean;
  /** What a restart would cut off, for the user. */
  waitsFor(): string;
  /** Why GoodVibes may not run Git and Bun on this machine. */
  forbidden(): string | undefined;
  stop(): Promise<void>;
  restart(): Promise<void>;
  readonly ended: AbortSignal;
}

function reasonOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** The updates the user asks for. Automatic ones are the updater's own. */
export class Updates {
  private job: UpdateJob | undefined;
  private known: { readonly until: number; readonly newest: string; readonly isNewer: boolean } | undefined;
  private installedLabel: string | undefined;
  /** How the last update before this start ended, while nobody had seen it yet when this start began. */
  private readonly endBefore: UpdateJob | undefined;
  /** When the end that is told now was first shown. */
  private shownAt: number | undefined;
  /** The user has looked again since the last update ended. */
  private isEndOld = false;
  private switching: Promise<void> | undefined;
  private isEnding = false;

  constructor(private readonly host: UpdatesHost) {
    this.endBefore = this.endBeforeStart();
  }

  /** `isShown`: for the user to see, and not only for a program that asks. */
  async overview(isShown = false): Promise<UpdateOverview> {
    const found = this.job ?? (this.isEndOld || (this.shownAt !== undefined && Date.now() - this.shownAt > RESULT_SHOWN_MS) ? undefined : this.endBefore);
    const job = found && { ...found, ...(found.status !== 'running' && this.shownAt === undefined ? { isUntold: true } : {}) };
    const installed = await this.installed();
    const { newest, isNewer } = this.known ?? this.triedBefore(installed);
    const problem = newest !== undefined && isNewer ? this.problem(newest) : undefined;
    if (isShown && (job ? job.status !== 'running' : problem)) this.noteShown();
    return {
      installed,
      ...(newest !== undefined ? { newest } : {}),
      isNewer,
      ...(job ? { job } : {}),
      ...(problem ? { problem } : {}),
      ...(this.host.updater.appPlace !== undefined ? { desktopApp: this.host.updater.appPlace } : {}),
    };
  }

  private noteShown(): void {
    this.shownAt ??= Date.now();
    try {
      this.host.bootRollback.noteNewestReceipt(false);
    } catch (err) {
      console.warn(`[goodvibes-daemon] It could not be written down that the end of the update was shown: ${reasonOf(err)}`);
    }
  }

  /** The version this one was last to be updated to, when that has failed. Nobody has looked for a newer one since the start. */
  private triedBefore(installed: string): Pick<UpdateOverview, 'newest' | 'isNewer'> {
    const last = this.host.bootRollback.getReceipts().findLast(({ failed }) => failed)?.failed;
    return last?.stayed === installed ? { newest: last.version, isNewer: true } : { isNewer: false };
  }

  /** Why the newest version is not installed, when it was tried before, also by itself or before a restart. */
  private problem(newest: string): UpdateProblem | undefined {
    const { bootRollback } = this.host;
    if (bootRollback.getRejectedVersion() === newest) {
      return { message: `It is not installed again: ${this.whyRejected(newest)}. The next version will be.`, isFinal: true };
    }
    const last = this.lastFailure(newest);
    return last && { message: `It could not be installed: ${last.reason.replace(/\.$/, '')}.`, isFinal: false };
  }

  private lastFailure(version: string): BootReceipt['failed'] {
    return this.host.bootRollback.getReceipts().findLast(({ failed }) => failed?.version === version)?.failed;
  }

  private whyRejected(version: string): string {
    return this.lastFailure(version)?.reason ?? 'it did not run on this computer';
  }

  private rejected(version: string): Error {
    return new Error(`${version} is not installed again: ${this.whyRejected(version)}. The next version will be`);
  }

  /** Looks for the newest version; an answer of the last hour will do unless `isFresh`. Throws when it cannot be found out. */
  async look(isFresh: boolean): Promise<UpdateOverview> {
    if (isFresh && this.job?.status !== 'running') {
      this.job = undefined;
      this.isEndOld = true;
    }
    if (isFresh || !this.known || this.known.until <= Date.now()) {
      const { checkout, updater, version } = this.host;
      if (checkout) {
        this.expectAllowed();
        const { installed, newest, isNewer } = await checkout.look(this.host.ended);
        this.installedLabel = installed.label;
        this.know(newest.label, isNewer);
      } else {
        const newest = await updater.newestVersion();
        this.know(newest, compareVersions(newest, version) > 0);
      }
    }
    return this.overview(true);
  }

  /** Begins the update and says so at once. One that runs already is joined. */
  async install(): Promise<UpdateOverview> {
    if (this.job?.status !== 'running') {
      this.say('Looking for a new version');
      const { checkout } = this.host;
      void (checkout ? this.updateCheckout(checkout) : this.updateRelease()).then(
        (message) => { if (message !== undefined) this.job = { status: 'done', message }; },
        (err) => {
          this.job = { status: 'failed', message: `The update failed: ${reasonOf(err)}.` };
          // The updater of the releases has written it down itself.
          if (checkout && this.known?.isNewer && !this.host.ended.aborted) this.noteFailure(this.known.newest, reasonOf(err), this.installedLabel);
        },
      );
    }
    return this.overview();
  }

  /** Settles when no checkout is half changed. The service is ending for good, and is not started again. */
  async whenWhole(): Promise<void> {
    this.isEnding = true;
    await this.switching?.catch(() => {});
  }

  private say(message: string): void {
    this.job = { status: 'running', message };
    this.shownAt = undefined;
  }

  private noteFailure(version: string, reason: string, stayed: string | undefined, more = ''): void {
    // Of a version that is not installed again it stays known why.
    if (this.host.bootRollback.getRejectedVersion() === version) return;
    try {
      this.host.bootRollback.appendReceipt({ at: Date.now(), kind: 'update-error', message: `The update to ${version} failed: ${reason}.${more}`, failed: { version, reason, stayed } });
    } catch (err) {
      // A full disk, say, which may be why it has failed.
      console.warn(`[goodvibes-daemon] The update to ${version} failed: ${reason}. That could not be written down: ${reasonOf(err)}`);
    }
  }

  private know(newest: string, isNewer: boolean): void {
    this.known = { until: Date.now() + KNOWN_FOR_MS, newest, isNewer };
  }

  private async installed(): Promise<string> {
    this.installedLabel ??= await this.host.checkout?.installed().then(({ label }) => label, () => undefined) ?? this.host.version;
    return this.installedLabel;
  }

  /** An update ends with a restart, so its end is told by the service that runs then, or by the next one that somebody asks. */
  private endBeforeStart(): UpdateJob | undefined {
    const { bootRollback } = this.host;
    const last = bootRollback.getReceipts().at(-1);
    if (!last || last.kind === 'update-recovered' || !(last.isUntold ?? Date.now() - last.at <= JUST_ENDED_MS)) return undefined;
    try {
      bootRollback.noteNewestReceipt(true);
    } catch {
      // Then only this service tells it.
    }
    return { status: last.kind === 'update' ? 'done' : 'failed', message: last.message };
  }

  private expectAllowed(): void {
    const forbidden = this.host.forbidden();
    if (forbidden) throw new Error(forbidden);
  }

  private async untilIdle(): Promise<void> {
    while (!this.host.isIdle()) {
      if (this.host.ended.aborted) throw new Error('GoodVibes was ended');
      this.say(this.host.waitsFor());
      await new Promise((resolve) => setTimeout(resolve, IDLE_LOOK_MS));
    }
  }

  private async updateRelease(): Promise<string | undefined> {
    const { updater, version } = this.host;
    const outcome = await updater.installNow((status) => {
      if (status.latestVersion !== undefined) this.know(status.latestVersion, compareVersions(status.latestVersion, version) > 0);
      this.say(this.stateText(status));
    });
    switch (outcome.status) {
      case 'updated':
        return undefined;
      case 'up-to-date':
        this.know(outcome.latestVersion, false);
        return `${version} is the newest version.`;
      case 'held-rejected':
        throw this.rejected(outcome.version);
      case 'handover-incomplete':
        if (updater.canRestart()) throw new Error(outcome.reason);
        return `${outcome.toVersion} is installed. GoodVibes uses it when it is started again.`;
      case 'paused':
        return 'A new version is installed. GoodVibes uses it when it is started again.';
      case 'by-hand':
        return `${outcome.version} is downloaded and checked. ${outcome.whatToDo}`;
      case 'error':
        throw new Error(outcome.error.replace(/\.$/, ''));
      case 'deferred-busy':
      case 'disabled':
        throw new Error('GoodVibes was ended');
    }
  }

  private stateText(status: DaemonUpdateStatus): string {
    const version = status.latestVersion ?? 'the new version';
    switch (status.state) {
      case 'downloading': return `Downloading ${version}`;
      case 'deferred-busy': return this.host.waitsFor();
      case 'applying': return `Installing ${version}`;
      case 'awaiting-password': return `To install ${version}, enter your password in the window on this computer`;
      case 'restarting': return `Restarting with ${version}`;
      default: return 'Looking for a new version';
    }
  }

  private async updateCheckout(checkout: CheckoutUpdate): Promise<string | undefined> {
    this.expectAllowed();
    const { installed, newest, isNewer } = await checkout.look(this.host.ended);
    this.installedLabel = installed.label;
    this.know(newest.label, isNewer);
    if (!isNewer) return `${installed.label} is the newest version.`;
    if (this.host.bootRollback.getRejectedVersion() === newest.label) throw this.rejected(newest.label);
    await checkout.expectUntouched(newest);
    this.say(`Downloading ${newest.label}`);
    await checkout.prepare(newest, this.host.ended);
    try {
      do {
        await this.untilIdle();
        await checkout.expectUntouched(newest);
      } while (!this.host.isIdle());
      checkout.expectRoom(this.host.dataDir, this.host.bootRollback.dbBackupNeeds(this.host.dataDir));
    } catch (err) {
      await checkout.cleanUp();
      throw err;
    }
    this.say(`Installing ${newest.label}`);
    this.switching = this.switchCheckout(checkout, installed, newest).catch((err) => {
      console.error(`[goodvibes-daemon] The end of the update could not be written down: ${reasonOf(err)}`);
    });
    await this.switching;
    // The service that runs next tells the end.
    if (!this.isEnding) await this.host.restart();
    return undefined;
  }

  /** Ends the service, changes the checkout, and changes it back when the new version does not start. */
  private async switchCheckout(checkout: CheckoutUpdate, old: CheckoutVersion, newest: CheckoutVersion): Promise<void> {
    const { bootRollback, dataDir } = this.host;
    const modulesBefore = this.host.runningModules();
    await this.host.stop();
    try {
      await checkout.change({ old, newest, dataDir, modulesBefore }, bootRollback);
    } catch (err) {
      // The next start finishes it.
      if (checkout.isHalfChanged()) throw err;
      this.noteFailure(newest.label, reasonOf(err), old.label, ` ${old.label} stays.`);
      await checkout.cleanUp();
    }
  }
}
