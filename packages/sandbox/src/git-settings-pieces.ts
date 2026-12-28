/** The name of the setting in a line as Git writes it. */
const nameIn = (line: string): string | undefined => /^\t([A-Za-z][A-Za-z0-9-]*) = /.exec(line)?.[1]?.toLowerCase();

/** How often each line is in there. */
function linesOf(text: Buffer): ReadonlyMap<string, number> {
  const lines = new Map<string, number>();
  for (const line of text.toString('latin1').split('\n')) if (line !== '') lines.set(line, (lines.get(line) ?? 0) + 1);
  return lines;
}

/**
 * Git reads the settings twice when it changes them: where each of them stands, and then what it keeps. When another program puts new
 * settings in their place in between, Git cuts the one file by the places in the other. Whether `now` has come about like that, out of
 * two like these: there are zero bytes behind, a line is cut, or a setting is lost that is in both although only another one was set.
 */
export function isPiecedTogether(now: Buffer, before: Buffer, others: Buffer): boolean {
  if (now.includes(0)) return true;
  const [lines, linesBefore, linesOfOthers] = [linesOf(now), linesOf(before), linesOf(others)];
  const both = [linesBefore, linesOfOthers];
  const added = [...lines].flatMap(([line, count]) => (both.every((all) => count > (all.get(line) ?? 0)) ? [line] : []));
  if (added.length === 0) return false;
  const isMissing = (line: string, all: ReadonlyMap<string, number>): boolean => (all.get(line) ?? 0) > (lines.get(line) ?? 0);
  const missing = both.flatMap((all) => [...all.keys()].filter((line) => isMissing(line, all)));
  const isPartOf = (line: string) => (whole: string): boolean =>
    whole.length > line.length && (whole.startsWith(line) || (whole.endsWith(line) && whole.trimStart() !== line));
  // One that looks like a whole one can also be new.
  const isCut = (line: string): boolean =>
    (nameIn(line) !== undefined || /^\[.*\]$/.test(line) ? missing : [...linesBefore.keys(), ...linesOfOthers.keys()]).some(isPartOf(line));
  if (added.some(isCut)) return true;
  const names = new Set(added.map(nameIn));
  return added.some((line) => line.startsWith('[') || nameIn(line) !== undefined)
    && missing.some((line) => nameIn(line) !== undefined && !names.has(nameIn(line)) && both.every((all) => isMissing(line, all)));
}
