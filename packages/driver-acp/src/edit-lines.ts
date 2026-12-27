/**
 * Where in its file an edit stands. Most agents report only the text they replaced and the new one, and
 * either may be in the file many times. So the file is read before the step runs: the edit is at the
 * place where the replacement turns that text into the one the file has now.
 */
import { closeSync, fstatSync, openSync, readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { displayPath } from '@goodvibes/driver-core';
import { isGoodVibesDatabaseFile, TO_READ } from '@goodvibes/sandbox';
import { asRecord } from './protocol.ts';

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_FILES_OF_A_STEP = 16;
/** Places tried for the edits of one file before the last one. Each costs a pass over the file. */
const MAX_TRIES = 64;
/** Places of one replacement that are shown. */
const MAX_PLACES = 50;

export interface Edit {
  readonly path: string;
  readonly before: string;
  readonly after: string;
}

/** An agent may leave out the carriage returns of a file that has them. */
const plain = (text: string): string => text.replaceAll('\r\n', '\n');

/** What a file inside the folder holds now. */
function textOf(path: string, cwd: string): string | undefined {
  const full = resolve(cwd, path);
  if (isAbsolute(displayPath(full, cwd)) || isGoodVibesDatabaseFile(full)) return undefined;
  let fd: number | undefined;
  try {
    fd = openSync(full, TO_READ);
    const stat = fstatSync(fd);
    return stat.isFile() && stat.size <= MAX_FILE_BYTES ? plain(readFileSync(fd, 'utf8')) : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** What the files of the steps that still run held before. */
export class FilesBeforeEdits {
  /** By step and full path. */
  private readonly steps = new Map<string, Map<string, string>>();

  constructor(private readonly cwd: string) {}

  /** `isWaiting`: the step has certainly not run, so what was read earlier is read again. */
  read(callId: string, paths: Iterable<string>, isWaiting: boolean): void {
    const known = this.steps.get(callId) ?? new Map<string, string>();
    for (const path of [...paths].slice(0, MAX_FILES_OF_A_STEP)) {
      const full = resolve(this.cwd, path);
      if (known.has(full) && !isWaiting) continue;
      const text = textOf(path, this.cwd);
      if (text !== undefined) known.set(full, text);
    }
    if (known.size > 0) this.steps.set(callId, known);
  }

  of(callId: string, path: string): string | undefined {
    return this.steps.get(callId)?.get(resolve(this.cwd, path));
  }

  /** The step has ended. Others that run find its files as it left them. */
  ended(callId: string): void {
    const files = this.steps.get(callId);
    this.steps.delete(callId);
    for (const path of files?.keys() ?? []) {
      for (const texts of this.steps.values()) {
        const text = texts.has(path) ? textOf(path, this.cwd) : undefined;
        if (text !== undefined) texts.set(path, text);
      }
    }
  }

  clear(): void {
    this.steps.clear();
  }
}

/** Every place where a text begins in another, or for an empty one every place it could be put in. */
function* placesOf(part: string, text: string, from: number, to: number): Generator<number> {
  if (part === '') {
    for (let at = from; at <= to; at += 1) yield at;
    return;
  }
  for (let at = text.indexOf(part, from); at >= 0 && at <= to; at = text.indexOf(part, at + 1)) yield at;
}

function sharedStart(a: string, b: string): number {
  const most = Math.min(a.length, b.length);
  let length = 0;
  while (length < most && a.charCodeAt(length) === b.charCodeAt(length)) length += 1;
  return length;
}

function sharedEnd(a: string, b: string): number {
  const most = Math.min(a.length, b.length);
  let length = 0;
  while (length < most && a.charCodeAt(a.length - 1 - length) === b.charCodeAt(b.length - 1 - length)) length += 1;
  return length;
}

/** The place where this edit alone turns one text into the other. */
function singlePlace({ before, after }: Edit, text: string, now: string): number | undefined {
  if (now.length - text.length !== after.length - before.length) return undefined;
  const last = sharedStart(text, now);
  const first = Math.max(0, text.length - before.length - sharedEnd(text, now));
  let found: number | undefined;
  for (const at of placesOf(before, text, first, last)) {
    if (!now.startsWith(after, at)) continue;
    // A line that is put in beside one like it could be either: the beginning of a line is likelier.
    if (at === 0 || now[at - 1] === '\n') return at;
    found ??= at;
  }
  return found;
}

/** All places of a text, when an edit replaced it everywhere. */
function everyPlace({ before, after }: Edit, text: string): { readonly places: readonly number[]; readonly text: string } | undefined {
  const parts = before === '' ? [] : text.split(before);
  if (parts.length < 3) return undefined;
  const places: number[] = [];
  let at = 0;
  for (const part of parts.slice(0, -1)) {
    at += part.length;
    places.push(at);
    at += before.length;
  }
  return { places, text: parts.join(after) };
}

/** The places in the text each edit found, in order, when the edits one after the other lead to `now`. */
function replay(edits: readonly Edit[], text: string, now: string, tries: { left: number }): ReadonlyArray<readonly number[]> | undefined {
  const [edit, ...others] = edits;
  if (!edit) return text === now ? [] : undefined;
  const everywhere = everyPlace(edit, text);
  if (others.length === 0) {
    const place = singlePlace(edit, text, now);
    if (place !== undefined) return [[place]];
    return everywhere?.text === now ? [everywhere.places] : undefined;
  }
  for (const at of placesOf(edit.before, text, 0, text.length)) {
    if (tries.left <= 0) return undefined;
    tries.left -= 1;
    const rest = replay(others, `${text.slice(0, at)}${edit.after}${text.slice(at + edit.before.length)}`, now, tries);
    if (rest) return [[at], ...rest];
  }
  const rest = everywhere && replay(others, everywhere.text, now, tries);
  return rest ? [everywhere.places, ...rest] : undefined;
}

/** Moves a place by what an edit put in or took out before it. */
function moved(place: number, edit: Edit, places: readonly number[]): number {
  return place + places.filter((at) => at <= place).length * (edit.after.length - edit.before.length);
}

/** The lines, each once, in which these places of a text lie. The places come in order. */
function linesAt(text: string, places: Iterable<number>): readonly number[] {
  const lines = new Set<number>();
  let line = 1;
  let lineEnd = text.indexOf('\n');
  for (const place of places) {
    while (lineEnd >= 0 && lineEnd < place) {
      line += 1;
      lineEnd = text.indexOf('\n', lineEnd + 1);
    }
    lines.add(line);
  }
  return [...lines];
}

/** The lines an agent's edit tool was told to look in, where it says so. */
function toldRange(rawInput: unknown): { readonly first: number; readonly last: number } | undefined {
  const input = asRecord(rawInput);
  const line = (names: readonly string[]): number | undefined => names
    .map((name) => input?.[name])
    .find((value): value is number => Number.isSafeInteger(value) && Number(value) > 0);
  const first = line(['StartLine', 'start_line', 'startLine']);
  return first === undefined ? undefined : { first, last: line(['EndLine', 'end_line', 'endLine']) ?? first };
}

/** The line by nothing but the file as it is now, when only one is possible. */
function lineByNow({ before, after }: Edit, now: string | undefined, rawInput: unknown): readonly number[] {
  if (before === '') return [1];
  const range = toldRange(rawInput);
  if (after === '') {
    // Nothing is left to find. The range still says it when it was exactly what is gone.
    const gone = before.replace(/\n$/, '').split('\n').length;
    return range && range.last - range.first + 1 === gone ? [range.first] : [];
  }
  const said = after.replace(/\n$/, '');
  if (now === undefined || said === '') return [];
  const lines = linesAt(now, placesOf(said, now, 0, now.length));
  const likely = lines.length > 1 && range ? lines.filter((line) => line >= range.first && line <= range.last) : lines;
  return likely.length === 1 ? likely : [];
}

/**
 * For each edit of a step the lines, counted from 1 in the file as it is now, at which it begins. Empty
 * when that cannot be told; several when one edit replaced a text in several places.
 */
export function linesOfEdits(
  edits: readonly Edit[],
  cwd: string,
  rawInput: unknown,
  textBefore: (path: string) => string | undefined,
): ReadonlyArray<readonly number[]> {
  const lines: Array<readonly number[]> = edits.map(() => []);
  for (const path of new Set(edits.map((edit) => edit.path))) {
    const ofFile = edits.flatMap((edit, index) => (
      edit.path === path ? [{ index, path, before: plain(edit.before), after: plain(edit.after) }] : []
    ));
    const now = textOf(path, cwd);
    const text = textBefore(path);
    const found = now === undefined || text === undefined ? undefined : replay(ofFile, text, now, { left: MAX_TRIES });
    ofFile.forEach((edit, i) => {
      lines[edit.index] = found && now !== undefined
        ? linesAt(now, found[i]!.slice(0, MAX_PLACES).map((place, n) => {
          // The places before it in the same edit have moved it too.
          const inItsOwn = place + n * (edit.after.length - edit.before.length);
          return ofFile.slice(i + 1).reduce((at, later, j) => moved(at, later, found[i + 1 + j]!), inItsOwn);
        }))
        : lineByNow(edit, now, rawInput);
    });
  }
  return lines;
}
