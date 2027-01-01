const SHORTEST_PAUSE_MS = 60_000;
const LONGEST_PAUSE_MS = 24 * 3600_000;

/** When something is due again that failed: with the next sync, and from then on less and less often. */
export class GrowingPauses {
  private readonly failures = new Map<string, { readonly times: number; readonly dueAt: number }>();

  isDue(id: string): boolean {
    return Date.now() >= (this.failures.get(id)?.dueAt ?? 0);
  }

  failed(id: string): void {
    const times = (this.failures.get(id)?.times ?? 0) + 1;
    const pause = times === 1 ? 0 : Math.min(LONGEST_PAUSE_MS, SHORTEST_PAUSE_MS * 2 ** (times - 2));
    this.failures.set(id, { times, dueAt: Date.now() + pause });
  }

  done(id: string): void {
    this.failures.delete(id);
  }
}
