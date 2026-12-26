import type { GoodVibesClient } from '@goodvibes/client-runtime';

type StateClient = Pick<GoodVibesClient, 'getState' | 'subscribeState'>;

interface Row {
  last: Promise<void>;
  /** The lines that have not ended. */
  open: number;
  /** When the line that runs now has begun. */
  startedAt: number;
}

/**
 * Runs what is entered one after the other. A command that waits long for GoodVibes, which the screen says then, does not
 * hold up what is entered after that.
 */
export class LineQueue {
  private row: Row = { last: Promise.resolve(), open: 0, startedAt: Infinity };

  constructor(private readonly client: StateClient) {}

  /** Ends with the line, and throws what it throws. */
  add(run: () => Promise<unknown>): Promise<void> {
    if (this.row.open === 1 && this.takesLong()) this.row = { last: Promise.resolve(), open: 0, startedAt: Infinity };
    const { row } = this;
    row.open += 1;
    const ended = row.last.then(async () => {
      row.startedAt = Date.now();
      try {
        await run();
      } finally {
        row.open -= 1;
        row.startedAt = Infinity;
      }
    });
    row.last = ended.catch(() => {});
    return ended;
  }

  /** Ends with the last line, or as soon as that takes long. */
  async settled(): Promise<void> {
    let stopLooking = (): void => {};
    const slow = new Promise<void>((resolve) => {
      const look = (): void => { if (this.takesLong()) resolve(); };
      stopLooking = this.client.subscribeState(look);
      look();
    });
    await Promise.race([this.row.last, slow]);
    stopLooking();
  }

  private takesLong(): boolean {
    const { startedAt } = this.row;
    return this.client.getState().waitingCalls?.some(({ since }) => since >= startedAt) ?? false;
  }
}
