import { compareLines } from '@goodvibes/contracts';

export interface UndoEntry {
  readonly path: string;
  /** The file before the change, or null when the change made it. */
  readonly before: Buffer | null;
  /** The file after it: `before` up to `start`, then `added`, then the last `rest` bytes of `before`. */
  readonly after: { readonly start: number; readonly rest: number; readonly added: Buffer } | null;
  readonly afterHash: string;
  /** Memory it takes. */
  readonly bytes: number;
  readonly savedAt: number;
}

const hashOf = (bytes: Uint8Array): string => Bun.hash(bytes).toString(36);

/** Notes a change to a file so that it can be taken back later. Past `maxBytes` only an unchanged file can be restored. */
export function undoEntry(path: string, before: Buffer | null, after: Uint8Array, maxBytes: number): UndoEntry | undefined {
  const size = before?.byteLength ?? 0;
  if (size > maxBytes) return undefined;
  const common = { path, before, afterHash: hashOf(after), savedAt: Date.now() };
  if (!before) return { ...common, after: null, bytes: 0 };
  const shorter = Math.min(size, after.byteLength);
  let start = 0;
  while (start < shorter && before[start] === after[start]) start += 1;
  let rest = 0;
  while (rest < shorter - start && before[size - 1 - rest] === after[after.byteLength - 1 - rest]) rest += 1;
  const added = Buffer.from(after.subarray(start, after.byteLength - rest));
  if (size + added.byteLength > maxBytes) return { ...common, after: null, bytes: size };
  return { ...common, after: { start, rest, added }, bytes: size + added.byteLength };
}

/** True when the file is still as the change left it. */
export const isUnchangedSince = (entry: UndoEntry, now: Uint8Array): boolean => hashOf(now) === entry.afterHash;

/** The file as the change left it, or null when that wasn't kept. */
export function contentAfter({ before, after }: UndoEntry): Buffer | null {
  if (!before || !after) return null;
  return Buffer.concat([before.subarray(0, after.start), after.added, before.subarray(before.byteLength - after.rest)]);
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
export function takeBackChange(before: string, after: string, now: string): string | null {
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
