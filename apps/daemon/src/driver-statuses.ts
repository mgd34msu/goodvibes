/** What is known of each program: whether it is on this computer, whether it is signed in, and its models. */
import { isDeepStrictEqual } from 'node:util';
import type { DriverStatusRecord } from '@goodvibes/contracts';
import type { DriverRegistry } from '@goodvibes/driver-core';
import type { EventSink } from '@goodvibes/kernel';

export class DriverStatuses {
  private begun = 0;
  private newest = 0;

  constructor(
    private readonly drivers: Pick<DriverRegistry, 'probeAll'>,
    private readonly sink: Pick<EventSink, 'getDriverStatuses' | 'setDriverStatuses'>,
    private readonly isOver: () => boolean,
    /** Tells the open screens of a change. They need not know where on this computer a program is. */
    private readonly changed: (statuses: readonly DriverStatusRecord[]) => void,
  ) {}

  /** Of two readings at the same time the one that began last counts. */
  async read(): Promise<readonly DriverStatusRecord[]> {
    const turn = (this.begun += 1);
    const statuses = await this.drivers.probeAll();
    if (this.isOver()) return statuses;
    const before = this.sink.getDriverStatuses();
    if (turn < this.newest) return before;
    this.newest = turn;
    if (!isDeepStrictEqual(statuses, before)) {
      this.sink.setDriverStatuses(statuses);
      this.changed(statuses.map(({ binaryPath: _path, ...status }) => status));
    }
    return statuses;
  }

  readInBackground(): void {
    void this.read().catch((err: unknown) => {
      console.warn(`[goodvibes-daemon] Could not read the drivers' status: ${err instanceof Error ? err.message : String(err)}`);
    });
  }
}
