import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { DriverId } from '@goodvibes/contracts';
import { isInHarnessProfile, resolvePathThroughSymlinks, sessionFolder, spawnContainedProcess, type ContainedProcessHandle } from '@goodvibes/sandbox';
import { resolveHarnessSandboxBinds } from './env.ts';
import { recordProgram } from './program-ledger.ts';
import { endRemains, programLaunch, type ProgramIdentity } from './orphan-process-cleanup.ts';
import { noteStart } from './session-programs.ts';

export interface ExternalProgramOptions {
  readonly cwd: string;
  /** The program's complete environment. */
  readonly env: Readonly<Record<string, string>>;
  readonly driverId: DriverId;
  /** A managed policy that requires OS containment: the program is contained, or it does not start. */
  readonly requireOsContainment?: boolean | (() => boolean) | undefined;
  /** The session it works for, if any: a contained program shares `/tmp` with the session's commands. */
  readonly sessionId?: string | undefined;
  readonly claudeConfigDir?: string | undefined;
  /** The session's folders, bound into the sandbox when containment is required. */
  readonly workspaceRoots?: {
    readonly rwRoots: readonly string[];
    readonly roRoots: readonly string[];
    readonly primaryReadOnly?: boolean | undefined;
  } | undefined;
  readonly extraRoBinds?: readonly string[] | undefined;
  readonly extraRwBinds?: readonly string[] | undefined;
  /** It is to start GoodVibes' own program as Bun, such as for an MCP server. That can lie in a folder that is closed otherwise. */
  readonly startsOwnProgram?: boolean | undefined;
  readonly stdin?: 'pipe' | 'ignore' | undefined;
  /** GoodVibes' data: where running programs are recorded, so that the next daemon start can stop ones left behind. */
  readonly stateDir?: string | undefined;
  readonly spawnContainedImpl?: typeof spawnContainedProcess | undefined;
}

/** Makes the program's own folders, which it couldn't make itself in a home folder it doesn't see. */
function madeFolders(folders: readonly string[]): readonly string[] {
  return folders.filter((folder) => {
    try {
      // A link can lead to one that isn't there.
      mkdirSync(resolvePathThroughSymlinks(folder), { recursive: true, mode: 0o700 });
      return true;
    } catch {
      return false;
    }
  });
}

/** What a contained program has as `/tmp`: where that is on the computer. */
export function containedTmpFolder(sessionId: string, stateDir: string | undefined): string | undefined {
  const folder = sessionFolder(sessionId, stateDir);
  return folder && join(folder, 'tmp');
}

/** Programs that have ended, while something they started is still being ended. */
const ending = new Set<Promise<void>>();

/** Resolves when nothing is left of the programs that have ended until now. */
export async function remainsEnded(): Promise<void> {
  await Promise.all(ending);
}

/** Call when the program has ended: ends what it has left running. */
async function endAfter(handle: ContainedProcessHandle, program: ProgramIdentity): Promise<void> {
  const letWatcherGo = (): void => { handle.tellLauncher?.('over'); };
  // A scope is empty only without its watcher. Elsewhere the watcher stays, in case the daemon dies during this.
  if (program.unit) letWatcherGo();
  try {
    await endRemains(program);
  } catch (err) {
    console.warn(`[goodvibes] Could not look for what a program left running: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!program.unit) letWatcherGo();
}

/**
 * Start a program the user chose to run (Claude Code, Codex, OpenCode, Muse, an ACP agent) the way
 * it starts in their terminal: their environment, their files, no sandbox. Only a managed policy
 * that requires OS containment puts it in one.
 */
export function spawnExternalProgram(
  argv: readonly string[],
  options: ExternalProgramOptions,
): ContainedProcessHandle {
  const requireOsContainment =
    typeof options.requireOsContainment === 'function'
      ? options.requireOsContainment()
      : options.requireOsContainment === true;
  const spawnContained = options.spawnContainedImpl ?? spawnContainedProcess;
  const program = programLaunch(options.driverId, options.env, requireOsContainment);
  const common = {
    cwd: options.cwd,
    env: program.env,
    exactEnv: true,
    isolateNetwork: false,
    ...(options.stdin ? { stdin: options.stdin } : {}),
    stdout: 'pipe' as const,
    stderr: 'pipe' as const,
  };
  let handle: ContainedProcessHandle;
  if (requireOsContainment) {
    const binds = resolveHarnessSandboxBinds(options.driverId, {
      env: options.env,
      claudeConfigDir: options.claudeConfigDir,
    });
    const roots = options.workspaceRoots;
    const folder = sessionFolder(options.sessionId ?? 'no-session', options.stateDir);
    // It sees and writes the home folder like the agent's commands. In a session that may only read, it has just its own
    // folders there, and those of the programs it may start.
    const isHomeOpen = folder !== undefined && !roots?.primaryReadOnly;
    const reads = [...(isHomeOpen ? [] : binds.extraRoBinds), ...(options.extraRoBinds ?? [])];
    const writes = [
      ...binds.extraRwBinds,
      ...madeFolders(isHomeOpen ? binds.missingFolders.filter(isInHarnessProfile) : binds.missingFolders),
      ...(options.extraRwBinds ?? []),
    ];
    // What GoodVibes keeps for it lies in a folder that is closed otherwise, unlike the folders that the user has chosen.
    const isOther = (path: string): boolean => !isInHarnessProfile(path);
    handle = spawnContained(argv, {
      ...common,
      id: program.id,
      sandboxPolicy: 'contain',
      boundary: 'required',
      ...(folder ? { sessionFolder: folder } : {}),
      ...(roots?.primaryReadOnly ? { readOnlyCwd: true } : {}),
      extraRoBinds: [...new Set([...reads.filter(isOther), ...(roots?.roRoots ?? [])])],
      extraRwBinds: [...new Set([...writes.filter(isOther), ...(roots?.rwRoots ?? [])])],
      ownProfile: {
        reads: [...reads.filter(isInHarnessProfile), ...(options.startsOwnProgram ? [process.execPath] : [])],
        writes: writes.filter(isInHarnessProfile),
      },
    });
  } else {
    handle = spawnContained(argv, {
      ...common,
      sandboxPolicy: 'host',
      boundary: 'host-allowed',
      ...(program.launcher ? { launcher: program.launcher } : {}),
    });
  }
  const started = { id: program.id, unit: program.unit, pid: handle.pid };
  noteStart(started, handle.exited);
  const whenEnded = (): Promise<void> => {
    const ended = endAfter(handle, program);
    ending.add(ended);
    return ended.then(() => { ending.delete(ended); });
  };
  // Directly on `exited`, so that whoever waits for that finds it in `ending`.
  const over = handle.exited.then(whenEnded, whenEnded);
  if (options.stateDir) recordProgram(options.stateDir, started, over);
  return handle;
}
