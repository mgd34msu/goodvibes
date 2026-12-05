/**
 * Source-read folding, citation range matching, read merging, and written-path folding.
 */
import { readBodyWithHostEvidence, returnedReadRows } from '../tools/read/observation.js';
import type { ContractTurnRecord, FoldedReads, SourceReadEvidence } from './evidence-types.js';

/** Fold one turn's successful `read` results into `folded`. One pass over that turn only. */
export function foldTurnReads(folded: FoldedReads, turn: ContractTurnRecord): void {
  for (let index = 0; index < turn.toolCalls.length; index++) {
    if (turn.toolCalls[index]!.name !== 'read') continue;
    const result = turn.results[index];
    if (!result?.success || !result.output) continue;
    // The observation of each file travels on the result's host channel; results stored before it carried it in their text.
    const body = readBodyWithHostEvidence(result) as { success?: boolean; files?: unknown[] } | undefined;
    if (body?.success !== true || !Array.isArray(body.files)) continue;
    for (const value of body.files) {
      if (!value || typeof value !== 'object') continue;
      const file = value as { path?: unknown; extract?: unknown; content?: unknown; error?: unknown; binary?: unknown; readObservation?: unknown };
      if (typeof file.path !== 'string' || typeof file.content !== 'string' || file.error || file.binary
        || (file.extract !== 'content' && file.extract !== 'lines')) continue;
      const rows = folded.get(file.path) ?? new Map<number, string>();
      for (const row of returnedReadRows({ content: file.content, readObservation: file.readObservation })) {
        const match = /^[ \t]*(\d+) \|/.exec(row);
        const line = Number(match?.[1]);
        if (match && Number.isSafeInteger(line) && line > 0) rows.set(line, row);
      }
      if (rows.size) folded.set(file.path, rows);
    }
  }
}

function uniquePathAliases(path: string, allPaths: readonly string[]): string[] {
  const aliases = new Set<string>([path]);
  const parts = path.split('/');
  for (let index = 1; index < parts.length; index++) {
    const suffix = parts.slice(index).join('/');
    if (!suffix.includes('/') && !suffix.includes('.')) continue;
    let matches = 0;
    for (const candidate of allPaths) {
      if (candidate === suffix || candidate.endsWith(`/${suffix}`)) matches += 1;
      if (matches > 1) break;
    }
    if (matches === 1) aliases.add(suffix);
  }
  return [...aliases];
}

function parseLineRanges(text: string): [number, number][] {
  const ranges: [number, number][] = [];
  for (const match of text.matchAll(/L?(\d+)(?:\s*[-–]\s*L?(\d+))?/g)) {
    const start = Number(match[1]);
    const end = Number(match[2] ?? match[1]);
    if (Number.isSafeInteger(start) && start > 0 && Number.isSafeInteger(end) && end >= start) {
      ranges.push([start, end]);
    }
  }
  return ranges;
}

export function citedRangesForPath(path: string, allPaths: readonly string[], citationText: string): { readonly ranges: [number, number][]; readonly mentioned: boolean } {
  if (citationText === '') return { ranges: [], mentioned: false };
  const ranges: [number, number][] = [];
  let mentioned = false;
  for (const alias of uniquePathAliases(path, allPaths)) {
    const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pathPattern = new RegExp(`(?<![\\w./-])${escaped}(?![\\w./-])`, 'g');
    for (const match of citationText.matchAll(pathPattern)) {
      mentioned = true;
      const tailStart = (match.index ?? 0) + match[0].length;
      const after = citationText.slice(tailStart, tailStart + 320).split(/\r?\n|\|\s/)[0] ?? '';
      // Direct attachment: path:10-20,30-40 / path#L10-L20 / path` (lines 10-20, 30-40)
      const directColon = /^`?(?::|#L)(\d+(?:[-–]L?\d+)?(?:\s*,\s*L?\d+(?:[-–]L?\d+)?)*)/.exec(after);
      let scanFrom = 0;
      if (directColon) {
        ranges.push(...parseLineRanges(directColon[1]!));
        scanFrom = directColon[0].length;
      } else {
        const directLines = /^`?\s*\(?lines?\s+(\d+(?:\s*[-–]\s*\d+)?(?:\s*,\s*\d+(?:\s*[-–]\s*\d+)?)*)\)?/i.exec(after);
        if (directLines) {
          ranges.push(...parseLineRanges(directLines[1]!));
          scanFrom = directLines[0].length;
        }
      }
      // Follow-on same-sentence/cell references before another file path is named:
      // e.g. "(:396)", "at :415-419", "at 190-210", "(520-524)", "lines 72-92".
      const remainder = after.slice(scanFrom);
      for (const follow of remainder.matchAll(/(?:`?:|\bat\s+`?|\blines?\s+`?|\(`?)(\d+(?:[-–]\d+)?(?:\s*,\s*\d+(?:[-–]\d+)?)*)`?/gi)) {
        const prefix = remainder.slice(0, follow.index ?? 0);
        if (/[A-Za-z0-9_-]+\.[A-Za-z]{1,6}(?::|\b)/.test(prefix)) break;
        ranges.push(...parseLineRanges(follow[1]!));
      }
    }
  }
  return { ranges, mentioned };
}

/** Wide single-range citations (e.g. `App.tsx:161-1748` citing module size) keep head+tail instead of dumping 1,500 lines. */
const WIDE_CITED_RANGE_LINES = 120;
const WIDE_CITED_HEAD_LINES = 35;
const WIDE_CITED_TAIL_LINES = 25;

function lineMatchesCitedRanges(line: number, ranges: readonly (readonly [number, number])[]): boolean {
  for (const [start, end] of ranges) {
    if (line < start || line > end) continue;
    if (end - start + 1 <= WIDE_CITED_RANGE_LINES) return true;
    if (line < start + WIDE_CITED_HEAD_LINES || line > end - WIDE_CITED_TAIL_LINES) return true;
  }
  return false;
}

/** Count complete actual rows with host-bound offsets; retain legacy numbered
 * returns, never requested ranges, file totals or previews. Content is kept for
 * declared reference files and for lines `citationText` cites. */
export function sourceReadsFromFolded(folded: FoldedReads, referencePaths: readonly string[] = [], citationText = ''): SourceReadEvidence[] {
  const references = new Set(referencePaths);
  const allPaths = [...folded.keys()];
  return [...folded].map(([path, rows]) => {
    const lines = [...rows.keys()].sort((a, b) => a - b), returnedRanges: string[] = [];
    for (let index = 0; index < lines.length; index++) {
      const start = lines[index]!;
      let end = start;
      while (lines[index + 1] === end + 1) end = lines[++index]!;
      returnedRanges.push(start === end ? String(start) : `${start}-${end}`);
    }
    const cited = references.has(path) ? { ranges: [], mentioned: false } : citedRangesForPath(path, allPaths, citationText);
    const citedByPathOnly = !references.has(path) && citationText !== '' && cited.ranges.length === 0
      && lines.length <= 160 && cited.mentioned;
    const kept = references.has(path) || citedByPathOnly
      ? lines
      : lines.filter(line => lineMatchesCitedRanges(line, cited.ranges));
    return { path, returnedRanges, returnedLines: lines.length,
      ...(kept.length ? { returnedContent: kept.map(line => rows.get(line)!).join('\n'),
        contentKind: references.has(path) ? 'declared-reference' as const : 'cited-source' as const } : {}) };
  });
}

/** The reads of `turns`, as `sourceReadsFromFolded` reads them. */
export function sourceReadsFromTurns(turns: readonly ContractTurnRecord[], referencePaths: readonly string[] = [], citationText = ''): SourceReadEvidence[] {
  const folded: FoldedReads = new Map();
  for (const turn of turns) foldTurnReads(folded, turn);
  return sourceReadsFromFolded(folded, referencePaths, citationText);
}

/** Merge retained observations with new reads; no prior verdict is carried forward. */
export function mergeSourceReads(previous: readonly SourceReadEvidence[], current: readonly SourceReadEvidence[]): SourceReadEvidence[] {
  const files = new Map<string, { ranges: [number, number][]; content: Map<number, string>; reference: boolean }>();
  for (const read of [...previous, ...current]) {
    if (typeof read.path !== 'string' || !Array.isArray(read.returnedRanges)) throw new Error('Invalid retained source-read evidence');
    const file: { ranges: [number, number][]; content: Map<number, string>; reference: boolean } = files.get(read.path) ?? { ranges: [], content: new Map(), reference: false };
    for (const range of read.returnedRanges) {
      if (typeof range !== 'string') throw new Error('Invalid retained source-read interval');
      const match = /^(\d+)(?:-(\d+))?$/.exec(range);
      const start = Number(match?.[1]), end = Number(match?.[2] ?? match?.[1]);
      if (!Number.isSafeInteger(start) || start < 1 || !Number.isSafeInteger(end) || end < start) throw new Error('Invalid retained source-read interval');
      file.ranges.push([start, end]);
    }
    if (read.returnedContent !== undefined) {
      if (typeof read.returnedContent !== 'string') throw new Error('Invalid retained source-read contents');
      for (const row of read.returnedContent.split('\n')) {
        const match = /^[ \t]*(\d+) \|/.exec(row), line = Number(match?.[1]);
        if (match && file.ranges.some(([start, end]) => line >= start && line <= end)) file.content.set(line, row);
      }
      file.reference ||= read.contentKind === 'declared-reference';
    }
    files.set(read.path, file);
  }
  return [...files].map(([path, file]) => {
    const ranges: [number, number][] = [];
    for (const [start, end] of file.ranges.sort(([a], [b]) => a - b)) {
      const last = ranges.at(-1);
      if (last && start <= last[1] + 1) last[1] = Math.max(last[1], end);
      else ranges.push([start, end]);
    }
    return { path, returnedRanges: ranges.map(([start, end]) => start === end ? String(start) : `${start}-${end}`),
      returnedLines: ranges.reduce((sum, [start, end]) => sum + end - start + 1, 0),
      ...(file.content.size ? { returnedContent: [...file.content].sort(([a], [b]) => a - b).map(([, row]) => row).join('\n'),
        contentKind: file.reference ? 'declared-reference' as const : 'cited-source' as const } : {}) };
  });
}

/** Fold the paths one turn's `write` and `edit` calls named into `paths`, keeping first-seen order. */
export function foldWrittenPaths(paths: Set<string>, turn: ContractTurnRecord): void {
  for (const call of turn.toolCalls) {
    const key = call.name === 'write' ? 'files' : call.name === 'edit' ? 'edits' : null;
    if (key === null) continue;
    const items = Array.isArray(call.arguments[key]) ? (call.arguments[key] as unknown[]) : [];
    for (const item of items) {
      const path = item !== null && typeof item === 'object' ? (item as { path?: unknown }).path : undefined;
      if (typeof path === 'string' && path.length > 0) paths.add(path);
    }
  }
}

/** The paths the turns' `write` and `edit` calls named, in first-seen order. */
export function writtenPaths(turns: readonly ContractTurnRecord[]): string[] {
  const paths = new Set<string>();
  for (const turn of turns) foldWrittenPaths(paths, turn);
  return [...paths];
}
