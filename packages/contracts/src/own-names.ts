/** Names for several things of one list, so that a person can tell them apart. */

/** Whoever types or reads a name takes `Desktop` and `desktop` for the same one. */
const keyOf = (name: string): string => name.trim().toLowerCase();

const NUMBERED = /^(.*\S) (\d{1,9})$/;

export const isSameName = (one: string, other: string): boolean => keyOf(one) === keyOf(other);

/** Whether something was called `first` at first: it still is, or has a number after it because another thing had that name. */
export const isCalledAfter = (first: string, name: string): boolean => name === first || NUMBERED.exec(name.trim())?.[1] === first;

/** For a list that is sorted by name: `laptop 2` stands before `laptop 10`. */
export const { compare: compareNames } = new Intl.Collator(undefined, { numeric: true });

function firstFree(name: string, taken: ReadonlySet<string>): string {
  const [, base = name, number = '1'] = NUMBERED.exec(name.trim()) ?? [];
  let own = name;
  for (let next = Number(number) + 1; taken.has(keyOf(own)); next += 1) own = `${base} ${next}`;
  return own;
}

/** What a thing is to be called beside others: its name if none of them has it, else with the next free number. */
export const ownNameBeside = (name: string, others: readonly string[]): string => firstFree(name, new Set(others.map(keyOf)));

/** The names in the same order. The first of those that are called the same keeps its name, the others get the next free number. */
export function ownNames(names: readonly string[]): string[] {
  const taken = new Set(names.map(keyOf));
  const kept = new Set<string>();
  return names.map((name) => {
    const own = kept.has(keyOf(name)) ? firstFree(name, taken) : name;
    kept.add(keyOf(name));
    taken.add(keyOf(own));
    return own;
  });
}
