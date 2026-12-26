import { compareLines } from '@goodvibes/contracts';
import { decodeFileText, type FileText } from './file-text.ts';

type Bytes = Uint8Array<ArrayBuffer>;

/** Where a change of a file is: behind the first `start` bytes and before the last `rest`, which are the same as before. */
export interface PlaceOfChange {
  readonly start: number;
  readonly rest: number;
}

/** What a change of a file took out of it, and what else is needed to take it back when the file is changed further. */
export interface KeptChange extends PlaceOfChange {
  readonly removed: Bytes;
  readonly afterHash: string;
  /** Memory it takes. */
  readonly bytes: number;
  readonly added?: Bytes | undefined;
  /** The whole file, if it isn't large. */
  readonly before?: Bytes | undefined;
  /** What stands above and below the change in a large file, so much of it that no other place there is like it. */
  readonly around?: { readonly above: Bytes; readonly below: Bytes } | undefined;
}

export interface UndoEntry {
  readonly path: string;
  /** Not kept for a file that the change made, and where it took out more than the memory for it holds. */
  readonly change: KeptChange | 'made' | 'too large';
  readonly bytes: number;
}

const hashOf = (bytes: Uint8Array): string => Bun.hash(bytes).toString(36);
const asBuffer = (bytes: Uint8Array): Buffer => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** How often these bytes are in there, counted up to two. */
function timesIn(all: Buffer, wanted: Uint8Array): number {
  const first = all.indexOf(wanted);
  return first < 0 ? 0 : all.includes(wanted, first + 1) ? 2 : 1;
}

/** This much on both sides of a change is enough to find it again, or else no amount is. */
const MOST_AROUND = 4096;

function aroundChange(after: Bytes, { start, rest }: PlaceOfChange): KeptChange['around'] {
  const end = after.byteLength - rest;
  for (let size = 64; size <= MOST_AROUND; size *= 4) {
    const [from, to] = [Math.max(0, start - size), Math.min(after.byteLength, end + size)];
    if (timesIn(asBuffer(after), after.subarray(from, to)) === 1) return { above: after.slice(from, start), below: after.slice(end, to) };
  }
  return undefined;
}

/** What to keep of a change so that it can be taken back later, within `maxBytes` of memory. */
export function keptChange(before: Bytes, after: Bytes, place: PlaceOfChange, maxBytes: number): KeptChange | 'too large' {
  const { start, rest } = place;
  const removed = before.subarray(start, before.byteLength - rest);
  const added = after.slice(start, after.byteLength - rest);
  const common = { start, rest, afterHash: hashOf(after) };
  if (before.byteLength + added.byteLength <= maxBytes) return { ...common, removed, added, before, bytes: before.byteLength + added.byteLength };
  if (removed.byteLength > maxBytes) return 'too large';
  const around = removed.byteLength + added.byteLength + 2 * MOST_AROUND > maxBytes ? undefined : aroundChange(after, place);
  const others = around ? { added, around } : {};
  return { ...common, removed: removed.slice(), ...others, bytes: removed.byteLength + (around ? added.byteLength + 2 * MOST_AROUND : 0) };
}

/** What a file is again without a change, or why that can't be told. `isLater`: it was changed further since, and that stays. */
export type TakenBack = { readonly content: Bytes | FileText; readonly isLater: boolean } | 'gone' | 'mixed';

/** Takes a change out of a file as it is `now`, if it is still there. */
export function takeBack({ start, rest, removed, added, before, around, afterHash }: KeptChange, now: Bytes | undefined): TakenBack {
  if (!now) return before ? { content: before, isLater: false } : 'gone';
  const inPlaceOf = (from: number, to: number): Bytes => Buffer.concat([now.subarray(0, from), removed, now.subarray(to)]);
  if (hashOf(now) === afterHash) return { content: inPlaceOf(start, now.byteLength - rest), isLater: false };
  if (before && added) {
    const after = Buffer.concat([before.subarray(0, start), added, before.subarray(before.byteLength - rest)]);
    const { text, encoding } = decodeFileText(now);
    const merged = takeBackChange(decodeFileText(before).text, decodeFileText(after).text, text);
    return merged === null ? 'mixed' : { content: { text: merged, encoding }, isLater: true };
  }
  if (!added || !around) return 'mixed';
  const wanted = Buffer.concat([around.above, added, around.below]);
  if (timesIn(asBuffer(now), wanted) !== 1) return 'mixed';
  const from = asBuffer(now).indexOf(wanted) + around.above.byteLength;
  return { content: inPlaceOf(from, from + added.byteLength), isLater: true };
}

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
  const afterLines = after.split('\n');
  const undo = replacements(afterLines, before.split('\n'));
  const later = replacements(afterLines, now.split('\n'));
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
  return out.join('\n');
}
