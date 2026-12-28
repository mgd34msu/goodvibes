import { extname } from 'node:path';

/**
 * Symbol-based + 60-line sliding-window code chunker.
 */

import { firstChars } from '@goodvibes/contracts';

export const DEFAULT_WINDOW_LINES = 60;
export const DEFAULT_WINDOW_OVERLAP_LINES = 10;
export const MAX_CHUNK_EMBED_CHARS = 8_000;

/** So much text goes into one piece beside its header. */
export const roomBeside = (header: string): number => Math.max(256, MAX_CHUNK_EMBED_CHARS - header.length - 1);

interface SomeLines extends Pick<CodeChunkDraft, 'text' | 'embedText'> {
  /** Which of the given lines are in it, both counted from 0. */
  readonly first: number;
  readonly last: number;
}

/** Lines in pieces that are short enough, each with the header before it. Only a line that is too long by itself is in several. */
export function splitLines(header: string, lines: readonly string[]): readonly SomeLines[] {
  const room = roomBeside(header);
  const pieces: SomeLines[] = [];
  const add = (text: string, first: number, last: number): void => {
    if (text.trim().length > 0) pieces.push({ text, embedText: `${header}\n${text}`, first, last });
  };
  let [begin, chars] = [0, 0];
  const endBefore = (line: number): void => {
    if (line > begin) add(lines.slice(begin, line).join('\n'), begin, line - 1);
    [begin, chars] = [line, 0];
  };
  for (const [i, line] of lines.entries()) {
    if (chars + line.length > room) endBefore(i);
    chars += line.length + 1;
    if (line.length <= room) continue;
    for (let offset = 0; offset < line.length;) {
      const text = firstChars(line.slice(offset), room);
      add(text, i, i);
      offset += text.length;
    }
    [begin, chars] = [i + 1, 0];
  }
  endBefore(lines.length);
  return pieces;
}

export interface CodeChunkDraft {
  readonly chunkId: string;
  readonly path: string;
  readonly lang: string;
  readonly symbol: string;
  readonly kind: string;
  readonly startLine: number;
  readonly endLine: number;
  /** Where its lines are in a large file, which is not read as a whole to show them. */
  readonly startByte?: number | undefined;
  readonly endByte?: number | undefined;
  /** What stands in the file. */
  readonly text: string;
  /** The same with a header before it, from which its vector is made. */
  readonly embedText: string;
}

export interface ChunkFileResult {
  readonly mode: 'empty' | 'symbols' | 'window';
  readonly chunks: readonly CodeChunkDraft[];
}

export function detectCodeLanguage(relPath: string): string {
  const ext = extname(relPath).toLowerCase();
  switch (ext) {
    case '.ts':
    case '.mts':
    case '.cts':
      return 'typescript';
    case '.tsx':
      return 'tsx';
    case '.js':
    case '.mjs':
    case '.cjs':
    case '.jsx':
      return 'javascript';
    case '.py':
      return 'python';
    case '.rs':
      return 'rust';
    case '.go':
      return 'go';
    case '.css':
      return 'css';
    case '.html':
    case '.htm':
      return 'html';
    case '.json':
      return 'json';
    case '.md':
      return 'markdown';
    case '.sql':
      return 'sql';
    case '.sh':
    case '.bash':
    case '.zsh':
      return 'shell';
    default:
      return ext.replace(/^\./, '') || 'text';
  }
}

interface AstGrepNodeLike {
  kind(): string;
  text(): string;
  range(): { start: { line: number }; end: { line: number } };
  children(): AstGrepNodeLike[];
  field?(name: string): AstGrepNodeLike | null;
}

interface AstGrepModLike {
  Lang: Readonly<Record<string, unknown>>;
  parse(lang: unknown, source: string): { root(): AstGrepNodeLike };
}

function isAstGrepModLike(mod: unknown): mod is AstGrepModLike {
  if (!mod || typeof mod !== 'object') return false;
  const lang: unknown = Reflect.get(mod, 'Lang');
  return typeof Reflect.get(mod, 'parse') === 'function' && Boolean(lang) && typeof lang === 'object';
}

let cachedAstGrep: AstGrepModLike | null | undefined;
async function loadAstGrep(): Promise<AstGrepModLike | null> {
  if (cachedAstGrep !== undefined) return cachedAstGrep;
  try {
    const rawMod: unknown = await import('@ast-grep/napi');
    cachedAstGrep = isAstGrepModLike(rawMod) ? rawMod : null;
  } catch {
    cachedAstGrep = null;
  }
  return cachedAstGrep;
}

const SYMBOL_LANGUAGES: ReadonlySet<string> = new Set(['typescript', 'tsx', 'javascript', 'python']);

/** Goes up when files are cut into other pieces than before, so that the next build cuts them again. */
const SYMBOL_CHUNKING = ':3';

/** What the index remembers of a file to see whether it has to be indexed again. */
export function chunkedRevision(relPath: string, contentRevision: string): string {
  return SYMBOL_LANGUAGES.has(detectCodeLanguage(relPath)) ? `${contentRevision}${SYMBOL_CHUNKING}` : contentRevision;
}

interface LineRange {
  readonly startLine: number;
  readonly endLine: number;
}

interface TopLevelSymbol extends LineRange {
  readonly name: string;
  readonly kind: string;
}

interface TopLevelCode {
  /** With the comments above them. */
  readonly symbols: readonly TopLevelSymbol[];
  /** Everything else but the imports in which no comment stands: they would come up instead of what they import. */
  readonly rest: readonly LineRange[];
}

function extractSymbolNameFromText(text: string): { readonly kind: string; readonly name: string } | null {
  const m = /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(function|class|interface|type|enum|const|let|var)\s+([A-Za-z_$][\w$]*)/.exec(text.trim());
  if (!m) return null;
  return { kind: m[1]!, name: m[2]! };
}

const NO_TOP_LEVEL_CODE: TopLevelCode = { symbols: [], rest: [] };

const linesOf = (node: AstGrepNodeLike): LineRange => ({ startLine: node.range().start.line + 1, endLine: node.range().end.line + 1 });

const holdsComment = (node: AstGrepNodeLike): boolean => node.kind() === 'comment' || node.children().some(holdsComment);

/** Whether there is a comment in an import, or beside it in its first or last line. */
function isCommented(node: AstGrepNodeLike, before: AstGrepNodeLike | undefined, after: AstGrepNodeLike | undefined): boolean {
  const { startLine, endLine } = linesOf(node);
  return (before?.kind() === 'comment' && linesOf(before).endLine === startLine)
    || (after?.kind() === 'comment' && linesOf(after).startLine === endLine)
    || (/\/[/*]/.test(node.text()) && holdsComment(node));
}

async function extractJsTsTopLevelCode(source: string, lang: 'typescript' | 'tsx' | 'javascript'): Promise<TopLevelCode> {
  const astGrep = await loadAstGrep();
  if (!astGrep) return NO_TOP_LEVEL_CODE;
  const key = lang === 'tsx' ? 'Tsx' : lang === 'typescript' ? 'TypeScript' : 'JavaScript';
  const langObj = astGrep.Lang[key];
  if (langObj === undefined) return NO_TOP_LEVEL_CODE;
  try {
    const root = astGrep.parse(langObj, source).root();
    const symbols: TopLevelSymbol[] = [];
    const rest: LineRange[] = [];
    // Statements that follow each other, with the comments between them, make one piece.
    let piece: LineRange | undefined;
    /** Comments that belong to what comes below them. */
    let above: LineRange | undefined;
    let [lastSymbolLine, lastImportLine] = [0, 0];
    const addToPiece = (startLine: number, endLine: number): void => {
      piece = { startLine: piece?.startLine ?? above?.startLine ?? startLine, endLine };
      above = undefined;
    };
    const endPiece = (nextLine: number): void => {
      if (piece && piece.startLine < nextLine) rest.push({ startLine: piece.startLine, endLine: Math.min(piece.endLine, nextLine - 1) });
      piece = undefined;
    };
    const children = root.children();
    for (const [i, child] of children.entries()) {
      const k = child.kind();
      if (k === ';' || k === 'empty_statement') continue;
      const lines = linesOf(child);
      if (k === 'comment') {
        // What stands beside a statement or a symbol, or goes on from there, is about that one.
        if (piece && lines.startLine <= piece.endLine) {
          piece = { startLine: piece.startLine, endLine: Math.max(piece.endLine, lines.endLine) };
          continue;
        }
        const startLine = Math.max(lines.startLine, lastSymbolLine + 1, lastImportLine + 1);
        if (startLine <= lines.endLine) above = { startLine: above?.startLine ?? startLine, endLine: lines.endLine };
        continue;
      }
      if ((k === 'import_statement' || (k === 'export_statement' && child.field?.('source'))) && !isCommented(child, children[i - 1], children[i + 1])) {
        if (above) addToPiece(above.startLine, above.endLine);
        endPiece(lines.startLine);
        lastImportLine = lines.endLine;
        continue;
      }
      if (
        k === 'function_declaration'
        || k === 'class_declaration'
        || k === 'interface_declaration'
        || k === 'type_alias_declaration'
        || k === 'enum_declaration'
        || k === 'lexical_declaration'
        || k === 'variable_declaration'
        || k === 'export_statement'
      ) {
        const info = extractSymbolNameFromText(child.text());
        if (info) {
          const startLine = above?.startLine ?? lines.startLine;
          above = undefined;
          endPiece(startLine);
          symbols.push({ ...info, startLine, endLine: lines.endLine });
          lastSymbolLine = lines.endLine;
          continue;
        }
      }
      // What shares its line with a symbol is in the piece of the symbol already.
      const startLine = Math.max(lines.startLine, lastSymbolLine + 1);
      if (startLine <= lines.endLine) addToPiece(startLine, lines.endLine);
    }
    if (above) addToPiece(above.startLine, above.endLine);
    endPiece(Number.POSITIVE_INFINITY);
    return { symbols, rest };
  } catch {
    return NO_TOP_LEVEL_CODE;
  }
}

/** The lines before the first function or class, in pieces between the imports. */
function codeBeforePythonSymbols(lines: readonly string[], firstSymbolIdx: number): readonly LineRange[] {
  const rest: LineRange[] = [];
  let piece: LineRange | undefined;
  /** The quotes of a text that goes on over several lines. */
  let quotes: string | undefined;
  for (let i = 0; i < firstSymbolIdx; i += 1) {
    const line = lines[i]!;
    const first = i;
    if (quotes === undefined && /^(?:import|from)\s/.test(line)) {
      const withoutComment = (): string => lines[i]!.replace(/#.*/, '').trimEnd();
      // `from x import (` goes on until the bracket closes.
      if (/\([^)]*$/.test(withoutComment())) while (i + 1 < firstSymbolIdx && !withoutComment().includes(')')) i += 1;
      else while (i + 1 < firstSymbolIdx && withoutComment().endsWith('\\')) i += 1;
      if (!lines.slice(first, i + 1).some((one) => one.includes('#'))) {
        if (piece) rest.push(piece);
        piece = undefined;
        continue;
      }
    } else {
      for (const [mark] of line.matchAll(/"""|'''/g)) quotes = quotes === undefined ? mark : quotes === mark ? undefined : quotes;
    }
    if (line.trim() !== '') piece = { startLine: piece?.startLine ?? first + 1, endLine: i + 1 };
  }
  return piece ? [...rest, piece] : rest;
}

function extractPythonTopLevelCode(lines: readonly string[]): TopLevelCode {
  const symbols = extractPythonTopLevelSymbols(lines);
  return { symbols, rest: symbols[0] ? codeBeforePythonSymbols(lines, symbols[0].startLine - 1) : [] };
}

function extractPythonTopLevelSymbols(lines: readonly string[]): TopLevelSymbol[] {
  const starts: Array<{ readonly name: string; readonly kind: string; readonly lineIdx: number }> = [];
  /** Where the comments and decorators above a function or class begin. */
  let above: number | undefined;
  let isDecorated = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const m = /^(?:async\s+)?(def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(line);
    if (m) {
      starts.push({ kind: m[1] === 'def' ? 'function' : 'class', name: m[2]!, lineIdx: above ?? i });
      [above, isDecorated] = [undefined, false];
    } else if (/^@[\w.]+(?:\(|\s*(?:#|$))/.test(line)) {
      above ??= i;
      isDecorated = true;
    } else if (line.startsWith('#')) {
      above ??= i;
    } else if (line.trim() !== '' && !(isDecorated && /^[\s)\]}]/.test(line))) {
      [above, isDecorated] = [undefined, false];
    }
  }
  const out: TopLevelSymbol[] = [];
  for (let idx = 0; idx < starts.length; idx += 1) {
    const cur = starts[idx]!;
    let endIdx = idx + 1 < starts.length ? starts[idx + 1]!.lineIdx - 1 : lines.length - 1;
    while (endIdx > cur.lineIdx && lines[endIdx]!.trim() === '') endIdx -= 1;
    out.push({
      name: cur.name,
      kind: cur.kind,
      startLine: cur.lineIdx + 1,
      endLine: endIdx + 1,
    });
  }
  return out;
}

/**
 * Chunk a source file by top-level symbols (TS/TSX/JS/Python) with automatic 60-line / 10-overlap
 * sliding-window fallback so non-empty files are never silently dropped.
 */
export async function chunkCodeFile(
  relPath: string,
  content: string,
  windowLines = DEFAULT_WINDOW_LINES,
  overlapLines = DEFAULT_WINDOW_OVERLAP_LINES,
): Promise<ChunkFileResult> {
  if (content.trim().length === 0) {
    return { mode: 'empty', chunks: [] };
  }
  const lang = detectCodeLanguage(relPath);
  const lines = content.split('\n');

  const chunks: CodeChunkDraft[] = [];
  const add = (range: LineRange, kind: string, symbol: string, header: string): void => {
    for (const { first, last, ...piece } of splitLines(header, lines.slice(range.startLine - 1, range.endLine))) {
      const [startLine, endLine] = [range.startLine + first, range.startLine + last];
      chunks.push({ chunkId: `${relPath}#${chunks.length}`, path: relPath, lang, symbol, kind, startLine, endLine, ...piece });
    }
  };

  // Sliding line windows (guard against NaN / Infinity inputs)
  const finiteWindow = Number.isFinite(windowLines) ? Math.floor(windowLines) : DEFAULT_WINDOW_LINES;
  const finiteOverlap = Number.isFinite(overlapLines) ? Math.floor(overlapLines) : DEFAULT_WINDOW_OVERLAP_LINES;
  const safeWindow = Math.max(10, finiteWindow);
  const step = Math.max(1, safeWindow - Math.max(0, Math.min(safeWindow - 1, finiteOverlap)));
  const addWindows = ({ startLine, endLine }: LineRange): void => {
    for (let start = startLine; start <= endLine; start += step) {
      const end = Math.min(endLine, start + safeWindow - 1);
      add({ startLine: start, endLine: end }, 'window', '', `${lang} window ${relPath}`);
      if (end >= endLine) break;
    }
  };

  const { symbols, rest } = lang === 'typescript' || lang === 'tsx' || lang === 'javascript'
    ? await extractJsTsTopLevelCode(content, lang)
    : lang === 'python' ? extractPythonTopLevelCode(lines) : NO_TOP_LEVEL_CODE;
  if (symbols.length === 0) {
    addWindows({ startLine: 1, endLine: lines.length });
    return { mode: 'window', chunks };
  }
  for (const sym of symbols) add({ startLine: sym.startLine, endLine: sym.endLine }, sym.kind, sym.name, `${lang} ${sym.kind} ${sym.name}`);
  for (const range of rest) addWindows(range);
  return { mode: 'symbols', chunks };
}
