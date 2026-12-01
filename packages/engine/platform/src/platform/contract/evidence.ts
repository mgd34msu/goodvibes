/**
 * A unit's evidence: what Jev
 * reads when it checks the unit. The diff of the paths the unit touched, the
 * claim verification and gate results (at the triggers that run them), the
 * agent's complete output and the commands it ran.
 *
 * Where the diff comes from:
 * - In git (the unit's item worktree in worktree mode, the project root in
 *   shared mode): paths whose exact local source differs from the unit's
 *   baseline (taken in that tree when its agent was spawned), that are new, or
 *   that commits since the baseline changed, each diffed against the baseline
 *   HEAD, or shown whole when git has no diff for it. The agent's work is
 *   uncommitted until the unit passes, so the item branch's commits alone
 *   would show none of it.
 * - Outside git: the paths the unit's write and edit calls named, with their
 *   current text.
 *
 * Everything here is collection and arithmetic over sizes; no judgment.
 */
import { isAbsolute, join, relative } from 'node:path';
import { estimateTokens, type JsonValue } from '@goodvibes/judgment';
import { GitService } from '../git/service.js';
import { lstat, readFile, readlink } from 'node:fs/promises';
import { readDirtyTreePaths } from '../orchestration/dirty-guard.js';
import { isOrdinaryProjectPath } from '../orchestration/dirty-file-observation.js';
import { assertBaselineExecutionRootCurrent, baselineChangedPaths } from './tree-baseline.js';
import { readNativePrivateReceiptArchives, verifyPrivateReceiptPreservation } from './private-read-receipts.js';
import { compareJsonReadReferences, compareReadReferences } from './read-reference-comparison.js';
import { commandObservation } from './command-observation.js';
import { acceptedResearchIds } from './accepted-research.js';
import { currentFileObservationsAsync } from './current-file-observations.js';
import { assignedReviewPaths, reviewProjectPath, reviewInventoryObservationAsync } from './review-inventory.js';
import { projectCheckEvidence } from './check-evidence-projection.js';
import { ownerEvidenceForModel } from './owner-evidence.js';
export { currentFileObservations } from './current-file-observations.js';
import { parseCompletionReport } from '../agents/completion-report.js';
import { readBodyWithHostEvidence, returnedReadRows } from '../tools/read/observation.js';
import { compactJsonReference } from './json-reference.js';
import type { ToolResult } from '../types/tools.js';
import { summarizeError } from '../utils/error-display.js';
import { logger } from '../utils/logger.js';
import type { CompletionReport } from '../agents/completion-report.js';
import { verifyUnitClaims, type ClaimVerificationResult } from './claims.js';
import type { ContractConfigReader } from './config.js';
import { gateEventSummary, runContractGates, type QualityGateResult } from './gates.js';
import type { CheckTrigger, ContractUnit, ContractView } from './types.js';
import type { RuntimeEventBus } from '../runtime/events/index.js';

// Kept as compatibility exports; evidence collection no longer discards content.
/** @deprecated No application evidence budget. Provider context limits apply. */
export const EVIDENCE_TOKEN_BUDGET = Number.POSITIVE_INFINITY;
/** @deprecated Full output is retained. */
export const OUTPUT_CAP_CHARS = Number.POSITIVE_INFINITY;
/** @deprecated Full gate output is retained. */
export const GATE_OUTPUT_CAP_CHARS = Number.POSITIVE_INFINITY;
/** @deprecated Full diffs are retained. */
export const DIFF_FILE_CAP_CHARS = Number.POSITIVE_INFINITY;
/** @deprecated Full command output is retained. */
export const COMMAND_HEAD_LINES = Number.POSITIVE_INFINITY;
/** @deprecated Full command lines are retained. */
export const COMMAND_LINE_CAP_CHARS = Number.POSITIVE_INFINITY;
/** @deprecated All commands are retained. */
export const MAX_COMMANDS = Number.POSITIVE_INFINITY;
/** @deprecated All paths are retained. */
export const MAX_LISTED_PATHS = Number.POSITIVE_INFINITY;

// ── Shapes ────────────────────────────────────────────────────────────────────

/** One turn of a contract-bound agent, as the turn-end hook sees it (design 4.1). */
export interface ContractTurnRecord {
  readonly turn: number;
  readonly toolCalls: readonly { readonly name: string; readonly arguments: Record<string, unknown> }[];
  /** One result per tool call, in the same order. */
  readonly results: readonly ToolResult[];
  readonly assistantText: string;
}

export interface EvidenceCommand {
  readonly command: string;
  readonly success: boolean;
  /** Complete command output. */
  readonly head: string;
}

/** One observed execution, identified by its host agent and tool result. */
export interface CommandExecutionReceipt extends EvidenceCommand {
  readonly agentId: string;
  readonly turn: number;
  readonly callIndex: number;
  readonly callId: string;
}

/** One changed path and its full diff (or text, for a new file or outside git). */
export interface FileChange {
  readonly path: string;
  readonly diff: string;
}

/** Captured read scope and selected returned text; scope alone proves no review quality. */
export interface SourceReadEvidence {
  readonly path: string;
  readonly returnedRanges: readonly string[];
  readonly returnedLines: number;
  /** Actual returned text of a declared reference input, when needed by a read-only unit. */
  readonly returnedContent?: string;
  readonly contentKind?: 'declared-reference' | 'cited-source';
}

export interface UnitEvidence {
  readonly orchestration?: JsonValue;
  readonly sourceReads?: readonly SourceReadEvidence[];
  /** record.fullOutput at completion; the last assistant text mid-run. */
  readonly output: string;
  readonly changedPaths: readonly string[];
  /** Complete collected evidence. */
  readonly diff: string;
  /** Paths whose diff did not fit. */
  readonly omitted: readonly string[];
  readonly claims?: ClaimVerificationResult | undefined;
  readonly gates?: readonly QualityGateResult[] | undefined;
  readonly commands: readonly EvidenceCommand[];
}

/** Evidence before trimming. */
export interface RawUnitEvidence {
  readonly orchestration?: JsonValue;
  readonly sourceReads?: readonly SourceReadEvidence[];
  readonly output: string;
  readonly changes: readonly FileChange[];
  readonly claims?: ClaimVerificationResult | undefined;
  readonly gates?: readonly QualityGateResult[] | undefined;
  readonly commands: readonly EvidenceCommand[];
}

// ── Commands and written paths from the agent's turns (fixed tool formats) ─────

/**
 * A unit's reads, folded as each turn arrives: every returned row once, by
 * file and line. The raw turn (its tool arguments and complete results) is not
 * kept, so memory follows the distinct lines read, not the number of turns,
 * and a check reads these rows instead of re-parsing every earlier turn.
 */
export type FoldedReads = Map<string, Map<number, string>>;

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

function citedRangesForPath(path: string, allPaths: readonly string[], citationText: string): { readonly ranges: [number, number][]; readonly mentioned: boolean } {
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

function commandText(item: unknown): string | null {
  if (item === null || typeof item !== 'object') return null;
  const { cmd, cmd_base64: encoded } = item as { cmd?: unknown; cmd_base64?: unknown };
  if (typeof cmd === 'string') return cmd;
  if (typeof encoded === 'string') return Buffer.from(encoded, 'base64').toString('utf-8');
  return null;
}

function capLine(text: string): string {
  return text.length <= COMMAND_LINE_CAP_CHARS ? text : `${text.slice(0, COMMAND_LINE_CAP_CHARS)}...`;
}

/** The first COMMAND_HEAD_LINES lines of `text`, each capped. */
export function headLines(text: string, count = COMMAND_HEAD_LINES): string {
  return text.split('\n').slice(0, count).map(capLine).join('\n');
}

/** Read-only inspection tools whose outputs substantiate discovery, count, and search claims. */
const INSPECTION_EVIDENCE_TOOLS: ReadonlySet<string> = new Set(['find', 'analyze', 'repo_map', 'inspect', 'symbols', 'outline']);
/** Keep inspection receipts concise so check states stay inside Jev's 32k normal-context window. */
const INSPECTION_OUTPUT_CAP_CHARS = 4_500;
/** Structural `read` extraction modes that `foldTurnReads` does not store as verbatim source lines. */
const STRUCTURAL_READ_EXTRACTS: ReadonlySet<string> = new Set(['outline', 'symbols', 'ast']);

function isInspectionReceipt(command: Pick<EvidenceCommand, 'command'>): boolean {
  return command.command.startsWith('tool:');
}

function commonDirectoryPrefix(items: readonly string[]): string {
  if (items.length === 0) return '';
  const firstParts = items[0]!.split('/');
  // Only consider directory segments (exclude the filename itself).
  let prefixLen = Math.max(0, firstParts.length - 1);
  for (let i = 1; i < items.length && prefixLen > 0; i++) {
    const parts = items[i]!.split('/');
    const maxLen = Math.min(prefixLen, Math.max(0, parts.length - 1));
    let matched = 0;
    while (matched < maxLen && parts[matched] === firstParts[matched]) matched++;
    prefixLen = matched;
  }
  return prefixLen > 0 ? firstParts.slice(0, prefixLen).join('/') : '';
}

function summarizeStringPaths(items: readonly string[]): Record<string, unknown> {
  const rootFiles: string[] = [];
  const dotfiles: string[] = [];
  const extensionless: string[] = [];
  const byExtension = new Map<string, number>();
  const byDirectory = new Map<string, number>();
  const prefix = commonDirectoryPrefix(items);
  const stripPrefix = prefix.length > 0 ? `${prefix}/` : '';
  let testFileCount = 0;
  for (const item of items) {
    const slash = item.lastIndexOf('/');
    const base = slash === -1 ? item : item.slice(slash + 1);
    if (slash === -1) rootFiles.push(item);
    const rel = stripPrefix.length > 0 && item.startsWith(stripPrefix) ? item.slice(stripPrefix.length) : item;
    const relSlash = rel.lastIndexOf('/');
    const relDir = relSlash === -1 ? '.' : rel.slice(0, relSlash);
    // Group relative to the shared package/root prefix at 2 segments so source areas
    // like `src/ai`, `src/net`, `src/replay`, `src/screens` remain visible.
    const dirKey = relDir === '.' ? '.' : relDir.split('/').slice(0, 2).join('/');
    byDirectory.set(dirKey, (byDirectory.get(dirKey) ?? 0) + 1);
    if (/(?:^|\.)(?:test|spec)\.[^./]+$/i.test(base)) testFileCount += 1;
    if (base.startsWith('.')) {
      dotfiles.push(item);
    } else {
      const dot = base.lastIndexOf('.');
      if (dot <= 0) extensionless.push(item);
      else {
        const ext = base.slice(dot).toLowerCase();
        byExtension.set(ext, (byExtension.get(ext) ?? 0) + 1);
      }
    }
  }
  const topDirs = Object.fromEntries([...byDirectory.entries()].sort((a, b) => b[1] - a[1]).slice(0, 24));
  const topExts = Object.fromEntries([...byExtension.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12));
  return {
    total: items.length,
    ...(prefix.length > 0 ? { commonPrefix: prefix } : {}),
    ...(rootFiles.length > 0 ? { rootFileCount: rootFiles.length, rootFiles: rootFiles.slice(0, 30) } : {}),
    testFileCount,
    dotfileCount: dotfiles.length,
    ...(dotfiles.length > 0 ? { sampleDotfiles: dotfiles.slice(0, 12) } : {}),
    extensionlessCount: extensionless.length,
    ...(extensionless.length > 0 ? { sampleExtensionless: extensionless.slice(0, 12) } : {}),
    byDirectory: topDirs,
    byExtension: topExts,
    sample: [...items.slice(0, 6), `... (${items.length} total) ...`, ...items.slice(-4)],
  };
}

const WORKTREE_ROOT_PREFIX_RE = /^.*?\/\.goodvibes\/\.worktrees\/[^/]+\/[^/]+\//;
const WORKTREE_ROOT_EXACT_RE = /^.*?\/\.goodvibes\/\.worktrees\/[^/]+\/[^/]+\/?$/;

function stripFindPathPrefix(value: string, rootPrefix: string | undefined): string {
  if (rootPrefix !== undefined && value.startsWith(rootPrefix)) return value.slice(rootPrefix.length);
  if (WORKTREE_ROOT_PREFIX_RE.test(value)) return value.replace(WORKTREE_ROOT_PREFIX_RE, '');
  return value;
}

function isFileStatEntry(entry: unknown): entry is { readonly file: string } {
  return entry !== null && typeof entry === 'object' && !Array.isArray(entry)
    && typeof (entry as { file?: unknown }).file === 'string'
    && !('line' in entry);
}

function compactFindJson(value: unknown, rootPrefix?: string): unknown {
  if (typeof value === 'string') return stripFindPathPrefix(value, rootPrefix);
  if (Array.isArray(value)) {
    const normalized = value.map(entry => compactFindJson(entry, rootPrefix));
    if (normalized.length > 20) {
      if (normalized.every((entry): entry is string => typeof entry === 'string')) {
        return summarizeStringPaths(normalized);
      }
      if (normalized.every(isFileStatEntry)) {
        return summarizeStringPaths(normalized.map(entry => entry.file));
      }
      return [...normalized.slice(0, 6), `... (${normalized.length} total items) ...`, ...normalized.slice(-4)];
    }
    return normalized;
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const rawRoot = typeof record['root'] === 'string' && record['root'].length > 0 ? record['root'] : undefined;
    const nextPrefix = rawRoot !== undefined ? (rawRoot.endsWith('/') ? rawRoot : `${rawRoot}/`) : rootPrefix;
    const hasData = 'files' in record || 'matches' in record || 'count' in record || 'total' in record;
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(record)) {
      // Verbose tool hint warnings (e.g. nested .gitignore notices) bloat find receipts without substantiating claims.
      if (key === 'warnings' && hasData) continue;
      if (key === 'root' && typeof entry === 'string') {
        out[key] = WORKTREE_ROOT_EXACT_RE.test(entry) ? '.' : entry;
        continue;
      }
      out[key] = compactFindJson(entry, nextPrefix);
    }
    return out;
  }
  return value;
}

function compactInspectionHead(toolName: string, raw: string): string {
  if (toolName === 'find' && raw.trimStart().startsWith('{')) {
    try {
      const parsed = JSON.parse(raw);
      const compact = JSON.stringify(compactFindJson(parsed));
      return headAndTail(compact, INSPECTION_OUTPUT_CAP_CHARS);
    } catch {
      return headAndTail(raw, INSPECTION_OUTPUT_CAP_CHARS);
    }
  }
  if (raw.length <= INSPECTION_OUTPUT_CAP_CHARS) return raw;
  return headAndTail(raw, INSPECTION_OUTPUT_CAP_CHARS);
}

function readInspectionEntry(result: ToolResult | undefined): EvidenceCommand | null {
  if (!result?.success || !result.output) return null;
  const body = readBodyWithHostEvidence(result) as { success?: boolean; files?: unknown[] } | undefined;
  if (body?.success !== true || !Array.isArray(body.files)) return null;
  const sections: string[] = [];
  const paths: string[] = [];
  for (const value of body.files) {
    if (!value || typeof value !== 'object') continue;
    const file = value as {
      path?: unknown; extract?: unknown; content?: unknown; lineCount?: unknown;
      byteSize?: unknown; error?: unknown; binary?: unknown; readObservation?: unknown;
    };
    if (typeof file.path !== 'string' || file.error) continue;
    const extract = typeof file.extract === 'string' ? file.extract : 'content';
    const lineCount = typeof file.lineCount === 'number' && Number.isSafeInteger(file.lineCount) ? file.lineCount : undefined;
    const byteSize = typeof file.byteSize === 'number' && Number.isSafeInteger(file.byteSize) ? file.byteSize : undefined;
    if (STRUCTURAL_READ_EXTRACTS.has(extract) && typeof file.content === 'string' && !file.binary) {
      paths.push(file.path);
      const meta = lineCount !== undefined ? `extract=${extract}, lineCount=${lineCount}` : `extract=${extract}`;
      sections.push(`=== ${file.path} (${meta}) ===\n${file.content}`);
      continue;
    }
    const returnedCount = typeof file.content === 'string'
      ? returnedReadRows({ content: file.content, readObservation: file.readObservation }).length
      : 0;
    const isPartialOrMeta = file.binary === true
      || typeof file.content !== 'string'
      || (lineCount !== undefined && lineCount > 0 && returnedCount < lineCount);
    if (isPartialOrMeta && (lineCount !== undefined || byteSize !== undefined || file.binary === true)) {
      paths.push(file.path);
      const parts = [
        ...(lineCount !== undefined ? [`lineCount=${lineCount}`] : []),
        ...(byteSize !== undefined ? [`byteSize=${byteSize}`] : []),
        `extract=${extract}`,
        ...(file.binary === true ? ['binary=true'] : []),
      ];
      sections.push(`${file.path}: ${parts.join(', ')}`);
    }
  }
  if (sections.length === 0) return null;
  const labelPaths = paths.length <= 4 ? paths.join(', ') : `${paths.slice(0, 4).join(', ')} (+${paths.length - 4} more)`;
  return {
    command: capLine(`tool:read:inspection ${labelPaths}`),
    success: true,
    head: headAndTail(sections.join('\n\n'), INSPECTION_OUTPUT_CAP_CHARS),
  };
}

function inspectionToolEntry(
  call: { readonly name: string; readonly arguments: Record<string, unknown> },
  result: ToolResult | undefined,
): EvidenceCommand | null {
  if (call.name === 'read') return readInspectionEntry(result);
  if (!INSPECTION_EVIDENCE_TOOLS.has(call.name)) return null;
  let argsText = '';
  try { argsText = JSON.stringify(call.arguments ?? {}); } catch { argsText = ''; }
  const raw = result?.output ?? result?.error ?? '';
  return {
    command: capLine(argsText && argsText !== '{}' ? `tool:${call.name} ${argsText}` : `tool:${call.name}`),
    success: result?.success === true,
    head: compactInspectionHead(call.name, raw),
  };
}

/** Every `exec` and read-only inspection tool call in the turns: its invocation, success, and captured output. */
export function commandsFromTurns(turns: readonly ContractTurnRecord[]): EvidenceCommand[] {
  const commands: EvidenceCommand[] = [];
  for (const turn of turns) {
    turn.toolCalls.forEach((call, index) => {
      const result = turn.results[index];
      if (call.name === 'exec') {
        const items = Array.isArray(call.arguments['commands']) ? (call.arguments['commands'] as unknown[]) : [];
        const text = items.map(commandText).filter((value): value is string => value !== null).join('\n');
        if (text.length === 0) return;
        commands.push({ command: capLine(text), success: result?.success === true, head: headLines(result?.output ?? result?.error ?? '') });
        return;
      }
      const inspection = inspectionToolEntry(call, result);
      if (inspection !== null) commands.push(inspection);
    });
  }
  return commands;
}

/** Keep distinct executions even when their command text and output are identical. */
export function commandReceiptsFromTurns(agentId: string, turns: readonly ContractTurnRecord[]): CommandExecutionReceipt[] {
  return turns.flatMap(turn => turn.toolCalls.flatMap((call, index) => {
    const result = turn.results[index];
    if ((call.name !== 'exec' && call.name !== 'read' && !INSPECTION_EVIDENCE_TOOLS.has(call.name)) || !result) return [];
    return commandsFromTurns([{ ...turn, toolCalls: [call], results: [result] }])
      .map(command => ({ ...command, agentId, turn: turn.turn, callIndex: index, callId: result.callId }));
  }));
}

/** Merge by execution identity; replaying a receipt does not repeat a command. */
export function mergeCommandReceipts(previous: readonly CommandExecutionReceipt[], current: readonly CommandExecutionReceipt[]): CommandExecutionReceipt[] {
  const receipts = new Map<string, CommandExecutionReceipt>();
  for (const receipt of [...previous, ...current]) {
    const key = JSON.stringify([receipt.agentId, receipt.turn, receipt.callIndex, receipt.callId]);
    const retained = receipts.get(key);
    if (retained && (retained.command !== receipt.command || retained.success !== receipt.success || retained.head !== receipt.head)) {
      throw new Error('Conflicting command execution receipts');
    }
    receipts.set(key, receipt);
  }
  return [...receipts.values()];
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
  for (const turn of turns) {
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
  return [...paths];
}

// ── Changed paths and their diffs ─────────────────────────────────────────────

async function git(cwd: string, args: readonly string[]): Promise<string | null> {
  try {
    const proc = Bun.spawn(['git', '-C', cwd, '--literal-pathspecs', ...args], { stdout: 'pipe', stderr: 'pipe' });
    const [code, stdout] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
    return code === 0 ? stdout : null;
  } catch (error) {
    logger.warn('contract evidence: git did not run', { args: args.join(' '), error: summarizeError(error) });
    return null;
  }
}

/** A file's current text for evidence, or a note when it is gone or binary. Read off the event loop. */
async function fileText(cwd: string, path: string): Promise<string> {
  const selected = isAbsolute(path) ? relative(cwd, path) : path;
  if (!isOrdinaryProjectPath(selected)) return `(${path} could not be safely read)`;
  const absolute = join(cwd, selected);
  try {
    const stat = await lstat(absolute);
    if (stat.isSymbolicLink()) return `symlink ${path} -> ${await readlink(absolute)}`;
    if (!stat.isFile()) return `(${path} could not be safely read)`;
    const bytes = await readFile(absolute);
    if (bytes.includes(0)) return `(binary file, ${bytes.length} bytes)`;
    return bytes.toString('utf-8');
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? `(${path} no longer exists)` : `(${path} could not be safely read)`;
  }
}

/** Splits a unified diff into one entry per file, keyed by its new path. */
export function splitUnifiedDiff(unifiedDiff: string): FileChange[] {
  const changes: FileChange[] = [];
  for (const chunk of unifiedDiff.split(/^(?=diff --git )/m)) {
    if (!chunk.startsWith('diff --git ')) continue;
    const line = chunk.slice(0, chunk.indexOf('\n') === -1 ? chunk.length : chunk.indexOf('\n'));
    // An unrenamed file names one path twice; reading it by length keeps a name containing " b/" whole.
    const rest = line.slice('diff --git '.length), length = (rest.length - 5) / 2;
    const same = Number.isInteger(length) && length > 0 ? rest.slice(2, 2 + length) : undefined;
    if (same !== undefined && rest === `a/${same} b/${same}`) { changes.push({ path: same, diff: chunk.trimEnd() }); continue; }
    const header = /^diff --git a\/(.+?) b\/(.+)$/m.exec(chunk);
    if (header !== null) changes.push({ path: header[2]!, diff: chunk.trimEnd() });
  }
  return changes;
}

/** Paths per `git diff` argument list, so a large change never exceeds the system's argument limit. */
const DIFF_PATHS_PER_CALL = 1_000;

/**
 * Shared mode: what changed in `cwd` since the unit's baseline, with each
 * path's diff. One `git diff` covers every changed path (split per file);
 * a path the combined diff does not attribute (an unusual name git quotes)
 * is diffed on its own. The baseline must be able to certify this tree.
 */
async function sharedTreeChanges(cwd: string, baseline: ContractUnit['baseline']): Promise<FileChange[]> {
  if (baseline) assertBaselineExecutionRootCurrent(cwd, baseline);
  const paths = new Set(await baselineChangedPaths(cwd, (await readDirtyTreePaths(cwd)).paths, baseline));
  const head = (await git(cwd, ['rev-parse', 'HEAD']))?.trim() || null;
  const base = baseline?.head ?? head;
  if (baseline?.head && head !== null && head !== baseline.head) {
    const committed = await git(cwd, ['diff', '--name-only', '--no-renames', baseline.head, head]);
    for (const path of (committed ?? '').split('\n').filter(Boolean)) paths.add(path);
  }
  const ordered = [...paths];
  const diffs = new Map<string, string>();
  if (base !== null) {
    for (let start = 0; start < ordered.length; start += DIFF_PATHS_PER_CALL) {
      const combined = await git(cwd, ['diff', '--no-renames', base, '--', ...ordered.slice(start, start + DIFF_PATHS_PER_CALL)]);
      for (const change of splitUnifiedDiff(combined ?? '')) if (paths.has(change.path)) diffs.set(change.path, change.diff);
    }
  }
  const changes: FileChange[] = [];
  for (const path of ordered) {
    let diff = diffs.get(path);
    if (diff === undefined && base !== null) diff = (await git(cwd, ['diff', '--no-renames', base, '--', path]))?.trimEnd() ?? '';
    changes.push({ path, diff: diff !== undefined && diff.trim().length > 0 ? diff : `new file ${path}\n${await fileText(cwd, path)}` });
  }
  return changes;
}

/** Outside git: the paths the unit wrote or edited, with their current text. */
async function writtenChanges(cwd: string, written: Iterable<string>): Promise<FileChange[]> {
  return Promise.all([...written].map(async (path) => ({
    path: isAbsolute(path) ? relative(cwd, path) : path,
    diff: `${path}\n${await fileText(cwd, path)}`,
  })));
}

// ── Collection ────────────────────────────────────────────────────────────────

/** Where one unit's evidence comes from. */
export interface UnitEvidenceSources {
  readonly ownerEvidence?: JsonValue | undefined;
  /** The final output at completion; the last assistant text mid-run. */
  readonly output: string;
  /** The unit's reads, folded from every turn its agents reported (`foldTurnReads`). */
  readonly reads: FoldedReads;
  /** The paths the unit's `write` and `edit` calls named, folded from every turn (`foldWrittenPaths`). */
  readonly writtenPaths: ReadonlySet<string>;
  /** The unit's worktree path, or the project root in shared mode. */
  readonly cwd: string;
  readonly configManager: ContractConfigReader;
  readonly signal?: AbortSignal | undefined;
  readonly runtimeBus: RuntimeEventBus;
  /**
   * The completion report the agent's output ends with, null when it gave none.
   * A check at completion parses it from `output`; a check after a restart reads
   * the one stored on the unit, since `output` is then capped head and tail.
   */
  readonly report: CompletionReport | null;
  /** Whether the unit's plan role has it change files (`unitMustWrite`), which decides whether its claims are checked. */
  readonly mustWrite: boolean;
  /** When given, only these changed paths are evidence (a unit's re-check after a planned fix). */
  readonly paths?: ReadonlySet<string> | null | undefined;
}

/** Triggers whose evidence includes gate results (design 4.3). */
const GATED_TRIGGERS: ReadonlySet<CheckTrigger> = new Set(['completion', 'agent-failed', 'fix-passed', 'resume', 'owner-amend']);

/** The changed files of a unit, from the source its isolation mode gives. */
export async function collectChanges(unit: Pick<ContractUnit, 'baseline'>, sources: Pick<UnitEvidenceSources, 'cwd' | 'writtenPaths'>): Promise<FileChange[]> {
  if (GitService.isGitRepo(sources.cwd)) return sharedTreeChanges(sources.cwd, unit.baseline);
  return writtenChanges(sources.cwd, sources.writtenPaths);
}

/**
 * Collects a unit's complete evidence for one check: the diff
 * always; claims at completion and at resume; gates at every trigger but turn-end.
 */
export async function collectUnitEvidence(
  contract: Pick<ContractView, 'id' | 'sessionId'> & Partial<Pick<ContractView, 'status' | 'decisions' | 'createdAt' | 'origin' | 'criteria' | 'groups' | 'units' | 'proposedUnits' | 'projectRoot' | 'inputSnapshot' | 'reviewInventory' | 'reviewExclusions' | 'isolation'>>,
  unit: Pick<ContractUnit, 'id' | 'goal' | 'brief' | 'files' | 'baseline' | 'readEvidence' | 'commandEvidence'>,
  trigger: CheckTrigger,
  sources: UnitEvidenceSources,
): Promise<UnitEvidence> {
  const collected = await collectChanges(unit, sources);
  const scope = sources.paths;
  const changes = scope === null || scope === undefined ? collected : collected.filter((change) => scope.has(change.path));
  // Claims are checked against the unit's own baseline-scoped changes (the same paths the evidence lists), not the whole tree.
  const claims = trigger === 'completion' || trigger === 'resume'
    ? verifyUnitClaims(sources.report, { cwd: sources.cwd, mustWrite: sources.mustWrite, changedPaths: changes.map((change) => change.path) })
    : undefined;
  const configuredGates = GATED_TRIGGERS.has(trigger)
    ? await runContractGates({
      configManager: sources.configManager,
      cwd: sources.cwd,
      runtimeBus: sources.runtimeBus,
      sessionId: contract.sessionId,
      contractId: contract.id,
      targetId: unit.id,
      project: contract.projectRoot,
      // In a shared tree the results are evidence for this unit's files only, so the owner's other saves leave them current.
      ...(contract.isolation === 'shared' ? { scope: changes.map((change) => change.path) } : {}),
      // Only the gates that check something this unit changed run: a unit that changed nothing is not gated.
      changedPaths: changes.map((change) => change.path),
      signal: sources.signal,
    })
    : undefined;
  const preservation = verifyPrivateReceiptPreservation(contract, unit, sources.cwd);
  const gates = preservation ? [...(configuredGates ?? []), preservation] : configuredGates;
  const planChecks = contract.decisions?.filter(decision => decision.action === 'plan-accepted' && decision.targetId === contract.id)
    .map(decision => ({ at: decision.at, reason: decision.reason, decisionIds: [...decision.decisionIds] })) ?? [];
  const firstUnitStartedAt = contract.decisions?.find(decision => decision.action === 'spawned' && contract.units?.some(unit => unit.id === decision.targetId))?.at;
  const currentReads = sourceReadsFromFolded(sources.reads, sources.mustWrite ? [] : unit.files, sources.output);
  const observedReads = sources.mustWrite ? currentReads : mergeSourceReads(unit.readEvidence ?? [], currentReads);
  const currentUnit = contract.units?.find(planned => planned.id === unit.id);
  // Assignment is not inspection. Unread assigned files remain in the
  // unit's review inventory slice, but cannot enter check.reviewedFiles
  // without an actual returned read. Only the files this check is about are
  // observed: the unit's own files, reads and changes, and the earlier reviews
  // of files inside its assigned slice.
  const slice = contract.reviewInventory ? new Set(assignedReviewPaths(contract.reviewInventory, unit.files)) : undefined;
  const currentFiles = planChecks.length ? await currentFileObservationsAsync(sources.cwd, [...unit.files,
    ...observedReads.filter(read => read.returnedLines > 0).flatMap(read => {
      const path = reviewProjectPath(sources.cwd, read.path);
      return path === undefined ? [] : [path];
    }), ...changes.map(change => change.path),
    ...(slice === undefined ? [] : (contract.units ?? []).flatMap(planned => planned.checks.at(-1)?.reviewedFiles?.map(file => file.path) ?? []).filter(path => slice.has(path)))],
  { owner: contract }, sources.signal) : [];
  const owner = sources.ownerEvidence;
  const ownerReads = owner && typeof owner === 'object' && !Array.isArray(owner) && Array.isArray(owner['sourceReads'])
    ? owner['sourceReads'].flatMap(read => read && typeof read === 'object' && !Array.isArray(read) && typeof read['path'] === 'string'
      && Array.isArray(read['returnedRanges']) && read['returnedRanges'].every(range => typeof range === 'string')
      ? [{ path: read['path'], returnedRanges: read['returnedRanges'] as string[] }] : []) : [];
  const observationSources: { source: string; reads: readonly Pick<SourceReadEvidence, 'path' | 'returnedRanges'>[] }[] = [
    { source: `current unit ${unit.id}`, reads: observedReads },
    ...(contract.units ?? []).filter(planned => planned.id !== unit.id && planned.status === 'passed')
      .map(planned => ({ source: `passed unit ${planned.id}`, reads: planned.readEvidence ?? [] })),
    { source: 'qualified original-owner observations', reads: ownerReads },
  ];
  // A derived check can name a root or another derived requirement by id.
  // Supply that actual obligation, not just its id or the worker's summary.
  const allCriteria = [...(contract.criteria ?? []), ...(contract.groups ?? []).flatMap(group => group.criteria),
    ...(contract.units ?? []).flatMap(planned => planned.criteria)];
  const referenced = new Set(currentUnit?.criteria.flatMap(criterion => criterion.serves) ?? []);
  const assignedText = unit.goal + '\n' + unit.brief;
  for (const criterion of contract.criteria ?? []) {
    const escaped = criterion.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp('(?<![\\w.-])' + escaped + '(?![\\w-]|\\.[\\w-])').test(assignedText)) referenced.add(criterion.id);
  }
  for (const id of referenced) for (const parent of allCriteria.find(criterion => criterion.id === id)?.serves ?? []) referenced.add(parent);
  const referencedCriteria = allCriteria.filter(criterion => referenced.has(criterion.id));
  const requirements = { unitId: unit.id, brief: unit.brief,
    referencedCriteria: referencedCriteria.map(criterion => ({
      id: criterion.id, text: criterion.text, origin: criterion.origin, serves: [...criterion.serves],
      ...(criterion.quote === undefined ? {} : { quote: criterion.quote }),
    })),
    sourceReferenceComparisons: compareReadReferences([{ field: 'unit.brief', text: unit.brief },
      ...referencedCriteria.map(criterion => ({ field: `criterion ${criterion.id}`, text: criterion.text }))],
      observationSources.flatMap(source => source.reads), observationSources),
    sourceJsonReferenceComparisons: compareJsonReadReferences(observedReads, currentFiles, observationSources),
  };
  const repairing = currentUnit?.criteria.some(criterion => criterion.origin === 'fix') === true;
  const dependencyIds = new Set(currentUnit?.dependsOn ?? []);
  const researchIds = acceptedResearchIds({ units: contract.units ?? [] });
  for (const id of dependencyIds) for (const ancestor of contract.units?.find(planned => planned.id === id)?.dependsOn ?? []) dependencyIds.add(ancestor);
  const referencesExecution = (id: string | undefined): boolean => id !== undefined && new RegExp('(?<![\\w.-])'
    + id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![\\w-]|\\.[\\w-])').test(unit.brief + '\n' + sources.output);
  const privateArtifacts = readNativePrivateReceiptArchives(contract, unit.files);
  return trimEvidence({ output: sources.output, changes, claims, gates, commands: unit.commandEvidence ?? [],
    sourceReads: observedReads,
    ...(planChecks.length ? { orchestration: { contractId: contract.id, ...(contract.status === undefined ? {} : { status: contract.status }), planChecks,
      requirements,
      // The model view: this unit's files and the quoted reads, no call ids or journal sizes.
      ...(sources.ownerEvidence === undefined ? {} : { ownerPriorReads: ownerEvidenceForModel(sources.ownerEvidence, unit.files) ?? null }),
      currentFiles,
      ...(contract.reviewInventory && contract.projectRoot && contract.units ? { reviewInventory: await reviewInventoryObservationAsync({ ...contract, projectRoot: contract.projectRoot, units: contract.units }, currentFiles, sources.signal, unit.files) as unknown as JsonValue } : {}),
      ...(privateArtifacts.length ? { privateArtifacts } : {}),
      ...(contract.createdAt === undefined ? {} : { createdAt: contract.createdAt }),
      ...(contract.origin === undefined ? {} : { origin: contract.origin }),
      ...(firstUnitStartedAt === undefined ? {} : { firstUnitStartedAt }),
      ...(contract.proposedUnits === undefined ? {} : { proposedUnits: contract.proposedUnits.map(unit => ({ task: unit.task, ...(unit.template === undefined ? {} : { template: unit.template }) })) }),
      ...(contract.units === undefined ? {} : { plannedUnits: contract.units.map(planned => ({ id: planned.id, title: planned.title, goal: planned.goal, role: planned.role,
        briefSource: { storage: 'native-contract-store', contractId: contract.id, unitId: planned.id, field: 'brief', bytes: Buffer.byteLength(planned.brief) },
        ...(planned.id === unit.id ? {} : { status: planned.status,
          latestCheck: planned.checks.length ? { id: planned.checks.at(-1)!.id, trigger: planned.checks.at(-1)!.trigger,
            result: planned.checks.at(-1)!.result, decisionIds: [...planned.checks.at(-1)!.decisionIds],
            // Another unit's gates are its own evidence: their outcomes are shown, their output stays on that unit's check.
            ...(planned.checks.at(-1)!.gates === undefined ? {} : { gates: planned.checks.at(-1)!.gates!.map(gate => ({ ...gateEventSummary(gate) })) }) } : null,
          ...(planned.status === 'passed' ? { readObservations: (planned.readEvidence ?? []).map(read => ({ path: read.path,
            returnedRanges: [...read.returnedRanges], returnedLines: read.returnedLines })),
            commands: (planned.commandEvidence ?? []).map((command, index) => {
              const observed = commandObservation(command);
              if (currentUnit === undefined || currentUnit.role === 'integration' || dependencyIds.has(planned.id) || referencesExecution(command.callId)) return { ...observed };
              const { command: script, head, ...identity } = command;
              return { ...identity, observationKind: 'retained-command-receipt-index',
                ...('exitCode' in observed && typeof observed.exitCode === 'number'
                  && 'executionSucceeded' in observed && typeof observed.executionSucceeded === 'boolean'
                  ? { exitCode: observed.exitCode, executionSucceeded: observed.executionSucceeded, toolCallSucceeded: command.success } : {}),
                commandBytes: Buffer.byteLength(script),
                captureBytes: Buffer.byteLength(head),
                bodySource: { storage: 'native-contract-store', contractId: contract.id, unitId: planned.id, field: 'commandEvidence', index } };
            }),
            ...(currentUnit?.role === 'integration' || (repairing && (planned.role === 'integration' || dependencyIds.has(planned.id) || researchIds.has(planned.id)))
              ? { acceptedAnswer: planned.answer ?? '' } : {}) } : {}) }),
        criteria: planned.criteria.map(criterion => ({ id: criterion.id, text: criterion.text, serves: [...criterion.serves],
          ...(criterion.contribution ? { contribution: { ...criterion.contribution } } : {}),
          ...(planned.id !== unit.id && planned.status === 'passed' ? { verdict: criterion.status } : {}) })) })) }),
      readingRules: CHECK_READING_RULES,
      meaning: 'Host records for this current contract. The complete assigned unit brief and exact referenced requirements are supplied in requirements. Other units are represented by their goals, exact criteria, actual scoped checks, observations, command receipts and accepted results. Integration checks receive prior commands in full. Other checks receive full command/result bodies for their dependency closure or explicitly referenced execution ids; unrelated prior commands retain their identities, statuses and native storage locations, not proof of unshown results. Old worker instructions remain unchanged at briefSource; they are not this unit\'s requirements. A passed peer criterion verdict establishes only its checked scope. Plan and prior-unit acceptance do not approve the unit now being checked.' } } : {}) }, unit);
}

// ── What Jev reads ────────────────────────────────────────────────────────────

/**
 * How the rows of a check state are read, stated once per request rather than
 * on every row.
 */
export const CHECK_READING_RULES: JsonValue = {
  requirements: 'requirements: actual host-owned requirements referenced by this unit acceptance check, including transitive references. They resolve requirement ids; they do not expand this unit into the whole contract or approve its work. Judge the assigned unit goal and criteria against their referenced obligations and actual evidence.',
  currentFiles: 'read-current-file rows: a native read from the original current physical tree, with text when requested and representable. The observation ID labels this owner\'s latest observed physical file version; it proves neither byte equality nor semantic correctness, worker inspection, execution or native approval. A row with success false means the file\'s identity could not be established.',
  retainedCommandReceipts: 'retained-command-receipt-index rows: actual receipt identity and available child exit status retained; the command is outside the assigned dependency closure and its execution id is not referenced by this candidate. Command/result bodies remain unchanged at bodySource in their original native record and are not supplied in this check view. Metadata or a prior pass does not prove an unshown command body, purpose or asserted verification result. Declared dependency or explicitly execution-id-referenced receipts are supplied in full.',
  gates: 'gate rows: process success and assertion verification are separate observations. Unverified required checks leave acceptance open; a skipped check proves no behavior. A command-exit completion means the configured command completed with this exit code; it establishes no assertion count or test coverage.',
};

/** A path list for the state: at most MAX_LISTED_PATHS, then a count of the rest. */
export function listedPaths(paths: readonly string[]): string[] {
  if (paths.length <= MAX_LISTED_PATHS) return [...paths];
  return [...paths.slice(0, MAX_LISTED_PATHS), `(+${paths.length - MAX_LISTED_PATHS} more)`];
}

/** The evidence object the judge reads beside the output. */
/** The gate results a check state carries. */
function gateEvidence(gates: NonNullable<UnitEvidence['gates']>): JsonValue {
  return gates.map<JsonValue>(gate => {
    const record: Record<string, JsonValue> = { gate: gate.gate, passed: gate.passed, skipped: gate.skipped === true, output: gate.output };
    if (gate.outcome === undefined) return record;
    record['outcome'] = gate.outcome;
    record['required'] = gate.required === true;
    if (gate.reason !== undefined) record['reason'] = gate.reason;
    if (gate.completion?.kind === 'assertions') record['completion'] = { kind: gate.completion.kind, runner: gate.completion.runner, checks: { ...gate.completion.checks } };
    else if (gate.completion?.kind === 'command-exit') record['completion'] = { kind: gate.completion.kind, exitCode: gate.completion.exitCode };
    if (gate.provenance) {
      const { scope, ...provenance } = gate.provenance;
      record['provenance'] = scope === undefined ? { ...provenance } : { ...provenance, scope: [...scope] };
    }
    return record;
  });
}

function partitionedCommandEvidence(commands: readonly EvidenceCommand[]): {
  readonly commands: JsonValue[];
  readonly inspections?: JsonValue[];
} {
  const execCommands: JsonValue[] = [];
  const inspections: JsonValue[] = [];
  for (const command of commands) {
    const observed = { ...commandObservation(command) } as JsonValue;
    if (isInspectionReceipt(command)) inspections.push(observed);
    else execCommands.push(observed);
  }
  return inspections.length > 0 ? { commands: execCommands, inspections } : { commands: execCommands };
}

export function judgeEvidence(evidence: UnitEvidence): JsonValue {
  const hostOperations = actualHostOperations(evidence);
  const { commands, inspections } = partitionedCommandEvidence(evidence.commands);
  return {
    ...(hostOperations.length ? { hostOperations } : {}),
    ...(evidence.orchestration === undefined ? {} : { orchestration: evidence.orchestration }),
    ...sourceReadState(evidence),
    changedPaths: listedPaths(evidence.changedPaths),
    diff: evidence.diff,
    omitted: listedPaths(evidence.omitted),
    ...(evidence.claims === undefined
      ? {}
      : { claims: { kind: evidence.claims.kind, summary: evidence.claims.summary, missingPaths: listedPaths(evidence.claims.missingPaths) } }),
    ...(evidence.gates === undefined
      ? {}
      : { gates: gateEvidence(evidence.gates) }),
    commands,
    ...(inspections === undefined ? {} : { inspections }),
  };
}

/** A check request's state: one object of named JSON values. */
export type CheckState = { [key: string]: JsonValue };

/** Keep model-facing projected unit check states comfortably below Jev's 32k normal-context
 * threshold (~23.5k estimated tokens = ~70.5 KB projected JSON ≈ 23k-26k real tokens, leaving
 * headroom for prompt wrapper, criteria, unitQuality, and single-call passage localization). */
const MODEL_EVIDENCE_TARGET_TOKENS = 23_500;
const MODEL_EVIDENCE_TARGET_CHARS = MODEL_EVIDENCE_TARGET_TOKENS * 3;

function isFileInventoryReceipt(command: Pick<EvidenceCommand, 'command'>): boolean {
  return command.command.startsWith('tool:find ') && command.command.includes('"mode":"files"');
}

function isPureFileInventoryReceipt(command: Pick<EvidenceCommand, 'command'>): boolean {
  return isFileInventoryReceipt(command) && !command.command.includes('"mode":"content"');
}

/**
 * Distill verbose `tool:read:inspection` (outline/symbols/ast/binary/lineCount) and
 * `tool:find` content-search receipts into compact, zero-truncation-noise ledger entries
 * so `unit-quality` always sees proof of structural/binary/search inspections without
 * 20-30 KB of truncated body dumps poisoning `unit-judge`.
 */
function summarizeNonInventoryInspections(
  commands: readonly EvidenceCommand[],
  options: { readonly readCap?: number; readonly searchCap?: number } = {},
): EvidenceCommand[] {
  const readCap = options.readCap ?? 2_600;
  const searchCap = options.searchCap ?? 1_400;
  const inspectedFiles = new Map<string, string>();
  const contentSearches = new Set<string>();

  for (const cmd of commands) {
    if (!cmd.success) continue;
    if (cmd.command.startsWith('tool:read:inspection-summary ')) {
      for (const line of cmd.head.split('\n')) {
        const match = /^([^\s(][^\n(]*?) \(([^)]+)\)$/.exec(line.trim());
        if (match && !inspectedFiles.has(match[1]!)) inspectedFiles.set(match[1]!, match[2]!);
      }
      continue;
    }
    if (cmd.command.startsWith('tool:find:content-summary ')) {
      for (const line of cmd.head.split('\n')) {
        const trimmed = line.trim();
        if (trimmed) contentSearches.add(trimmed);
      }
      continue;
    }
    if (cmd.command.startsWith('tool:read:inspection ')) {
      for (const match of cmd.head.matchAll(/^=== ([^\n]+) \(([^)]+)\) ===/gm)) {
        inspectedFiles.set(match[1]!, match[2]!);
      }
      for (const match of cmd.head.matchAll(/^([^\s:][^\n:]*): ((?:lineCount|byteSize|extract|binary)[^\n]*)$/gm)) {
        if (!inspectedFiles.has(match[1]!)) inspectedFiles.set(match[1]!, match[2]!);
      }
      continue;
    }
    if (cmd.command.startsWith('tool:find ') && cmd.command.includes('"mode":"content"')) {
      contentSearches.add(cmd.command.slice('tool:find '.length, 240));
    }
  }

  const summaries: EvidenceCommand[] = [];
  if (inspectedFiles.size > 0) {
    const lines: string[] = [];
    let chars = 0;
    for (const [path, meta] of inspectedFiles) {
      const line = `${path} (${meta})`;
      if (lines.length > 0 && chars + line.length + 1 > readCap) {
        lines.push(`(+${inspectedFiles.size - lines.length} more inspected files)`);
        break;
      }
      lines.push(line);
      chars += line.length + 1;
    }
    summaries.push({
      command: `tool:read:inspection-summary (${inspectedFiles.size} files structurally/metadata-inspected)`,
      success: true,
      head: lines.join('\n'),
    });
  }
  if (contentSearches.size > 0) {
    const lines: string[] = [];
    let chars = 0;
    for (const query of contentSearches) {
      if (lines.length > 0 && chars + query.length + 1 > searchCap) {
        lines.push(`(+${contentSearches.size - lines.length} more content searches)`);
        break;
      }
      lines.push(query);
      chars += query.length + 1;
    }
    summaries.push({
      command: `tool:find:content-summary (${contentSearches.size} content searches executed)`,
      success: true,
      head: lines.join('\n'),
    });
  }
  return summaries;
}

function isCountOnlyOrTinyInventory(head: string): boolean {
  const trimmed = head.trim();
  if (trimmed.length < 45) return true;
  if (trimmed.length < 140 && !trimmed.includes('/') && !/\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|py|rs|go|sh|ya?ml)\b/.test(trimmed)) {
    return true;
  }
  return false;
}

function inventoryDedupKey(head: string): string {
  // Normalize out the outer single-query alias key (e.g. `{"s":{...}}` vs `{"inventory":{...}}`)
  // so identical `mode: "files"` inventories returned under different query IDs collapse to one.
  return head.trim().replace(/^\{\s*"[^"]+"\s*:/, '{":":');
}

function summarizeFileInventories(inventories: readonly EvidenceCommand[], cap = 1_600): EvidenceCommand[] {
  if (inventories.length === 0) return [];
  const lines: string[] = [];
  let chars = 0;
  for (const inv of inventories) {
    const queryPreview = inv.command.startsWith('tool:find ')
      ? inv.command.slice('tool:find '.length, 180)
      : inv.command.slice(0, 180);
    const totalMatch = /"total"\s*:\s*(\d+)/.exec(inv.head);
    const prefixMatch = /"commonPrefix"\s*:\s*"([^"]+)"/.exec(inv.head);
    const dotMatch = /"dotfileCount"\s*:\s*(\d+)/.exec(inv.head);
    const testMatch = /"testFileCount"\s*:\s*(\d+)/.exec(inv.head);
    const meta = [
      totalMatch ? `total=${totalMatch[1]}` : '',
      prefixMatch ? `prefix=${prefixMatch[1]}` : '',
      testMatch ? `tests=${testMatch[1]}` : '',
      dotMatch ? `dotfiles=${dotMatch[1]}` : '',
    ].filter(Boolean).join(', ');
    const line = meta ? `${queryPreview} => ${meta}` : `${queryPreview} => ${inv.head.slice(0, 120).replace(/\s+/g, ' ')}`;
    if (lines.length > 0 && chars + line.length + 1 > cap) {
      lines.push(`(+${inventories.length - lines.length} more file-inventory queries)`);
      break;
    }
    lines.push(line);
    chars += line.length + 1;
  }
  return [{
    command: `tool:find:files-summary (${inventories.length} unique file-inventory queries executed)`,
    success: true,
    head: lines.join('\n'),
  }];
}

/** Deduplicate and bound inspection receipts while preserving every shell `exec` command, shell failure,
 * unique `mode: "files"` inventories, and compact structural/binary/content-search ledgers. */
export function compactCompletionCommands(
  commands: readonly EvidenceCommand[],
  options: {
    readonly perInventoryCap?: number;
    readonly totalInventoryCap?: number;
    readonly maxInventories?: number;
    readonly readSummaryCap?: number;
    readonly searchSummaryCap?: number;
    readonly summarizeInventories?: boolean;
    readonly keepFailedInspections?: boolean;
  } = {},
): EvidenceCommand[] {
  const perInventoryCap = options.perInventoryCap ?? 1_800;
  const totalInventoryCap = options.totalInventoryCap ?? 8_000;
  const maxInventories = options.maxInventories ?? (totalInventoryCap <= 3_600 ? 2 : 4);
  const hasPopulatedInventory = commands.some(cmd => cmd.success && isFileInventoryReceipt(cmd) && !isCountOnlyOrTinyInventory(cmd.head));
  const hasSuccessfulInspection = hasPopulatedInventory
    || commands.some(cmd => cmd.success && isInspectionReceipt(cmd));
  const seenInventoryKeys = new Set<string>();
  const keptInventories: EvidenceCommand[] = [];
  const execAndFailed: EvidenceCommand[] = [];
  for (const cmd of commands) {
    if (!isInspectionReceipt(cmd)) {
      // Shell exec commands (passing or failing) are always preserved verbatim.
      execAndFailed.push(cmd);
      continue;
    }
    if (!cmd.success) {
      // Transient tool:find / tool:read exploration hiccups (e.g. regex typos or symlink warnings)
      // are dropped once subsequent successful inspections exist so they never poison acceptance.
      if (options.keepFailedInspections === true || !hasSuccessfulInspection) {
        execAndFailed.push(cmd);
      }
      continue;
    }
    if (!isFileInventoryReceipt(cmd)) continue;
    if (hasPopulatedInventory && isCountOnlyOrTinyInventory(cmd.head)) continue;
    const headKey = inventoryDedupKey(cmd.head);
    if (seenInventoryKeys.has(headKey)) continue;
    seenInventoryKeys.add(headKey);
    keptInventories.push(cmd.head.length > perInventoryCap ? { ...cmd, head: headAndTail(cmd.head, perInventoryCap) } : cmd);
  }
  // Prefer pure mode:files inventories first, then most recent unique inventories within totalInventoryCap.
  const orderedInventories = [
    ...keptInventories.filter(isPureFileInventoryReceipt),
    ...keptInventories.filter(cmd => !isPureFileInventoryReceipt(cmd)),
  ];
  const boundedInventories: EvidenceCommand[] = options.summarizeInventories === true
    ? summarizeFileInventories(orderedInventories, Math.min(totalInventoryCap, 1_600))
    : (() => {
        const result: EvidenceCommand[] = [];
        let invChars = 0;
        for (const inv of orderedInventories) {
          if (result.length >= maxInventories) break;
          const cost = inv.command.length + inv.head.length;
          if (result.length > 0 && invChars + cost > totalInventoryCap) continue;
          result.push(inv);
          invChars += cost;
        }
        return result;
      })();
  const summaries = summarizeNonInventoryInspections(commands, {
    ...(options.readSummaryCap === undefined ? {} : { readCap: options.readSummaryCap }),
    ...(options.searchSummaryCap === undefined ? {} : { searchCap: options.searchSummaryCap }),
  });
  return [...execAndFailed, ...boundedInventories, ...summaries];
}

/** Extract compact windows around cited line ranges from numbered `returnedContent`, falling back to head+tail. */
function excerptCitedLines(content: string, ranges: readonly (readonly [number, number])[], cap: number): string {
  if (content.length <= cap) return content;
  if (ranges.length === 0) return headAndTail(content, cap);
  const rows = content.split('\n');
  const parsed = rows.map(row => {
    const match = /^[ \t]*(\d+)\s*\|/.exec(row);
    return { row, line: match ? Number(match[1]) : null };
  });
  const matchedRows: string[] = [];
  const used = new Set<number>();
  // First pass: exact cited lines (with small +-1 context), spreading budget across distinct ranges.
  const perRangeBudget = Math.max(120, Math.floor(cap / Math.min(ranges.length, 6)));
  let totalChars = 0;
  for (const [start, end] of ranges) {
    let rangeChars = 0;
    let lastIncluded = -2;
    for (let i = 0; i < parsed.length; i++) {
      const item = parsed[i]!;
      if (item.line === null || item.line < start - 1 || item.line > end + 1) continue;
      if (used.has(i)) continue;
      const lineText = item.row.length > 180 ? `${item.row.slice(0, 177)}...` : item.row;
      if (rangeChars > 0 && rangeChars + lineText.length + 1 > perRangeBudget) break;
      if (totalChars + lineText.length + 1 > cap) break;
      if (matchedRows.length > 0 && i > lastIncluded + 1 && lastIncluded >= 0) {
        matchedRows.push('...');
        totalChars += 4;
      }
      matchedRows.push(lineText);
      used.add(i);
      lastIncluded = i;
      rangeChars += lineText.length + 1;
      totalChars += lineText.length + 1;
    }
    if (totalChars >= cap) break;
  }
  if (matchedRows.length === 0) return headAndTail(content, cap);
  const joined = matchedRows.join('\n');
  return joined.length <= cap ? joined : headAndTail(joined, cap);
}

function compactOrchestrationForModel(
  orchestration: JsonValue | undefined,
  mode: 'peer-inspections' | 'sibling-summaries' | 'integration-compact',
  peerAnswerCap?: number,
): JsonValue | undefined {
  if (!orchestration || typeof orchestration !== 'object' || Array.isArray(orchestration)) return orchestration;
  const planned = orchestration['plannedUnits'];
  let changed = false;
  let nextOrchestration: Record<string, JsonValue> = orchestration;

  if (Array.isArray(planned)) {
    const nextPlanned = planned.map(entry => {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
      const isDependentOrIntegration = typeof entry['acceptedAnswer'] === 'string';
      let nextEntry: Record<string, JsonValue> = entry;
      let entryChanged = false;

      // Strip noisy peer `tool:*` content-grep / read:inspection dumps from peer commands.
      // On unrelated siblings or tight `integration-compact` budgets, collapse verbose peer
      // command lists (retaining any actual shell exec commands on integration peers).
      if (Array.isArray(nextEntry['commands'])) {
        const cmds = nextEntry['commands'] as JsonValue[];
        if ((!isDependentOrIntegration && mode !== 'peer-inspections')
          || (mode === 'integration-compact' && peerAnswerCap !== undefined && peerAnswerCap <= 2_000)) {
          if (cmds.length > 0) {
            const execOnly = isDependentOrIntegration
              ? cmds.filter(cmd => cmd && typeof cmd === 'object' && !Array.isArray(cmd)
                && typeof cmd['command'] === 'string' && !cmd['command'].startsWith('tool:'))
              : [];
            const { commands: _omit, ...rest } = nextEntry;
            nextEntry = {
              ...rest,
              retainedCommandCount: cmds.length,
              ...(execOnly.length > 0 ? { commands: execOnly } : {}),
            };
            entryChanged = true;
          }
        } else {
          const filtered: JsonValue[] = [];
          const seenInv = new Set<string>();
          for (const cmd of cmds) {
            if (!cmd || typeof cmd !== 'object' || Array.isArray(cmd)) { filtered.push(cmd); continue; }
            const commandText = cmd['command'];
            const headText = cmd['head'];
            const ok = cmd['success'] !== false;
            if (typeof commandText === 'string' && commandText.startsWith('tool:') && ok) {
              const isInv = commandText.startsWith('tool:find ') && commandText.includes('"mode":"files"') && !commandText.includes('"mode":"content"');
              if (!isInv) { entryChanged = true; continue; }
              const key = typeof headText === 'string' ? headText.trim() : commandText;
              if (seenInv.has(key)) { entryChanged = true; continue; }
              seenInv.add(key);
              if (typeof headText === 'string' && headText.length > 800) {
                filtered.push({ ...cmd, head: headAndTail(headText, 800) });
                entryChanged = true;
                continue;
              }
            }
            filtered.push(cmd);
          }
          if (entryChanged) nextEntry = { ...nextEntry, commands: filtered };
        }
      }

      // Collapse verbose passed sibling `readObservations` (e.g. 76 files from unrelated u3)
      // when over budget so sibling units keep full budget for their own cited sourceReads.
      if (Array.isArray(nextEntry['readObservations'])) {
        const obs = nextEntry['readObservations'] as JsonValue[];
        if (!isDependentOrIntegration && mode !== 'peer-inspections' && obs.length > 0) {
          const { readObservations: _omit, ...rest } = nextEntry;
          nextEntry = { ...rest, readObservationCount: obs.length };
          entryChanged = true;
        } else if (isDependentOrIntegration && mode === 'integration-compact' && obs.length > 12) {
          const { readObservations: _omit, ...rest } = nextEntry;
          if (peerAnswerCap !== undefined && peerAnswerCap <= 1_500) {
            nextEntry = { ...rest, readObservationCount: obs.length };
          } else {
            const paths = obs.flatMap(o => o && typeof o === 'object' && !Array.isArray(o) && typeof o['path'] === 'string' ? [o['path']] : []);
            nextEntry = { ...rest, readObservationCount: obs.length, readObservationPaths: listedPaths(paths) };
          }
          entryChanged = true;
        }
      }

      if (mode === 'integration-compact' && peerAnswerCap !== undefined && typeof nextEntry['acceptedAnswer'] === 'string' && nextEntry['acceptedAnswer'].length > peerAnswerCap) {
        nextEntry = { ...nextEntry, acceptedAnswer: headAndTail(nextEntry['acceptedAnswer'], peerAnswerCap) };
        entryChanged = true;
      }

      if (entryChanged) changed = true;
      return entryChanged ? nextEntry : entry;
    });
    if (changed) nextOrchestration = { ...nextOrchestration, plannedUnits: nextPlanned };
  }

  // On large reviews, strip full file text from `currentFiles` observations when compacting;
  // when still over budget on read-only units (no changed paths), collapse large SHA-256
  // `currentFiles` tables (e.g. 160-220 rows = 8-12 KB of hashes) to a concise summary so
  // cited `sourceReads.returnedContent` gets that budget instead of being wiped to 0.
  if (mode !== 'peer-inspections' && Array.isArray(nextOrchestration['currentFiles'])) {
    const cf = nextOrchestration['currentFiles'] as JsonValue[];
    if (mode === 'integration-compact' && cf.length > 20) {
      const okCount = cf.filter(row => row && typeof row === 'object' && !Array.isArray(row) && row['success'] === true).length;
      changed = true;
      nextOrchestration = {
        ...nextOrchestration,
        currentFiles: {
          representation: 'current-files-summary',
          observedCount: cf.length,
          verifiedCount: okCount,
          meaning: 'Summary of native host current-file observations for this read-only unit; complete per-file hashes remain in the native evidence record.',
        },
      };
    } else {
      let cfChanged = false;
      const nextCf = cf.map(row => {
        if (row && typeof row === 'object' && !Array.isArray(row) && typeof row['text'] === 'string') {
          cfChanged = true;
          const { text: _omit, ...meta } = row;
          return meta;
        }
        return row;
      });
      if (cfChanged) {
        changed = true;
        nextOrchestration = { ...nextOrchestration, currentFiles: nextCf };
      }
    }
  }

  return changed ? nextOrchestration : orchestration;
}

function fitNormalContextEvidence(evidence: UnitEvidence): UnitEvidence {
  let current = evidence;
  // Measure the ACTUAL projected model-facing state (after observationTable compresses
  // `currentFiles`, `reviewInventory`, and `sourceReads`), not raw unprojected JSON where
  // 160-220 `currentFiles` rows inflate size by +35-45 KB before table projection.
  const projectedChars = (candidate: UnitEvidence): number => {
    const parsedReport = parseCompletionReport(candidate.output);
    const effectiveOutput = typeof parsedReport?.finalAnswer === 'string' ? parsedReport.finalAnswer : candidate.output;
    return JSON.stringify({
      output: effectiveOutput,
      evidence: projectCheckEvidence(judgeEvidence(candidate) as CheckState),
    }).length;
  };
  const estimateCurrentTokens = (): number => Math.ceil(projectedChars(current) / 3);

  // Always replace verbose content-grep / `read:inspection` dumps and deduplicate repeated
  // inventories when `sourceReads` already carries actual read files, so `unit-quality` gets
  // clean structural/binary/search ledgers without duplicate or truncated inspection noise.
  // Always compact from raw `evidence.commands` (never re-compacting an already-summarized list).
  if (current.sourceReads?.length && evidence.commands.some(isInspectionReceipt)) {
    current = {
      ...current,
      commands: compactCompletionCommands(evidence.commands, { perInventoryCap: 1_500, totalInventoryCap: 4_500, maxInventories: 3 }),
    };
  }

  if (estimateCurrentTokens() <= MODEL_EVIDENCE_TARGET_TOKENS) return current;

  // Step 0: compact peer orchestration data FIRST:
  // (a) strip noisy peer tool:* inspection dumps,
  // (b) collapse unrelated passed sibling readObservations/commands to counts so one passing
  //     sibling (e.g. 76 reads + 51 commands) never pushes remaining units into 150k-token mode.
  for (const mode of ['peer-inspections', 'sibling-summaries'] as const) {
    const compacted = compactOrchestrationForModel(current.orchestration, mode);
    if (compacted !== undefined && compacted !== current.orchestration) {
      current = { ...current, orchestration: compacted };
      if (estimateCurrentTokens() <= MODEL_EVIDENCE_TARGET_TOKENS) return current;
    }
  }

  // Classify sourceReads into line-cited (Tier 1), path-only cited (Tier 2), and uncited (Tier 3).
  const allReadPaths = (current.sourceReads ?? []).map(read => read.path);
  const readInfo = (current.sourceReads ?? []).map(read => {
    const cited = citedRangesForPath(read.path, allReadPaths, current.output);
    const outLower = current.output.toLowerCase();
    const base = read.path.split('/').pop()?.toLowerCase() ?? '';
    const mentioned = cited.mentioned || outLower.includes(read.path.toLowerCase()) || (base.length > 0 && outLower.includes(base));
    return { read, ranges: cited.ranges, mentioned };
  });

  // Step 1: drop `returnedContent` on UNCITED reads FIRST (preserving every path,
  // returnedRanges, and returnedLines for coverage accounting).
  if (readInfo.some(info => info.read.returnedContent && !info.mentioned && info.ranges.length === 0)) {
    current = {
      ...current,
      sourceReads: readInfo.map(info => {
        if (!info.read.returnedContent || info.mentioned || info.ranges.length > 0) return info.read;
        const { returnedContent: _omit, contentKind: _kind, ...meta } = info.read;
        return meta;
      }),
    };
    if (estimateCurrentTokens() <= MODEL_EVIDENCE_TARGET_TOKENS) return current;
  }

  // Step 2: deduplicate and bound `inspections` BEFORE shrinking cited source code — keep all
  // shell `exec` commands, all failures, and unique deduplicated `mode: "files"` inventories.
  if (evidence.commands.some(isInspectionReceipt)) {
    current = {
      ...current,
      commands: compactCompletionCommands(evidence.commands, { perInventoryCap: 1_500, totalInventoryCap: 4_500, maxInventories: 3 }),
    };
    if (estimateCurrentTokens() <= MODEL_EVIDENCE_TARGET_TOKENS) return current;
  }

  // Step 3: if still over budget, drop `returnedContent` on path-only mentioned reads (Tier 2)
  // before touching line-cited finding files (Tier 1).
  const hasTier1 = readInfo.some(info => info.read.returnedContent && info.ranges.length > 0);
  if (hasTier1 && readInfo.some(info => info.read.returnedContent && info.ranges.length === 0)) {
    current = {
      ...current,
      sourceReads: (current.sourceReads ?? []).map((read, index) => {
        if (!read.returnedContent || readInfo[index]!.ranges.length > 0) return read;
        const { returnedContent: _omit, contentKind: _kind, ...meta } = read;
        return meta;
      }),
    };
    if (estimateCurrentTokens() <= MODEL_EVIDENCE_TARGET_TOKENS) return current;
  }

  // Step 4: dynamically allocate the remaining normal-context budget across cited reads using
  // line-targeted excerpts (`excerptCitedLines`) so cited findings KEEP real source lines
  // instead of ever being wiped wholesale to 0.
  const step4Reads = current.sourceReads;
  if (step4Reads?.some(read => read.returnedContent)) {
    const metadataOnlyReads = step4Reads.map(read => {
      if (!read.returnedContent) return read;
      const { returnedContent: _omit, contentKind: _kind, ...meta } = read;
      return meta;
    });
    let fixedChars = projectedChars({ ...current, sourceReads: metadataOnlyReads });
    // Before starving cited source lines, tighten `inspections` first (always from raw
    // `evidence.commands` so inspection counts stay exact, summarizing overlapping `mode: "files"`
    // inventories on huge >80-read units so mid-JSON truncated inventories never crowd out cited code).
    if (MODEL_EVIDENCE_TARGET_CHARS - fixedChars < 24_000 && evidence.commands.some(isInspectionReceipt)) {
      current = {
        ...current,
        commands: compactCompletionCommands(evidence.commands, {
          perInventoryCap: 1_000,
          totalInventoryCap: 2_200,
          maxInventories: 2,
          readSummaryCap: 1_400,
          searchSummaryCap: 800,
          summarizeInventories: step4Reads.length > 80,
        }),
      };
      fixedChars = projectedChars({ ...current, sourceReads: metadataOnlyReads });
    }
    // On large read-only units (160-220 reads), a massive SHA-256 `currentFiles` table can eat
    // 8-12 KB and starve cited `returnedContent`; collapse it to a summary when remaining space
    // for cited source code would otherwise drop below 15 KB.
    if (current.changedPaths.length === 0 && MODEL_EVIDENCE_TARGET_CHARS - fixedChars < 15_000) {
      const compactedCf = compactOrchestrationForModel(current.orchestration, 'integration-compact');
      if (compactedCf !== undefined && compactedCf !== current.orchestration) {
        current = { ...current, orchestration: compactedCf };
        fixedChars = projectedChars({ ...current, sourceReads: metadataOnlyReads });
      }
    }
    const activeIndices = step4Reads
      .map((read, index) => ({ index, read, rangeCount: readInfo[index]!.ranges.length }))
      .filter(entry => Boolean(entry.read.returnedContent));
    // On >80-read units, reads carrying returnedContent are emitted as full plain objects
    // while metadata-only reads are grouped by directory (~85 chars/read structural delta).
    const plainObjectDelta = step4Reads.length > 80 ? activeIndices.length * 85 : 0;
    const remainingChars = Math.max(0, MODEL_EVIDENCE_TARGET_CHARS - fixedChars - plainObjectDelta - 1_200);

    if (activeIndices.length > 0 && remainingChars >= 300) {
      const minUsefulExcerpt = 320;
      let chosen = activeIndices;
      if (Math.floor(remainingChars / chosen.length) < minUsefulExcerpt) {
        // Too many cited files to fit every one at >=280 chars: keep real excerpts on the most
        // heavily cited files rather than wiping all of them to 0.
        const maxFiles = Math.max(1, Math.floor(remainingChars / minUsefulExcerpt));
        chosen = [...activeIndices]
          .sort((a, b) => b.rangeCount - a.rangeCount || a.index - b.index)
          .slice(0, maxFiles);
      }
      const chosenSet = new Set(chosen.map(entry => entry.index));
      // Water-filling allocation: short cited files keep 100% of their returnedContent first and
      // donate their unused share to longer cited files so no normal-context budget is wasted.
      const sortedByLen = [...chosen].sort((a, b) => (a.read.returnedContent?.length ?? 0) - (b.read.returnedContent?.length ?? 0));
      let pool = remainingChars;
      let left = sortedByLen.length;
      const capByIndex = new Map<number, number>();
      for (const entry of sortedByLen) {
        const share = Math.max(minUsefulExcerpt, Math.floor(pool / left));
        const len = entry.read.returnedContent?.length ?? 0;
        const allocated = Math.min(len, share);
        capByIndex.set(entry.index, share);
        pool = Math.max(0, pool - allocated);
        left -= 1;
      }
      current = {
        ...current,
        sourceReads: step4Reads.map((read, index) => {
          if (!read.returnedContent) return read;
          if (!chosenSet.has(index)) {
            const { returnedContent: _omit, contentKind: _kind, ...meta } = read;
            return meta;
          }
          const perFileCap = capByIndex.get(index) ?? minUsefulExcerpt;
          if (read.returnedContent.length <= perFileCap) return read;
          return { ...read, returnedContent: excerptCitedLines(read.returnedContent, readInfo[index]!.ranges, perFileCap) };
        }),
      };
      if (estimateCurrentTokens() <= MODEL_EVIDENCE_TARGET_TOKENS) return current;
    }
  }

  // Step 5 (hard normal-context guarantee for huge integration/multi-unit states):
  // compact integration peer observations/answers and tighten inventory/excerpt caps so no
  // unit check ever crosses Jev's 32k normal-context ceiling.
  if (evidence.commands.some(isInspectionReceipt)) {
    current = {
      ...current,
      commands: compactCompletionCommands(evidence.commands, {
        perInventoryCap: 900,
        totalInventoryCap: 2_000,
        maxInventories: 2,
        readSummaryCap: 1_200,
        searchSummaryCap: 700,
        summarizeInventories: (current.sourceReads?.length ?? 0) > 80,
      }),
    };
    if (estimateCurrentTokens() <= MODEL_EVIDENCE_TARGET_TOKENS) return current;
  }

  for (const peerAnswerCap of [6_000, 3_500, 2_000, 1_200, 600]) {
    const compacted = compactOrchestrationForModel(current.orchestration, 'integration-compact', peerAnswerCap);
    if (compacted !== undefined && compacted !== current.orchestration) {
      current = { ...current, orchestration: compacted };
      if (estimateCurrentTokens() <= MODEL_EVIDENCE_TARGET_TOKENS) return current;
    }
  }

  for (const perFileCap of [400, 240]) {
    if (!current.sourceReads?.some(read => read.returnedContent)) break;
    current = {
      ...current,
      sourceReads: current.sourceReads.map((read, index) => read.returnedContent && read.returnedContent.length > perFileCap
        ? { ...read, returnedContent: excerptCitedLines(read.returnedContent, readInfo[index]!.ranges, perFileCap) }
        : read),
    };
    if (estimateCurrentTokens() <= MODEL_EVIDENCE_TARGET_TOKENS) return current;
  }

  if (estimateCurrentTokens() > MODEL_EVIDENCE_TARGET_TOKENS && current.sourceReads?.some(read => read.returnedContent)) {
    current = {
      ...current,
      sourceReads: current.sourceReads.map(read => {
        if (!read.returnedContent) return read;
        const { returnedContent: _omit, contentKind: _kind, ...meta } = read;
        return meta;
      }),
    };
  }

  return current;
}

/** Avoid duplicating a large `finalAnswer` body inside `completionReport` when it is already
 * supplied verbatim in `output`, keeping integration-unit checks inside Jev's 32k context window. */
function completionReportMetadata(report: NonNullable<ReturnType<typeof parseCompletionReport>>): JsonValue {
  if (typeof report.finalAnswer !== 'string') return report as unknown as JsonValue;
  const { finalAnswer: _dup, ...rest } = report;
  return {
    ...rest,
    finalAnswer: `[supplied verbatim in output (${report.finalAnswer.length} chars)]`,
  } as unknown as JsonValue;
}

/** The judge's whole state, as the judge pattern builds it: `{ goal, output, evidence }`. */
export function judgeState(unit: Pick<ContractUnit, 'goal'>, evidence: UnitEvidence): CheckState {
  const fitted = fitNormalContextEvidence(evidence);
  const report = parseCompletionReport(fitted.output);
  // Downstream native artifact checks consume raw judgeEvidence observations;
  // only this final model-facing state receives the lossless table view.
  const projected = projectCheckEvidence(judgeEvidence(fitted) as CheckState);
  if (typeof report?.finalAnswer === 'string') return { goal: unit.goal, output: report.finalAnswer,
    evidence: { ...projected, completionReport: completionReportMetadata(report),
      deliverySource: { field: 'finalAnswer',
        meaning: 'output is the exact proposed user-facing finalAnswer from the current completion report. The complete parsed report metadata remains supplied for criteria about its fields, supporting work and attribution. Report text is a proposal, never proof of execution or approval.' } } };
  return { goal: unit.goal, output: fitted.output, evidence: projected };
}

/** The quality battery's state (design 4.4). */
export function qualityState(unit: Pick<ContractUnit, 'goal' | 'brief'>, evidence: UnitEvidence): CheckState {
  const fitted = fitNormalContextEvidence(evidence);
  const hostOperations = actualHostOperations(fitted);
  const report = parseCompletionReport(fitted.output);
  const { commands, inspections } = partitionedCommandEvidence(fitted.commands);
  const hasFinalAnswer = typeof report?.finalAnswer === 'string';
  return projectCheckEvidence({
    ...(hostOperations.length ? { hostOperations } : {}),
    ...(fitted.orchestration === undefined ? {} : { orchestration: fitted.orchestration }),
    ...sourceReadState(fitted),
    goal: unit.goal,
    brief: unit.brief,
    changedPaths: listedPaths(fitted.changedPaths),
    diff: fitted.diff,
    omitted: listedPaths(fitted.omitted),
    commands,
    ...(inspections === undefined ? {} : { inspections }),
    // A gate's result shows a claim such as "the tests pass" as well as a command the agent ran.
    ...(fitted.gates === undefined ? {} : { gates: gateEvidence(fitted.gates) }),
    output: hasFinalAnswer ? report.finalAnswer! : fitted.output,
    ...(hasFinalAnswer ? { completionReport: completionReportMetadata(report),
      deliverySource: { field: 'finalAnswer',
        phase: 'candidate-before-native-acceptance-and-publication',
        meaning: 'output is the exact parsed proposed release finalAnswer, not an already published response or proof of performed work. The parsed completion report metadata remains supplied without repeating the full text. The host releases this text only after separate native checks and successful owner publication; the current unit need not perform those future host steps. Every claimed substantive result, read, test or other execution still needs its actual relevant evidence. Internal pending-check metadata is not a claim that task work was omitted; explicit premature claims of native approval remain unsupported. No approval is granted by this state.' } } : {}),
  });
}

/**
 * Host operations not already in the state: the owner-read validation and the
 * private archive reads. The current-file reads are in `orchestration.currentFiles`
 * once and are not repeated here.
 */
function actualHostOperations(evidence: UnitEvidence): JsonValue[] {
  const orchestration = evidence.orchestration;
  if (!orchestration || typeof orchestration !== 'object' || Array.isArray(orchestration)) return [];
  const archives = orchestration['privateArtifacts'];
  const owner = orchestration['ownerPriorReads'];
  const ownerValidation = owner && typeof owner === 'object' && !Array.isArray(owner)
    && owner['kind'] === 'original-owner-read-observations' ? owner['hostValidation'] : undefined;
  return [...(ownerValidation ? [ownerValidation] : []), ...(Array.isArray(archives) ? archives : []).flatMap(archive => archive && typeof archive === 'object' && !Array.isArray(archive)
    && archive['kind'] === 'contract-read-receipts' && archive['hostFileRead'] ? [archive['hostFileRead']] : [])];
}

function sourceReadState(evidence: UnitEvidence): CheckState {
  if (!evidence.sourceReads?.length) return {};
  const host = evidence.orchestration;
  const currentFiles = host && typeof host === 'object' && !Array.isArray(host) && Array.isArray(host['currentFiles']) ? host['currentFiles'] : [];
  return {
    sourceReads: evidence.sourceReads.map(read => ({ ...compactJsonReference(read, currentFiles), returnedRanges: [...read.returnedRanges] })),
    sourceReadMeaning: 'These host-collected ranges establish which complete source lines were actually returned by successful read tools. Host-bound offsets retain plain returns as well as numbered ones; displayed line labels may be normalized from those offsets. returnedContent carries actual retained source text, as contentKind records; it may be a subset of returnedRanges. A referenceProjection explicitly marks a byte-bound JSON view with display labels and whitespace outside string literals removed; all original tokens and literal values remain, and exact original returned text stays retained. For large inputs, Jev may identify receipt-only citation paragraphs: their source quotations are omitted from this check view while the full report, all returned-range records and raw saved evidence remain intact. Substantive and mixed citation contexts retain their primary text. Read scope alone does not establish semantic review quality or validate findings; missing primary text is not proof of a substantive claim. Judge the substantive work against the provided source evidence separately. This is the current native acceptance check; do not demand an earlier approval of this same check.',
  };
}

/** Estimated tokens of the larger of the two check states for this evidence. */
export function evidenceTokens(unit: Pick<ContractUnit, 'goal' | 'brief'>, evidence: UnitEvidence): number {
  return Math.max(estimateTokens(judgeState(unit, evidence)), estimateTokens(qualityState(unit, evidence)));
}

// ── Trimming (design 4.3) ─────────────────────────────────────────────────────

/** The head and tail of `text` within `cap` characters, with the cut stated. */
export function headAndTail(text: string, cap: number): string {
  if (text.length <= cap) return text;
  const keep = Math.floor(cap / 2);
  return `${text.slice(0, keep)}\n[... ${text.length - 2 * keep} characters omitted ...]\n${text.slice(text.length - keep)}`;
}

/** The last `cap` characters of `text`, with the cut stated. */
export function tail(text: string, cap: number): string {
  if (text.length <= cap) return text;
  return `[... ${text.length - cap} characters omitted ...]\n${text.slice(text.length - cap)}`;
}

/** Changes in fill order: the unit's `files` in their listed order, then the rest smallest first. */
function fillOrder(changes: readonly FileChange[], files: readonly string[]): FileChange[] {
  const rank = (path: string): number => {
    const index = files.indexOf(path);
    return index === -1 ? files.length : index;
  };
  return [...changes].sort((a, b) => rank(a.path) - rank(b.path) || a.diff.length - b.diff.length);
}

/** Assemble complete evidence without per-file, command, output or total cuts. */
export function trimEvidence(raw: RawUnitEvidence, unit: Pick<ContractUnit, 'goal' | 'brief' | 'files'>): UnitEvidence {
  return {
    ...(raw.orchestration === undefined ? {} : { orchestration: raw.orchestration }),
    ...(raw.sourceReads?.length ? { sourceReads: raw.sourceReads } : {}),
    output: raw.output,
    changedPaths: raw.changes.map(change => change.path),
    diff: fillOrder(raw.changes, unit.files).map(change => change.diff).join('\n\n'),
    omitted: [],
    ...(raw.claims === undefined ? {} : { claims: raw.claims }),
    ...(raw.gates === undefined ? {} : { gates: raw.gates }),
    commands: raw.commands,
  };
}
