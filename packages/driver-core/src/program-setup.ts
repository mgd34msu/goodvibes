import type { DriverId, ProgramSetup, ProgramSetupJob } from '@goodvibes/contracts';
import { unrefTimer } from '@goodvibes/contracts';
import type { AgentDriver } from './index.ts';
import { programIdentity } from './program-check.ts';
import { runCommand, type CommandRunner } from './run-command.ts';

const INSTALL_LIMIT_MS = 15 * 60_000;
/** How long the newest version and the way to it hold, and a question that got no answer. */
const KNOWN_FOR_MS = 60 * 60_000;
const UNKNOWN_FOR_MS = 60_000;
/** How long the end of an installation or update stays on the settings page. */
const RESULT_SHOWN_MS = 5 * 60_000;
const MAX_LINE_CHARS = 200;

/** The program conversations run now. */
export interface FoundProgram {
  readonly path: string;
  readonly version?: string | undefined;
  /** Why conversations cannot use it. */
  readonly problem?: string | undefined;
  /** GoodVibes fetched it, and nobody else uses it. */
  readonly isOwnCopy?: boolean | undefined;
}

/** How a copy of a program is updated: by itself, or by the package manager it came with. */
export interface UpdateWay {
  readonly argv: readonly string[];
  readonly env?: Readonly<Record<string, string>> | undefined;
  /** False when it needs a password or closes programs: that is for the user to run in a terminal. */
  readonly runsHere: boolean;
  /** Who runs it. Two updates by one of them would get in each other's way. */
  readonly updater: string;
  newest?(): Promise<string | undefined>;
}

export interface FetchOptions {
  readonly signal: AbortSignal;
  readonly onProgress: (message: string) => void;
}

/** What it takes to install and update a program. */
export interface ProgramInstaller {
  readonly name: string;
  /** The command of the model provider's own installer, for the user's terminal and for GoodVibes alike. */
  readonly command: string;
  /** What a user types to start it. */
  readonly binary: string;
  env(): Record<string, string>;
  find(): Promise<FoundProgram | undefined>;
  updateWay(found: FoundProgram): Promise<UpdateWay | undefined>;
  /** Something was installed or updated: what was known about it counts no more. */
  forget(): void;
  /** A copy GoodVibes keeps, for a machine on which the model provider's installer does not work. */
  readonly ownCopy?: {
    newest(): Promise<string | undefined>;
    fetch(options: FetchOptions): Promise<void>;
    remove(): void;
  } | undefined;
}

export interface ProgramSetupHost {
  /** Closes the program's conversations that have nothing to do; says how many are still at work. */
  closeIdle(driverId: DriverId): Promise<number>;
  /** The installed program is another one now. */
  changed(driverId: DriverId): void;
  mayLookForUpdates(): boolean;
  /** Why GoodVibes may not install or update anything on this machine. */
  forbidden(): string | undefined;
  readonly run?: CommandRunner | undefined;
}

class SetupError extends Error {}

interface Job {
  state: ProgramSetupJob;
  readonly abort: AbortController;
  /** What was known about the program when the job began; asking it now could find half of it. */
  readonly before: ProgramSetup | undefined;
  /** An installer or updater has run, and so the program can be another one. */
  hasRun: boolean;
}

interface Kept<T> {
  readonly until: number;
  readonly value: Promise<T>;
}

/** The last line of a failed command that says what went wrong. */
function reasonIn(output: string): string | undefined {
  const lines = output.split(/[\r\n]+/).map(plainLine).filter(Boolean);
  return lines.findLast((line) => /error|failed|denied|cannot|could not|not found/i.test(line)) ?? lines.at(-1);
}

function plainLine(line: string): string {
  return Bun.stripANSI(line).trim().slice(0, MAX_LINE_CHARS);
}

/** Installs and updates programs, one job per program at a time. */
export class ProgramSetups {
  private readonly jobs = new Map<DriverId, Job>();
  private readonly ways = new Map<string, Kept<UpdateWay | undefined>>();
  private readonly newest = new Map<string, Kept<string | undefined>>();
  private readonly updaters = new Map<string, Promise<void>>();
  /** Programs being updated: nobody starts one before its promise settles. */
  private readonly updating = new Map<DriverId, Promise<void>>();

  constructor(
    private readonly getDriver: (id: DriverId) => AgentDriver | undefined,
    private readonly host: ProgramSetupHost,
  ) {}

  /** Settles when the program may be started again; `undefined` when it may be now. */
  busy(driverId: DriverId): Promise<void> | undefined {
    return this.updating.get(driverId);
  }

  /** What is installed, and what can be done about it. `undefined` for a program without an installer. */
  async read(driverId: DriverId): Promise<ProgramSetup | undefined> {
    const installer = this.getDriver(driverId)?.installer;
    if (!installer) return undefined;
    const job = this.jobs.get(driverId);
    if (job?.state.status === 'running' && job.before) return { ...job.before, job: job.state };
    const found = await installer.find();
    const works = found !== undefined && found.problem === undefined;
    const way = found && !found.isOwnCopy ? await this.wayOf(installer, found) : undefined;
    const newest = found && this.host.mayLookForUpdates() ? await this.newestOf(installer, found, way) : undefined;
    return {
      driverId,
      name: installer.name,
      installed: found !== undefined,
      ...(found?.version ? { version: found.version } : {}),
      ...(newest ? { newestVersion: newest } : {}),
      ...(found?.problem ? { problem: found.problem } : {}),
      isBehind: isBehind(found, newest),
      isOwnCopy: found?.isOwnCopy === true,
      ...(works ? {} : { installCommand: installer.command }),
      ...(way ? { update: { command: way.argv.join(' '), runsHere: way.runsHere } } : {}),
      ...(job ? { job: job.state } : {}),
    };
  }

  install(driverId: DriverId): Promise<ProgramSetup> {
    return this.begin(driverId, 'install', true, (installer, job) => this.runInstall(installer, job));
  }

  update(driverId: DriverId): Promise<ProgramSetup> {
    return this.begin(driverId, 'update', false, (installer, job) => this.runUpdate(driverId, installer, job));
  }

  /** Stops what can be stopped. An update of an installed program goes on to its end. */
  cancel(driverId: DriverId): boolean {
    const job = this.jobs.get(driverId);
    if (job?.state.status !== 'running' || !job.state.canCancel) return false;
    job.abort.abort();
    return true;
  }

  async removeOwnCopy(driverId: DriverId): Promise<void> {
    const installer = this.getDriver(driverId)?.installer;
    if (!installer?.ownCopy) throw new SetupError('GoodVibes keeps no copy of this program.');
    if (this.jobs.get(driverId)?.state.status === 'running') throw new SetupError(`${installer.name} is being installed or updated.`);
    await this.closeConversations(driverId, installer);
    installer.ownCopy.remove();
    this.finished(driverId, installer);
  }

  dispose(): void {
    for (const driverId of this.jobs.keys()) this.cancel(driverId);
  }

  private async begin(
    driverId: DriverId,
    kind: ProgramSetupJob['kind'],
    canCancel: boolean,
    work: (installer: ProgramInstaller, job: Job) => Promise<string>,
  ): Promise<ProgramSetup> {
    const installer = this.getDriver(driverId)?.installer;
    if (!installer) throw new SetupError('GoodVibes cannot install or update this program.');
    const forbidden = this.host.forbidden();
    if (forbidden) throw new SetupError(forbidden);
    if (this.jobs.get(driverId)?.state.status !== 'running') {
      const before = await this.read(driverId);
      // Another client can have begun the same meanwhile.
      if (this.jobs.get(driverId)?.state.status !== 'running') {
        const job: Job = {
          state: { kind, status: 'running', message: 'Looking at what is installed.', canCancel },
          abort: new AbortController(),
          before: before ? { ...before, job: undefined } : undefined,
          hasRun: false,
        };
        this.jobs.set(driverId, job);
        void this.carryOut(driverId, installer, job, work);
      }
    }
    const setup = await this.read(driverId);
    if (!setup) throw new SetupError(`${installer.name} is not available.`);
    return setup;
  }

  private async carryOut(
    driverId: DriverId,
    installer: ProgramInstaller,
    job: Job,
    work: (installer: ProgramInstaller, job: Job) => Promise<string>,
  ): Promise<void> {
    let status: ProgramSetupJob['status'] = 'done';
    let message: string;
    try {
      message = await work(installer, job);
    } catch (err) {
      status = job.abort.signal.aborted ? 'cancelled' : 'failed';
      message = status === 'cancelled' ? 'Cancelled.' : err instanceof Error ? err.message : String(err);
    }
    job.state = { kind: job.state.kind, status, message, canCancel: false };
    if (job.hasRun) this.finished(driverId, installer);
    const timer = setTimeout(() => {
      if (this.jobs.get(driverId) === job) this.jobs.delete(driverId);
    }, RESULT_SHOWN_MS);
    unrefTimer(timer);
  }

  private finished(driverId: DriverId, installer: ProgramInstaller): void {
    installer.forget();
    this.ways.clear();
    this.host.changed(driverId);
  }

  private say(job: Job, message: string): void {
    if (job.state.status === 'running') job.state = { ...job.state, message };
  }

  private async runInstall(installer: ProgramInstaller, job: Job): Promise<string> {
    const { name, command, binary } = installer;
    const present = await installer.find();
    if (present && !present.problem) return `${name}${present.version ? ` ${present.version}` : ''} is installed already.`;
    this.say(job, "Running the model provider's own installer.");
    job.hasRun = true;
    const failure = await this.runProviderInstaller(installer, job);
    job.abort.signal.throwIfAborted();
    this.say(job, `Checking whether ${name} starts.`);
    installer.forget();
    let found = await installer.find();
    if ((!found || found.problem) && installer.ownCopy) {
      this.say(job, 'That left no program that works here. Downloading a copy for GoodVibes.');
      await installer.ownCopy.fetch({ signal: job.abort.signal, onProgress: (message) => this.say(job, message) });
      installer.forget();
      found = await installer.find();
    }
    if (found && !found.problem) return `${name}${found.version ? ` ${found.version}` : ''} is installed.`;
    if (failure) throw new SetupError(`${failure} To see why, run it in a terminal: ${command}`);
    throw new SetupError(found?.problem
      ? `${name} is installed, but conversations cannot use it: ${found.problem}`
      : `The installer finished, but GoodVibes finds no \`${binary}\`.`);
  }

  /** Runs the command as it stands. Returns what went wrong. */
  private async runProviderInstaller(installer: ProgramInstaller, job: Job): Promise<string | undefined> {
    const argv = process.platform === 'win32'
      ? ['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', installer.command]
      : ['/bin/sh', '-c', installer.command];
    try {
      const result = await (this.host.run ?? runCommand)(argv, {
        env: installer.env(),
        timeoutMs: INSTALL_LIMIT_MS,
        signal: job.abort.signal,
      });
      if (result.stopped === 'timeout') return `The installer was not done after ${INSTALL_LIMIT_MS / 60_000} minutes.`;
      return result.exitCode === 0 ? undefined : `The installer ended with exit code ${result.exitCode}.`;
    } catch (err) {
      return `The installer could not be started: ${err instanceof Error ? err.message : String(err)}.`;
    }
  }

  private async runUpdate(driverId: DriverId, installer: ProgramInstaller, job: Job): Promise<string> {
    const { name } = installer;
    const found = await installer.find();
    if (!found) throw new SetupError(`${name} is not installed.`);
    const way = found.isOwnCopy ? undefined : await this.wayOf(installer, found);
    if (!found.isOwnCopy && !way?.runsHere) {
      throw new SetupError(way
        ? `Update ${name} in a terminal: ${way.argv.join(' ')}`
        : `GoodVibes cannot tell how ${name} was installed. Update it the way you installed it.`);
    }
    this.say(job, 'Looking for the newest version.');
    const newest = await this.newestOf(installer, found, way, true);
    if (!newest) throw new SetupError(`The newest version of ${name} could not be found out. Try again later.`);
    if (!isBehind(found, newest)) return `${name} ${found.version ?? newest} is the newest version.`;
    if (!way) {
      job.state = { ...job.state, canCancel: true };
      job.hasRun = true;
      await installer.ownCopy?.fetch({ signal: job.abort.signal, onProgress: (message) => this.say(job, message) });
    } else {
      await this.oneAtATime(way.updater, job, () => this.runUpdater(driverId, installer, way, job));
    }
    installer.forget();
    const now = await installer.find();
    if (!now || now.problem) throw new SetupError(`The update ran, but ${name} does not start: ${now?.problem ?? 'it is gone.'}`);
    if (now.version !== undefined && now.version === found.version) {
      throw new SetupError(`The update ran, but ${name} is still version ${now.version}.`);
    }
    return `${name} is version ${now.version ?? newest} now.`;
  }

  /** The updater is never ended from here, however long it takes: that can leave half a program. */
  private async runUpdater(driverId: DriverId, installer: ProgramInstaller, way: UpdateWay, job: Job): Promise<void> {
    let isDone = (): void => {};
    this.updating.set(driverId, new Promise((resolve) => { isDone = resolve; }));
    try {
      this.say(job, 'Closing its idle conversations.');
      await this.closeConversations(driverId, installer);
      this.say(job, `Running ${way.argv.join(' ')}`);
      job.hasRun = true;
      let saidAt = 0;
      const result = await (this.host.run ?? runCommand)(way.argv, {
        env: { ...installer.env(), ...way.env },
        onLine: (line) => {
          if (Date.now() - saidAt < 1_000 || !plainLine(line)) return;
          saidAt = Date.now();
          this.say(job, plainLine(line));
        },
      });
      if (result.exitCode !== 0) {
        const reason = reasonIn(result.stderr) ?? reasonIn(result.stdout);
        throw new SetupError(`The update failed: ${reason ?? `exit code ${result.exitCode}`}`);
      }
    } finally {
      this.updating.delete(driverId);
      isDone();
    }
  }

  private async closeConversations(driverId: DriverId, installer: ProgramInstaller): Promise<void> {
    const working = await this.host.closeIdle(driverId);
    if (working === 0) return;
    throw new SetupError(`${installer.name} is at work in ${working === 1 ? 'a conversation' : `${working} conversations`}. Try again when that is done.`);
  }

  private async oneAtATime(updater: string, job: Job, work: () => Promise<void>): Promise<void> {
    const earlier = this.updaters.get(updater);
    if (earlier) this.say(job, 'Waiting for another update to finish.');
    const mine = (earlier ?? Promise.resolve()).then(work);
    const settled = mine.catch(() => {});
    this.updaters.set(updater, settled);
    try {
      await mine;
    } finally {
      if (this.updaters.get(updater) === settled) this.updaters.delete(updater);
    }
  }

  private async wayOf(installer: ProgramInstaller, found: FoundProgram): Promise<UpdateWay | undefined> {
    const key = `${found.path}\0${await programIdentity(found.path) ?? ''}`;
    return kept(this.ways, key, false, () => installer.updateWay(found));
  }

  private async newestOf(
    installer: ProgramInstaller,
    found: FoundProgram,
    way: UpdateWay | undefined,
    isFresh = false,
  ): Promise<string | undefined> {
    const ask = found.isOwnCopy ? installer.ownCopy?.newest.bind(installer.ownCopy) : way?.newest?.bind(way);
    if (!ask) return undefined;
    return kept(this.newest, `${installer.name}\0${way?.argv.join(' ') ?? ''}`, isFresh, ask);
  }
}

function isBehind(found: FoundProgram | undefined, newest: string | undefined): boolean {
  if (!found?.version || !newest) return false;
  // The model provider can take a version back, and then the copy follows them.
  if (found.isOwnCopy) return found.version !== newest;
  try {
    return Bun.semver.order(found.version, newest) < 0;
  } catch {
    return false;
  }
}

/** The answer of the last hour, or a new one. No answer holds for a minute. */
async function kept<T>(
  answers: Map<string, Kept<T | undefined>>,
  key: string,
  isFresh: boolean,
  ask: () => Promise<T | undefined>,
): Promise<T | undefined> {
  const known = answers.get(key);
  if (!isFresh && known && Date.now() < known.until) return known.value;
  const value = ask().catch(() => undefined);
  answers.set(key, { until: Date.now() + UNKNOWN_FOR_MS, value });
  if ((await value) !== undefined && answers.get(key)?.value === value) answers.set(key, { until: Date.now() + KNOWN_FOR_MS, value });
  return value;
}
