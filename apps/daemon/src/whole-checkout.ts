import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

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

function finishUpdate(): void {
  const isCompiled = import.meta.dir.startsWith('/$bunfs/') || import.meta.dir.startsWith('B:/~BUN/');
  if (isCompiled || process.env[CHECK_START_ENV] === '1') return;
  const root = resolve(import.meta.dir, '..', '..', '..');
  if (!unfinishedPlan(root)) return;
  process.stderr.write('GoodVibes is being updated. One moment…\n');
  const program = join(root, UPDATE_FOLDER, PREPARED_FOLDER, 'apps', 'daemon', 'src', 'finish-update.ts');
  spawnSync(process.execPath, ['--no-env-file', program, root], { stdio: ['ignore', 2, 2] });
  const plan = unfinishedPlan(root);
  if (plan) process.stderr.write(`The update could not be finished. ${byHand(root, plan)}\n`);
}

finishUpdate();
