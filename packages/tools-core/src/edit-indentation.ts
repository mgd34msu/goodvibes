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

/** How many spaces deeper than the line above them lines go in a file: most of them, or 0 where none does, and any. */
interface Steps {
  readonly usual: number;
  readonly all: ReadonlySet<number>;
}

const NO_STEPS: Steps = { usual: 0, all: new Set() };

function stepsIn(text: string): Steps {
  const counts = new Map<number, number>();
  let above: number | undefined;
  for (const [indentation] of text.matchAll(/^[ \t]*(?=\S)/gm)) {
    const size = indentation.includes('\t') ? undefined : indentation.length;
    if (size !== undefined && above !== undefined && size > above) counts.set(size - above, (counts.get(size - above) ?? 0) + 1);
    above = size;
  }
  const [[usual] = [0]] = [...counts].sort(([a, often], [b, oftenToo]) => oftenToo - often || a - b);
  return { usual, all: new Set(counts.keys()) };
}

/** The same for only tabs or only spaces, where a level can have another width in the file, or other marks. */
function measured(levels: readonly Level[], texts: readonly (readonly string[])[], given: string, there: string, steps: () => Steps): Fit | undefined {
  const [one] = levels;
  if (!one) return undefined;
  const second = levels.find((level) => level.given.length !== one.given.length);
  // So many marks in the file for so many in the edit.
  let [marks, per] = [1, 1];
  if (second) [marks, per] = [second.there.length - one.there.length, second.given.length - one.given.length];
  else if (given === '\t' && there === ' ') {
    [marks, per] = [one.there.length, one.given.length];
    const { usual, all } = steps();
    // No level is that wide in the file, so the edit has all lines too far in or out.
    if (per > 0 && usual > 0 && !all.has(marks / per)) [marks, per] = [usual, 1];
  } else if (given === ' ' && there === '\t') {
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

/**
 * What else can be meant where both have spaces, and only one indentation is known: `measured` takes it that the edit has all lines too far in
 * or out, while its levels can have another width instead, or as well.
 */
function measuredByLevels(levels: readonly Level[], texts: readonly (readonly string[])[], { usual }: Steps): Fit[] {
  const [one] = levels;
  if (!one || usual === 0 || levels.some(({ given }) => given.length !== one.given.length)) return [];
  const [given, there] = [one.given.length, one.there.length];
  return [there > 0 ? (given * usual) / there : undefined, spacesPerLevel(texts)].filter((per) => per !== undefined && per > 1 && Number.isInteger(per))
    .map((per) => (indentation) => {
      const size = there + ((indentation.length - given) * usual) / per!;
      return Number.isInteger(size) && size >= 0 ? ' '.repeat(size) : undefined;
    });
}

interface Fits {
  readonly fit: Fit;
  readonly others: readonly Fit[];
}

/** `texts`: the indentations of the old text and of the new one, line by line. Undefined for levels that can't be of the same text. */
function fitsFrom(levels: readonly Level[], texts: readonly (readonly string[])[], steps: () => Steps): Fits | undefined {
  const known = new Map(levels.map(({ given, there }) => [given, there]));
  const inOrder = [...known].sort(([a], [b]) => a.length - b.length);
  const isOneText = levels.every(({ given, there }) => known.get(given) === there) && inOrder.every(([given, there], i) => {
    const [givenBefore, thereBefore] = inOrder[i - 1] ?? [];
    return givenBefore === undefined || thereBefore === undefined || (given.length > givenBefore.length && there.length > thereBefore.length);
  });
  if (!isOneText) return undefined;
  if (levels.every(({ given, there }) => given === there)) return { fit: (indentation) => indentation, others: [] };
  const [inEdit, inFile] = [texts.flat(), levels.map(({ there }) => there)];
  const [given, there] = [markOf(inEdit), markOf(inFile)];
  let other: Fit | undefined;
  if (given !== undefined && there !== undefined) other = measured(levels, texts, given, there, steps);
  else if (inEdit.join('').includes('\t') === inFile.join('').includes('\t')) other = moved(levels);
  const withKnown = (fit: Fit | undefined): Fit => (indentation) => known.get(indentation) ?? fit?.(indentation);
  const others = given === ' ' && there !== '\t' && there !== undefined ? measuredByLevels(levels, texts, steps()) : [];
  return { fit: withKnown(other), others: others.map(withKnown) };
}

/** The indentations of the new text in the file. Undefined for one that can't be told. */
type Reading = readonly (string | undefined)[];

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
  /** Of the file. */
  readonly steps: () => Steps;
}

interface Readings {
  /** `own` and `rest`, for each way to read the edit with the widths it has. */
  readonly readings: readonly Reading[];
  /** The same where its levels have another width than those of the file. */
  readonly otherWidths: readonly Reading[];
}

function readingsOf({ first, isFirstOpen, step, others, own, rest, canBeAsInFile, steps }: Lines): Readings {
  const wanted = own === undefined ? rest : [own, ...rest];
  if (rest.length === 0) {
    if (own === undefined) return { readings: [[]], otherWidths: [] };
    if (own === first?.given || (own === '' && first?.there === '')) return { readings: [[first?.there]], otherWidths: [] };
  }
  // The new text can be written as the file is where the old one wasn't.
  const isAsInFile = own !== undefined && own === first?.there && own !== first.given;
  if (isAsInFile && canBeAsInFile && wanted.every((one) => one.startsWith(wanted[0] ?? ''))) return { readings: [wanted], otherWidths: [] };
  const readings: Reading[] = [];
  const otherWidths: Reading[] = [];
  const areOthersRight = others.length > 0 && others.every(({ given, there }) => given === there);
  // Behind a line without indentation, some line would be one step further in at most. So its indentation was only left out,
  // if the others go in from it as lines of this file do, one step at a time.
  const areFromFile = rest.length > 0 && rest.every(({ length }, i) => length > step && length <= ((i > 0 ? rest[i - 1] : first?.there) ?? '').length + step);
  const isLeftOut = isFirstOpen && (areOthersRight || (others.length === 0 && areFromFile));
  if (!isLeftOut) {
    const levels = first ? [first, ...others] : others;
    const fits = fitsFrom(levels, [levels.map(({ given }) => given), wanted], steps);
    if (fits) {
      readings.push(wanted.map(fits.fit));
      otherWidths.push(...fits.others.map((fit) => wanted.map(fit)));
    }
  }
  // Only its first line has another indentation than the file: the others tell where the new ones go.
  if (first && (isFirstOpen || (areOthersRight && readings.length === 0))) {
    const { there } = first;
    const swapped = others.map((level) => ({ given: level.there, there: level.given }));
    // Left out, but one that the edit could have.
    const isPossible = fitsFrom(swapped, [[...swapped.map(({ given }) => given), there]], () => NO_STEPS)?.fit(there) !== undefined;
    const fits = isPossible ? fitsFrom(others, [others.map(({ given }) => given), rest], steps) : undefined;
    if (fits) {
      const start = own === undefined ? [] : [own === first.given || own === there ? there : undefined];
      readings.push([...start, ...rest.map(fits.fit)]);
      otherWidths.push(...fits.others.map((fit) => [...start, ...rest.map(fit)]));
    }
  }
  if (readings.length > 0 && isAsInFile) readings.push(wanted);
  return { readings, otherWidths };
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

/** Whether a line goes in from the one above it no further than some line of the file does. */
function goesInAsInFile(above: Iterable<string>, indentation: string, { all }: Steps): boolean {
  const [last] = above;
  return last === undefined || indentation.length <= last.length || all.size === 0 || all.has(indentation.length - last.length);
}

/** The new text for a place, whose line begins at `lineStart`. */
function fittedTo(text: string, lineStart: number, { start, end }: Place, { find, replace, sameIn }: Edit, steps: () => Steps): string | undefined {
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
  const { readings: [indentations, ...more], otherWidths } = readingsOf({ first, isFirstOpen, step, others, own, rest, canBeAsInFile, steps });
  if (!indentations || more.some((reading) => reading.some((one, i) => one !== indentations[i]))) return undefined;

  const inFile = new Set((first ? [first, ...others] : others).map(({ there }) => there));
  /** The new text with these indentations. Undefined where a line can't have its own below the others. */
  const written = (reading: Reading): { readonly text: string; readonly isLikeFile: boolean } | undefined => {
    let [fitted, isLikeFile] = [0, true];
    const added: string[] = [];
    for (const [i, line] of lines.entries()) {
      if (!isToFit(line, i)) {
        added.push(i === 0 ? before + line : line);
        continue;
      }
      const indentation = reading[fitted++];
      if (indentation === undefined) return undefined;
      if (!inFile.has(indentation)) {
        if (!canFollow(indentationsAbove(added, text, lineStart), indentation)) return undefined;
        isLikeFile &&= otherWidths.length === 0 || goesInAsInFile(indentationsAbove(added, text, lineStart), indentation, steps());
      }
      added.push(indentation + line.slice(indentationOf(line).length));
    }
    const whole = added.join('\n');
    return whole.startsWith(before) ? { text: whole.slice(before.length), isLikeFile } : undefined;
  };
  const usual = written(indentations);
  if (!usual) return undefined;
  const other = new Set(otherWidths.map(written).filter((one) => one?.isLikeFile).map((one) => one?.text));
  other.delete(usual.text);
  // Of two that look as the file does, nothing tells which one is meant.
  return other.size === 0 ? usual.text : usual.isLikeFile || other.size > 1 ? undefined : [...other][0];
}

/** What to put at each of the places, or the first one of them where that can't be told, from the beginning of its line. */
export function fittedToPlaces(text: string, places: readonly Place[], edit: Edit): { readonly texts: readonly string[] } | { readonly unclear: Place } {
  const texts: string[] = [];
  let [seen, lineStart] = [0, 0];
  let found: Steps | undefined;
  const steps = (): Steps => (found ??= stepsIn(text));
  for (const place of places) {
    const at = text.slice(seen, place.start).lastIndexOf('\n');
    if (at >= 0) lineStart = seen + at + 1;
    seen = place.start;
    const fitted = fittedTo(text, lineStart, place, edit, steps);
    if (fitted === undefined) return { unclear: { start: lineStart, end: place.end } };
    texts.push(fitted);
  }
  return { texts };
}
