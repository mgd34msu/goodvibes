import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { runCommand, type CommandOptions, type CommandRunner } from '@goodvibes/driver-core';
import { CRASH_LOOP_WINDOW_MS } from './boot-rollback.ts';

/** The Git checkout the service runs from, and how it was started. Only the programs themselves name it. */
export interface CheckoutPlace {
  readonly root: string;
  readonly startCommand: readonly string[];
}

/** Set for a start that only shows whether the service comes up; it does no work and ends at once. */
export const CHECK_START_ENV = 'GOODVIBES_CHECK_START';

export interface CheckoutVersion {
  readonly commit: string;
  /** `4.5.0 (1a2b3c4)` */
  readonly label: string;
}

const MAX_NAMED_FILES = 3;
const LAUNCHER = 'goodvibes';
const MAX_LAUNCHER_BYTES = 4_096;
/** Where the web app of this checkout is built, below its root. */
const WEB_APP = join('apps', 'web', 'dist');

function named(files: readonly string[]): string {
  const rest = files.length - MAX_NAMED_FILES;
  return files.slice(0, MAX_NAMED_FILES).join(', ') + (rest > 0 ? ` and ${rest} more` : '');
}

/** The line of a failed command that says what went wrong. */
export function reasonIn(output: string): string | undefined {
  const lines = Bun.stripANSI(output).split(/[\r\n]+/).map((line) => line.trim()).filter(Boolean);
  const said = lines.find((line) => /^(?:\w*error|fatal)\b[^:]*:/i.test(line)) ?? lines.at(-1);
  return said?.replace(/^(?:error|fatal):\s*/i, '').replace(/\.$/, '').slice(0, 300);
}

/**
 * Brings a Git checkout GoodVibes runs from to its newest version, and back. What can fail without the
 * service (packages, the web app) is done beside the checkout first.
 */
export class CheckoutUpdate {
  readonly root: string;
  /** On the disk of the checkout, and Git ignores it. */
  private readonly workFolder: string;
  private readonly prepared: string;
  /** The web apps, new and replaced, wait here. */
  private readonly newWebApp: string;
  private readonly oldWebApp: string;

  constructor(
    private readonly place: CheckoutPlace,
    private readonly run: CommandRunner = runCommand,
  ) {
    this.root = realpathSync(place.root);
    this.workFolder = join(this.root, '.tmp', 'goodvibes-update');
    this.prepared = join(this.workFolder, 'checkout');
    this.newWebApp = join(this.workFolder, 'web-new');
    this.oldWebApp = join(this.workFolder, 'web-old');
  }

  private env(more: Readonly<Record<string, string>> = {}): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
    // The service may have been started without the folder Bun is in.
    env['PATH'] = [dirname(process.execPath), env['PATH']].filter(Boolean).join(delimiter);
    env['GIT_TERMINAL_PROMPT'] = '0';
    return { ...env, ...more };
  }

  private async do(argv: readonly string[], options: Partial<CommandOptions> = {}): Promise<string> {
    const { exitCode, stdout, stderr, stopped } = await this.run(argv, { cwd: this.root, ...options, env: this.env(options.env) });
    if (stopped) throw new Error('GoodVibes was ended');
    if (exitCode !== 0) throw new Error(reasonIn(stderr) ?? reasonIn(stdout) ?? `${argv.slice(0, 2).join(' ')} ended with ${exitCode}`);
    return stdout;
  }

  private git(...args: string[]): Promise<string> {
    return this.do(['git', ...args]);
  }

  /** All of them, also when the list is longer than what is kept of an output. */
  private async changedFiles(...args: string[]): Promise<string[]> {
    const files: string[] = [];
    await this.do(['git', '-c', 'core.quotePath=false', 'diff', '--name-only', ...args], { onLine: (line) => files.push(line) });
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
  async look(): Promise<{ readonly installed: CheckoutVersion; readonly newest: CheckoutVersion; readonly isNewer: boolean }> {
    const installed = await this.installed();
    await this.git('rev-parse', '--verify', '--quiet', '@{upstream}').catch(() => {
      throw new Error(`the checkout in ${this.root} is not on a branch that is updated from a server`);
    });
    await this.git('fetch', '--quiet');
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
    const added = await this.changedFiles('--diff-filter=A', '--no-renames', 'HEAD', newest.commit);
    const inTheWay = added.filter((path) => existsSync(join(this.root, path)));
    if (inTheWay.length > 0) {
      throw new Error(`the update would write over files in ${this.root} that are not from GoodVibes: ${named(inTheWay)}. Nothing there was touched`);
    }
  }

  /** Fetches the packages of the newest version and builds its web app, beside the checkout. */
  async prepare(newest: CheckoutVersion, signal: AbortSignal): Promise<void> {
    // What an update that was cut off has left.
    await this.removePrepared();
    this.cleanUp();
    mkdirSync(this.workFolder, { recursive: true });
    try {
      await this.do(['git', '-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '--force', '--detach', '--quiet', this.prepared, newest.commit], { signal });
      await this.do([process.execPath, 'install', '--frozen-lockfile'], { cwd: this.prepared, signal });
      if (!existsSync(join(this.root, WEB_APP))) return;
      await this.do([process.execPath, 'run', 'build:web'], { cwd: this.prepared, signal });
      cpSync(join(this.prepared, WEB_APP), this.newWebApp, { recursive: true });
    } finally {
      await this.removePrepared();
    }
  }

  /** `git pull --ff-only`, its packages, its web app and its commands. The service must have ended. */
  async moveTo(newest: CheckoutVersion): Promise<void> {
    await this.git('merge', '--ff-only', '--quiet', newest.commit);
    await this.do([process.execPath, 'install', '--frozen-lockfile']);
    if (existsSync(this.newWebApp)) {
      renameSync(join(this.root, WEB_APP), this.oldWebApp);
      renameSync(this.newWebApp, join(this.root, WEB_APP));
    }
    await this.installCommands();
  }

  async goBackTo(old: CheckoutVersion): Promise<void> {
    await this.git('reset', '--keep', '--quiet', old.commit);
    await this.do([process.execPath, 'install', '--frozen-lockfile']);
    if (existsSync(this.oldWebApp)) {
      rmSync(join(this.root, WEB_APP), { recursive: true, force: true });
      renameSync(this.oldWebApp, join(this.root, WEB_APP));
    }
    await this.installCommands();
  }

  /** Starts what is in the checkout now once, as the service is started. Says why it does not come up. */
  async whyNotStarting(): Promise<string | undefined> {
    const { exitCode, stderr, stopped } = await this.run(this.place.startCommand, {
      env: this.env({ [CHECK_START_ENV]: '1' }),
      cwd: process.cwd(),
      timeoutMs: CRASH_LOOP_WINDOW_MS,
    });
    if (stopped) return 'the new version does not come up';
    return exitCode === 0 ? undefined : `the new version does not start: ${reasonIn(stderr) ?? `it ended with ${exitCode}`}`;
  }

  /** Removes what was only needed for the update. */
  cleanUp(): void {
    rmSync(this.workFolder, { recursive: true, force: true });
  }

  private async removePrepared(): Promise<void> {
    await this.git('worktree', 'remove', '--force', '--force', this.prepared).catch(() => {});
    rmSync(this.prepared, { recursive: true, force: true });
  }

  /** Writes the commands again, where they are ones of this checkout. */
  private async installCommands(): Promise<void> {
    const folders = [process.env['GOODVIBES_BIN_DIR'], ...(process.env['PATH'] ?? '').split(delimiter), join(homedir(), '.local', 'bin')];
    const folder = folders.find((dir) => dir && this.isOwnCommand(join(dir, LAUNCHER)));
    if (folder) await this.do(['bash', join(this.root, 'scripts', 'install-from-checkout.sh')], { env: { GOODVIBES_BIN_DIR: folder } });
  }

  private isOwnCommand(path: string): boolean {
    try {
      if (statSync(path).size > MAX_LAUNCHER_BYTES) return false;
      return readFileSync(path, 'utf8').replaceAll('\\', '').includes(` ${join(this.root, 'apps', 'cli', 'src', 'index.ts')} `);
    } catch {
      return false;
    }
  }
}
