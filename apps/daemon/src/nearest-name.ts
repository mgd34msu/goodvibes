/** How many letters have to be changed, added or left out to get from one name to the other. */
export function lettersBetween(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, at) => at);
  for (const [i, letter] of [...a].entries()) {
    const next = [i + 1];
    for (let j = 0; j < b.length; j++) {
      next.push(Math.min(next[j]! + 1, row[j + 1]! + 1, row[j]! + (letter === b[j] ? 0 : 1)));
    }
    row = next;
  }
  return row[b.length]!;
}

/** The name that was probably meant with what was typed; undefined when none is near it. */
export function nearestName(typed: string, names: Iterable<string>): string | undefined {
  const [nearest] = [...names]
    .map((name) => ({ name, letters: lettersBetween(typed.toLowerCase(), name.toLowerCase()) }))
    .sort((a, b) => a.letters - b.letters);
  const most = typed.length < 5 ? 1 : Math.max(2, Math.floor(typed.length / 3));
  return nearest && nearest.letters <= most ? nearest.name : undefined;
}
