import { AsyncLocalStorage } from 'node:async_hooks';

type Entries<Entry> = Readonly<Record<string, Entry>>;

/** What changes under which names. `undefined` stands for one that goes. */
export type ChangedEntries<Entry> = ReadonlyMap<string, Entry | undefined>;

/** Saves what belongs to the changes, and calls `put` in between, which puts them into the file. */
export type Together = (put: () => void) => void;

type Settling = ReturnType<typeof Promise.withResolvers<void>>;

export interface ChangeOnTheWay<Entry> {
  readonly entries: ChangedEntries<Entry>;
  /** With it nobody is answered with the changes before they are in the file, and they get into it by themselves. */
  readonly together?: Together | undefined;
  /** Whether they got into the file. */
  readonly placed: Settling;
  /** The same, once a power cut can't undo it any more. */
  readonly kept: Settling;
}

interface Follower {
  readonly kept: Promise<void>[];
  isOver: boolean;
}

/** Changes to the stored keys that get into the file one after the other while the service does other things. */
export class ChangesOnTheWay<Entry> {
  private readonly waiting: ChangeOnTheWay<Entry>[] = [];
  /** One for each change until all is done that belongs to it. */
  private readonly underWay = new Set<Promise<void>>();
  private readonly followers = new AsyncLocalStorage<Follower>();
  private isWriting = false;

  constructor(
    /** Puts what `next` gives into the file, and calls `end` for it. */
    private readonly write: () => Promise<void>,
    /** Hears of a change that nobody waits for and that could not be saved. */
    private readonly onLost: (error: unknown) => void,
    /** Does what follows once a change is saved. `isFollowed`: whoever made it waits for that. */
    private readonly onSaved: (entries: ChangedEntries<Entry>, isFollowed: boolean) => Promise<void> | undefined,
  ) {}

  add(entries: ChangedEntries<Entry>, together?: Together): ChangeOnTheWay<Entry> {
    const change = { entries, together, placed: Promise.withResolvers<void>(), kept: Promise.withResolvers<void>() };
    const follower = this.followers.getStore();
    const isFollowed = follower !== undefined && !follower.isOver;
    const saved = this.savedWith(change, isFollowed);
    if (isFollowed) follower.kept.push(saved);
    else saved.catch(this.onLost);
    this.underWay.add(saved);
    const end = (): void => { this.underWay.delete(saved); };
    saved.then(end, end);
    this.waiting.push(change);
    if (!this.isWriting) void this.writeAll();
    return change;
  }

  private async savedWith({ entries, together, placed, kept }: ChangeOnTheWay<Entry>, isFollowed: boolean): Promise<void> {
    try {
      await Promise.all([placed.promise, kept.promise]);
    } catch (err) {
      // Whoever saves something together with it is told by `placed`.
      if (together) return;
      throw err;
    }
    await this.onSaved(entries, isFollowed);
  }

  /** Those that get into the file next, in one go. */
  next(): readonly ChangeOnTheWay<Entry>[] {
    const alone = this.waiting.findIndex(({ together }) => together !== undefined);
    return alone < 0 ? [...this.waiting] : this.waiting.slice(0, Math.max(1, alone));
  }

  /** They are in the file, or can't get there. */
  end(changes: readonly ChangeOnTheWay<Entry>[]): void {
    for (const change of changes) {
      const at = this.waiting.indexOf(change);
      if (at >= 0) this.waiting.splice(at, 1);
    }
  }

  isWaiting(change: ChangeOnTheWay<Entry>): boolean {
    return this.waiting.includes(change);
  }

  /** What everybody is answered with, while the file holds `inFile`. */
  over(inFile: Entries<Entry>): Record<string, Entry> {
    return withChanges(inFile, this.waiting.filter(({ together }) => !together));
  }

  /** Does something and waits for the changes that it makes. Fails when one of them could not be saved. */
  async following<T>(run: () => T | Promise<T>): Promise<T> {
    const follower: Follower = { kept: [], isOver: false };
    try {
      const result = await this.followers.run(follower, run);
      for (let at = 0; at < follower.kept.length; at += 1) await follower.kept[at];
      return result;
    } finally {
      follower.isOver = true;
      for (const one of follower.kept) one.catch(() => {});
    }
  }

  /** Until none is on the way any more. */
  async allWritten(): Promise<void> {
    while (this.underWay.size > 0) await Promise.allSettled(this.underWay);
  }

  private async writeAll(): Promise<void> {
    this.isWriting = true;
    while (this.waiting.length > 0) await this.write();
    this.isWriting = false;
  }
}

export function withChanges<Entry>(entries: Entries<Entry>, changes: ReadonlyArray<Pick<ChangeOnTheWay<Entry>, 'entries'>>): Record<string, Entry> {
  const all: Record<string, Entry> = Object.assign(Object.create(null) as Record<string, Entry>, entries);
  for (const change of changes) {
    for (const [name, entry] of change.entries) {
      if (entry === undefined) delete all[name];
      else all[name] = entry;
    }
  }
  return all;
}
