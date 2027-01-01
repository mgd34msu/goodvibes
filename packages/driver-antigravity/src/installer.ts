/** Which `agy` conversations run, and how it is installed and updated. */
import { accessSync, closeSync, constants, openSync, readSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import {
  getKnownBinarySearchDirs,
  ProgramChecks,
  resolveHarnessBinary,
  runCommand,
  type CommandRunner,
  type FoundProgram,
  type ProgramInstaller,
  type UpdateWay,
} from '@goodvibes/driver-core';
import { antigravitySetupEnvironment } from './environment.ts';
import { AntigravityOwnCopy, offeredAntigravity, type AntigravityStarter } from './managed-install.ts';
import { isAntigravityAtLeast, MIN_ANTIGRAVITY_ACP_VERSION, parseAntigravityVersion } from './version.ts';

/** `agy` is asked before each conversation until it has answered once, so a slow one is not waited for. */
const CHECK_LIMIT_MS = 5_000;

const LEAST = MIN_ANTIGRAVITY_ACP_VERSION.join('.');

/** The place Google's installer puts it, and the only one `agy update` replaces. */
function officialPath(): string {
  return process.platform === 'win32'
    ? join(process.env['LOCALAPPDATA'] ?? join(homedir(), 'AppData', 'Local'), 'agy', 'bin', 'agy.exe')
    : join(homedir(), '.local', 'bin', 'agy');
}

/** A script there is somebody's own, and would be lost with an update. */
function isScript(path: string): boolean {
  const file = openSync(path, 'r');
  try {
    const start = Buffer.alloc(2);
    readSync(file, start, 0, 2, 0);
    return start.toString('latin1') === '#!';
  } finally {
    closeSync(file);
  }
}

function mayReplace(path: string): boolean {
  try {
    accessSync(path, constants.W_OK);
    accessSync(dirname(path), constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export interface AntigravityInstallerOptions {
  /** The `agy` the user has set, or its name. */
  readonly binary: string;
  /** Where GoodVibes keeps a copy of its own. */
  readonly copyDir: string;
  readonly start: AntigravityStarter;
  readonly run?: CommandRunner | undefined;
  readonly fetch?: typeof fetch | undefined;
}

export class AntigravityInstaller implements ProgramInstaller {
  readonly name = 'Antigravity';
  readonly binary = 'agy';
  readonly command = process.platform === 'win32'
    ? 'irm https://antigravity.google/cli/install.ps1 | iex'
    : 'curl -fsSL https://antigravity.google/cli/install.sh | bash';
  readonly ownCopy: AntigravityOwnCopy;
  private readonly checks: ProgramChecks;

  constructor(private readonly options: AntigravityInstallerOptions) {
    this.checks = new ProgramChecks(options.run ?? runCommand);
    this.ownCopy = new AntigravityOwnCopy(options.copyDir, options.start, options.fetch);
  }

  env(): Record<string, string> {
    return antigravitySetupEnvironment(process.env);
  }

  forget(): void {
    this.checks.forget();
  }

  /**
   * The user's own `agy` when conversations can use it, else GoodVibes' copy. One that is too old is
   * the answer only when there is nothing better, so that its message says what to do.
   */
  async find(): Promise<FoundProgram | undefined> {
    const { binary } = this.options;
    if (basename(binary) !== binary) {
      const set = resolveHarnessBinary(binary);
      return set ? this.look(set) : undefined;
    }
    let unusable: FoundProgram | undefined;
    for (const dir of getKnownBinarySearchDirs(process.env)) {
      const path = resolveHarnessBinary(join(dir, process.platform === 'win32' ? `${binary}.exe` : binary));
      if (!path) continue;
      const found = await this.look(path);
      if (!found.problem) return found;
      unusable ??= found;
    }
    const copy = this.ownCopy.path();
    return copy ? { ...(await this.look(copy)), isOwnCopy: true } : unusable;
  }

  private async look(path: string): Promise<FoundProgram> {
    const { version, failure } = await this.checks.check(path, {
      env: { ...this.env(), AGY_CLI_DISABLE_AUTO_UPDATE: 'true' },
      timeoutMs: CHECK_LIMIT_MS,
      mustTake: ['acp', '--help'],
    });
    const parsed = parseAntigravityVersion(version);
    const isTooOld = parsed !== undefined && !isAntigravityAtLeast(parsed, MIN_ANTIGRAVITY_ACP_VERSION);
    return {
      path,
      version,
      problem: isTooOld ? `Version ${version} serves only the editors on Google's list. ${LEAST} is the first that serves GoodVibes.` : failure,
    };
  }

  async updateWay({ path }: FoundProgram): Promise<UpdateWay | undefined> {
    const official = officialPath();
    try {
      // A link leads to a program that somebody else keeps up to date.
      if (realpathSync(path) !== join(realpathSync(dirname(official)), basename(official))) return undefined;
      if (isScript(official) || !mayReplace(official)) return undefined;
    } catch {
      return undefined;
    }
    return {
      argv: [path, 'update'],
      runsHere: true,
      updater: 'agy',
      newest: async () => (await offeredAntigravity(this.options.fetch ?? fetch)).version,
    };
  }
}
