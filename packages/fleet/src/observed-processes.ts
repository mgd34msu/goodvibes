import type { DriverId } from '@goodvibes/contracts';
import type { ObservedExternalProcess } from './remote-proxy.ts';

/** A program that runs on this machine. */
export interface RunningProgram {
  readonly pid: number;
  /** The process that started it. */
  readonly parent?: number | undefined;
  /** What it was started as, and with. */
  readonly args: readonly string[];
}

interface AgentProgram {
  readonly driverId: DriverId;
  readonly label: string;
}

/** By the exact name of the command. `Claude`, `Codex` and `OpenCode` are the desktop apps. */
const AGENT_PROGRAMS: ReadonlyMap<string, AgentProgram> = new Map([
  ['claude', { driverId: 'claude-code', label: 'Observed Claude Code' }],
  ['codex', { driverId: 'codex', label: 'Observed Codex' }],
  ['opencode', { driverId: 'opencode', label: 'Observed OpenCode' }],
  ['muse', { driverId: 'muse', label: 'Observed Muse' }],
]);

/** The files of their packages that start a program and are not named as its command. */
const PACKAGE_FILES = [
  { file: '/node_modules/@anthropic-ai/claude-code/cli.js', command: 'claude' },
  { file: '/node_modules/@anthropic-ai/claude-code/cli-wrapper.cjs', command: 'claude' },
  { file: '/node_modules/@openai/codex/bin/codex.js', command: 'codex' },
] as const;

const SCRIPT_RUNTIMES: ReadonlySet<string> = new Set(['node', 'nodejs', 'bun', 'deno']);
/** Options of these runtimes that are followed by their value. */
const OPTIONS_WITH_VALUE: ReadonlySet<string> = new Set(['-r', '--require', '--import', '--loader', '--cwd', '--env-file']);
/** With one of these there is no script. */
const RUNS_GIVEN_TEXT: ReadonlySet<string> = new Set(['-e', '--eval', '-p', '--print', '-pe']);

/** What an agent program can be told to do. Nothing else of what it was started with is kept. */
const SUBCOMMANDS: ReadonlySet<string> = new Set([
  'exec',
  'chat',
  'run',
  'mcp',
  'serve',
  'acp',
  'app-server',
  'login',
  'logout',
  'auth',
  'status',
  'version',
  'help',
  'resume',
  'continue',
  'review',
  'plan',
  'code',
  'tui',
  'cli',
  'agent',
  'models',
  'config',
  'session',
  'sessions',
]);

const nameIn = (path: string): string => path.slice(path.lastIndexOf('/') + 1).replace(/\.exe$/i, '');

/** Some programs put a title in the place of their path, such as `npm exec @openai/codex`: its first word is their name. */
const startedAs = (first: string): string => (/^\.{0,2}\//.test(first) ? first : first.split(' ', 1)[0] ?? '');

/** Where the script stands that a runtime was given, if it was given one. */
function scriptAt(args: readonly string[]): number | undefined {
  for (let at = 1; at < args.length; at += 1) {
    const arg = args[at]!;
    if (RUNS_GIVEN_TEXT.has(arg)) return undefined;
    if (OPTIONS_WITH_VALUE.has(arg)) at += 1;
    else if (!arg.startsWith('-') && arg !== 'run') return at;
  }
  return undefined;
}

/**
 * The command a script belongs to. In a folder for commands it bears its name; elsewhere the name
 * says nothing, since a project or a file of one's own can be called the same.
 */
function commandOfScript(script: string): string | undefined {
  const known = PACKAGE_FILES.find(({ file }) => `/${script}`.endsWith(file));
  return known?.command ?? /(?:^|\/)\.?bin\/([^/]+)$/.exec(script)?.[1];
}

interface FoundProgram extends AgentProgram {
  readonly isScript: boolean;
  readonly command: string;
}

function agentProgramOf(args: readonly string[]): FoundProgram | undefined {
  const own = startedAs(args[0] ?? '');
  const ownName = nameIn(own);
  const script = SCRIPT_RUNTIMES.has(ownName) ? scriptAt(args) : undefined;
  const program = AGENT_PROGRAMS.get(script === undefined ? ownName : commandOfScript(args[script]!) ?? '');
  if (program === undefined) return undefined;
  const subcommand = args[(script ?? 0) + 1]?.toLowerCase() ?? '';
  const path = script === undefined ? own : args[script]!;
  return { ...program, isScript: script !== undefined, command: SUBCOMMANDS.has(subcommand) ? `${path} ${subcommand}` : path };
}

/** The agent programs among those that run on this machine, each once. `own` are the processes that belong to GoodVibes. */
export function detectObservedExternalProcesses(running: Iterable<RunningProgram>, own: ReadonlySet<number> = new Set([process.pid])): ObservedExternalProcess[] {
  const found = new Map<number, FoundProgram & { readonly parent: number | undefined }>();
  for (const { pid, parent, args } of running) {
    const program = own.has(pid) ? undefined : agentProgramOf(args);
    if (program) found.set(pid, { ...program, parent });
  }
  return [...found].flatMap(([pid, { driverId, label, command, parent }]) => {
    // Installed as a package, a program is a script that starts the real one and waits for it.
    const starter = parent === undefined ? undefined : found.get(parent);
    if (starter?.isScript && starter.driverId === driverId) return [];
    return [{ pid, driverId, command, label: `${label} (pid ${pid})` }];
  });
}
