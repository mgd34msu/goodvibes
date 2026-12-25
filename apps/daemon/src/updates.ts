import type { UpdateJob, UpdateOverview } from '@goodvibes/contracts';
import { acquireHomeSingleWriterLock, HomeLockBusyError, type HeldHomeLock } from '@goodvibes/kernel';
import { compareVersions, type DaemonAutoUpdater, type DaemonUpdateStatus } from './auto-updater.ts';
import type { BootRollbackCoordinator } from './boot-rollback.ts';
import type { CheckoutUpdate, CheckoutVersion } from './checkout-update.ts';

/** How long the newest version holds, and how long the end of an update is told after a restart. */
const KNOWN_FOR_MS = 60 * 60_000;
const RESULT_SHOWN_MS = 5 * 60_000;
const IDLE_LOOK_MS = 1_000;

export interface UpdatesHost {
  readonly version: string;
  readonly dataDir: string;
  readonly updater: DaemonAutoUpdater;
  readonly bootRollback: BootRollbackCoordinator;
  /** Set when the service runs from a Git checkout. */
  readonly checkout?: CheckoutUpdate | undefined;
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
  private readonly startedAt = Date.now();
  /** The user has looked again since the last update ended. */
  private isEndOld = false;
  private switching: Promise<void> | undefined;
  private isEnding = false;

  constructor(private readonly host: UpdatesHost) {}

  async overview(): Promise<UpdateOverview> {
    const job = this.job ?? (this.isEndOld ? undefined : this.jobBeforeRestart());
    return {
      installed: await this.installed(),
      ...(this.known ? { newest: this.known.newest, isNewer: this.known.isNewer } : { isNewer: false }),
      ...(job ? { job } : {}),
    };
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
        const { installed, newest, isNewer } = await checkout.look();
        this.installedLabel = installed.label;
        this.know(newest.label, isNewer);
      } else {
        const newest = await updater.newestVersion();
        this.know(newest, compareVersions(newest, version) > 0);
      }
    }
    return this.overview();
  }

  /** Begins the update and says so at once. One that runs already is joined. */
  async install(): Promise<UpdateOverview> {
    if (this.job?.status !== 'running') {
      this.say('Looking for a new version');
      const { checkout } = this.host;
      void (checkout ? this.updateCheckout(checkout) : this.updateRelease()).then(
        (message) => { if (message !== undefined) this.job = { status: 'done', message }; },
        (err) => { this.job = { status: 'failed', message: `The update failed: ${reasonOf(err)}.` }; },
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
  }

  private know(newest: string, isNewer: boolean): void {
    this.known = { until: Date.now() + KNOWN_FOR_MS, newest, isNewer };
  }

  private async installed(): Promise<string> {
    this.installedLabel ??= await this.host.checkout?.installed().then(({ label }) => label, () => undefined) ?? this.host.version;
    return this.installedLabel;
  }

  /** An update ends with a restart, so its end is told by the service that runs then. */
  private jobBeforeRestart(): UpdateJob | undefined {
    if (Date.now() - this.startedAt > RESULT_SHOWN_MS) return undefined;
    const last = this.host.bootRollback.getReceipts().at(-1);
    if (!last || last.at > this.startedAt || this.startedAt - last.at > RESULT_SHOWN_MS) return undefined;
    if (last.kind === 'update') return { status: 'done', message: last.message };
    return last.kind === 'update-recovered' ? undefined : { status: 'failed', message: last.message };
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
        throw new Error(`${outcome.version} did not start on this computer, so it is not installed again. The next version will be`);
      case 'handover-incomplete':
        if (updater.canRestart()) throw new Error(outcome.reason);
        return `${outcome.toVersion} is installed. GoodVibes uses it when it is started again.`;
      case 'paused':
        return 'A new version is installed. GoodVibes uses it when it is started again.';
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
      case 'restarting': return `Restarting with ${version}`;
      default: return 'Looking for a new version';
    }
  }

  private async updateCheckout(checkout: CheckoutUpdate): Promise<string | undefined> {
    this.expectAllowed();
    const { installed, newest, isNewer } = await checkout.look();
    this.installedLabel = installed.label;
    this.know(newest.label, isNewer);
    if (!isNewer) return `${installed.label} is the newest version.`;
    await checkout.expectUntouched(newest);
    this.say(`Downloading ${newest.label}`);
    try {
      await checkout.prepare(newest, this.host.ended);
      do {
        await this.untilIdle();
        await checkout.expectUntouched(newest);
      } while (!this.host.isIdle());
    } catch (err) {
      checkout.cleanUp();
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
    const begun = Date.now();
    const tell = (kind: 'update' | 'update-error', message: string): void => {
      bootRollback.appendReceipt({ at: Date.now(), kind, message });
    };
    const failed = `The update to ${newest.label} failed`;
    await this.host.stop();
    // Held so that nobody starts the service from a checkout that is half changed.
    let lock: HeldHomeLock;
    try {
      lock = acquireHomeSingleWriterLock(dataDir);
    } catch (err) {
      tell('update-error', `${failed}: ${reasonOf(err)}. Nothing was changed.`);
      return;
    }
    let failure: string | undefined;
    try {
      try {
        await checkout.moveTo(newest);
        lock.release();
        failure = await checkout.whyNotStarting();
        // When somebody else has the folder, a terminal has started the new version in the meantime: it does start.
        if (failure !== undefined) lock = acquireHomeSingleWriterLock(dataDir);
      } catch (err) {
        failure = err instanceof HomeLockBusyError ? undefined : reasonOf(err);
      }
      if (failure === undefined) {
        tell('update', `Updated from ${old.label} to ${newest.label}.`);
        return;
      }
      try {
        await checkout.goBackTo(old);
        bootRollback.restoreDbBackupSince(begun);
      } catch (err) {
        tell('update-error', `${failed}: ${failure}. Going back failed too: ${reasonOf(err)}. In ${checkout.root}, run: git reset --keep ${old.commit} && bun install`);
        return;
      }
      tell('update-error', `${failed}: ${failure}. ${old.label} is back.`);
    } finally {
      lock.release();
      checkout.cleanUp();
    }
  }
}
