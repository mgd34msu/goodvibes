export type Step = 'same' | 'removed' | 'added';

/** Looking for more changes than this at once would take too long: the lists are cut into parts then. */
const MAX_CHANGES_AT_ONCE = 1_000;

/** The shortest way from one list of lines to the other (Myers), or undefined when they differ too much. */
function shortestWay(a: readonly string[], b: readonly string[]): Step[] | undefined {
  const reach = Math.min(a.length + b.length, MAX_CHANGES_AT_ONCE);
  const offset = reach + 1;
  const furthest = new Int32Array(2 * reach + 3);
  const history: Int32Array[] = [];
  for (let d = 0; d <= reach; d += 1) {
    history.push(furthest.slice(offset - d - 1, offset + d + 2));
    for (let k = -d; k <= d; k += 2) {
      const down = k === -d || (k !== d && furthest[offset + k - 1]! < furthest[offset + k + 1]!);
      let x = down ? furthest[offset + k + 1]! : furthest[offset + k - 1]! + 1;
      while (x < a.length && x - k < b.length && a[x] === b[x - k]) x += 1;
      furthest[offset + k] = x;
      if (x < a.length || x - k < b.length) continue;
      const steps: Step[] = [];
      let atA = a.length;
      let atB = b.length;
      for (let back = d; back >= 0; back -= 1) {
        const row = history[back]!;
        const at = (diagonal: number): number => row[diagonal + back + 1]!;
        const diagonal = atA - atB;
        const cameDown = diagonal === -back || (diagonal !== back && at(diagonal - 1) < at(diagonal + 1));
        const fromA = back === 0 ? 0 : cameDown ? at(diagonal + 1) : at(diagonal - 1);
        const fromB = back === 0 ? 0 : fromA - (cameDown ? diagonal + 1 : diagonal - 1);
        while (atA > fromA && atB > fromB) {
          steps.push('same');
          atA -= 1;
          atB -= 1;
        }
        if (back === 0) break;
        steps.push(cameDown ? 'added' : 'removed');
        atA = fromA;
        atB = fromB;
      }
      return steps.reverse();
    }
  }
  return undefined;
}

/** Where each line stands that is there only once, and -1 for the others. */
function placesOf(lines: readonly string[]): Map<string, number> {
  const places = new Map<string, number>();
  for (const [at, line] of lines.entries()) places.set(line, places.has(line) ? -1 : at);
  return places;
}

interface Match {
  readonly a: number;
  readonly b: number;
  readonly before?: Match | undefined;
}

/** The lines that both lists have exactly once, as many of them as stand in the same order in both. */
function onceInBoth(a: readonly string[], b: readonly string[]): Match[] {
  const placesInB = placesOf(b);
  /** The last lines of the longest runs so far: of one line, of two, and so on, each as early in `b` as can be. */
  const ends: Match[] = [];
  for (const [line, inA] of placesOf(a)) {
    const inB = placesInB.get(line) ?? -1;
    if (inA < 0 || inB < 0) continue;
    let low = 0;
    let high = ends.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (ends[middle]!.b < inB) low = middle + 1;
      else high = middle;
    }
    ends[low] = { a: inA, b: inB, before: ends[low - 1] };
  }
  const run: Match[] = [];
  for (let match = ends.at(-1); match; match = match.before) run.push(match);
  return run.reverse();
}

/**
 * How one list of lines becomes the other. Lists that differ in very much are first cut at the lines that both have only
 * once. A part with very many changes and without any such line is replaced as a whole.
 */
export function compareLines(a: readonly string[], b: readonly string[]): Step[] {
  const shorter = Math.min(a.length, b.length);
  let start = 0;
  while (start < shorter && a[start] === b[start]) start += 1;
  let end = 0;
  while (end < shorter - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end += 1;
  if (start > 0 || end > 0) {
    const same = (count: number): Step[] => new Array<Step>(count).fill('same');
    return [...same(start), ...compareLines(a.slice(start, a.length - end), b.slice(start, b.length - end)), ...same(end)];
  }
  if (shorter > 0) {
    const shortest = shortestWay(a, b);
    if (shortest) return shortest;
    const matches = onceInBoth(a, b);
    if (matches.length > 0) {
      const steps: Step[] = [];
      let atA = 0;
      let atB = 0;
      const goTo = (inA: number, inB: number): void => {
        for (const step of compareLines(a.slice(atA, inA), b.slice(atB, inB))) steps.push(step);
      };
      for (const match of matches) {
        goTo(match.a, match.b);
        steps.push('same');
        atA = match.a + 1;
        atB = match.b + 1;
      }
      goTo(a.length, b.length);
      return steps;
    }
  }
  return [...a.map((): Step => 'removed'), ...b.map((): Step => 'added')];
}
