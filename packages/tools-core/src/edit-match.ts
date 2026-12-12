import { extname } from 'node:path';
import type { JudgmentPort } from '@goodvibes/judgment';
import { editTargetBattery } from './batteries.ts';

/**
 * Fuzzy, whitespace-normalized, regex, AST-symbol, and `@ast-grep/napi` structural edit engine
 * lifted from `main@0793f5bee:platform/tools/edit/{match,edit-text,core}.ts`.
 */

export type EditMatchMode = 'exact' | 'fuzzy' | 'regex' | 'ast' | 'ast_pattern';
export type EditOccurrence = 'first' | 'last' | 'all' | number;
export type EditStatus = 'applied' | 'not_found' | 'ambiguous' | 'conflict' | 'failed';

export interface EditHints {
  readonly near_line?: number | undefined;
  readonly in_function?: string | undefined;
  readonly in_class?: string | undefined;
  readonly after?: string | undefined;
  readonly before?: string | undefined;
}

export interface EditMatchOptions {
  readonly mode?: EditMatchMode | undefined;
  readonly case_sensitive?: boolean | undefined;
  readonly whitespace_sensitive?: boolean | undefined;
  readonly multiline?: boolean | undefined;
}

export interface EditSpec {
  readonly path?: string | undefined;
  readonly find?: string | undefined;
  readonly find_base64?: string | undefined;
  readonly replace?: string | undefined;
  readonly replace_base64?: string | undefined;
  readonly occurrence?: EditOccurrence | undefined;
  readonly hints?: EditHints | undefined;
  readonly match?: EditMatchOptions | undefined;
}

export interface EditMatchSpan {
  readonly start: number;
  readonly end: number;
  readonly text: string;
  readonly replacement?: string | undefined;
}

export interface NearWindowCandidate {
  readonly startLine: number;
  readonly endLine: number;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly score: number;
  readonly preview: string;
}

export interface ComputeEditResult {
  readonly status: EditStatus;
  readonly updatedContent?: string | undefined;
  readonly replacements: number;
  readonly warnings: readonly string[];
  readonly usedFallback?: 'whitespace' | 'fuzzy_line' | 'exact_from_ast' | undefined;
  readonly error?: string | undefined;
  readonly nearestWindows?: readonly NearWindowCandidate[] | undefined;
}

const NEAR_WINDOW_ANCHORS = 48;
const NEAR_WINDOW_SHOW_SCORE = 0.3;
const MAX_JUDGED_EDIT_CHARS = 20_000;

export const AST_GREP_LANG_BY_EXTENSION: Readonly<Record<string, 'TypeScript' | 'Tsx' | 'JavaScript' | 'Css' | 'Html'>> = {
  '.ts': 'TypeScript',
  '.mts': 'TypeScript',
  '.cts': 'TypeScript',
  '.tsx': 'Tsx',
  '.js': 'JavaScript',
  '.mjs': 'JavaScript',
  '.cjs': 'JavaScript',
  '.jsx': 'Tsx',
  '.css': 'Css',
  '.html': 'Html',
  '.htm': 'Html',
};

interface AstGrepNodeLike {
  range(): { start: { index: number; line: number }; end: { index: number; line: number } };
  text(): string;
  getMatch(name: string): AstGrepNodeLike | null;
  getMultipleMatches(name: string): AstGrepNodeLike[];
  findAll(pattern: string | Record<string, unknown>): AstGrepNodeLike[];
}

interface AstGrepModuleLike {
  Lang: Readonly<Record<string, unknown>>;
  parse(lang: unknown, source: string): { root(): AstGrepNodeLike };
}

let cachedAstGrep: AstGrepModuleLike | null | undefined;

async function loadAstGrep(): Promise<AstGrepModuleLike | null> {
  if (cachedAstGrep !== undefined) return cachedAstGrep;
  try {
    const mod = (await import('@ast-grep/napi')) as unknown as AstGrepModuleLike;
    cachedAstGrep = mod && typeof mod.parse === 'function' ? mod : null;
  } catch {
    cachedAstGrep = null;
  }
  return cachedAstGrep;
}

/**
 * Resolve `find`/`find_base64` and `replace`/`replace_base64`.
 * Base64 wins if present; if both plain and base64 are supplied and disagree, refuses cleanly.
 */
function decodeStrictBase64Utf8(raw: string): string | undefined {
  const compact = raw.replace(/\s+/g, '');
  if (compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) {
    return undefined;
  }
  return Buffer.from(compact, 'base64').toString('utf8');
}

export function resolveEditText(spec: Pick<EditSpec, 'find' | 'find_base64' | 'replace' | 'replace_base64'>):
  | { readonly ok: true; readonly find: string; readonly replace: string }
  | { readonly ok: false; readonly error: string } {
  let findText: string | undefined;
  if (spec.find_base64 !== undefined) {
    const decoded = decodeStrictBase64Utf8(spec.find_base64);
    if (decoded === undefined) {
      return { ok: false, error: 'Invalid base64 in find_base64.' };
    }
    if (spec.find !== undefined && spec.find !== decoded) {
      return { ok: false, error: 'Both find and find_base64 were provided and disagree.' };
    }
    findText = decoded;
  } else {
    findText = spec.find;
  }
  if (!findText) {
    return { ok: false, error: 'Edit target/find text must be non-empty.' };
  }

  let replaceText: string;
  if (spec.replace_base64 !== undefined) {
    const decoded = decodeStrictBase64Utf8(spec.replace_base64);
    if (decoded === undefined) {
      return { ok: false, error: 'Invalid base64 in replace_base64.' };
    }
    if (spec.replace !== undefined && spec.replace !== decoded) {
      return { ok: false, error: 'Both replace and replace_base64 were provided and disagree.' };
    }
    replaceText = decoded;
  } else {
    replaceText = spec.replace ?? '';
  }

  return { ok: true, find: findText, replace: replaceText };
}

function buildLineStarts(content: string): number[] {
  const starts = [0];
  for (let i = 0; i < content.length; i += 1) {
    if (content[i] === '\n') starts.push(i + 1);
  }
  return starts;
}

function offsetToLine1(lineStarts: readonly number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid]! <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.max(1, hi + 1);
}

function findExactSpans(content: string, find: string, caseSensitive: boolean): EditMatchSpan[] {
  const hay = caseSensitive ? content : content.toLowerCase();
  const needle = caseSensitive ? find : find.toLowerCase();
  if (!needle) return [];
  const spans: EditMatchSpan[] = [];
  let idx = 0;
  while (idx <= hay.length - needle.length) {
    const pos = hay.indexOf(needle, idx);
    if (pos < 0) break;
    spans.push({ start: pos, end: pos + needle.length, text: content.slice(pos, pos + needle.length) });
    idx = pos + Math.max(1, needle.length);
  }
  return spans;
}

function findWhitespaceNormalizedSpans(content: string, find: string, caseSensitive: boolean): EditMatchSpan[] {
  const needleTokens = find.match(/\S+/g);
  if (!needleTokens || needleTokens.length === 0) return [];
  const normNeedle = caseSensitive ? needleTokens : needleTokens.map((t) => t.toLowerCase());
  const hayTokens: Array<{ readonly tok: string; readonly start: number; readonly end: number }> = [];
  const re = /\S+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(content)) !== null) {
    hayTokens.push({
      tok: caseSensitive ? m[0] : m[0].toLowerCase(),
      start: m.index,
      end: m.index + m[0].length,
    });
  }
  const spans: EditMatchSpan[] = [];
  let i = 0;
  while (i <= hayTokens.length - normNeedle.length) {
    let ok = true;
    for (let j = 0; j < normNeedle.length; j += 1) {
      if (hayTokens[i + j]!.tok !== normNeedle[j]) {
        ok = false;
        break;
      }
    }
    if (ok) {
      const start = hayTokens[i]!.start;
      const end = hayTokens[i + normNeedle.length - 1]!.end;
      spans.push({ start, end, text: content.slice(start, end) });
      i += normNeedle.length;
    } else {
      i += 1;
    }
  }
  return spans;
}

function findBraceScopeRange(content: string, anchorRegex: RegExp): Array<{ readonly start: number; readonly end: number }> {
  const ranges: Array<{ readonly start: number; readonly end: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = anchorRegex.exec(content)) !== null) {
    const lineEnd = content.indexOf('\n', m.index);
    const headerSlice = content.slice(m.index, lineEnd === -1 ? content.length : lineEnd);
    const braceInHeader = headerSlice.indexOf('{');
    // Indentation-scoped Python/YAML blocks (`def foo():` without `{` on header line)
    if (braceInHeader === -1 && /:\s*(?:#.*)?$/.test(headerSlice)) {
      const lineStart = content.lastIndexOf('\n', m.index) + 1;
      const baseIndent = (content.slice(lineStart, m.index).match(/^[ \t]*/)?.[0] ?? '').length;
      let cursor = lineEnd === -1 ? content.length : lineEnd + 1;
      let end = content.length;
      while (cursor < content.length) {
        const nextNl = content.indexOf('\n', cursor);
        const rawLine = content.slice(cursor, nextNl === -1 ? content.length : nextNl);
        if (rawLine.trim().length > 0) {
          const indent = (rawLine.match(/^[ \t]*/)?.[0] ?? '').length;
          if (indent <= baseIndent) {
            end = cursor;
            break;
          }
        }
        if (nextNl === -1) break;
        cursor = nextNl + 1;
      }
      ranges.push({ start: m.index, end });
      continue;
    }

    const braceStart = content.indexOf('{', m.index + m[0].length - 1);
    if (braceStart < 0) continue;
    let depth = 0;
    let end = content.length;
    let inQuote: string | null = null;
    let inLineComment = false;
    let inBlockComment = false;
    for (let i = braceStart; i < content.length; i += 1) {
      const ch = content[i]!;
      const next = content[i + 1];
      if (inLineComment) {
        if (ch === '\n') inLineComment = false;
        continue;
      }
      if (inBlockComment) {
        if (ch === '*' && next === '/') { inBlockComment = false; i += 1; }
        continue;
      }
      if (inQuote) {
        if (ch === '\\') { i += 1; continue; }
        if (ch === inQuote) inQuote = null;
        continue;
      }
      if (ch === '/' && next === '/') { inLineComment = true; i += 1; continue; }
      if (ch === '/' && next === '*') { inBlockComment = true; i += 1; continue; }
      if (ch === "'" || ch === '"' || ch === '`') { inQuote = ch; continue; }
      if (ch === '{') depth += 1;
      else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          end = i + 1;
          break;
        }
      }
    }
    ranges.push({ start: m.index, end });
  }
  return ranges;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function applyEditHints(
  content: string,
  spans: readonly EditMatchSpan[],
  hints: EditHints | undefined,
): EditMatchSpan[] {
  if (!hints || spans.length === 0) return [...spans];
  let filtered = [...spans];

  if (hints.after) {
    const idx = content.indexOf(hints.after);
    if (idx < 0) return [];
    const cutoff = idx + hints.after.length;
    filtered = filtered.filter((s) => s.start >= cutoff);
  }
  if (hints.before) {
    const idx = content.indexOf(hints.before);
    if (idx < 0) return [];
    filtered = filtered.filter((s) => s.end <= idx);
  }
  if (hints.in_function) {
    const fnName = escapeRegExp(hints.in_function);
    const fnRe = new RegExp(
      `(?:\\bfunction\\s+${fnName}\\b|\\b(?:const|let|var)\\s+${fnName}\\s*=\\s*(?:async\\s*)?(?:\\([^)]*\\)|[A-Za-z_$][\\w$]*)\\s*=>|\\b(?:async\\s+)?${fnName}\\s*\\([^)]*\\)\\s*(?::[^{=]+)?\\{|\\bdef\\s+${fnName}\\s*\\()`,
      'g',
    );
    const ranges = findBraceScopeRange(content, fnRe);
    if (ranges.length === 0) return [];
    filtered = filtered.filter((s) => ranges.some((r) => s.start >= r.start && s.end <= r.end));
  }
  if (hints.in_class) {
    const clsName = escapeRegExp(hints.in_class);
    const clsRe = new RegExp(`\\bclass\\s+${clsName}\\b[^{]*\\{`, 'g');
    const ranges = findBraceScopeRange(content, clsRe);
    if (ranges.length === 0) return [];
    filtered = filtered.filter((s) => ranges.some((r) => s.start >= r.start && s.end <= r.end));
  }
  if (hints.near_line !== undefined && filtered.length > 1) {
    const lineStarts = buildLineStarts(content);
    let best = filtered[0]!;
    let bestDist = Math.abs(offsetToLine1(lineStarts, best.start) - hints.near_line);
    for (let i = 1; i < filtered.length; i += 1) {
      const cand = filtered[i]!;
      const dist = Math.abs(offsetToLine1(lineStarts, cand.start) - hints.near_line);
      if (dist < bestDist) {
        best = cand;
        bestDist = dist;
      }
    }
    filtered = [best];
  }
  return filtered;
}

function selectOccurrences(
  spans: readonly EditMatchSpan[],
  occurrence: EditOccurrence | undefined,
): { readonly ok: true; readonly selected: readonly EditMatchSpan[] } | { readonly ok: false; readonly status: 'ambiguous' | 'not_found'; readonly error: string } {
  if (spans.length === 0) {
    return { ok: false, status: 'not_found', error: 'No matching spans found.' };
  }
  if (occurrence === 'all') return { ok: true, selected: spans };
  if (occurrence === 'first') return { ok: true, selected: [spans[0]!] };
  if (occurrence === 'last') return { ok: true, selected: [spans[spans.length - 1]!] };
  if (typeof occurrence === 'number') {
    const idx = Math.floor(occurrence) - 1;
    const item = spans[idx];
    if (!item) {
      return { ok: false, status: 'not_found', error: `Occurrence ${occurrence} out of range (matched ${spans.length}).` };
    }
    return { ok: true, selected: [item] };
  }
  if (spans.length > 1) {
    return {
      ok: false,
      status: 'ambiguous',
      error: `Ambiguous edit: matched ${spans.length} occurrences. Add surrounding context, hints, or specify occurrence ("first" | "last" | "all" | index).`,
    };
  }
  return { ok: true, selected: [spans[0]!] };
}

function applySpansDescending(content: string, spans: readonly EditMatchSpan[], defaultReplace: string): string {
  const sorted = [...spans].sort((a, b) => b.start - a.start);
  let out = content;
  for (const s of sorted) {
    const rep = s.replacement ?? defaultReplace;
    out = `${out.slice(0, s.start)}${rep}${out.slice(s.end)}`;
  }
  return out;
}

function lineBigrams(line: string): Set<string> {
  const norm = line.trim().replace(/\s+/g, ' ');
  const grams = new Set<string>();
  if (norm.length < 2) {
    if (norm.length === 1) grams.add(norm);
    return grams;
  }
  for (let i = 0; i < norm.length - 1; i += 1) {
    grams.add(norm.slice(i, i + 2));
  }
  return grams;
}

function diceSimilarity(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 && b.size === 0) return 1;
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const g of a) {
    if (b.has(g)) shared += 1;
  }
  return (2 * shared) / (a.size + b.size);
}

/**
 * Find the closest line windows using character-bigram Dice similarity across the first line
 * (`NEAR_WINDOW_ANCHORS = 48` anchor starts) averaged over the full `find` line span.
 */
export function nearestWindows(content: string, find: string, count = 3): NearWindowCandidate[] {
  const fileLines = content.split('\n');
  const findLines = find.split('\n');
  const winLen = findLines.length;
  if (winLen === 0 || fileLines.length < winLen) return [];

  const lineStarts = buildLineStarts(content);
  const fileGrams = fileLines.map(lineBigrams);
  const findGrams = findLines.map(lineBigrams);
  const firstFindGrams = findGrams[0]!;

  const anchors: Array<{ readonly idx: number; readonly firstScore: number }> = [];
  for (let i = 0; i <= fileLines.length - winLen; i += 1) {
    const sc = diceSimilarity(fileGrams[i]!, firstFindGrams);
    if (sc > 0) anchors.push({ idx: i, firstScore: sc });
  }
  anchors.sort((a, b) => b.firstScore - a.firstScore);
  const topAnchors = anchors.slice(0, NEAR_WINDOW_ANCHORS);

  const candidates: NearWindowCandidate[] = [];
  for (const { idx } of topAnchors) {
    let sum = 0;
    for (let j = 0; j < winLen; j += 1) {
      sum += diceSimilarity(fileGrams[idx + j]!, findGrams[j]!);
    }
    const score = sum / winLen;
    if (score < NEAR_WINDOW_SHOW_SCORE) continue;
    const startOffset = lineStarts[idx]!;
    const endLineIdx = idx + winLen - 1;
    const endOffset = (lineStarts[endLineIdx] ?? content.length) + (fileLines[endLineIdx]?.length ?? 0);
    candidates.push({
      startLine: idx + 1,
      endLine: idx + winLen,
      startOffset,
      endOffset,
      score,
      preview: content.slice(startOffset, endOffset).slice(0, 240),
    });
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates.slice(0, count);
}

function collapseOutermostSpans(spans: readonly EditMatchSpan[]): { readonly spans: EditMatchSpan[]; readonly collapsed: number } {
  const sorted = [...spans].sort((a, b) => a.start - b.start || b.end - a.end);
  const kept: EditMatchSpan[] = [];
  let collapsed = 0;
  for (const s of sorted) {
    const prev = kept[kept.length - 1];
    if (prev && s.start < prev.end) {
      collapsed += 1;
      continue;
    }
    kept.push(s);
  }
  return { spans: kept, collapsed };
}

function substituteAstGrepTemplate(content: string, node: AstGrepNodeLike, replaceTemplate: string): string {
  // Single-pass substitution so `$VAR` occurrences inside captured `$$$ARGS` are never double-substituted.
  return replaceTemplate.replace(/\$\$\$([A-Z0-9_]+)|\$([A-Z0-9_]+)/g, (full, multiName: string | undefined, singleName: string | undefined) => {
    if (multiName !== undefined) {
      const matches = node.getMultipleMatches(multiName);
      if (matches.length === 0) return '';
      const start = matches[0]!.range().start.index;
      const end = matches[matches.length - 1]!.range().end.index;
      return content.slice(start, end);
    }
    if (singleName !== undefined) {
      const matched = node.getMatch(singleName);
      return matched ? matched.text() : full;
    }
    return full;
  });
}

function substituteRegexCaptures(match: RegExpExecArray, replaceTemplate: string): string {
  return replaceTemplate.replace(/\$(\$|\d+)/g, (_m, token: string) => {
    if (token === '$') return '$';
    const idx = Number.parseInt(token, 10);
    return match[idx] ?? '';
  });
}

async function computeAstPatternEdit(
  content: string,
  filePath: string | undefined,
  find: string,
  replace: string,
  occurrence: EditOccurrence | undefined,
  hints: EditHints | undefined,
  warnings: string[],
): Promise<ComputeEditResult | null> {
  const astGrep = await loadAstGrep();
  const ext = filePath ? extname(filePath).toLowerCase() : '';
  const langKey = AST_GREP_LANG_BY_EXTENSION[ext];
  if (!astGrep || !langKey || astGrep.Lang[langKey] === undefined) {
    warnings.push(`ast_pattern unavailable for "${filePath ?? '(unknown)'}"; falling back to exact match.`);
    return null;
  }
  let nodes: AstGrepNodeLike[];
  try {
    const root = astGrep.parse(astGrep.Lang[langKey], content).root();
    nodes = root.findAll(find);
  } catch (err) {
    warnings.push(`ast_pattern parse failed (${err instanceof Error ? err.message : String(err)}); falling back to exact match.`);
    return null;
  }

  const rawSpans: EditMatchSpan[] = nodes.map((n) => {
    const r = n.range();
    return {
      start: r.start.index,
      end: r.end.index,
      text: n.text(),
      replacement: substituteAstGrepTemplate(content, n, replace),
    };
  });
  const hinted = applyEditHints(content, rawSpans, hints);
  if (rawSpans.length > 0 && hinted.length === 0) {
    return { status: 'not_found', replacements: 0, warnings, error: 'AST pattern matched, but all matches were excluded by hints.' };
  }
  const { spans: nonOverlapping, collapsed } = collapseOutermostSpans(hinted);
  if (collapsed > 0) {
    warnings.push(`Collapsed ${collapsed} nested overlapping AST match${collapsed === 1 ? '' : 'es'} to outermost spans.`);
  }
  const sel = selectOccurrences(nonOverlapping, occurrence);
  if (!sel.ok) {
    return { status: sel.status, replacements: 0, warnings, error: sel.error };
  }
  const updatedContent = applySpansDescending(content, sel.selected, replace);
  return { status: 'applied', updatedContent, replacements: sel.selected.length, warnings };
}

function findSymbolLines(content: string): Array<{ readonly name: string; readonly lineIdx: number; readonly signature: string }> {
  const lines = content.split('\n');
  const out: Array<{ readonly name: string; readonly lineIdx: number; readonly signature: string }> = [];
  const re = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|const|let|var|def|fn|pub\s+fn|struct|enum)\s+([A-Za-z_$][\w$]*)/;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const m = re.exec(line);
    if (m) out.push({ name: m[1]!, lineIdx: i, signature: line.trim() });
  }
  return out;
}

/**
 * Compute a single edit across `exact`, `fuzzy`, `regex`, `ast`, and `ast_pattern` modes,
 * including whitespace fallback, hint filtering (no-fallback when hints eliminate primary hits),
 * line-bigram nearest-window search, and optional System One `editTargetBattery` confirmation.
 */
export async function computeSingleEdit(
  content: string,
  spec: EditSpec,
  options?: { readonly judgmentPort?: JudgmentPort | undefined },
): Promise<ComputeEditResult> {
  const warnings: string[] = [];
  const resolved = resolveEditText(spec);
  if (!resolved.ok) {
    return { status: 'failed', replacements: 0, warnings, error: resolved.error };
  }
  const { find, replace } = resolved;
  const mode: EditMatchMode = spec.match?.mode ?? 'exact';
  const caseSensitive = spec.match?.case_sensitive !== false;
  const whitespaceSensitive = spec.match?.whitespace_sensitive !== false;
  const multiline = spec.match?.multiline === true;

  // 1. Structural `ast_pattern` via `@ast-grep/napi`
  if (mode === 'ast_pattern') {
    const astRes = await computeAstPatternEdit(content, spec.path, find, replace, spec.occurrence, spec.hints, warnings);
    if (astRes) return astRes;
  }

  // 2. Symbol-targeted `ast` mode
  if (mode === 'ast') {
    const normFind = find.trim().replace(/\s+/g, ' ');
    const symbols = findSymbolLines(content);
    const lineStarts = buildLineStarts(content);
    const matchedSpans: EditMatchSpan[] = [];
    for (const sym of symbols) {
      const normSig = sym.signature.replace(/\s+/g, ' ');
      if (normSig.includes(normFind) || normFind.includes(sym.name)) {
        const lineStart = lineStarts[sym.lineIdx]!;
        const lineEnd = sym.lineIdx + 1 < lineStarts.length ? lineStarts[sym.lineIdx + 1]! : content.length;
        const lineSlice = content.slice(lineStart, lineEnd);
        const pos = lineSlice.indexOf(find);
        if (pos >= 0) {
          matchedSpans.push({ start: lineStart + pos, end: lineStart + pos + find.length, text: find });
        }
      }
    }
    if (matchedSpans.length > 0) {
      const hinted = applyEditHints(content, matchedSpans, spec.hints);
      if (hinted.length === 0) {
        return { status: 'not_found', replacements: 0, warnings, error: 'AST symbol matched, but hints excluded all occurrences.' };
      }
      const sel = selectOccurrences(hinted, spec.occurrence);
      if (!sel.ok) return { status: sel.status, replacements: 0, warnings, error: sel.error };
      return { status: 'applied', updatedContent: applySpansDescending(content, sel.selected, replace), replacements: sel.selected.length, warnings };
    }
    warnings.push('No AST symbol matched; falling back to exact match.');
  }

  // 3. Regex mode with numeric `$1`/`$2` capture substitution
  if (mode === 'regex') {
    let re: RegExp;
    try {
      const flags = `${caseSensitive ? 'g' : 'gi'}${multiline ? 'sm' : ''}`;
      re = new RegExp(find, flags);
    } catch (err) {
      return { status: 'failed', replacements: 0, warnings, error: `Invalid regex pattern: ${err instanceof Error ? err.message : String(err)}` };
    }
    const spans: EditMatchSpan[] = [];
    let m: RegExpExecArray | null;
    while ((m = re.exec(content)) !== null) {
      if (m[0].length === 0) {
        re.lastIndex += 1;
        continue;
      }
      spans.push({
        start: m.index,
        end: m.index + m[0].length,
        text: m[0],
        replacement: substituteRegexCaptures(m, replace),
      });
    }
    const hinted = applyEditHints(content, spans, spec.hints);
    if (spans.length > 0 && hinted.length === 0) {
      return { status: 'not_found', replacements: 0, warnings, error: 'Regex matched, but hints excluded all matches.' };
    }
    const sel = selectOccurrences(hinted, spec.occurrence);
    if (!sel.ok) return { status: sel.status, replacements: 0, warnings, error: sel.error };
    return { status: 'applied', updatedContent: applySpansDescending(content, sel.selected, replace), replacements: sel.selected.length, warnings };
  }

  // 4. Primary `exact` / `fuzzy` search
  const primaryRaw =
    mode === 'fuzzy' || !whitespaceSensitive
      ? findWhitespaceNormalizedSpans(content, find, caseSensitive)
      : findExactSpans(content, find, caseSensitive);

  const primaryHinted = applyEditHints(content, primaryRaw, spec.hints);
  // Critical invariant: if primary matched before hints and hints eliminated all matches, NEVER fall back to whole-file fuzzy!
  if (primaryRaw.length > 0 && primaryHinted.length === 0) {
    return {
      status: 'not_found',
      replacements: 0,
      warnings,
      error: `Target matched ${primaryRaw.length} time(s), but none satisfied the provided hints.`,
    };
  }
  if (primaryHinted.length > 0) {
    const sel = selectOccurrences(primaryHinted, spec.occurrence);
    if (!sel.ok) return { status: sel.status, replacements: 0, warnings, error: sel.error };
    return {
      status: 'applied',
      updatedContent: applySpansDescending(content, sel.selected, replace),
      replacements: sel.selected.length,
      warnings,
      ...(mode === 'ast' || mode === 'ast_pattern' ? { usedFallback: 'exact_from_ast' as const } : {}),
    };
  }

  // 5. Exact -> Whitespace-normalized fallback
  if (mode === 'exact' && whitespaceSensitive) {
    const wsRaw = findWhitespaceNormalizedSpans(content, find, caseSensitive);
    const wsHinted = applyEditHints(content, wsRaw, spec.hints);
    if (wsRaw.length > 0 && wsHinted.length === 0) {
      return {
        status: 'not_found',
        replacements: 0,
        warnings,
        error: 'Whitespace-normalized target matched, but none satisfied the provided hints.',
      };
    }
    if (wsHinted.length > 0) {
      const sel = selectOccurrences(wsHinted, spec.occurrence);
      if (!sel.ok) return { status: sel.status, replacements: 0, warnings, error: sel.error };
      warnings.push('Exact match failed; used whitespace-normalized match instead.');
      return {
        status: 'applied',
        updatedContent: applySpansDescending(content, sel.selected, replace),
        replacements: sel.selected.length,
        warnings,
        usedFallback: 'whitespace',
      };
    }
  }

  // 6. Nearest line-bigram windows + System One `editTargetBattery` tie-breaker in `fuzzy` mode
  const windows = nearestWindows(content, find, 5);
  if (mode === 'fuzzy' && options?.judgmentPort && windows.length > 0) {
    // Filter candidate windows through location hints BEFORE selecting best candidate
    const candidateWindows = spec.hints
      ? windows.filter((w) =>
          applyEditHints(content, [{ start: w.startOffset, end: w.endOffset, text: content.slice(w.startOffset, w.endOffset) }], spec.hints).length === 1,
        )
      : windows;
    if (candidateWindows.length > 0) {
      const best = candidateWindows[0]!;
      const second = candidateWindows[1];
      const strictlyUniqueBest = best.score >= NEAR_WINDOW_SHOW_SCORE && (second === undefined || second.score < best.score);
      const windowText = content.slice(best.startOffset, best.endOffset);
      if (strictlyUniqueBest && find.length <= MAX_JUDGED_EDIT_CHARS && windowText.length <= MAX_JUDGED_EDIT_CHARS) {
        try {
          const run = await editTargetBattery.run(options.judgmentPort, {
            intent: `Replace target block:\n${find}`,
            candidate: windowText,
            file: spec.path ?? '',
            lines: `${best.startLine}-${best.endLine}`,
          });
          const reading = run.readings.intended_site;
          if (reading.outcome === 'act' && reading.verdict === 'yes') {
            const span: EditMatchSpan = { start: best.startOffset, end: best.endOffset, text: windowText };
            warnings.push('Exact match failed; used fuzzy line match (content may differ slightly, verify the edit).');
            return {
              status: 'applied',
              updatedContent: applySpansDescending(content, [span], replace),
              replacements: 1,
              warnings,
              usedFallback: 'fuzzy_line',
            };
          }
        } catch {
          // Fail closed: never apply unconfirmed fuzzy line edits if judgment fails
        }
      }
    }
  }

  const hintLines = windows.map((w) => `line ${w.startLine} (${Math.round(w.score * 100)}% alike): ${w.preview.split('\n', 1)[0]}`);
  return {
    status: 'not_found',
    replacements: 0,
    warnings,
    nearestWindows: windows,
    error: hintLines.length > 0
      ? `Target text not found. Closest windows:\n${hintLines.join('\n')}`
      : 'Target text not found. Re-read the file to verify exact text and indentation.',
  };
}
