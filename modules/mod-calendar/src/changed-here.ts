/**
 * What the person deletes or answers while connected calendars are being read. What such a reading gets can be from before
 * that, and would bring a deleted event or an old answer back.
 */
export class ChangedHere {
  private readonly readings = new Set<Set<string>>();

  /** `changed` has the ids of what was changed here since this reading began. */
  async during<T>(read: (changed: ReadonlySet<string>) => Promise<T>): Promise<T> {
    const changed = new Set<string>();
    this.readings.add(changed);
    try {
      return await read(changed);
    } finally {
      this.readings.delete(changed);
    }
  }

  /** The calendar the event comes from knows of the change already. */
  note(ids: ReadonlyArray<string | undefined>): void {
    for (const changed of this.readings) {
      for (const id of ids) if (id !== undefined) changed.add(id);
    }
  }
}
