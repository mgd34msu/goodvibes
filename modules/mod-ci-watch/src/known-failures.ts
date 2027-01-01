/** The CI failures that are dealt with already, here or on another of the user's machines. */
import type { Database } from 'bun:sqlite';
import type { CiForgeKind } from './index.ts';

export interface CiBranch {
  readonly forge: CiForgeKind;
  /** owner/repo */
  readonly repo: string;
  readonly ref: string;
}

export const branchOf = ({ forge, owner, repo, ref }: { readonly forge: CiForgeKind; readonly owner: string; readonly repo: string; readonly ref: string }): CiBranch =>
  ({ forge, repo: `${owner}/${repo}`, ref });

/** Repositories are found whether their names are in capitals or not, and branches are not. */
export const isSameBranch = (one: CiBranch, other: CiBranch): boolean =>
  one.forge === other.forge && one.ref === other.ref && one.repo.toLowerCase() === other.repo.toLowerCase();

export interface CiFailure extends CiBranch {
  /** The addresses of the runs that failed: two machines that saw one of them mean the same failure. */
  readonly runs: readonly string[];
}

export interface KnownCiFailure {
  /** The watch of this machine has begun a repair. */
  readonly isTakenHere: boolean;
  /** The user has heard of it from this machine, and no repair began. */
  readonly isTold: boolean;
  /** The machines whose watch has taken it. */
  readonly takenBy: readonly string[];
}

const HERE = 'here';
const TOLD = 'told';
const MAX_KNOWN_RUNS = 2_000;
const GITHUB_RUN_RE = /^https?:\/\/[^/]+\/.+\/actions\/runs\/\d+/;

/** A webhook names the run on GitHub, the list of checks a job of it. */
export function runAddress(url: string): string {
  return GITHUB_RUN_RE.exec(url)?.[0] ?? url;
}

export class KnownCiFailures {
  /** Who has taken each run, the oldest first. */
  private readonly runs = new Map<string, string>();

  constructor(private readonly db: Database | undefined) {
    const rows = db?.query<{ run: string; taken_by: string }, []>(
      'SELECT run, taken_by FROM mod_ci_known_failures ORDER BY noted_at, rowid',
    ).all() ?? [];
    for (const { run, taken_by } of rows) this.runs.set(run, taken_by);
  }

  find(runs: readonly string[]): KnownCiFailure {
    const takers = new Set(runs.flatMap((run) => this.runs.get(run) ?? []));
    return { isTakenHere: takers.delete(HERE), isTold: takers.delete(TOLD), takenBy: [...takers] };
  }

  noteTakenHere(runs: readonly string[]): void {
    this.note(runs, HERE);
  }

  noteTold(runs: readonly string[]): void {
    this.note(runs, TOLD);
  }

  noteTakenBy(runs: readonly string[], nodeId: string): void {
    this.note(runs, nodeId);
  }

  private note(runs: readonly string[], taker: string): void {
    const now = Date.now();
    for (const run of runs) {
      if (this.runs.get(run) === HERE) continue;
      this.runs.delete(run);
      this.runs.set(run, taker);
      this.db?.query('INSERT OR REPLACE INTO mod_ci_known_failures (run, taken_by, noted_at) VALUES (?, ?, ?)').run(run, taker, now);
    }
    for (const run of this.runs.keys()) {
      if (this.runs.size <= MAX_KNOWN_RUNS) break;
      this.runs.delete(run);
      this.db?.query('DELETE FROM mod_ci_known_failures WHERE run = ?').run(run);
    }
  }
}
