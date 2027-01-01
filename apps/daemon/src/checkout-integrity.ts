import { spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';

/**
 * The first import of every program of GoodVibes. An update of the Git checkout it runs from may have been cut off, by
 * a power cut say, and then the files of the checkout are of two versions. The update is finished here, before anything
 * else is loaded, by the program it has prepared beside the checkout: that one is whole. So this file may only import
 * what Bun itself brings, and the programs load everything else with `import()`.
 */

/** Below the checkout, on its disk; Git ignores it. */
export const UPDATE_FOLDER = join('.tmp', 'goodvibes-update');
/** What an update is about to do. It is there from before the first change. */
export const PLAN_FILE = 'update.json';
/** The new version, whole, with its packages. */
export const PREPARED_FOLDER = 'checkout';
/** Set for a start that only shows whether the service comes up; it does no work and ends at once. */
export const CHECK_START_ENV = 'GOODVIBES_CHECK_START';

export interface CheckoutVersion {
  readonly commit: string;
  /** `4.5.0 (1a2b3c4)` */
  readonly label: string;
}

/** Written by one version of GoodVibes and read by another: what is here stays as it is. */
export interface UpdatePlan {
  /** `new`: the new version is in place, and has yet to show that it keeps running. */
  readonly step: 'forward' | 'back' | 'new';
  readonly old: CheckoutVersion;
  readonly newest: CheckoutVersion;
  readonly begun: number;
  /** How the service is started. */
  readonly dataDir: string;
  readonly startCommand: readonly string[];
  readonly cwd: string;
  /** The packages the old version has, as Bun names their folders. */
  readonly packages: readonly string[];
  /** The opt-in modules that ran in the old version. They have to run in the new one too. */
  readonly modulesBefore: readonly string[];
  /** Why it goes back. */
  readonly why?: {
    readonly kind: 'update-error' | 'rollback';
    readonly message: string;
    readonly reason?: string | undefined;
    readonly needsRoom?: boolean | undefined;
  } | undefined;
}

export function readPlan(root: string): UpdatePlan | undefined {
  try {
    return JSON.parse(readFileSync(join(root, UPDATE_FOLDER, PLAN_FILE), 'utf8')) as UpdatePlan;
  } catch {
    return undefined;
  }
}

/** The plan of an update that has begun and not ended. */
export function unfinishedPlan(root: string): UpdatePlan | undefined {
  const plan = readPlan(root);
  return plan && plan.step !== 'new' ? plan : undefined;
}

export function byHand(root: string, { old }: UpdatePlan): string {
  return `In ${root}, run: git reset --hard ${old.commit} && bun install && rm -r ${UPDATE_FOLDER}`;
}

/**
 * Bun's own arguments for each start of a program of the checkout. From the folder it is started in, Bun would otherwise
 * take `bunfig.toml`, which can name files to run first, the `.env` files, and `tsconfig.json`, which can put another file
 * in place of the program. That is often the folder of a project, and nothing of it may run or count for GoodVibes.
 * `install-from-checkout.sh` and the desktop app (`daemon.rs`) give the same.
 */
const START_ARGS: readonly string[] = ['--config=/dev/null', '--no-env-file', '--tsconfig-override=/dev'];

/** The arguments of a start with Bun's own first. Older versions gave fewer. */
export function startArgs(args: readonly string[]): string[] {
  return [...START_ARGS, ...args.filter((arg) => !START_ARGS.includes(arg))];
}

const START_FILE = 'goodvibes';
const MAX_START_FILE_BYTES = 4_096;

/** The text of the file that starts the checkout in `root`, if it is one. */
function startFileText(path: string, root: string): string | undefined {
  try {
    if (statSync(path).size > MAX_START_FILE_BYTES) return undefined;
    const text = readFileSync(path, 'utf8');
    return text.replaceAll('\\', '').includes(` ${join(root, 'apps', 'cli', 'src', 'index.ts')} `) ? text : undefined;
  } catch {
    return undefined;
  }
}

/** Where `install-from-checkout.sh` has put the files that start this checkout, and the text of the first of them. */
export function startFiles(root: string): { readonly folder: string; readonly text: string } | undefined {
  for (const folder of [process.env['GOODVIBES_BIN_DIR'], ...(process.env['PATH'] ?? '').split(delimiter), join(homedir(), '.local', 'bin')]) {
    const text = folder && startFileText(join(folder, START_FILE), root);
    if (folder && text) return { folder, text };
  }
  return undefined;
}

/** Start files of an older version, or of the user's own `git pull`, don't give Bun all of its arguments yet. */
function renewStartFiles(root: string): void {
  if (START_ARGS.every((arg) => process.execArgv.includes(arg)) || process.env['GOODVIBES_TEST_ISOLATED'] === '1') return;
  const files = startFiles(root);
  if (!files || START_ARGS.every((arg) => files.text.includes(` ${arg} `))) return;
  const PATH = [dirname(process.execPath), process.env['PATH']].filter(Boolean).join(delimiter);
  spawnSync('bash', [join(root, 'scripts', 'install-from-checkout.sh')], { env: { ...process.env, PATH, GOODVIBES_BIN_DIR: files.folder }, stdio: 'ignore' });
}

function finishUpdate(root: string): void {
  if (!unfinishedPlan(root)) return;
  process.stderr.write('GoodVibes is being updated. One moment…\n');
  const program = join(root, UPDATE_FOLDER, PREPARED_FOLDER, 'apps', 'daemon', 'src', 'finish-update.ts');
  const { signal } = spawnSync(process.execPath, startArgs([program, root]), { stdio: ['ignore', 2, 2] });
  // Whoever ends it means the program that waits for it, too.
  if (signal === 'SIGTERM' || signal === 'SIGINT' || signal === 'SIGHUP') process.kill(process.pid, signal);
  const plan = unfinishedPlan(root);
  if (plan) process.stderr.write(`The update could not be finished. ${byHand(root, plan)}\n`);
}

const isCompiled = import.meta.dir.startsWith('/$bunfs/') || import.meta.dir.startsWith('B:/~BUN/');
if (!isCompiled && process.env[CHECK_START_ENV] !== '1') {
  const root = resolve(import.meta.dir, '..', '..', '..');
  finishUpdate(root);
  renewStartFiles(root);
}
