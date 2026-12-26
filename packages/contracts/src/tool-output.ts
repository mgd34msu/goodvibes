import { z } from 'zod';
import type { AttachmentRecord } from './core-records.ts';

/**
 * What a tool call gave back, whole up to a size limit. Messages and events only carry
 * `ToolOutputInfo`; the text is kept apart from them and fetched when it is shown.
 */

export const ToolOutputInfoSchema = z.object({
  /** `code` is part of a file, `diff` is unified-diff hunks with real line numbers, `text` is anything else. */
  kind: z.enum(['text', 'code', 'diff']),
  lines: z.number().int().nonnegative(),
  /** The file it is from, when it is from one file. */
  path: z.string().optional(),
  /** The line number `code` starts at. */
  firstLine: z.number().int().positive().optional(),
  added: z.number().int().nonnegative().optional(),
  removed: z.number().int().nonnegative().optional(),
});
export type ToolOutputInfo = z.infer<typeof ToolOutputInfoSchema>;

export interface ToolOutput {
  readonly kind: ToolOutputInfo['kind'];
  readonly text: string;
  readonly path?: string | undefined;
  readonly firstLine?: number | undefined;
  /** Pictures and files that came with it. They are attached to the reply the call belongs to. */
  readonly files?: readonly AttachmentRecord[] | undefined;
}

export const MAX_TOOL_OUTPUT_KEPT_CHARS = 256 * 1024;

/** Where to cut a text at or before `at`: at the end of a line when one is near, and never inside of a letter. */
function cutBefore(text: string, at: number, near: number): number {
  const nl = text.lastIndexOf('\n', at);
  if (nl > at - near) return nl;
  const isInsideLetter = /[\uDC00-\uDFFF]/.test(text.charAt(at)) && /[\uD800-\uDBFF]/.test(text.charAt(at - 1));
  return isInsideLetter ? at - 1 : at;
}

/** A text of at most about `maxChars`. A command's end says how it went, so a longer one loses its middle, and says so. */
export function withoutMiddle(text: string, maxChars: number, fate: 'left out' | 'not kept' | 'not shown' = 'left out'): string {
  if (text.length <= maxChars) return text;
  const near = Math.min(4_096, Math.floor(maxChars / 8));
  const head = text.slice(0, cutBefore(text, Math.floor(maxChars * 0.6), near));
  const tail = text.slice(cutBefore(text, text.length - Math.floor(maxChars * 0.4), near)).replace(/^\n/, '');
  const left = text.length - head.length - tail.length;
  return `${head}\n… ${left.toLocaleString('en-US')} characters ${fate} …\n${tail}`;
}

/** Cut an output to what is kept: text loses its middle, code and diffs lose their end. */
export function boundToolOutput(output: ToolOutput): ToolOutput {
  const { text } = output;
  if (text.length <= MAX_TOOL_OUTPUT_KEPT_CHARS) return output;
  return {
    ...output,
    text: output.kind === 'text'
      ? withoutMiddle(text, MAX_TOOL_OUTPUT_KEPT_CHARS, 'not kept')
      : text.slice(0, cutBefore(text, MAX_TOOL_OUTPUT_KEPT_CHARS, 4_096)),
  };
}

export function describeToolOutput(output: ToolOutput): ToolOutputInfo {
  let lines = 0;
  let added = 0;
  let removed = 0;
  if (output.text) {
    const all = output.text.split('\n');
    lines = all.length - (all.at(-1) === '' ? 1 : 0);
    if (output.kind === 'diff') ({ added, removed } = countChanges(all));
  }
  return {
    kind: output.kind,
    lines,
    ...(output.path ? { path: output.path } : {}),
    ...(output.kind === 'code' && output.firstLine ? { firstLine: output.firstLine } : {}),
    ...(output.kind === 'diff' ? { added, removed } : {}),
  };
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

export interface DiffLine {
  readonly kind: 'context' | 'added' | 'removed' | 'hunk' | 'file';
  /** Without its mark. For `file`, the path. */
  readonly text: string;
  readonly oldLine?: number | undefined;
  readonly newLine?: number | undefined;
}

/**
 * Read unified-diff text line by line. Hunk lengths tell a removed `-- x` from a file header. A hunk that has lines and
 * begins at 0 is somewhere in the file, nobody knows where: its lines have no numbers.
 */
export function parseDiffLines(lines: readonly string[]): DiffLine[] {
  const out: DiffLine[] = [];
  let oldLine = Number.NaN;
  let newLine = Number.NaN;
  const known = (line: number): number | undefined => (Number.isNaN(line) ? undefined : line);
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of lines) {
    if (oldLeft > 0 || newLeft > 0) {
      const mark = line[0];
      const text = line.slice(1);
      if (mark === '+') {
        out.push({ kind: 'added', text, newLine: known(newLine) });
        newLine += 1;
        newLeft -= 1;
      } else if (mark === '-') {
        out.push({ kind: 'removed', text, oldLine: known(oldLine) });
        oldLine += 1;
        oldLeft -= 1;
      } else if (mark !== '\\') {
        out.push({ kind: 'context', text, oldLine: known(oldLine), newLine: known(newLine) });
        oldLine += 1;
        newLine += 1;
        oldLeft -= 1;
        newLeft -= 1;
      }
      continue;
    }
    const hunk = HUNK_RE.exec(line);
    if (hunk) {
      oldLine = Number(hunk[1]) || Number.NaN;
      newLine = Number(hunk[3]) || Number.NaN;
      oldLeft = hunk[2] === undefined ? 1 : Number(hunk[2]);
      newLeft = hunk[4] === undefined ? 1 : Number(hunk[4]);
      out.push({ kind: 'hunk', text: '' });
    } else if (line.startsWith('+++ ') || line.startsWith('--- ')) {
      const path = line.slice(4).replace(/\t.*$/, '').replace(/^[ab]\//, '');
      // A deleted file is named by its old side only.
      if (path === '/dev/null') continue;
      if (line.startsWith('+++ ') && out.at(-1)?.kind === 'file') out.pop();
      out.push({ kind: 'file', text: path });
    }
  }
  return out;
}

function countChanges(lines: readonly string[]): { readonly added: number; readonly removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of parseDiffLines(lines)) {
    if (line.kind === 'added') added += 1;
    else if (line.kind === 'removed') removed += 1;
  }
  return { added, removed };
}

/** Past this many changed lines a block of text is shown as replaced instead of compared line by line. */
const MAX_COMPARED_CHANGES = 1_000;

type Step = 'same' | 'removed' | 'added';

/** The shortest way from one list of lines to the other (Myers), or undefined when they differ too much. */
export function compareLines(a: readonly string[], b: readonly string[]): Step[] | undefined {
  const reach = Math.min(a.length + b.length, MAX_COMPARED_CHANGES);
  const offset = reach + 1;
  const furthest = new Int32Array(2 * reach + 3);
  const history: Int32Array[] = [];
  for (let d = 0; d <= reach; d += 1) {
    history.push(furthest.slice(offset - d - 1, offset + d + 2));
    for (let k = -d; k <= d; k += 2) {
      const down = k === -d || (k !== d && furthest[offset + k - 1]! < furthest[offset + k + 1]!);
      let x = down ? furthest[offset + k + 1]! : furthest[offset + k - 1]! + 1;
      while (x < a.length && x - k < b.length && a[x] === b[x - k]) x += 1;
      furthest[offset + k] = x;
      if (x < a.length || x - k < b.length) continue;
      const steps: Step[] = [];
      let atA = a.length;
      let atB = b.length;
      for (let back = d; back >= 0; back -= 1) {
        const row = history[back]!;
        const at = (diagonal: number): number => row[diagonal + back + 1]!;
        const diagonal = atA - atB;
        const cameDown = diagonal === -back || (diagonal !== back && at(diagonal - 1) < at(diagonal + 1));
        const fromA = back === 0 ? 0 : cameDown ? at(diagonal + 1) : at(diagonal - 1);
        const fromB = back === 0 ? 0 : fromA - (cameDown ? diagonal + 1 : diagonal - 1);
        while (atA > fromA && atB > fromB) {
          steps.push('same');
          atA -= 1;
          atB -= 1;
        }
        if (back === 0) break;
        steps.push(cameDown ? 'added' : 'removed');
        atA = fromA;
        atB = fromB;
      }
      return steps.reverse();
    }
  }
  return undefined;
}

/** Changes to one or more files as one output, or undefined when no file has any. */
export function diffOutput(files: ReadonlyArray<{ readonly path: string; readonly hunks: string }>): ToolOutput | undefined {
  const changed = files.flatMap((f) => {
    // Whatever comes before the hunks names the file again.
    const at = f.hunks.search(/^@@ -/m);
    return at < 0 ? [] : [{ path: f.path, hunks: f.hunks.slice(at) }];
  });
  const [first] = changed;
  if (!first) return undefined;
  if (changed.length === 1) return { kind: 'diff', text: first.hunks, ...(first.path ? { path: first.path } : {}) };
  return { kind: 'diff', text: changed.map((f) => `+++ b/${f.path}\n${f.hunks}`).join('\n') };
}

const splitLines = (text: string): string[] => {
  if (text === '') return [];
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
};

/** Unchanged lines kept around each change. */
const CONTEXT_LINES = 3;

/**
 * Unified-diff hunks from one text to another, empty when nothing changed. `firstLine` is where in its file the text
 * starts, 0 when that is not known. `mask` takes out of a whole text what must not be shown, line for line, so a change to just that is still seen.
 */
export function diffText(before: string, after: string, firstLine = 1, mask?: (text: string) => string): string {
  const context = CONTEXT_LINES;
  if (before === after) return '';
  const a = splitLines(before);
  const b = splitLines(after);
  const shownA = mask ? splitLines(mask(before)) : a;
  const shownB = mask ? splitLines(mask(after)) : b;
  if (shownA.length < a.length || shownB.length < b.length) return diffText(shownA.join('\n'), shownB.join('\n'), firstLine);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end += 1;
  const midA = a.slice(start, a.length - end);
  const midB = b.slice(start, b.length - end);
  const steps = compareLines(midA, midB)
    ?? [...midA.map((): Step => 'removed'), ...midB.map((): Step => 'added')];
  const lead = Math.min(context, start);
  const trail = Math.min(context, end);
  const all: Step[] = [
    ...new Array<Step>(lead).fill('same'),
    ...steps,
    ...new Array<Step>(trail).fill('same'),
  ];
  const changed = all.flatMap((step, i) => (step === 'same' ? [] : [i]));
  if (changed.length === 0) return '';

  const out: string[] = [];
  let atA = start - lead;
  let atB = start - lead;
  let at = 0;
  for (let c = 0; c < changed.length;) {
    const from = Math.max(at, changed[c]! - context);
    let last = changed[c]!;
    while (c < changed.length && changed[c]! - last <= context * 2 + 1) {
      last = changed[c]!;
      c += 1;
    }
    const to = Math.min(all.length, last + context + 1);
    // Unchanged lines between two hunks move both sides on.
    atA += from - at;
    atB += from - at;
    const fromA = atA;
    const fromB = atB;
    const body: string[] = [];
    for (at = from; at < to; at += 1) {
      const step = all[at]!;
      if (step === 'added') {
        body.push(`+${shownB[atB]!}`);
        atB += 1;
      } else {
        // The rest of a text can give away what a line is on one side only.
        const isMaskedInB = step === 'same' && shownA[atA] === a[atA];
        body.push(`${step === 'removed' ? '-' : ' '}${isMaskedInB ? shownB[atB]! : shownA[atA]!}`);
        atA += 1;
        if (step === 'same') atB += 1;
      }
    }
    const lenA = atA - fromA;
    const lenB = atB - fromB;
    // A side with no lines names the line before it.
    const at1 = (from0: number, len: number): number => (firstLine === 0 ? 0 : from0 + firstLine - (len > 0 ? 0 : 1));
    out.push(`@@ -${at1(fromA, lenA)},${lenA} +${at1(fromB, lenB)},${lenB} @@`, ...body);
  }
  return out.join('\n');
}
