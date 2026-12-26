import { extname } from 'node:path';
import { firstChars } from '@goodvibes/contracts';
import type { JudgmentPort } from '@goodvibes/judgment';
import { compileSafeRegex, type SafeRegex } from '@goodvibes/sandbox';
import { DEFAULT_TOOLS_BATTERY_TIMEOUT_MS, editTargetBattery, withBatteryAbortSignal } from './batteries.ts';
import { AST_GREP_LANG_BY_EXTENSION, findNamedScopes, loadAstGrep, type AstGrepNodeLike, type CodeRange, type NamedScopes } from './code-scopes.ts';

export { AST_GREP_LANG_BY_EXTENSION } from './code-scopes.ts';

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

function buildLowerCaseOffsetMap(content: string): {
  readonly lower: string;
  readonly lowerToOrigBoundary: Int32Array;
} {
  const fullLower = content.toLowerCase();
  const boundary = new Int32Array(fullLower.length + 1);
  boundary.fill(-1);
  let lowerIdx = 0;
  let origIdx = 0;
  while (origIdx < content.length) {
    const code = content.codePointAt(origIdx)!;
    const origLen = code > 0xffff ? 2 : 1;
    const chLowerLen = content.slice(origIdx, origIdx + origLen).toLowerCase().length;
    if (lowerIdx <= fullLower.length) {
      boundary[lowerIdx] = origIdx;
    }
    lowerIdx += chLowerLen;
    origIdx += origLen;
  }
  if (lowerIdx === fullLower.length) {
    boundary[fullLower.length] = content.length;
    return { lower: fullLower, lowerToOrigBoundary: boundary };
  }
  // Defensive fallback if context-sensitive casing changes UTF-16 length:
  // construct lowercased text per code point so boundary offsets are guaranteed exact.
  const parts: string[] = [];
  const exactBounds: number[] = [];
  let o = 0;
  while (o < content.length) {
    const code = content.codePointAt(o)!;
    const origLen = code > 0xffff ? 2 : 1;
    const chLower = content.slice(o, o + origLen).toLowerCase();
    parts.push(chLower);
    exactBounds.push(o);
    for (let k = 1; k < chLower.length; k += 1) exactBounds.push(-1);
    o += origLen;
  }
  exactBounds.push(content.length);
  return { lower: parts.join(''), lowerToOrigBoundary: Int32Array.from(exactBounds) };
}

function findExactSpans(content: string, find: string, caseSensitive: boolean): EditMatchSpan[] {
  if (caseSensitive) {
    if (!find) return [];
    const spans: EditMatchSpan[] = [];
    let idx = 0;
    while (idx <= content.length - find.length) {
      const pos = content.indexOf(find, idx);
      if (pos < 0) break;
      spans.push({ start: pos, end: pos + find.length, text: content.slice(pos, pos + find.length) });
      idx = pos + Math.max(1, find.length);
    }
    return spans;
  }

  const needle = find.toLowerCase();
  if (!needle) return [];
  // Fast path: pure ASCII guarantees 1:1 UTF-16 offset preservation under toLowerCase().
  if (!/[^\x00-\x7F]/.test(content)) {
    const hay = content.toLowerCase();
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

  const { lower: hay, lowerToOrigBoundary } = buildLowerCaseOffsetMap(content);
  const spans: EditMatchSpan[] = [];
  let idx = 0;
  while (idx <= hay.length - needle.length) {
    const pos = hay.indexOf(needle, idx);
    if (pos < 0) break;
    const origStart = lowerToOrigBoundary[pos] ?? -1;
    const origEnd = lowerToOrigBoundary[pos + needle.length] ?? -1;
    if (origStart < 0 || origEnd < 0 || origEnd < origStart) {
      // Match starts or ends mid-way through a length-expanding code point (e.g. U+0130 -> i + U+0307).
      idx = pos + 1;
      continue;
    }
    spans.push({ start: origStart, end: origEnd, text: content.slice(origStart, origEnd) });
    idx = pos + Math.max(1, needle.length);
  }
  return spans;
}

function detectDominantLineEnding(content: string): '\r\n' | '\n' {
  let crlfCount = 0;
  let lfCount = 0;
  for (let i = 0; i < content.length; i += 1) {
    if (content[i] === '\n') {
      if (i > 0 && content[i - 1] === '\r') crlfCount += 1;
      else lfCount += 1;
    }
  }
  return crlfCount > 0 && crlfCount >= lfCount ? '\r\n' : '\n';
}

function adaptLineEndings(text: string, eol: '\r\n' | '\n'): string {
  if (!text.includes('\n')) return text;
  const normalizedLf = text.replace(/\r\n/g, '\n');
  return eol === '\r\n' ? normalizedLf.replace(/\n/g, '\r\n') : normalizedLf;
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
  // Preserve leading indentation and trailing line breaks when `find` includes them
  const leadingHorizMatch = /^[ \t]+/.exec(find);
  const leadingHorizLen = leadingHorizMatch ? leadingHorizMatch[0].length : 0;
  const trailingNewlineMatch = /[ \t]*(\r?\n)[ \t]*$/.exec(find);
  const trailingHorizMatch = trailingNewlineMatch ? null : /[ \t]+$/.exec(find);
  const trailingHorizLen = trailingHorizMatch ? trailingHorizMatch[0].length : 0;

  const spans: EditMatchSpan[] = [];
  let i = 0;
  let prevSpanEnd = 0;
  while (i <= hayTokens.length - normNeedle.length) {
    let ok = true;
    for (let j = 0; j < normNeedle.length; j += 1) {
      if (hayTokens[i + j]!.tok !== normNeedle[j]) {
        ok = false;
        break;
      }
    }
    if (ok) {
      let start = hayTokens[i]!.start;
      let end = hayTokens[i + normNeedle.length - 1]!.end;
      if (leadingHorizLen > 0) {
        let p = start;
        while (p > prevSpanEnd && (content[p - 1] === ' ' || content[p - 1] === '\t')) {
          p -= 1;
        }
        const atLineStart = p === 0 || content[p - 1] === '\n' || content[p - 1] === '\r';
        if (atLineStart && p >= prevSpanEnd) {
          start = p;
        } else {
          start = Math.max(prevSpanEnd, Math.max(p, start - leadingHorizLen));
        }
      }
      if (start < prevSpanEnd) {
        start = prevSpanEnd;
      }
      if (trailingNewlineMatch) {
        let e = end;
        while (e < content.length && (content[e] === ' ' || content[e] === '\t')) {
          e += 1;
        }
        if (content[e] === '\r' && content[e + 1] === '\n') {
          end = e + 2;
        } else if (content[e] === '\n') {
          end = e + 1;
        }
      } else if (trailingHorizLen > 0) {
        let e = end;
        let consumed = 0;
        while (e < content.length && consumed < trailingHorizLen && (content[e] === ' ' || content[e] === '\t')) {
          e += 1;
          consumed += 1;
        }
        end = e;
      }
      spans.push({ start, end, text: content.slice(start, end) });
      prevSpanEnd = Math.max(prevSpanEnd, end);
      i += normNeedle.length;
    } else {
      i += 1;
    }
  }
  return spans;
}

const TS_TYPE_CONTINUATION_KEYWORDS = new Set([
  'readonly',
  'typeof',
  'keyof',
  'infer',
  'unique',
  'asserts',
  'is',
  'extends',
  'new',
  'abstract',
]);

const CONTROL_FLOW_KEYWORDS = new Set([
  'if',
  'for',
  'while',
  'switch',
  'catch',
  'with',
  'return',
  'throw',
  'await',
  'typeof',
  'new',
  'delete',
  'void',
  'case',
  'else',
]);

function skipStringOrComment(content: string, pos: number): number {
  const ch = content[pos];
  const next = content[pos + 1];
  if (ch === '/' && next === '/') {
    const nl = content.indexOf('\n', pos + 2);
    return nl === -1 ? content.length : nl + 1;
  }
  if (ch === '/' && next === '*') {
    const close = content.indexOf('*/', pos + 2);
    return close === -1 ? content.length : close + 2;
  }
  if (ch === "'" || ch === '"') {
    let i = pos + 1;
    while (i < content.length && content[i] !== '\n') {
      if (content[i] === '\\') { i += 2; continue; }
      if (content[i] === ch) return i + 1;
      i += 1;
    }
    // Not the start of a string, which would end on its line, but an apostrophe in a text.
    return pos + 1;
  }
  if (ch === '`') {
    let i = pos + 1;
    while (i < content.length) {
      if (content[i] === '\\') { i += 2; continue; }
      if (content[i] === '$' && content[i + 1] === '{') {
        const endExpr = skipBalancedDelimiter(content, i + 1, '{', '}');
        if (endExpr < 0) return content.length;
        i = endExpr;
        continue;
      }
      if (content[i] === '`') return i + 1;
      i += 1;
    }
    return content.length;
  }
  return pos;
}

/** Past a regular expression that starts here, or `pos` if the slash is something else (a division, a closing tag). */
function skipRegexLiteral(content: string, pos: number): number {
  let before = pos - 1;
  while (before >= 0 && (content[before] === ' ' || content[before] === '\t')) before -= 1;
  if (before >= 0 && !'(,=:[!&|?{;\n'.includes(content[before]!) && !/\breturn$/.test(content.slice(Math.max(0, before - 6), before + 1))) return pos;
  let inClass = false;
  for (let i = pos + 1; i < content.length && content[i] !== '\n'; i += 1) {
    const ch = content[i];
    if (ch === '\\') i += 1;
    else if (ch === '[') inClass = true;
    else if (ch === ']') inClass = false;
    else if (ch === '/' && !inClass) return i + 1;
  }
  return pos;
}

function skipWsAndComments(content: string, pos: number): number {
  let i = pos;
  while (i < content.length) {
    const ch = content[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i += 1;
      continue;
    }
    if (ch === '/' && (content[i + 1] === '/' || content[i + 1] === '*')) {
      i = skipStringOrComment(content, i);
      continue;
    }
    break;
  }
  return i;
}

function skipBalancedDelimiter(content: string, pos: number, openCh: string, closeCh: string): number {
  if (content[pos] !== openCh) return -1;
  let depth = 0;
  let i = pos;
  while (i < content.length) {
    const ch = content[i]!;
    const next = content[i + 1];
    if (ch === '/' && (next === '/' || next === '*')) {
      i = skipStringOrComment(content, i);
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      i = skipStringOrComment(content, i);
      continue;
    }
    if (ch === '/') {
      i = Math.max(i + 1, skipRegexLiteral(content, i));
      continue;
    }
    // Inside generic `<...>` skip `=>` so arrow types don't prematurely close `<`
    if (openCh === '<' && ch === '=' && next === '>') {
      i += 2;
      continue;
    }
    if (ch === openCh) {
      depth += 1;
    } else if (ch === closeCh) {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return -1;
}

/** Past the block that opens at `pos`, or the end of the file when its closing brace is missing. */
function skipBlock(content: string, pos: number): number {
  if (content[pos] !== '{') return -1;
  const end = skipBalancedDelimiter(content, pos, '{', '}');
  return end < 0 ? content.length : end;
}

/** Past the string, comment or regular expression that starts at `pos`, or past one character. */
function skipToken(content: string, pos: number): number {
  const past = skipStringOrComment(content, pos);
  return Math.max(pos + 1, past === pos && content[pos] === '/' ? skipRegexLiteral(content, pos) : past);
}

function hasUnmatchedBrace(content: string): boolean {
  let i = 0;
  while (i < content.length) {
    if (content[i] === '}') return true;
    i = content[i] === '{' ? skipBalancedDelimiter(content, i, '{', '}') : skipToken(content, i);
    if (i < 0) return true;
  }
  return false;
}

/** A line that begins like this ends a block or goes on with an expression. */
const CONTINUING_LINE = /[{})\];,.?:&|+\-=>/]/;
const NEXT_FUNCTION = /(?:(?:export|default|declare|abstract|final|async|public|private|protected|static|override|get|set)[ \t]+)*(?:(?:function|class)\b|(?:const|let|var)[ \t]+[\w$]+[^=\n]{0,300}=[ \t]*(?:async\b[ \t]*)?(?:function\b|[\w$]+[ \t]*=>|[(<][^\n]{0,300}=>)|(?!(?:if|for|while|switch|catch|with)\b)[*#]?[\w$]+[ \t]*\([^;\n]{0,300}\)[^;=\n]{0,300}\{)/y;

/**
 * Where a function or class ends at the latest when braces are missing in the file: at the next line that stands as far left
 * as its first one, with the comment above it. If its own lines are not indented, that is where the next function begins.
 */
function latestEnd(content: string, start: number): number {
  const indentAt = (lineStart: number): { readonly width: number; readonly first: number } => {
    let width = 0;
    let first = lineStart;
    while (content[first] === ' ' || content[first] === '\t') {
      width += content[first] === '\t' ? 4 : 1;
      first += 1;
    }
    return { width, first };
  };
  const own = indentAt(content.lastIndexOf('\n', start - 1) + 1).width;
  let isIndented: boolean | undefined;
  let commentAt: number | undefined;
  let i = start;
  while (i < content.length) {
    if (content[i] !== '\n') {
      const next = skipToken(content, i);
      // A comment to the end of the line takes the line end with it.
      i = content.startsWith('//', i) && content[next - 1] === '\n' ? next - 1 : next;
      continue;
    }
    const { width, first } = indentAt(i + 1);
    const lineStart = i + 1;
    i = first;
    const ch = content[first];
    if (ch === undefined || ch === '\n' || ch === '\r') continue;
    if (content.startsWith('//', first) || content.startsWith('/*', first)) {
      if (width <= own) commentAt ??= lineStart;
      continue;
    }
    if (width <= own && !CONTINUING_LINE.test(ch)) {
      isIndented ??= false;
      NEXT_FUNCTION.lastIndex = first;
      if (isIndented || NEXT_FUNCTION.test(content)) return commentAt ?? lineStart;
    } else if (width > own) {
      isIndented ??= true;
    }
    commentAt = undefined;
  }
  return commentAt ?? content.length;
}

/** Takes the range of a function or class with braces; with a brace missing in the file, no more than what is its own. */
function blockRangesTo(content: string, push: (start: number, end: number) => void): (start: number, end: number) => void {
  let isBroken: boolean | undefined;
  return (start, end) => {
    isBroken ??= hasUnmatchedBrace(content);
    push(start, isBroken || end === content.length ? Math.min(end, latestEnd(content, start)) : end);
  };
}

/** What the syntax tree says about functions and classes. In a broken file it can take the next one in as well. */
async function namedScopesOf(content: string, spec: EditSpec): Promise<NamedScopes | undefined> {
  const found = await findNamedScopes(content, spec.path, { functionName: spec.hints?.in_function, className: spec.hints?.in_class });
  if (!found?.isBroken) return found;
  const limited = (ranges: readonly CodeRange[] | undefined): readonly CodeRange[] | undefined =>
    ranges?.map(({ start, end }) => ({ start, end: Math.min(end, latestEnd(content, start)) }));
  return { functions: limited(found.functions), classes: limited(found.classes) };
}

/**
 * Advance past a TypeScript type annotation starting right after `:`,
 * handling nested `{}` object types, `<...>` generics, `(...)` function/grouped types,
 * `[...]` tuples/arrays, unions/intersections, and type predicates.
 * Returns the index of the stop token (`{`, `=>`, or `=`), or `-1` if no matching stop token.
 */
function skipTsTypeAnnotation(content: string, startPos: number, stopAt: '{' | '=>' | '='): number {
  let pos = startPos;
  let expectingType = true;
  while (pos < content.length) {
    pos = skipWsAndComments(content, pos);
    if (pos >= content.length) return -1;
    const ch = content[pos]!;
    const next = content[pos + 1];

    if (!expectingType) {
      if (stopAt === '{' && ch === '{') return pos;
      if (stopAt === '=>' && ch === '=' && next === '>') return pos;
      if (stopAt === '=' && ch === '=' && next !== '>' && next !== '=') return pos;
    }

    if (ch === ';') return -1;
    if (ch === '=' && next === '>') {
      pos += 2;
      expectingType = true;
      continue;
    }
    if (ch === '=') return -1;

    if (ch === '|' || ch === '&' || ch === '?' || ch === ':' || ch === '.') {
      pos += 1;
      expectingType = true;
      continue;
    }
    if (ch === '(') {
      const end = skipBalancedDelimiter(content, pos, '(', ')');
      if (end < 0) return -1;
      pos = end;
      expectingType = false;
      continue;
    }
    if (ch === '[') {
      const end = skipBalancedDelimiter(content, pos, '[', ']');
      if (end < 0) return -1;
      pos = end;
      expectingType = false;
      continue;
    }
    if (ch === '<') {
      const end = skipBalancedDelimiter(content, pos, '<', '>');
      if (end < 0) return -1;
      pos = end;
      expectingType = false;
      continue;
    }
    if (ch === '{') {
      const end = skipBalancedDelimiter(content, pos, '{', '}');
      if (end < 0) return -1;
      pos = end;
      expectingType = false;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      pos = skipStringOrComment(content, pos);
      expectingType = false;
      continue;
    }
    if (/[A-Za-z0-9_$-]/.test(ch)) {
      const tokStart = pos;
      pos += 1;
      while (pos < content.length && /[A-Za-z0-9_$]/.test(content[pos]!)) pos += 1;
      const tok = content.slice(tokStart, pos);
      expectingType = TS_TYPE_CONTINUATION_KEYWORDS.has(tok);
      continue;
    }
    return -1;
  }
  return -1;
}


function findExpressionArrowEnd(content: string, exprStart: number): number {
  let i = exprStart;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  while (i < content.length) {
    const ch = content[i]!;
    const next = content[i + 1];
    if (ch === '/' && (next === '/' || next === '*')) {
      i = skipStringOrComment(content, i);
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      i = skipStringOrComment(content, i);
      continue;
    }
    if (ch === '/') {
      i = Math.max(i + 1, skipRegexLiteral(content, i));
      continue;
    }
    if (ch === '(') { parenDepth += 1; i += 1; continue; }
    if (ch === ')') {
      if (parenDepth === 0) return i;
      parenDepth -= 1;
      i += 1;
      continue;
    }
    if (ch === '[') { bracketDepth += 1; i += 1; continue; }
    if (ch === ']') {
      if (bracketDepth === 0) return i;
      bracketDepth -= 1;
      i += 1;
      continue;
    }
    if (ch === '{') { braceDepth += 1; i += 1; continue; }
    if (ch === '}') {
      if (braceDepth === 0) return i;
      braceDepth -= 1;
      i += 1;
      continue;
    }
    if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      if (ch === ';') return i + 1;
      if (ch === ',') return i;
      if (ch === '\n') {
        const afterNl = skipWsAndComments(content, i + 1);
        const peek = content.slice(afterNl, afterNl + 2);
        const continuesExpr =
          peek.startsWith('?')
          || peek.startsWith(':')
          || peek.startsWith('.')
          || peek.startsWith('+')
          || peek.startsWith('-')
          || peek.startsWith('*')
          || peek.startsWith('/')
          || peek === '&&'
          || peek === '||'
          || peek === '??';
        if (!continuesExpr) return i;
      }
    }
    i += 1;
  }
  return parenDepth + bracketDepth + braceDepth === 0 ? content.length : -1;
}

/** The start of the first line after a Python block. Lines within a text or within brackets may stand anywhere. */
function findPythonDefEnd(content: string, anchorIdx: number, colonPos: number): number {
  const lineStart = content.lastIndexOf('\n', anchorIdx) + 1;
  const baseIndent = (content.slice(lineStart, anchorIdx).match(/^[ \t]*/)?.[0] ?? '').length;
  let depth = 0;
  // A comment far left belongs to the block only if more of the block follows.
  let commentAt: number | undefined;
  let i = colonPos + 1;
  while (i < content.length) {
    const ch = content[i]!;
    if (ch === '#') {
      const nl = content.indexOf('\n', i);
      if (nl === -1) break;
      i = nl;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quotes = ch.repeat(3);
      if (content.startsWith(quotes, i)) {
        const close = content.indexOf(quotes, i + 3);
        if (close === -1) break;
        i = close + 3;
      } else {
        i = skipStringOrComment(content, i);
      }
      continue;
    }
    if (ch === '\\') {
      i += content.startsWith('\r\n', i + 1) ? 3 : 2;
      continue;
    }
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
    else if (ch === '\n' && depth > 0) {
      // No function begins within brackets: one of them is not closed.
      const next = /[ \t]*(?:@|(?:async[ \t]+)?def[ \t]+\w+[ \t]*\(|class[ \t]+\w+[ \t]*[(:])/y;
      next.lastIndex = i + 1;
      if (next.test(content) && (content.slice(i + 1, next.lastIndex).match(/^[ \t]*/)?.[0] ?? '').length <= baseIndent) return commentAt ?? i + 1;
    }
    else if (ch === '\n' && depth === 0) {
      let first = i + 1;
      while (content[first] === ' ' || content[first] === '\t') first += 1;
      const start = content[first];
      const deeper = first - (i + 1) > baseIndent;
      if (start === '#' && !deeper) commentAt ??= i + 1;
      else if (start !== undefined && start !== '\n' && start !== '\r' && start !== '#') {
        if (!deeper) return commentAt ?? i + 1;
        commentAt = undefined;
      }
      i = first;
      continue;
    }
    i += 1;
  }
  return commentAt ?? content.length;
}

function findFunctionBodyEndAfterSignature(content: string, afterNamePos: number): number {
  let pos = skipWsAndComments(content, afterNamePos);
  if (content[pos] === '<') {
    pos = skipBalancedDelimiter(content, pos, '<', '>');
    if (pos < 0) return -1;
    pos = skipWsAndComments(content, pos);
  }
  if (content[pos] !== '(') return -1;
  pos = skipBalancedDelimiter(content, pos, '(', ')');
  if (pos < 0) return -1;
  pos = skipWsAndComments(content, pos);
  if (content[pos] === ':') {
    pos = skipTsTypeAnnotation(content, pos + 1, '{');
    if (pos < 0) return -1;
  }
  return skipBlock(content, pos);
}

function findFunctionScopeRanges(
  content: string,
  rawFnName: string,
): Array<{ readonly start: number; readonly end: number }> {
  const fnName = escapeRegExp(rawFnName);
  const ranges: Array<{ readonly start: number; readonly end: number }> = [];
  const seen = new Set<string>();
  const pushRange = (start: number, end: number): void => {
    const key = `${start}:${end}`;
    if (!seen.has(key)) {
      seen.add(key);
      ranges.push({ start, end });
    }
  };
  const pushBlock = blockRangesTo(content, pushRange);

  // 1. `function foo(...)` declarations (including async / generator / export)
  const fnDeclRe = new RegExp(`\\bfunction(?:\\s*\\*\\s*|\\s+)${fnName}\\b`, 'g');
  let m: RegExpExecArray | null;
  while ((m = fnDeclRe.exec(content)) !== null) {
    const end = findFunctionBodyEndAfterSignature(content, m.index + m[0].length);
    if (end >= 0) pushBlock(m.index, end);
  }

  // 2. `const|let|var foo = (...) => ...` or `const foo = function(...) { ... }`
  const varFnRe = new RegExp(`\\b(?:const|let|var)\\s+${fnName}\\b`, 'g');
  while ((m = varFnRe.exec(content)) !== null) {
    let pos = skipWsAndComments(content, m.index + m[0].length);
    if (content[pos] === ':') {
      pos = skipTsTypeAnnotation(content, pos + 1, '=');
      if (pos < 0) continue;
    }
    if (content[pos] !== '=' || content[pos + 1] === '=') continue;
    pos = skipWsAndComments(content, pos + 1);
    if (content.startsWith('async', pos) && !/[A-Za-z0-9_$]/.test(content[pos + 5] ?? '')) {
      pos = skipWsAndComments(content, pos + 5);
    }
    if (content.startsWith('function', pos) && !/[A-Za-z0-9_$]/.test(content[pos + 8] ?? '')) {
      pos = skipWsAndComments(content, pos + 8);
      if (content[pos] === '*') pos = skipWsAndComments(content, pos + 1);
      if (/[A-Za-z_$]/.test(content[pos] ?? '')) {
        while (pos < content.length && /[A-Za-z0-9_$]/.test(content[pos]!)) pos += 1;
      }
      const end = findFunctionBodyEndAfterSignature(content, pos);
      if (end >= 0) pushBlock(m.index, end);
      continue;
    }
    // Arrow function: optional `<T>`, then `(...)` or single param identifier, optional `: ReturnType`, then `=>`
    if (content[pos] === '<') {
      pos = skipBalancedDelimiter(content, pos, '<', '>');
      if (pos < 0) continue;
      pos = skipWsAndComments(content, pos);
    }
    if (content[pos] === '(') {
      pos = skipBalancedDelimiter(content, pos, '(', ')');
      if (pos < 0) continue;
    } else if (/[A-Za-z_$]/.test(content[pos] ?? '')) {
      while (pos < content.length && /[A-Za-z0-9_$]/.test(content[pos]!)) pos += 1;
    } else {
      continue;
    }
    pos = skipWsAndComments(content, pos);
    if (content[pos] === ':') {
      pos = skipTsTypeAnnotation(content, pos + 1, '=>');
      if (pos < 0) continue;
    }
    if (content[pos] !== '=' || content[pos + 1] !== '>') continue;
    pos = skipWsAndComments(content, pos + 2);
    // An expression-bodied arrow function is bound strictly to its own expression so we never swallow a subsequent block
    const end = content[pos] === '{' ? skipBlock(content, pos) : findExpressionArrowEnd(content, pos);
    if (end > pos) pushBlock(m.index, end);
  }

  // 3. Python `def foo(...):`
  const pyDefRe = new RegExp(`\\bdef\\s+${fnName}\\s*\\(`, 'g');
  while ((m = pyDefRe.exec(content)) !== null) {
    const openParen = m.index + m[0].length - 1;
    let pos = skipBalancedDelimiter(content, openParen, '(', ')');
    if (pos < 0) continue;
    // Skip optional Python `-> ReturnType` up to `:` on header
    while (pos < content.length && content[pos] !== ':' && content[pos] !== '\n') {
      if (content[pos] === '[' || content[pos] === '(' || content[pos] === '{') {
        const close = content[pos] === '[' ? ']' : content[pos] === '(' ? ')' : '}';
        const nextPos = skipBalancedDelimiter(content, pos, content[pos]!, close);
        if (nextPos < 0) break;
        pos = nextPos;
        continue;
      }
      pos += 1;
    }
    if (content[pos] === ':') {
      pushRange(m.index, findPythonDefEnd(content, m.index, pos));
    }
  }

  // 4. Class/object method declarations `foo(...): ReturnType { ... }`
  if (!CONTROL_FLOW_KEYWORDS.has(rawFnName)) {
    const methodRe = new RegExp(
      `(?:^|[\\n;{])([ \\t]*(?:(?:public|private|protected|static|readonly|override|abstract|async|get|set)\\s+)*(?:\\*\\s*)?${fnName})(?=[ \\t]*[<(])`,
      'g',
    );
    while ((m = methodRe.exec(content)) !== null) {
      const start = m.index + (m[0].length - m[1]!.length);
      const afterName = m.index + m[0].length;
      const end = findFunctionBodyEndAfterSignature(content, afterName);
      if (end >= 0) pushBlock(start, end);
    }
  }

  return ranges;
}

function isIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_$]/.test(ch);
}

function findClassScopeRanges(
  content: string,
  rawClassName: string,
): Array<{ readonly start: number; readonly end: number }> {
  if (!rawClassName) return [];
  const ranges: Array<{ readonly start: number; readonly end: number }> = [];
  const seen = new Set<string>();
  const pushRange = (start: number, end: number): void => {
    const key = `${start}:${end}`;
    if (!seen.has(key)) {
      seen.add(key);
      ranges.push({ start, end });
    }
  };
  const pushBlock = blockRangesTo(content, pushRange);

  let pos = 0;
  while (pos < content.length) {
    const ch = content[pos]!;
    const next = content[pos + 1];
    if (ch === '/' && (next === '/' || next === '*')) {
      pos = skipStringOrComment(content, pos);
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      pos = skipStringOrComment(content, pos);
      continue;
    }
    if (
      ch === 'c'
      && content.startsWith('class', pos)
      && (pos === 0 || (content[pos - 1] !== '.' && !isIdentChar(content[pos - 1])))
      && !isIdentChar(content[pos + 5])
    ) {
      const nameStart = skipWsAndComments(content, pos + 5);
      if (
        content.startsWith(rawClassName, nameStart)
        && !isIdentChar(content[nameStart + rawClassName.length])
      ) {
        let p = nameStart + rawClassName.length;
        while (p < content.length) {
          p = skipWsAndComments(content, p);
          if (p >= content.length) break;
          const h = content[p]!;
          if (h === '<') {
            const after = skipBalancedDelimiter(content, p, '<', '>');
            if (after < 0) break;
            p = after;
            continue;
          }
          if (h === '(') {
            const after = skipBalancedDelimiter(content, p, '(', ')');
            if (after < 0) break;
            p = after;
            continue;
          }
          if (h === '[') {
            const after = skipBalancedDelimiter(content, p, '[', ']');
            if (after < 0) break;
            p = after;
            continue;
          }
          if (h === "'" || h === '"' || h === '`') {
            p = skipStringOrComment(content, p);
            continue;
          }
          if (h === '{') {
            pushBlock(pos, skipBlock(content, p));
            pos = p;
            break;
          }
          if (h === ':') {
            pushRange(pos, findPythonDefEnd(content, pos, p));
            pos = p;
            break;
          }
          if (h === ';') {
            pos = p;
            break;
          }
          p += 1;
        }
      }
    }
    pos += 1;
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
  scopes?: NamedScopes | undefined,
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
    const ranges = scopes?.functions ?? findFunctionScopeRanges(content, hints.in_function);
    if (ranges.length === 0) return [];
    filtered = filtered.filter((s) => ranges.some((r) => s.start >= r.start && s.end <= r.end));
  }
  if (hints.in_class) {
    const ranges = scopes?.classes ?? findClassScopeRanges(content, hints.in_class);
    if (ranges.length === 0) return [];
    filtered = filtered.filter((s) => ranges.some((r) => s.start >= r.start && s.end <= r.end));
  }
  if (hints.near_line !== undefined && filtered.length > 1) {
    const lineStarts = buildLineStarts(content);
    let bestDist = Number.POSITIVE_INFINITY;
    for (const cand of filtered) {
      const dist = Math.abs(offsetToLine1(lineStarts, cand.start) - hints.near_line);
      if (dist < bestDist) {
        bestDist = dist;
      }
    }
    filtered = filtered.filter((cand) => Math.abs(offsetToLine1(lineStarts, cand.start) - hints.near_line!) === bestDist);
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

function applySpansDescending(
  content: string,
  spans: readonly EditMatchSpan[],
  defaultReplace: string,
): string {
  const sorted = [...spans].sort((a, b) => b.start - a.start || b.end - a.end);
  for (let i = 1; i < sorted.length; i += 1) {
    const higher = sorted[i - 1]!;
    const lower = sorted[i]!;
    if (lower.end > higher.start) {
      throw new Error(`Overlapping edit spans detected: [${lower.start}, ${lower.end}) overlaps [${higher.start}, ${higher.end}).`);
    }
  }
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

interface ContentLineRecord {
  readonly text: string;
  readonly startOffset: number;
  readonly textEndOffset: number;
  readonly fullEndOffset: number;
}

function splitContentLines(content: string): ContentLineRecord[] {
  if (content.length === 0) return [];
  const lines: ContentLineRecord[] = [];
  let pos = 0;
  while (pos < content.length) {
    const nl = content.indexOf('\n', pos);
    if (nl === -1) {
      lines.push({
        text: content.slice(pos),
        startOffset: pos,
        textEndOffset: content.length,
        fullEndOffset: content.length,
      });
      break;
    }
    const hasCr = nl > pos && content[nl - 1] === '\r';
    const textEndOffset = hasCr ? nl - 1 : nl;
    const fullEndOffset = nl + 1;
    lines.push({
      text: content.slice(pos, textEndOffset),
      startOffset: pos,
      textEndOffset,
      fullEndOffset,
    });
    pos = fullEndOffset;
  }
  return lines;
}

/**
 * Find the closest line windows using character-bigram Dice similarity across the first line
 * (`NEAR_WINDOW_ANCHORS = 48` anchor starts) averaged over the full `find` line span.
 */
export function nearestWindows(content: string, find: string, count = 3): NearWindowCandidate[] {
  const safeCount = Number.isFinite(count) ? Math.max(0, Math.floor(count)) : 3;
  if (safeCount === 0) return [];

  const fileLines = splitContentLines(content);
  const hasTrailingNewline = /\r?\n$/.test(find);
  const strippedFind = hasTrailingNewline
    ? find.slice(0, find.endsWith('\r\n') ? -2 : -1)
    : find;
  const findLines = strippedFind.replace(/\r\n/g, '\n').split('\n');
  const winLen = findLines.length;
  if (winLen === 0 || fileLines.length < winLen) return [];

  const fileGrams = fileLines.map((l) => lineBigrams(l.text));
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
    const startLineRec = fileLines[idx]!;
    const endLineIdx = idx + winLen - 1;
    const endLineRec = fileLines[endLineIdx]!;
    const startOffset = startLineRec.startOffset;
    const endOffset = hasTrailingNewline ? endLineRec.fullEndOffset : endLineRec.textEndOffset;
    candidates.push({
      startLine: idx + 1,
      endLine: idx + winLen,
      startOffset,
      endOffset,
      score,
      preview: firstChars(content.slice(startOffset, endOffset), 240),
    });
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates.slice(0, safeCount);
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

/** On its own, CSS only knows a declaration with its semicolon. */
function cssDeclarations(root: AstGrepNodeLike, find: string): AstGrepNodeLike[] {
  try {
    return root.findAll({ rule: { pattern: { context: `a { ${find} }`, selector: 'declaration' } } });
  } catch {
    // The pattern is something else.
    return [];
  }
}

/** The semicolon of the match and a comment before it, where the pattern names neither. */
function unnamedEnding(content: string, node: AstGrepNodeLike, find: string): string {
  const pattern = find.trimEnd();
  if (pattern.endsWith(';')) return '';
  const end = node.range().end.index;
  const isCaptured = [...find.matchAll(/\$\$\$([A-Z0-9_]+)|\$([A-Z0-9_]+)/g)].some(([, many, one]) => {
    const last = many === undefined ? node.getMatch(one ?? '') : node.getMultipleMatches(many).at(-1);
    return last?.range().end.index === end;
  });
  if (isCaptured) return '';
  let parts = node.children();
  while (parts.length > 0 && parts.at(-1)?.kind() !== ';') parts = parts.at(-1)?.children() ?? [];
  const before = parts.slice(0, -1).findLast((part) => part.kind() !== 'comment' || pattern.endsWith(part.text()));
  return before ? content.slice(before.range().end.index, end) : '';
}

/** Puts the ending at what stands there now, unless that takes no semicolon, such as a block. */
function withEnding(text: string, ending: string, parse: (source: string) => AstGrepNodeLike): string {
  if (!ending) return text;
  let end = 0;
  let last: AstGrepNodeLike | undefined = parse(text);
  while ((last = last.children().findLast((part) => part.kind() !== 'comment'))) end = last.range().end.index;
  if (end === 0) return text;
  const body = text.slice(0, end).replace(/\s*;$/, '');
  const ended = parse(`${body};`).children().at(-1);
  const takesSemicolon = ended?.kind() !== 'empty_statement' && ended?.text() !== ';';
  return `${body}${takesSemicolon ? ending : ending.slice(0, -1).trimEnd()}${text.slice(end)}`;
}

function substituteRegexCaptures(match: readonly (string | undefined)[], replaceTemplate: string): string {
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
  scopes: NamedScopes | undefined,
  warnings: string[],
): Promise<ComputeEditResult | null> {
  const astGrep = await loadAstGrep();
  const ext = filePath ? extname(filePath).toLowerCase() : '';
  const langKey = AST_GREP_LANG_BY_EXTENSION[ext];
  if (!astGrep || !langKey || astGrep.Lang[langKey] === undefined) {
    warnings.push(`ast_pattern unavailable for "${filePath ?? '(unknown)'}"; falling back to exact match.`);
    return null;
  }
  const parse = (source: string): AstGrepNodeLike => astGrep.parse(astGrep.Lang[langKey], source).root();
  let nodes: AstGrepNodeLike[];
  try {
    const root = parse(content);
    nodes = root.findAll(find);
    if (nodes.length === 0 && langKey === 'Css') nodes = cssDeclarations(root, find);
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
      replacement: withEnding(substituteAstGrepTemplate(content, n, replace), unnamedEnding(content, n, find), parse),
    };
  });
  const hinted = applyEditHints(content, rawSpans, hints, scopes);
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
  return { status: 'applied', updatedContent: applySpansDescending(content, sel.selected, replace), replacements: sel.selected.length, warnings };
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
  options?: {
    readonly judgmentPort?: JudgmentPort | undefined;
    readonly signal?: AbortSignal | undefined;
  },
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

  const scopes = await namedScopesOf(content, spec);

  // 1. Structural `ast_pattern` via `@ast-grep/napi`
  if (mode === 'ast_pattern') {
    const astRes = await computeAstPatternEdit(content, spec.path, find, replace, spec.occurrence, spec.hints, scopes, warnings);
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
        let searchFrom = 0;
        while (searchFrom <= lineSlice.length) {
          const pos = lineSlice.indexOf(find, searchFrom);
          if (pos < 0) break;
          matchedSpans.push({ start: lineStart + pos, end: lineStart + pos + find.length, text: find });
          searchFrom = pos + Math.max(1, find.length);
        }
      }
    }
    if (matchedSpans.length > 0) {
      const hinted = applyEditHints(content, matchedSpans, spec.hints, scopes);
      if (hinted.length === 0) {
        return { status: 'not_found', replacements: 0, warnings, error: 'AST symbol matched, but hints excluded all occurrences.' };
      }
      const sel = selectOccurrences(hinted, spec.occurrence);
      if (!sel.ok) return { status: sel.status, replacements: 0, warnings, error: sel.error };
      return { status: 'applied', updatedContent: applySpansDescending(content, sel.selected, replace), replacements: sel.selected.length, warnings };
    }
    warnings.push('No AST symbol matched; falling back to exact match.');
  }

  // 3. Regex mode with numeric `$1`/`$2` capture substitution (linear-time Thompson NFA via SafeRegex)
  if (mode === 'regex') {
    const maxInputChars = Math.max(content.length + 1, 50_000);
    const regexOpts = {
      ignoreCase: !caseSensitive,
      multiline,
      dotAll: multiline,
      maxInputChars,
      label: 'edit regex pattern',
    };
    let re: SafeRegex;
    try {
      re = compileSafeRegex(find, regexOpts);
    } catch (err) {
      return { status: 'failed', replacements: 0, warnings, error: `Invalid or unsafe regex pattern: ${err instanceof Error ? err.message : String(err)}` };
    }
    const spans: EditMatchSpan[] = [];
    let offset = 0;
    while (offset <= content.length) {
      const m = re.execWithIndex(content, offset);
      if (!m) break;
      const matchStart = m.index;
      const matchEnd = m.endIndex;
      if (matchEnd <= matchStart) {
        offset = matchStart + 1;
        continue;
      }
      const captures: (string | undefined)[] = [m.match, ...m.groups];
      spans.push({
        start: matchStart,
        end: matchEnd,
        text: m.match,
        replacement: substituteRegexCaptures(captures, replace),
      });
      offset = matchEnd;
    }
    const hinted = applyEditHints(content, spans, spec.hints, scopes);
    if (spans.length > 0 && hinted.length === 0) {
      return { status: 'not_found', replacements: 0, warnings, error: 'Regex matched, but hints excluded all matches.' };
    }
    const sel = selectOccurrences(hinted, spec.occurrence);
    if (!sel.ok) return { status: sel.status, replacements: 0, warnings, error: sel.error };
    return { status: 'applied', updatedContent: applySpansDescending(content, sel.selected, replace), replacements: sel.selected.length, warnings };
  }

  const dominantEol = detectDominantLineEnding(content);

  // 4. Primary `exact` / `fuzzy` search
  const primaryRaw =
    mode === 'fuzzy' || !whitespaceSensitive
      ? findWhitespaceNormalizedSpans(content, find, caseSensitive)
      : findExactSpans(content, find, caseSensitive);

  const primaryHinted = applyEditHints(content, primaryRaw, spec.hints, scopes);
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
    const effectiveReplace =
      (mode === 'fuzzy' || !whitespaceSensitive) && dominantEol === '\r\n'
        ? adaptLineEndings(replace, dominantEol)
        : replace;
    return {
      status: 'applied',
      updatedContent: applySpansDescending(content, sel.selected, effectiveReplace),
      replacements: sel.selected.length,
      warnings,
      ...(mode === 'ast' || mode === 'ast_pattern' ? { usedFallback: 'exact_from_ast' as const } : {}),
    };
  }

  // 4b. Line-ending-normalized exact pass (preserves exact indentation, trailing newlines, and CRLF/LF file style)
  if (mode !== 'fuzzy' && whitespaceSensitive && find.includes('\n')) {
    const adaptedFind = adaptLineEndings(find, dominantEol);
    if (adaptedFind !== find) {
      const eolRaw = findExactSpans(content, adaptedFind, caseSensitive);
      const eolHinted = applyEditHints(content, eolRaw, spec.hints, scopes);
      if (eolRaw.length > 0 && eolHinted.length === 0) {
        return {
          status: 'not_found',
          replacements: 0,
          warnings,
          error: `Target matched ${eolRaw.length} time(s) after line-ending normalization, but none satisfied the provided hints.`,
        };
      }
      if (eolHinted.length > 0) {
        const sel = selectOccurrences(eolHinted, spec.occurrence);
        if (!sel.ok) return { status: sel.status, replacements: 0, warnings, error: sel.error };
        const adaptedReplace = adaptLineEndings(replace, dominantEol);
        return {
          status: 'applied',
          updatedContent: applySpansDescending(content, sel.selected, adaptedReplace),
          replacements: sel.selected.length,
          warnings,
          ...(mode === 'ast' || mode === 'ast_pattern' ? { usedFallback: 'exact_from_ast' as const } : {}),
        };
      }
    }
  }

  // 5. Exact -> Whitespace-normalized fallback
  if (mode === 'exact' && whitespaceSensitive) {
    const wsRaw = findWhitespaceNormalizedSpans(content, find, caseSensitive);
    const wsHinted = applyEditHints(content, wsRaw, spec.hints, scopes);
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
      const effectiveReplace = dominantEol === '\r\n' ? adaptLineEndings(replace, dominantEol) : replace;
      warnings.push('Exact match failed; used whitespace-normalized match instead.');
      return {
        status: 'applied',
        updatedContent: applySpansDescending(content, sel.selected, effectiveReplace),
        replacements: sel.selected.length,
        warnings,
        usedFallback: 'whitespace',
      };
    }
  }

  // 6. Nearest line-bigram windows + System One `editTargetBattery` tie-breaker in `fuzzy` mode
  const windows = nearestWindows(content, find, 5);
  if (mode === 'fuzzy' && options?.judgmentPort && !options.signal?.aborted && windows.length > 0) {
    // Filter candidate windows through location hints in one batch so `hints.near_line` can disambiguate ties
    let candidateWindows: readonly NearWindowCandidate[];
    if (spec.hints) {
      const windowSpans: EditMatchSpan[] = windows.map((w) => ({
        start: w.startOffset,
        end: w.endOffset,
        text: content.slice(w.startOffset, w.endOffset),
      }));
      const hintedSpans = applyEditHints(content, windowSpans, spec.hints, scopes);
      const allowedKeys = new Set(hintedSpans.map((s) => `${s.start}:${s.end}`));
      candidateWindows = windows.filter((w) => allowedKeys.has(`${w.startOffset}:${w.endOffset}`));
    } else {
      candidateWindows = windows;
    }
    if (candidateWindows.length > 0) {
      const best = candidateWindows[0]!;
      const second = candidateWindows[1];
      const strictlyUniqueBest = best.score >= NEAR_WINDOW_SHOW_SCORE && (second === undefined || second.score < best.score);
      const windowText = content.slice(best.startOffset, best.endOffset);
      if (strictlyUniqueBest && find.length <= MAX_JUDGED_EDIT_CHARS && windowText.length <= MAX_JUDGED_EDIT_CHARS) {
        try {
          const run = await withBatteryAbortSignal(
            options.signal,
            DEFAULT_TOOLS_BATTERY_TIMEOUT_MS,
            (signal) =>
              editTargetBattery.run(
                options.judgmentPort!,
                {
                  intent: `Replace target block:\n${find}`,
                  candidate: windowText,
                  file: spec.path ?? '',
                  lines: `${best.startLine}-${best.endLine}`,
                },
                { site: 'tools-core.edit-match.target', signal },
              ),
          );
          const reading = run.readings.intended_site;
          if (reading.outcome === 'act' && reading.verdict === 'yes') {
            const span: EditMatchSpan = { start: best.startOffset, end: best.endOffset, text: windowText };
            const effectiveReplace = dominantEol === '\r\n' ? adaptLineEndings(replace, dominantEol) : replace;
            warnings.push('Exact match failed; used fuzzy line match (content may differ slightly, verify the edit).');
            return {
              status: 'applied',
              updatedContent: applySpansDescending(content, [span], effectiveReplace),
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
