/**
 * Safely calls `.unref()` on a Node/Bun timer handle without requiring
 * `as unknown as { unref?: () => void }` double-casts across cross-runtime code.
 */
export function unrefTimer(timer: unknown): void {
  if (
    typeof timer === 'object' &&
    timer !== null &&
    'unref' in timer &&
    typeof timer.unref === 'function'
  ) {
    timer.unref();
  }
}
