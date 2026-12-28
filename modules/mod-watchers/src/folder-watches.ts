/** The watches of the system: on one folder at a time, shared by all who watch it. */
import { lstatSync, readFileSync, type FSWatcher } from 'node:fs';
import { watchFolder } from '@goodvibes/sandbox';

/** Which folder is at this path; another one in its place has another id. None when there is no folder, or a link to one. */
export function folderId(dir: string): string | undefined {
  try {
    const st = lstatSync(dir, { throwIfNoEntry: false });
    return st?.isDirectory() ? `${st.dev}:${st.ino}` : undefined;
  } catch {
    return undefined;
  }
}

/** Other programs need watches too, and the system refuses them once all are taken. */
export function mostWatches(): number {
  try {
    if (process.platform === 'linux') return Math.floor(Number(readFileSync('/proc/sys/fs/inotify/max_user_watches', 'utf8')) / 2);
  } catch {
    // Not told
  }
  return 500;
}

/** A watcher with no more folders than this has its watches also when others have taken their share. */
const FEW = 100;

interface Listener {
  /** Something happened in the folder. Of several changes at the same moment only the first is named. */
  readonly changed: (name: string | null) => void;
  /** The watch has ended by itself. */
  readonly ended: () => void;
}

interface SharedWatch {
  /** The folder that it is on. */
  id: string;
  handle: FSWatcher;
  readonly listeners: Set<Listener>;
}

export class FolderWatches {
  private readonly shared = new Map<string, SharedWatch>();
  /** The system has refused one since the last look. */
  private isFull = false;

  constructor(private readonly most: number = mostWatches()) {}

  get count(): number {
    return this.shared.size;
  }

  /** There may be room again. */
  tryAgain(): void {
    this.isFull = false;
  }

  /** Watches a folder until the answer is called. No answer when there is no room for another watch, or the folder can't be watched. */
  add(dir: string, id: string, folders: number, listener: Listener): (() => void) | undefined {
    const known = this.shared.get(dir);
    if (known) {
      if (known.id !== id) {
        // Another folder has taken its place. A new watch hears nothing as long as the old one is open.
        known.handle.close();
        const handle = this.open(dir);
        if (!handle) {
          this.lose(dir, known);
          return undefined;
        }
        known.id = id;
        known.handle = handle;
      }
      known.listeners.add(listener);
    } else {
      if (this.isFull || (this.shared.size >= this.most && folders > FEW)) return undefined;
      const handle = this.open(dir);
      if (!handle) return undefined;
      this.shared.set(dir, { id, handle, listeners: new Set([listener]) });
    }
    return () => {
      const one = this.shared.get(dir);
      if (!one?.listeners.delete(listener) || one.listeners.size > 0) return;
      this.shared.delete(dir);
      one.handle.close();
      this.isFull = false;
    };
  }

  private open(dir: string): FSWatcher | undefined {
    try {
      const handle = watchFolder(dir, {}, (_type, name) => {
        const one = this.shared.get(dir);
        if (one?.handle !== handle) return;
        for (const { changed } of [...one.listeners]) changed(typeof name === 'string' ? name : null);
      });
      handle.on('error', () => {
        handle.close();
        const one = this.shared.get(dir);
        if (one?.handle === handle) this.lose(dir, one);
      });
      return handle;
    } catch (err) {
      if (['ENOSPC', 'EMFILE', 'ENFILE'].includes((err as NodeJS.ErrnoException).code ?? '')) this.isFull = true;
      return undefined;
    }
  }

  private lose(dir: string, one: SharedWatch): void {
    this.shared.delete(dir);
    for (const { ended } of one.listeners) ended();
  }
}
