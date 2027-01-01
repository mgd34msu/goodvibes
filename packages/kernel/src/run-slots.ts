import { AsyncResource } from 'node:async_hooks';

/** Gives the place back. Only the first call counts. */
export type LeavePlace = () => void;

/** Runs that belong together, of which only so many go on at once however many places are free. */
export interface RunGroup {
  readonly name: string;
  readonly most: number;
}

interface WaitingRun {
  readonly begin: (leave: LeavePlace) => void;
  readonly group?: RunGroup | undefined;
}

/** As many run at once as there are places. What comes beyond that waits, and gets the next free place in the order it came. */
export class RunPlaces {
  private taken = 0;
  private readonly takenBy = new Map<string, number>();
  private readonly line = new Set<WaitingRun>();
  private isServing = false;
  private hasChanged = false;

  constructor(readonly count: number) {}

  /** How many of a group are running. */
  running(groupName: string): number {
    return this.takenBy.get(groupName) ?? 0;
  }

  /** The names of the groups that have something running. */
  get runningGroups(): readonly string[] {
    return [...this.takenBy.keys()];
  }

  mustWait(group?: RunGroup): boolean {
    return this.taken >= this.count || (group !== undefined && this.running(group.name) >= group.most);
  }

  /** `begin` is called once there is a place for it, at once if there is one now. The answer takes it out of the line again. */
  enter(begin: (leave: LeavePlace) => void, group?: RunGroup): () => void {
    // Whoever ends the run before it, it begins on behalf of the one that asked for it.
    const run: WaitingRun = { begin: AsyncResource.bind(begin), group };
    this.line.add(run);
    this.serve();
    return () => { this.line.delete(run); };
  }

  private serve(): void {
    this.hasChanged = true;
    // A run that gives its place back while it begins comes here again, and is seen to below.
    if (this.isServing) return;
    this.isServing = true;
    try {
      while (this.hasChanged) {
        this.hasChanged = false;
        for (const run of this.line) {
          if (this.taken >= this.count) break;
          if (!this.mustWait(run.group)) this.let(run);
        }
      }
    } finally {
      this.isServing = false;
    }
  }

  private let(run: WaitingRun): void {
    this.line.delete(run);
    this.note(run.group, 1);
    let hasLeft = false;
    run.begin(() => {
      if (hasLeft) return;
      hasLeft = true;
      this.note(run.group, -1);
      this.serve();
    });
  }

  private note(group: RunGroup | undefined, change: 1 | -1): void {
    this.taken += change;
    if (!group) return;
    const running = this.running(group.name) + change;
    if (running > 0) this.takenBy.set(group.name, running);
    else this.takenBy.delete(group.name);
  }
}
