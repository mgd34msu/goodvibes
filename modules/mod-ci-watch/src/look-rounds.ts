import type { CiCheckResult, CiWatchService, CiWatchTarget } from './index.ts';

/** How many questions to the forges are open at a time. */
const AT_ONCE = 8;

/** Looks at the watched branches, a few at a time. A round leaves out those that the one before has not come to yet. */
export class LookRounds {
  private readonly waiting: Array<() => Promise<void>> = [];
  private readonly taken = new Set<string>();
  private open = 0;
  private hasEnded = false;

  constructor(
    private readonly service: CiWatchService,
    private readonly onSeen: (seen: CiCheckResult) => void,
  ) {}

  begin(): void {
    const due = this.service.due().filter(({ id }) => !this.taken.has(id));
    for (const { id } of due) this.taken.add(id);
    for (const group of this.service.askedTogether(due)) {
      this.waiting.push(() => (group.length > 1 ? this.lookAtMany(group) : this.look(group[0]!.id)));
    }
    this.goOn();
  }

  end(): void {
    this.hasEnded = true;
    this.waiting.length = 0;
  }

  private goOn(): void {
    while (!this.hasEnded && this.open < AT_ONCE) {
      const next = this.waiting.shift();
      if (!next) return;
      this.open += 1;
      void next().catch(() => {}).finally(() => {
        this.open -= 1;
        this.goOn();
      });
    }
  }

  private async look(id: string, mark?: string): Promise<void> {
    try {
      const seen = await this.service.check(id, mark);
      if (!this.hasEnded) this.onSeen(seen);
    } finally {
      this.taken.delete(id);
    }
  }

  /** The branches of one repository. Those where something has changed are looked at one by one. */
  private async lookAtMany(group: readonly CiWatchTarget[]): Promise<void> {
    const marks = await this.service.marksOf(group);
    if (this.hasEnded) return;
    for (const { id, ref } of group) {
      const mark = marks.get(ref);
      const same = mark === undefined ? undefined : this.service.isAsBefore(id, mark);
      if (same) {
        this.taken.delete(id);
        this.onSeen({ target: same, checks: [], newlyFailing: false });
      } else {
        this.waiting.push(() => this.look(id, mark));
      }
    }
  }
}
