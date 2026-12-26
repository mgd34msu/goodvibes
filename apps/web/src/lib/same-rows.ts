/** Whether two answers of the service, or parts of them, say the same. The service gives their fields in the same order. */
function isSameContent(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || !a || !b) return false;
  const [before, now] = [Object.entries(a), Object.entries(b)];
  return before.length === now.length && before.every(([key, value], i) => now[i]?.[0] === key && isSameContent(value, now[i][1]));
}

interface Row {
  readonly id: string;
}

export const rowsById = <T extends Row>(rows: readonly T[]): ReadonlyMap<string, T> => new Map(rows.map((row) => [row.id, row]));

/**
 * The rows that were read again, where a row that says what it said before is the object it was before. So only the rows
 * that are new or changed are drawn, however long the list is.
 */
export const withKeptRows = <T extends Row>(known: ReadonlyMap<string, T>, rows: readonly T[]): readonly T[] => rows.map((row) => {
  const old = known.get(row.id);
  return old && isSameContent(old, row) ? old : row;
});

export const isSameList = <T>(a: readonly T[], b: readonly T[]): boolean => a.length === b.length && a.every((row, i) => row === b[i]);

export function withoutRepeats<T extends Row>(before: readonly T[], more: readonly T[]): readonly T[] {
  const known = rowsById(before);
  return [...before, ...more.filter((row) => !known.has(row.id))];
}

/** The beginning of a list as it is now, and behind it what was shown there before, until that is read again too. */
export function withRestOf<T extends Row>(shown: readonly T[], beginning: readonly T[]): readonly T[] {
  const places = new Map(shown.map((row, i) => [row.id, i]));
  const last = beginning.findLast((row) => places.has(row.id));
  return withoutRepeats(beginning, last ? shown.slice(places.get(last.id)! + 1) : shown);
}
