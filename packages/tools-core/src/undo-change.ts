import { compareLines } from '@goodvibes/contracts';
import { freeMemory } from '@goodvibes/sandbox';
import { decodeFileText, type FileText } from './file-text.ts';

type Bytes = Uint8Array<ArrayBuffer>;

/** Where a change of a file is: behind the first `start` bytes and before the last `rest`, which are the same as before. */
export interface PlaceOfChange {
  readonly start: number;
  readonly rest: number;
}

/** What is needed to take a change of a file back, also when the file is changed further. */
export interface KeptChange extends PlaceOfChange {
  /** The whole file, as it was. */
  readonly before: Bytes;
  /** What is in this place instead. */
  readonly added: Bytes;
  readonly beforeHash: string;
  readonly afterHash: string;
}

/** Nothing is kept for a file that the change made, and for one that was too large to be looked at before it was replaced. */
export type NotedChange = KeptChange | 'made' | 'unseen';

export const hashOf = (bytes: Uint8Array): string => Bun.hash(bytes).toString(36);

export function keptChange(before: Bytes, after: Bytes, { start, rest }: PlaceOfChange): KeptChange {
  return { start, rest, before, added: after.slice(start, after.byteLength - rest), beforeHash: hashOf(before), afterHash: hashOf(after) };
}

/** A file as pieces that stand one behind the other. A long one is only put together where nobody waits for that. */
export type FileInPieces = readonly Bytes[];

function partOf(file: FileInPieces, from: number, to: number): Bytes[] {
  let at = 0;
  return file.flatMap((piece) => {
    const part = piece.subarray(Math.max(0, from - at), Math.max(0, to - at));
    at += piece.byteLength;
    return part.byteLength > 0 ? [part] : [];
  });
}

/** The same file with something else in this place. */
export function changedAt(file: FileInPieces, { start, rest }: PlaceOfChange, put: Bytes): FileInPieces {
  const length = file.reduce((sum, { byteLength }) => sum + byteLength, 0);
  return [...partOf(file, 0, start), put, ...partOf(file, length - rest, length)];
}

const whole = (file: FileInPieces): Bytes => (file.length === 1 ? file[0]! : Buffer.concat(file));

/** A change that is to be taken back. */
export interface ChangeToTakeBack extends PlaceOfChange {
  /** The file as it was. */
  readonly before: FileInPieces;
  readonly added: Bytes;
  /** The file is as the change left it. */
  readonly isLast: boolean;
}

/** In a longer file the place of a change is looked for first. Comparing the lines takes so many times its size in memory. */
const LONG_FILE_BYTES = 8 * 1024 * 1024;
const COPIES_TO_COMPARE = 14;
/** This much on both sides of a change is enough to find it again, or else no amount is. */
const MOST_AROUND = 4096;

const asBuffer = (bytes: Uint8Array): Buffer => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** How often these bytes are in there, counted up to two. */
function timesIn(all: Buffer, wanted: Uint8Array): number {
  const first = all.indexOf(wanted);
  return first < 0 ? 0 : all.includes(wanted, first + 1) ? 2 : 1;
}

/** The file as it is `now` without a change, when what the change put in stands there with the same around it, and only once. */
function withoutPlace(now: Bytes, after: Bytes, { start, rest }: PlaceOfChange, removed: Bytes): Bytes | undefined {
  const end = after.byteLength - rest;
  for (let size = 64; size <= MOST_AROUND; size *= 4) {
    const from = Math.max(0, start - size);
    const place = after.subarray(from, end + size);
    if (timesIn(asBuffer(after), place) > 1) continue;
    if (timesIn(asBuffer(now), place) !== 1) return undefined;
    const at = asBuffer(now).indexOf(place) + start - from;
    return Buffer.concat([now.subarray(0, at), removed, now.subarray(at + end - start)]);
  }
  return undefined;
}

/** What a file is again without a change, or why that can't be told. `isLater`: it was changed further since, and that stays. */
export type TakenBack = { readonly content: Bytes | FileText; readonly isLater: boolean } | 'mixed' | 'no room';

/** Takes a change out of a file as it is `now`. Without that the file is gone. */
export function takeBack({ start, rest, before, added, isLast }: ChangeToTakeBack, now: Bytes | undefined): TakenBack {
  const earlier = whole(before);
  if (!now || isLast) return { content: earlier, isLater: false };
  const after = whole(changedAt([earlier], { start, rest }, added));
  if (after.byteLength > LONG_FILE_BYTES) {
    const content = withoutPlace(now, after, { start, rest }, earlier.subarray(start, earlier.byteLength - rest));
    if (content) return { content, isLater: true };
    if (after.byteLength * COPIES_TO_COMPARE > freeMemory()) return 'no room';
  }
  const { text, encoding } = decodeFileText(now);
  const merged = takeBackChange(decodeFileText(earlier).text, decodeFileText(after).text, text);
  return merged === null ? 'mixed' : { content: { text: merged, encoding }, isLater: true };
}

/** How much two texts of these lengths have in common at their beginnings, and at their ends behind that. `isSame`: from there on, and so much of them. */
export function commonEnds(a: number, b: number, isSame: (inA: number, inB: number, size: number) => boolean): PlaceOfChange {
  const shorter = Math.min(a, b);
  // Much is compared at once, which takes no time, and then less and less where it is not the same.
  const sizes = [65_536, 4_096, 256, 16, 1];
  let [start, rest] = [0, 0];
  for (const size of sizes) while (start + size <= shorter && isSame(start, start, size)) start += size;
  for (const size of sizes) while (rest + size <= shorter - start && isSame(a - rest - size, b - rest - size, size)) rest += size;
  return { start, rest };
}

export const commonEndsOfTexts = (a: string, b: string): PlaceOfChange =>
  commonEnds(a.length, b.length, (inA, inB, size) => a.slice(inA, inA + size) === b.slice(inB, inB + size));

/** Lines `from` up to `to` replaced with others. With `from` equal to `to` lines are only added there. */
interface Replacement {
  readonly from: number;
  readonly to: number;
  readonly lines: readonly string[];
}

function replacements(a: readonly string[], b: readonly string[]): Replacement[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end += 1;
  const midA = a.slice(start, a.length - end);
  const midB = b.slice(start, b.length - end);
  if (midA.length === 0 && midB.length === 0) return [];
  const steps = compareLines(midA, midB);
  if (!steps) return [{ from: start, to: start + midA.length, lines: midB }];
  const out: Replacement[] = [];
  let atA = 0;
  let atB = 0;
  for (let i = 0; i < steps.length;) {
    if (steps[i] === 'same') {
      atA += 1;
      atB += 1;
      i += 1;
      continue;
    }
    const fromA = atA;
    const fromB = atB;
    for (; i < steps.length && steps[i] !== 'same'; i += 1) {
      if (steps[i] === 'removed') atA += 1;
      else atB += 1;
    }
    out.push({ from: start + fromA, to: start + atA, lines: midB.slice(fromB, atB) });
  }
  return out;
}

function overlap(a: Replacement, b: Replacement): boolean {
  const aAdds = a.from === a.to;
  const bAdds = b.from === b.to;
  if (aAdds && bAdds) return a.from === b.from;
  if (aAdds) return b.from < a.from && a.from < b.to;
  if (bAdds) return a.from < b.from && b.from < a.to;
  return a.from < b.to && b.from < a.to;
}

/**
 * Takes the change from `before` to `after` out of `now`, which has been changed further since then, and keeps those
 * later changes. Returns null when they concern the same lines.
 */
function takeBackChange(before: string, after: string, now: string): string | null {
  // Only the lines between what all three have in common are looked at, as the file can be long.
  const [undone, further] = [commonEndsOfTexts(after, before), commonEndsOfTexts(after, now)];
  const [start, end] = [Math.min(undone.start, further.start), after.length - Math.min(undone.rest, further.rest)];
  const from = start === 0 ? 0 : after.lastIndexOf('\n', start - 1) + 1;
  const rest = after.length - ((after.indexOf('\n', end) + 1) || after.length);
  const linesOf = (text: string): string[] => text.slice(from, text.length - rest).split('\n');
  const afterLines = linesOf(after);
  const undo = replacements(afterLines, linesOf(before));
  const later = replacements(afterLines, linesOf(now));
  if (undo.some((u) => later.some((l) => overlap(u, l)))) return null;
  const all = [...undo, ...later].sort((x, y) => x.from - y.from || x.to - y.to);
  const out: string[] = [];
  let at = 0;
  for (const change of all) {
    for (; at < change.from; at += 1) out.push(afterLines[at] ?? '');
    for (const line of change.lines) out.push(line);
    at = change.to;
  }
  for (; at < afterLines.length; at += 1) out.push(afterLines[at] ?? '');
  return `${now.slice(0, from)}${out.join('\n')}${now.slice(now.length - rest)}`;
}
