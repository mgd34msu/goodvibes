import { closeSync, constants, lstatSync, mkdirSync, openSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { openPlace } from './folder-handle.ts';
import { isPlaceForFolders } from './landlock-file-store.ts';
import { standInsElsewhere } from './paths.ts';

/**
 * Before Linux 5.9, a protected file that another program replaces while a command runs is only closed at once if the command
 * sees a folder of its own there (`new-file-staging.ts`). What it makes in that has to get a second name in the real one, and that is
 * only possible on the same disk. So for a project on another disk than GoodVibes' data, these folders lie on that one, as far up
 * as the person may make something (`landlock-file-store.ts`).
 *
 * Other programs get there. One could put a link to `~/.ssh` in the place of such a folder, and at the end GoodVibes would move
 * what is in there into the project. So each of them is held open from when it is made, and GoodVibes only uses it through that.
 * The helper opens it itself, and never through a link. When the command has ended, none of them stays open: that would keep the
 * disk from being unmounted.
 */

/** A handle on the place of a folder only, for which nobody needs the right to read it. Node has no name for it. */
const PLACE = 0o10000000 | constants.O_DIRECTORY | (constants.O_NOFOLLOW ?? 0);
/** The person may work in a repository around it. */
const IGNORED = '.gitignore';

/** Which of these folders it is. */
export interface HeldOnDisk {
  /** Where everybody else finds it, unless something else has been put there. */
  readonly name: string;
  /** Its number on that disk. */
  readonly number: string;
}

/** With the dot, it is the folder itself, and not the link to it that the system shows there. */
const inside = (fd: number, name = '.'): string => `/proc/self/fd/${fd}/${name}`;
const numberOf = (fd: number): string => lstatSync(inside(fd), { bigint: true }).ino.toString();

function doIfPossible(act: () => void): void {
  try {
    act();
  } catch {
    // Something is still in it, or it is gone.
  }
}

/** The folders of one command on one disk. */
export class FoldersOnDisk {
  private readonly held = new Map<string, number>();

  private constructor(private readonly path: string, private readonly own: number) {}

  /** `place` is a real path. `command` is the name of the folder with everything else of the command. */
  static make(place: string, command: string): FoldersOnDisk {
    for (let left = 3; ; left -= 1) {
      try {
        return FoldersOnDisk.tryToMake(place, command);
      } catch (err) {
        // The last command of another GoodVibes may just have taken the place away.
        if (left === 0) throw err;
      }
    }
  }

  private static tryToMake(place: string, command: string): FoldersOnDisk {
    const above = openPlace(dirname(place));
    let all: number | undefined;
    try {
      try {
        mkdirSync(inside(above, basename(place)), { mode: 0o700 });
      } catch {
        // Another command has some there.
      }
      all = openSync(inside(above, basename(place)), PLACE);
      if (!isPlaceForFolders(inside(all))) throw new Error(`Others can write to ${place}`);
      mkdirSync(inside(all, command), { mode: 0o700 });
      const own = openSync(inside(all, command), PLACE);
      // The disk may be full. The command sees that itself.
      doIfPossible(() => writeFileSync(inside(own, IGNORED), '*\n'));
      return new FoldersOnDisk(join(place, command), own);
    } finally {
      if (all !== undefined) closeSync(all);
      closeSync(above);
    }
  }

  /** Makes one. `path` leads to it whatever is put in its place. */
  add(name: string): { readonly path: string; readonly held: HeldOnDisk } {
    mkdirSync(inside(this.own, name));
    const fd = openSync(inside(this.own, name), PLACE);
    const place = join(this.path, name);
    this.held.set(place, fd);
    standInsElsewhere.add(place);
    return { path: inside(fd), held: { name: place, number: numberOf(fd) } };
  }

  /** Lets go of them. From then on, what `add` has returned leads to anything. */
  close(): void {
    for (const [place, fd] of this.held) {
      closeSync(fd);
      standInsElsewhere.delete(place);
    }
    this.held.clear();
    closeSync(this.own);
  }

  /** What is left of one after a crash, if it is still the same. */
  static find({ name, number }: HeldOnDisk): { readonly path: string; readonly close: () => void } | undefined {
    let fd: number;
    try {
      fd = openPlace(name);
    } catch {
      return undefined;
    }
    if (numberOf(fd) === number) return { path: inside(fd), close: () => closeSync(fd) };
    closeSync(fd);
    return undefined;
  }

  /**
   * Takes away the empty folders of a command, and with the last one what they are in. `clear` can empty them first. Whether none
   * is left: the disk may not be there now.
   */
  static removeEmpty(place: string, command: string, clear?: (folder: string) => void): boolean {
    const opened: number[] = [];
    const open = (path: string): number => {
      const fd = openSync(path, PLACE);
      opened.push(fd);
      return fd;
    };
    try {
      const above = openPlace(dirname(place));
      opened.push(above);
      const own = open(inside(open(inside(above, basename(place))), command));
      const names = readdirSync(inside(own)).filter((name) => name !== IGNORED);
      for (const name of names) {
        clear?.(inside(open(inside(own, name))));
        doIfPossible(() => rmdirSync(inside(own, name)));
      }
      if (readdirSync(inside(own)).join() === IGNORED) unlinkSync(inside(own, IGNORED));
    } catch {
      // It is gone, or something else is there by now.
    }
    const [above, all] = opened;
    let isLeft = false;
    if (all !== undefined) {
      doIfPossible(() => rmdirSync(inside(all, command)));
      isLeft = lstatSync(inside(all, command), { throwIfNoEntry: false }) !== undefined;
    }
    if (above !== undefined) doIfPossible(() => rmdirSync(inside(above, basename(place))));
    for (const fd of opened) closeSync(fd);
    return above !== undefined && !isLeft;
  }
}
