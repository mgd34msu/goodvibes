/**
 * The indentation of a new text whose old one stands in the file with other whitespace: every line gets what its place has where the edit
 * has this. Where the file and the edit don't tell what that is, there is no answer, as a wrong one breaks files such as Python and YAML.
 */

interface Place {
  readonly start: number;
  readonly end: number;
}

/** An indentation as the edit has it, and as the same line has it in the file. */
interface Level {
  readonly given: string;
  readonly there: string;
}

interface LevelOfLine extends Level {
  /** The line in the old text, with its indentation. */
  readonly line: string;
}

/** The indentation in the file for one of the edit, if it can be told. */
type Fit = (given: string) => string | undefined;

/** Whether the place holds the same words as the old text, or lines that are only much like it. */
export type SameIn = 'words' | 'lines';

interface Edit {
  readonly find: string;
  readonly replace: string;
  readonly sameIn: SameIn;
}

const isBlank = (text: string): boolean => text.trim() === '';
const indentationOf = (line: string): string => /^[ \t]*/.exec(line)?.[0] ?? '';
const lastLineOf = (text: string): string => text.slice(text.lastIndexOf('\n') + 1);
const spacingOf = (text: string): string => text.replace(/\S+/g, '.');

/** The lines with words, by what is the same in the old text and in its place: how many words stand above them, or how many lines. */
function linesBy(text: string, sameIn: SameIn): Map<number, string> {
  const found = new Map<number, string>();
  let above = 0;
  for (const line of text.split('\n')) {
    if (!isBlank(line)) found.set(above, line);
    above += sameIn === 'lines' ? 1 : line.match(/\S+/g)?.length ?? 0;
  }
  return found;
}

/** Of every line that begins in both. */
function levelsOf(find: string, place: string, sameIn: SameIn): LevelOfLine[] {
  const levels: LevelOfLine[] = [];
  const there = linesBy(place, sameIn);
  for (const [at, line] of linesBy(find, sameIn)) {
    const other = there.get(at);
    if (other !== undefined) levels.push({ line, given: indentationOf(line), there: indentationOf(other) });
  }
  // The old text can end with the indentation of the line below it.
  const [given, below] = [lastLineOf(find), lastLineOf(place)];
  if (find.includes('\n') && given && below && isBlank(given + below)) levels.push({ line: given, given, there: below });
  return levels;
}

/** What these indentations are made of. Undefined for tabs and spaces together. */
function markOf(indentations: readonly string[]): '' | ' ' | '\t' | undefined {
  const all = indentations.join('');
  if (!all.includes('\t')) return all && ' ';
  return all.includes(' ') ? undefined : '\t';
}

const greatestCommon = (a: number, b: number): number => (b === 0 ? a : greatestCommon(b, a % b));

/** How many spaces make one level in these texts, if no line in them goes more than one deeper than the line above. */
function spacesPerLevel(texts: readonly (readonly string[])[]): number | undefined {
  const [{ length: some } = '', ...others] = texts.flat();
  const step = others.reduce((all, { length }) => greatestCommon(all, Math.abs(length - some)), 0);
  const isEven = texts.every((lines) => lines.every(({ length }, i) => length - (lines[i - 1]?.length ?? length) <= step));
  return step > 1 && isEven ? step : undefined;
}

/** Tabs with spaces behind them. One that no known line has is as much further in or out as in the edit, seen from every line that it goes on from. */
function moved(levels: readonly Level[]): Fit {
  return (indentation) => {
    const answers = new Set(levels.flatMap(({ given, there }) => {
      if (indentation.startsWith(given)) return [there + indentation.slice(given.length)];
      if (!given.startsWith(indentation)) return [];
      const less = given.slice(indentation.length);
      return [there.endsWith(less) ? there.slice(0, there.length - less.length) : undefined];
    }));
    return answers.size === 1 ? [...answers][0] : undefined;
  };
}

/** The same for only tabs or only spaces, where a level can have another width in the file, or other marks. */
function measured(levels: readonly Level[], texts: readonly (readonly string[])[], given: string, there: string): Fit | undefined {
  const [one] = levels;
  if (!one) return undefined;
  const second = levels.find((level) => level.given.length !== one.given.length);
  // So many marks in the file for so many in the edit.
  let [marks, per] = [1, 1];
  if (second) [marks, per] = [second.there.length - one.there.length, second.given.length - one.given.length];
  else if (given === '\t' && there === ' ') [marks, per] = [one.there.length, one.given.length];
  else if (given === ' ' && there === '\t') {
    const spaces = spacesPerLevel(texts);
    if (spaces === undefined || (one.given && one.given.length !== one.there.length * spaces)) return undefined;
    per = spaces;
  }
  if (per === 0) return undefined;
  const sizeOf = (indentation: string): number => one.there.length + ((indentation.length - one.given.length) * marks) / per;
  if (!levels.every((level) => sizeOf(level.given) === level.there.length)) return undefined;
  return (indentation) => {
    const size = sizeOf(indentation);
    return Number.isInteger(size) && size >= 0 ? (there || given).repeat(size) : undefined;
  };
}

/** `texts`: the indentations of the old text and of the new one, line by line. Undefined for levels that can't be of the same text. */
function fitFrom(levels: readonly Level[], texts: readonly (readonly string[])[]): Fit | undefined {
  const known = new Map(levels.map(({ given, there }) => [given, there]));
  const inOrder = [...known].sort(([a], [b]) => a.length - b.length);
  const isOneText = levels.every(({ given, there }) => known.get(given) === there) && inOrder.every(([given, there], i) => {
    const [givenBefore, thereBefore] = inOrder[i - 1] ?? [];
    return givenBefore === undefined || thereBefore === undefined || (given.length > givenBefore.length && there.length > thereBefore.length);
  });
  if (!isOneText) return undefined;
  if (levels.every(({ given, there }) => given === there)) return (indentation) => indentation;
  const [inEdit, inFile] = [texts.flat(), levels.map(({ there }) => there)];
  const [given, there] = [markOf(inEdit), markOf(inFile)];
  let other: Fit | undefined;
  if (given !== undefined && there !== undefined) other = measured(levels, texts, given, there);
  else if (inEdit.join('').includes('\t') === inFile.join('').includes('\t')) other = moved(levels);
  return (indentation) => known.get(indentation) ?? other?.(indentation);
}

interface Lines {
  /** The line that the old text begins with. */
  readonly first: Level | undefined;
  /** It begins there with its first word, and the indentation before this can be left out on purpose. */
  readonly isFirstOpen: boolean;
  /** How much further in it is than the line it belongs to. */
  readonly step: number;
  readonly others: readonly Level[];
  /** The indentations in the new text: of its first line, where that begins a line in the file, and of the others. */
  readonly own: string | undefined;
  readonly rest: readonly string[];
  /** More than the indentation is to change, and no line of the new text has one that only the old text has. */
  readonly canBeAsInFile: boolean;
}

/** The indentations of the new text in the file, `own` and `rest`, for each way to read the edit. Undefined for one that can't be told then. */
function readingsOf({ first, isFirstOpen, step, others, own, rest, canBeAsInFile }: Lines): (readonly (string | undefined)[])[] {
  const wanted = own === undefined ? rest : [own, ...rest];
  if (rest.length === 0) {
    if (own === undefined) return [[]];
    if (own === first?.given || (own === '' && first?.there === '')) return [[first?.there]];
  }
  // The new text can be written as the file is where the old one wasn't.
  const isAsInFile = own !== undefined && own === first?.there && own !== first.given;
  if (isAsInFile && canBeAsInFile && wanted.every((one) => one.startsWith(wanted[0] ?? ''))) return [wanted];
  const readings: (readonly (string | undefined)[])[] = [];
  const areOthersRight = others.length > 0 && others.every(({ given, there }) => given === there);
  // Behind a line without indentation, some line would be one step further in at most. So its indentation was only left out,
  // if the others go in from it as lines of this file do, one step at a time.
  const areFromFile = rest.length > 0 && rest.every(({ length }, i) => length > step && length <= ((i > 0 ? rest[i - 1] : first?.there) ?? '').length + step);
  const isLeftOut = isFirstOpen && (areOthersRight || (others.length === 0 && areFromFile));
  if (!isLeftOut) {
    const levels = first ? [first, ...others] : others;
    const fit = fitFrom(levels, [levels.map(({ given }) => given), wanted]);
    if (fit) readings.push(wanted.map(fit));
  }
  // Only its first line has another indentation than the file: the others tell where the new ones go.
  if (first && (isFirstOpen || (areOthersRight && readings.length === 0))) {
    const { there } = first;
    const swapped = others.map((level) => ({ given: level.there, there: level.given }));
    // Left out, but one that the edit could have.
    const isPossible = fitFrom(swapped, [[...swapped.map(({ given }) => given), there]])?.(there) !== undefined;
    const fit = isPossible ? fitFrom(others, [others.map(({ given }) => given), rest]) : undefined;
    if (fit) readings.push([...(own === undefined ? [] : [own === first.given || own === there ? there : undefined]), ...rest.map(fit)]);
  }
  if (readings.length > 0 && isAsInFile) readings.push(wanted);
  return readings;
}

/** The indentations of the lines with words above a place, the nearest first: those of the new text, and those of the file above `lineStart`. */
function* indentationsAbove(added: readonly string[], text: string, lineStart: number): Generator<string> {
  for (let i = added.length - 1; i >= 0; i -= 1) {
    const line = added[i] ?? '';
    if (!isBlank(line)) yield indentationOf(line);
  }
  for (let end = lineStart - 1; end >= 0;) {
    const start = end === 0 ? 0 : text.lastIndexOf('\n', end - 1) + 1;
    const line = text.slice(start, end);
    if (!isBlank(line)) yield indentationOf(line);
    end = start - 1;
  }
}

/** Whether a line can have this indentation below the others: it is further in than the last one, or as far as one that it goes on after. */
function canFollow(above: Iterable<string>, indentation: string): boolean {
  if (indentation === '') return true;
  let isLast = true;
  for (const one of above) {
    if (one.length <= indentation.length) return one === indentation || (isLast && indentation.startsWith(one));
    isLast = false;
  }
  return isLast;
}

/** The new text for a place, whose line begins at `lineStart`. */
function fittedTo(text: string, lineStart: number, { start, end }: Place, { find, replace, sameIn }: Edit): string | undefined {
  const [before, place] = [text.slice(lineStart, start), text.slice(start, end)];
  // Its whitespace is as it was looked for. Then the new text is meant as it is.
  if (place === find || spacingOf(place) === spacingOf(find)) return replace;
  const lines = replace.split('\n');
  const endsInLineBelow = find.includes('\n') && lastLineOf(find) !== '' && isBlank(lastLineOf(find));
  const beginsWithBreak = isBlank(find.split('\n', 1)[0] ?? '');
  const beginsLine = !beginsWithBreak && indentationOf(before) === before;
  const isToFit = (line: string, i: number): boolean => {
    if (i === 0) return beginsLine && !isBlank(line);
    return !isBlank(line) || (endsInLineBelow && line !== '' && i === lines.length - 1);
  };
  const levels = levelsOf(find, beginsLine ? before + place : place, sameIn);
  const others: readonly Level[] = beginsWithBreak ? levels : levels.slice(1);
  let first: Level | undefined;
  if (!beginsWithBreak) first = beginsLine ? levels[0] : { given: '', there: indentationOf(before) };
  const own = lines.slice(0, 1).filter(isToFit).map(indentationOf)[0];
  const rest = lines.filter((line, i) => i > 0 && isToFit(line, i)).map(indentationOf);
  const isFirstOpen = first !== undefined && first.given === '' && (!beginsLine || first.there !== '');
  let step = first?.there.length ?? 0;
  for (const above of isFirstOpen ? indentationsAbove([], text, lineStart) : []) {
    if (above.length >= step) continue;
    step -= above.length;
    break;
  }
  const newLines = new Set(lines);
  const canBeAsInFile = find.replace(/\s+/g, '') !== replace.replace(/\s+/g, '') && !levels.some(({ line, given, there }) => given !== there && newLines.has(line));
  const [indentations, ...more] = readingsOf({ first, isFirstOpen, step, others, own, rest, canBeAsInFile });
  if (!indentations || more.some((reading) => reading.some((one, i) => one !== indentations[i]))) return undefined;

  const inFile = new Set((first ? [first, ...others] : others).map(({ there }) => there));
  let fitted = 0;
  const added: string[] = [];
  for (const [i, line] of lines.entries()) {
    if (isToFit(line, i)) {
      const given = indentationOf(line);
      const indentation = indentations[fitted++];
      if (indentation === undefined || !(inFile.has(indentation) || canFollow(indentationsAbove(added, text, lineStart), indentation))) return undefined;
      added.push(indentation + line.slice(given.length));
    } else {
      added.push(i === 0 ? before + line : line);
    }
  }
  const whole = added.join('\n');
  return whole.startsWith(before) ? whole.slice(before.length) : undefined;
}

/** What to put at each of the places, or the first one of them where that can't be told, from the beginning of its line. */
export function fittedToPlaces(text: string, places: readonly Place[], edit: Edit): { readonly texts: readonly string[] } | { readonly unclear: Place } {
  const texts: string[] = [];
  let [seen, lineStart] = [0, 0];
  for (const place of places) {
    const at = text.slice(seen, place.start).lastIndexOf('\n');
    if (at >= 0) lineStart = seen + at + 1;
    seen = place.start;
    const fitted = fittedTo(text, lineStart, place, edit);
    if (fitted === undefined) return { unclear: { start: lineStart, end: place.end } };
    texts.push(fitted);
  }
  return { texts };
}
