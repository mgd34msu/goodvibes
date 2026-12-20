import { extname } from 'node:path';

/**
 * Symbol-based + 60-line sliding-window code chunker lifted from
 * `main@0793f5bee:platform/state/code-index-chunking.ts`.
 */

import { sliceUtf16SafeStart } from '../sensitive-files.ts';

export const DEFAULT_WINDOW_LINES = 60;
export const DEFAULT_WINDOW_OVERLAP_LINES = 10;
export const MAX_CHUNK_EMBED_CHARS = 8_000;

function splitChunkBodyBounded(
  header: string,
  body: string,
  maxChars = MAX_CHUNK_EMBED_CHARS,
): string[] {
  const full = `${header}\n${body}`;
  if (full.length <= maxChars) return [full];
  const headerPrefix = `${header}\n`;
  const avail = Math.max(256, maxChars - headerPrefix.length);
  const out: string[] = [];
  let offset = 0;
  while (offset < body.length) {
    const remaining = body.slice(offset);
    let piece = sliceUtf16SafeStart(remaining, avail);
    if (piece.length === 0) {
      piece = remaining.slice(0, 1);
    }
    if (piece.trim().length > 0) {
      out.push(`${headerPrefix}${piece}`);
    }
    offset += piece.length;
  }
  return out.length > 0 ? out : [sliceUtf16SafeStart(full, maxChars)];
}

export interface CodeChunkDraft {
  readonly chunkId: string;
  readonly path: string;
  readonly lang: string;
  readonly symbol: string;
  readonly kind: string;
  readonly startLine: number;
  readonly endLine: number;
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

interface TopLevelSymbol {
  readonly name: string;
  readonly kind: string;
  readonly startLine: number;
  readonly endLine: number;
}

function extractSymbolNameFromText(text: string): { readonly kind: string; readonly name: string } | null {
  const m = /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(function|class|interface|type|enum|const|let|var)\s+([A-Za-z_$][\w$]*)/.exec(text.trim());
  if (!m) return null;
  return { kind: m[1]!, name: m[2]! };
}

async function extractJsTsTopLevelSymbols(source: string, lang: 'typescript' | 'tsx' | 'javascript'): Promise<TopLevelSymbol[]> {
  const astGrep = await loadAstGrep();
  if (!astGrep) return [];
  const key = lang === 'tsx' ? 'Tsx' : lang === 'typescript' ? 'TypeScript' : 'JavaScript';
  const langObj = astGrep.Lang[key];
  if (langObj === undefined) return [];
  try {
    const root = astGrep.parse(langObj, source).root();
    const out: TopLevelSymbol[] = [];
    for (const child of root.children()) {
      const k = child.kind();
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
        if (!info) continue;
        const r = child.range();
        out.push({
          name: info.name,
          kind: info.kind,
          startLine: r.start.line + 1,
          endLine: r.end.line + 1,
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

function extractPythonTopLevelSymbols(lines: readonly string[]): TopLevelSymbol[] {
  const starts: Array<{ readonly name: string; readonly kind: string; readonly lineIdx: number }> = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const m = /^(?:async\s+)?(def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(line);
    if (m) {
      starts.push({ kind: m[1] === 'def' ? 'function' : 'class', name: m[2]!, lineIdx: i });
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

  let symbols: TopLevelSymbol[] = [];
  if (lang === 'typescript' || lang === 'tsx' || lang === 'javascript') {
    symbols = await extractJsTsTopLevelSymbols(content, lang);
  } else if (lang === 'python') {
    symbols = extractPythonTopLevelSymbols(lines);
  }

  if (symbols.length > 0) {
    const chunks: CodeChunkDraft[] = [];
    let ordinal = 0;
    for (const sym of symbols) {
      const slice = lines.slice(sym.startLine - 1, sym.endLine).join('\n');
      const header = `${lang} ${sym.kind} ${sym.name}`;
      const pieces = splitChunkBodyBounded(header, slice);
      for (const embedText of pieces) {
        chunks.push({
          chunkId: `${relPath}#${ordinal}`,
          path: relPath,
          lang,
          symbol: sym.name,
          kind: sym.kind,
          startLine: sym.startLine,
          endLine: sym.endLine,
          embedText,
        });
        ordinal += 1;
      }
    }
    return { mode: 'symbols', chunks };
  }

  // Sliding line-window fallback (guard against NaN / Infinity inputs)
  const finiteWindow = Number.isFinite(windowLines) ? Math.floor(windowLines) : DEFAULT_WINDOW_LINES;
  const finiteOverlap = Number.isFinite(overlapLines) ? Math.floor(overlapLines) : DEFAULT_WINDOW_OVERLAP_LINES;
  const safeWindow = Math.max(10, finiteWindow);
  const step = Math.max(1, safeWindow - Math.max(0, Math.min(safeWindow - 1, finiteOverlap)));
  const chunks: CodeChunkDraft[] = [];
  let ordinal = 0;
  for (let startIdx = 0; startIdx < lines.length; startIdx += step) {
    const endIdx = Math.min(lines.length, startIdx + safeWindow);
    const slice = lines.slice(startIdx, endIdx).join('\n');
    if (slice.trim().length > 0) {
      const header = `${lang} window ${relPath}`;
      const pieces = splitChunkBodyBounded(header, slice);
      for (const embedText of pieces) {
        chunks.push({
          chunkId: `${relPath}#${ordinal}`,
          path: relPath,
          lang,
          symbol: '',
          kind: 'window',
          startLine: startIdx + 1,
          endLine: endIdx,
          embedText,
        });
        ordinal += 1;
      }
    }
    if (endIdx >= lines.length) break;
  }
  return { mode: 'window', chunks };
}
