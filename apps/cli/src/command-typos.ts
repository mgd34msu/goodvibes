/** Which command was meant when one was typed that doesn't exist. */

/** How many letters have to be changed, added, left out or swapped with the next one to get from one word to the other. */
function lettersApart(a: string, b: string): number {
  let beforeLast: readonly number[] = [];
  let last: readonly number[] = Array.from({ length: b.length + 1 }, (_, at) => at);
  for (let i = 1; i <= a.length; i += 1) {
    const row = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const isSame = a[i - 1] === b[j - 1];
      const ways = [last[j]! + 1, row[j - 1]! + 1, last[j - 1]! + (isSame ? 0 : 1)];
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) ways.push(beforeLast[j - 2]! + 1);
      row.push(Math.min(...ways));
    }
    beforeLast = last;
    last = row;
  }
  return last[b.length]!;
}

/** The command closest to what was typed, by any of its names. Undefined when none is close. */
export function commandMeant(typed: string, commands: ReadonlyMap<string, { readonly name: string }>): string | undefined {
  if (typed.length < 2) return undefined;
  const mostApart = typed.length >= 5 ? 2 : 1;
  let closest: { readonly name: string; readonly apart: number } | undefined;
  for (const [name, command] of commands) {
    const apart = name.length > typed.length && typed.length >= 3 && name.startsWith(typed) ? 1 : lettersApart(typed, name);
    if (apart <= mostApart && apart < (closest?.apart ?? Infinity)) closest = { name: command.name, apart };
  }
  return closest?.name;
}
