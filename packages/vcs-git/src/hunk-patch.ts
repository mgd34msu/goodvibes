import { Pace } from '@goodvibes/sandbox';

const ESCAPES: Readonly<Record<string, number>> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };

/** Reads a name that Git put in quotes (`"a/caf\303\251.txt"`), byte for byte. Undefined when it is not written the way Git does it. */
export function unquoteGitName(quoted: string): Buffer | undefined {
  const inner = /^"((?:[^"\\]|\\.)*)"$/s.exec(quoted)?.[1];
  if (inner === undefined) return undefined;
  const parts: Buffer[] = [];
  for (const piece of inner.match(/\\[0-7]{3}|\\.|[^\\]+/gs) ?? []) {
    if (!piece.startsWith('\\')) {
      parts.push(Buffer.from(piece, 'utf8'));
      continue;
    }
    const byte = piece.length === 4 ? Number.parseInt(piece.slice(1), 8) : ESCAPES[piece.slice(1)];
    if (byte === undefined || byte > 255) return undefined;
    parts.push(Buffer.from([byte]));
  }
  return Buffer.concat(parts);
}

export interface PatchName {
  readonly path: string;
  /** `path` as it is in Git. The two differ when the name is not UTF-8. */
  readonly bytes: Buffer;
  /** Git marked where the name ends, so spaces and quotes in it belong to it. */
  readonly exact: boolean;
}

/** The name in a `--- a/…` or `+++ b/…` line: null where there is no file, undefined when it is no such line. */
export function readPatchName(line: string, start: '--- a/' | '+++ b/'): PatchName | null | undefined {
  if (!line.startsWith(start.slice(0, 4))) return undefined;
  const rest = line.slice(4);
  // Behind a name with a space in it Git puts a tab.
  const field = rest.endsWith('\t') ? rest.slice(0, -1) : rest;
  if (field === '/dev/null') return null;
  const quoted = field.startsWith('"');
  const name = quoted ? unquoteGitName(field) : Buffer.from(field, 'utf8');
  if (name?.subarray(0, 2).toString('latin1') !== start.slice(4) || name.length === 2) return undefined;
  const bytes = name.subarray(2);
  return { path: bytes.toString('utf8'), bytes, exact: quoted || field !== rest };
}

/** A name for a `---` or `+++` line, in quotes wherever Git could read it differently without them. */
export function writePatchName(start: 'a/' | 'b/', { path, bytes }: PatchName): string {
  if (!/[\s"\\\x00-\x1f\x7f\ufffd]/.test(path)) return `${start}${path}`;
  const escaped = bytes.toString('latin1').replace(/["\\\x00-\x1f\x7f-\xff]/g, (c) =>
    c === '"' || c === '\\' ? `\\${c}` : `\\${c.charCodeAt(0).toString(8).padStart(3, '0')}`);
  return `"${start}${escaped}"`;
}

/** Where a change is and how many lines it has, in the old and the new version. With no lines, it is the line in front of it that is named. */
export interface HunkPlace {
  readonly oldStart: number;
  readonly oldCount: number;
  readonly newStart: number;
  readonly newCount: number;
}

/** Reads a `@@` line. What follows the numbers is only there to be read. */
function readPlace(line: string): HunkPlace | undefined {
  const [found, oldStart, oldCount = '1', newStart, newCount = '1'] = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line) ?? [];
  return found === undefined
    ? undefined
    : { oldStart: Number(oldStart), oldCount: Number(oldCount), newStart: Number(newStart), newCount: Number(newCount) };
}

export function writePlace({ oldStart, oldCount, newStart, newCount }: HunkPlace): string {
  return `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`;
}

/**
 * The place of a change that is made without those in front of it. Git begins to look at the number of the version that comes out,
 * which counts the others in, and in a file whose lines repeat it would find others that are the same.
 */
export function placeAlone(place: HunkPlace, isBack: boolean): HunkPlace {
  const [start, count, otherCount] = isBack ? [place.newStart, place.newCount, place.oldCount] : [place.oldStart, place.oldCount, place.newCount];
  const before = count === 0 ? start : start - 1;
  const other = otherCount === 0 ? before : before + 1;
  return isBack ? { ...place, oldStart: other } : { ...place, newStart: other };
}

const NO_NEW_LINE = '\\ No newline at end of file';

/** One change of one file, as an app has sent it back. */
export interface PickedHunk {
  readonly oldName: PatchName | null;
  readonly newName: PatchName | null;
  readonly place: HunkPlace;
  /** Its lines, as far as the app has them. */
  readonly shown: string;
  /** Its `@@` line counts more lines than those. */
  readonly isCut: boolean;
}

/** Reads what an app has sent. Throws when it is anything else than one change of one file. */
export async function readPickedHunk(patch: string): Promise<PickedHunk> {
  // A header with a Windows line end means that all of the patch was turned into such lines. Otherwise they are the file's own.
  const text = /^[^\n]*\r\n/.test(patch) ? patch.replace(/\r\n/g, '\n') : patch;
  let at = 0;
  const nextLine = (): string => {
    const end = text.indexOf('\n', at);
    const line = text.slice(at, end < 0 ? text.length : end);
    at = end < 0 ? text.length : end + 1;
    return line;
  };
  // Strip optional leading `diff --git ...` / `index ...` metadata ONLY if produced by plain `git diff`, never extended mode/rename/binary headers
  let line = nextLine();
  if (line.startsWith('diff --git ')) line = nextLine();
  if (line.startsWith('index ')) line = nextLine();
  const oldName = readPatchName(line, '--- a/');
  const newName = readPatchName(nextLine(), '+++ b/');
  if (oldName === undefined || newName === undefined) {
    throw new Error('Hunk patch must begin with valid --- / +++ single-file headers');
  }
  const place = readPlace(nextLine());
  if (place === undefined) {
    throw new Error('Hunk patch must contain a valid @@ unified hunk header');
  }
  let end = text.length;
  while (end > at && text[end - 1] === '\n') end -= 1;
  let [oldLines, newLines] = [place.oldCount, place.newCount];
  const pace = new Pace();
  let read = 0;
  for (let from = at; from < end; from = text.indexOf('\n', from) + 1 || end) {
    const mark = text[from];
    if (mark !== ' ' && mark !== '+' && mark !== '-' && !(text.startsWith(NO_NEW_LINE, from) && '\n'.startsWith(text.charAt(from + NO_NEW_LINE.length)))) {
      throw new Error('Hunk patch contains invalid or multi-hunk/header line');
    }
    if (mark === ' ' || mark === '-') oldLines -= 1;
    if (mark === ' ' || mark === '+') newLines -= 1;
    read += 1;
    if (read % 1_000 === 0 && pace.isDue()) await pace.rest();
  }
  const isCut = oldLines > 0 || newLines > 0;
  if (at >= end && !isCut) {
    throw new Error('Hunk patch body cannot be empty');
  }
  return { oldName, newName, place, shown: text.slice(at, end), isCut };
}

const NEW_LINE = 0x0a;
/** What Git puts in front of the lines of a change: a space, a plus, a minus or a backslash. */
const MARKS: ReadonlySet<number | undefined> = new Set([0x20, 0x2b, 0x2d, 0x5c]);

const isSameName = (a: PatchName | null | undefined, b: PatchName | null): boolean => (a && b ? a.bytes.equals(b.bytes) : a === b);

/** The lines that a change needs to find in the file, as it was before it or, when it is taken out again, after it. */
export async function linesNeeded(shown: string, isBack: boolean): Promise<Buffer> {
  const own = isBack ? '+' : '-';
  const lines: string[] = [];
  const pace = new Pace();
  let isLastNeeded = false;
  for (let from = 0; from < shown.length;) {
    const end = shown.indexOf('\n', from) + 1 || shown.length;
    if (shown[from] === '\\') {
      if (isLastNeeded) lines.push(lines.pop()!.slice(0, -1));
    } else {
      isLastNeeded = shown[from] === ' ' || shown[from] === own;
      if (isLastNeeded) lines.push(`${shown.slice(from + 1, end)}${shown[end - 1] === '\n' ? '' : '\n'}`);
    }
    from = end;
    if (lines.length % 1_000 === 0 && pace.isDue()) await pace.rest();
  }
  return Buffer.from(lines.join(''), 'utf8');
}

/** The number of the line at which these lines stand in the file: `wanted` when they are there, otherwise that of the only place that has them. */
export async function findLines(file: Buffer, lines: Buffer, wanted: number): Promise<number | undefined> {
  const isToItsEnd = lines.at(-1) !== NEW_LINE;
  const pace = new Pace();
  let [line, at] = [1, 0];
  let [other, isInMore]: [number | undefined, boolean] = [undefined, false];
  for (let hit = file.indexOf(lines); hit >= 0; hit = file.indexOf(lines, hit + 1)) {
    if ((hit > 0 && file[hit - 1] !== NEW_LINE) || (isToItsEnd && hit + lines.length !== file.length)) continue;
    while (at < hit) {
      at = file.indexOf(NEW_LINE, at) + 1;
      line += 1;
      if (line % 1_000 === 0 && pace.isDue()) await pace.rest();
    }
    if (line === wanted) return line;
    isInMore ||= other !== undefined;
    other = line;
  }
  return isInMore ? undefined : other;
}

/** Collects all of a file from a comparison with nothing, where each of its lines is an added one, as it comes. */
export class WholeFile {
  private readonly pieces: Buffer[] = [];
  /** The beginning of a line that is read once all of it is there. */
  private rest: Buffer = Buffer.alloc(0);
  private isInLine = false;
  private isFile = false;
  private isInText = false;
  private isWithoutEnd = false;

  constructor(private readonly name: PatchName) {}

  take(piece: Uint8Array): void {
    const bytes = Buffer.concat([this.rest, piece]);
    const text = Buffer.allocUnsafe(bytes.length);
    let size = 0;
    let at = 0;
    while (at < bytes.length) {
      const end = bytes.indexOf(NEW_LINE, at);
      const next = end < 0 ? bytes.length : end + 1;
      if (this.isInLine || (this.isInText && bytes[at] === 0x2b)) {
        if (this.isFile) size += bytes.copy(text, size, this.isInLine ? at : at + 1, next);
        this.isInLine = end < 0;
      } else if (end < 0) {
        break;
      } else {
        this.read(bytes.toString('utf8', at, end));
      }
      at = next;
    }
    if (size > 0) this.pieces.push(text.subarray(0, size));
    this.rest = bytes.subarray(at);
  }

  /** The file, when all has come that Git writes. */
  end(): Buffer {
    const all = Buffer.concat(this.pieces);
    return this.isWithoutEnd ? all.subarray(0, -1) : all;
  }

  private read(line: string): void {
    if (line.startsWith('\\')) this.isWithoutEnd ||= this.isFile;
    else if (line.startsWith('@@')) this.isInText = true;
    else if (line.startsWith('+++ ')) this.isFile = isSameName(readPatchName(line, '+++ b/'), this.name);
    else if (line.startsWith('diff --')) this.isInText = this.isFile = false;
  }
}

export interface FoundHunk {
  readonly place: HunkPlace;
  /** Its lines with their ends, in pieces of any length: put together, 100 MB would hold everything else up. */
  readonly pieces: readonly Buffer[];
}

/**
 * Looks a change up in what Git writes, byte for byte, as it comes. Text that is not UTF-8 is damaged on its way to the screen
 * and back, and of a very long change an app has only the beginning. So the change that was picked is found by what the app has
 * of it, and taken from here instead.
 */
export class HunkFinder {
  /** The change, at the place where it was picked. */
  private found: FoundHunk | undefined;
  /** The same lines at other places. */
  readonly elsewhere: FoundHunk[] = [];
  /** The beginning of a line that is read once all of it is there. */
  private rest: Buffer = Buffer.alloc(0);
  /** What comes next goes on with a line of which only the beginning counts. */
  private isInLine = false;
  /** Among the lines that name a file, before its first change. */
  private isAtNames = false;
  private isOldName = false;
  private isFile = false;
  /** What there is of a change that has as many lines as the one that was picked. */
  private kept: { readonly place: HunkPlace; readonly pieces: Buffer[] } | undefined;

  /** `by` is the version that is the same in this comparison and in the one where the change was picked. */
  constructor(private readonly picked: PickedHunk, private readonly by: 'oldStart' | 'newStart') {}

  take(piece: Uint8Array): void {
    if (this.found) return;
    const bytes = Buffer.concat([this.rest, piece]);
    let from = 0;
    let at = 0;
    while (at < bytes.length) {
      const end = bytes.indexOf(NEW_LINE, at);
      if (!this.isInLine && (this.isAtNames || !MARKS.has(bytes[at]))) {
        this.kept?.pieces.push(bytes.subarray(from, at));
        this.compare();
        if (this.found || end < 0) break;
        this.read(bytes.toString('utf8', at, end));
        from = end + 1;
      }
      this.isInLine = end < 0;
      at = end < 0 ? bytes.length : end + 1;
    }
    this.kept?.pieces.push(bytes.subarray(from, at));
    this.rest = bytes.subarray(at);
  }

  /** The change, when all has come that Git writes. Undefined when it isn't at its place. */
  end(): FoundHunk | undefined {
    this.compare();
    return this.found;
  }

  private read(line: string): void {
    const { oldName, newName, place } = this.picked;
    if (line.startsWith('diff --')) {
      this.isAtNames = true;
      this.isFile = false;
    } else if (line.startsWith('@@')) {
      this.isAtNames = false;
      const here = this.isFile ? readPlace(line) : undefined;
      if (here?.oldCount === place.oldCount && here.newCount === place.newCount) this.kept = { place: here, pieces: [] };
    } else if (line.startsWith('--- ')) {
      this.isOldName = isSameName(readPatchName(line, '--- a/'), oldName);
    } else if (line.startsWith('+++ ')) {
      // The new name is the one that is staged and in the folder, whatever is compared. The old one can be another in each comparison.
      this.isFile = isSameName(readPatchName(line, '+++ b/'), newName) && (newName !== null || this.isOldName);
    }
  }

  private compare(): void {
    if (!this.kept) return;
    const { shown, isCut, place: wanted } = this.picked;
    const kept = this.kept;
    this.kept = undefined;
    const length = kept.pieces.reduce((sum, piece) => sum + piece.length, 0);
    // No character has more bytes in the file than in what was sent, where a damaged one has three.
    const text = new TextDecoder().decode(Buffer.concat(kept.pieces, isCut ? Math.min(length, Buffer.byteLength(shown) + 1) : length));
    if (isCut ? shown !== '' && !text.startsWith(`${shown}\n`) : text !== `${shown}\n`) return;
    if (kept.place[this.by] === wanted[this.by]) this.found = kept;
    else this.elsewhere.push(kept);
  }
}
