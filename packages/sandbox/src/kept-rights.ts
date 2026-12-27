import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { HARNESS_PROFILES } from './paths.ts';
import { isOwn, modeOf, OWNER, setMode } from './rights.ts';

/**
 * macOS and Landlock alone let a command change the permissions of folders that it can't write to: of the home folder, of
 * every folder with something closed in it, and with Landlock alone also of what is closed. Bubblewrap before Linux 5.9 does
 * that for the worktrees of others. So they are noted before the command starts, and given back when it has ended.
 *
 * What the command has taken from the owner himself is given back at once: nothing else could use the home folder until then.
 */

/**
 * `whole`: exactly as they were. `no more`: only what the owner misses or others have gained. The person, or a program of
 * theirs, may have closed a folder with keys further while the command ran, and that stays. `open`: only what the owner misses.
 */
export type KeptAs = 'whole' | 'no more' | 'open';

/** The home folder, and every folder on the way to what is `closed` that is not `ofProject`: those are the command's own. */
export function foldersAbove(home: string, closed: readonly string[], ofProject: (path: string) => boolean): readonly string[] {
  const folders = new Set(home ? [home] : []);
  for (const path of closed) {
    for (let above = dirname(path); above !== dirname(above) && !folders.has(above); above = dirname(above)) if (!ofProject(above)) folders.add(above);
  }
  return [...folders];
}

/**
 * What is at a place and, if that is a folder, directly in it. Keys and sign-ins lie there, and further down there can be a whole
 * browser. In `HARNESS_PROFILES` the sign-ins and programs lie five names down.
 */
export function withEntries(path: string, names = basename(path) === basename(HARNESS_PROFILES) ? 5 : 1): readonly string[] {
  try {
    return [path, ...readdirSync(path, { withFileTypes: true }).flatMap((entry) => {
      const inside = join(path, entry.name);
      return names > 1 && entry.isDirectory() ? withEntries(inside, names - 1) : [inside];
    })];
  } catch {
    return [path];
  }
}

/** For a command that has changed the permissions of these. */
export const permissionsStay = (paths: readonly string[]): string => `The permissions of ${paths.join(', ')} are as they were before: a command can't change them.`;

interface Kept {
  readonly mode: number;
  /** The number of the file or folder. Another program can have put a new one in its place, with permissions of its own. */
  readonly number: number;
  readonly as: KeptAs;
}

export class KeptRights {
  /** Those of the commands that run. */
  private static readonly running = new Set<KeptRights>();

  private readonly given = new Set<string>();

  private constructor(private readonly kept: ReadonlyMap<string, Kept>, private readonly isAwaited: boolean) {}

  /**
   * Notes the permissions of what is at these places. With `isAwaited`, GoodVibes waits for the command, so what is different
   * when it has ended comes from the command. Another program can run for days, and the person changes permissions meanwhile.
   * After that one, only what the owner misses is given back.
   */
  static of(places: Iterable<readonly [path: string, as: KeptAs]>, isAwaited: boolean): KeptRights | null {
    const kept = new Map<string, Kept>();
    // A folder comes before what is in it.
    for (const [path, as] of [...places].sort(([a], [b]) => a.length - b.length)) {
      try {
        const st = lstatSync(path, { throwIfNoEntry: false });
        if (st && isOwn(st)) kept.set(path, { mode: KeptRights.modeBefore(path, st.ino, modeOf(st)), number: st.ino, as });
      } catch {
        // A folder above it is closed.
      }
    }
    return kept.size > 0 ? new KeptRights(kept, isAwaited) : null;
  }

  /** What another command has changed counts as it was before that one. */
  private static modeBefore(path: string, number: number, now: number): number {
    for (const { kept, isAwaited } of KeptRights.running) {
      const before = kept.get(path);
      if (before?.number === number && (isAwaited || (before.mode & OWNER & ~now) !== 0)) return before.mode;
    }
    return now;
  }

  begin(): void {
    KeptRights.running.add(this);
  }

  /** While the command runs. */
  look(): void {
    this.giveBack(false);
  }

  /** Once it has ended. Returns what is worth telling about it. */
  finish(): readonly string[] {
    this.giveBack(this.isAwaited);
    KeptRights.running.delete(this);
    const given = [...this.given];
    this.given.clear();
    return given.length === 0 ? [] : [permissionsStay(given)];
  }

  private giveBack(isAll: boolean): void {
    for (const [path, { mode, number, as }] of this.kept) {
      try {
        const st = lstatSync(path, { throwIfNoEntry: false });
        if (st?.ino !== number || !isOwn(st)) continue;
        const now = modeOf(st);
        const isDifferent = as === 'whole' ? now !== mode : as === 'no more' && (now & ~mode) !== 0;
        if ((mode & OWNER & ~now) === 0 && !(isAll && isDifferent)) continue;
        setMode(path, mode);
        this.given.add(path);
      } catch {
        // It is gone, or it lies on a disk that keeps no permissions.
      }
    }
  }

  /** For the next start, if GoodVibes ends before the command. */
  toText(): string {
    return JSON.stringify([...this.kept].map(([path, { mode, number }]) => [path, mode, number]));
  }

  /** What a command of a GoodVibes that is no longer running has left. Nobody knows who has changed what since. */
  static abandoned(file: string): KeptRights | undefined {
    try {
      const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
      const kept = (Array.isArray(parsed) ? parsed : []).flatMap((entry: unknown): readonly (readonly [string, Kept])[] => {
        const [path, mode, number]: readonly unknown[] = Array.isArray(entry) ? entry : [];
        return typeof path === 'string' && typeof mode === 'number' && typeof number === 'number' ? [[path, { mode, number, as: 'open' }]] : [];
      });
      return new KeptRights(new Map(kept), false);
    } catch {
      return undefined;
    }
  }
}
