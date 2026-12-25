import type { DriverId } from '@goodvibes/contracts';
import { spawnContainedProcess, type ContainedProcessHandle } from '@goodvibes/sandbox';
import { resolveHarnessSandboxBinds } from './env.ts';
import { recordProgram } from './program-ledger.ts';
import { endRemains, programLaunch, type ProgramIdentity } from './program-remains.ts';
import { noteStart } from './session-programs.ts';

export interface ExternalProgramOptions {
  readonly cwd: string;
  /** The program's complete environment. */
  readonly env: Readonly<Record<string, string>>;
  readonly driverId: DriverId;
  /** A managed policy that requires OS containment: the program is contained, or it does not start. */
  readonly requireOsContainment?: boolean | (() => boolean) | undefined;
  readonly claudeConfigDir?: string | undefined;
  /** The session's folders, bound into the sandbox when containment is required. */
  readonly workspaceRoots?: {
    readonly rwRoots: readonly string[];
    readonly roRoots: readonly string[];
    readonly primaryReadOnly?: boolean | undefined;
  } | undefined;
  readonly extraRoBinds?: readonly string[] | undefined;
  readonly extraRwBinds?: readonly string[] | undefined;
  readonly stdin?: 'pipe' | 'ignore' | undefined;
  /** Where running programs are recorded, so that the next daemon start can stop ones left behind. */
  readonly stateDir?: string | undefined;
  readonly spawnContainedImpl?: typeof spawnContainedProcess | undefined;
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
    handle = spawnContained(argv, {
      ...common,
      sandboxPolicy: 'contain',
      boundary: 'required',
      ...(roots?.primaryReadOnly ? { readOnlyCwd: true } : {}),
      extraRoBinds: [...new Set([...binds.extraRoBinds, ...(options.extraRoBinds ?? []), ...(roots?.roRoots ?? [])])],
      extraRwBinds: [...new Set([...binds.extraRwBinds, ...(options.extraRwBinds ?? []), ...(roots?.rwRoots ?? [])])],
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
