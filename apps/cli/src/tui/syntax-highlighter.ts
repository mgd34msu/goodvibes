import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { createEmptyCell, sanitizeCellChar, type Line } from './cell-grid.ts';
import { getDisplayWidth, TAB_WIDTH } from './width.ts';

/**
 * `web-tree-sitter` WASM async syntax highlighter with cached theme-independent role tokens
 * and synchronous regex fallback, lifted from `main@0793f5bee:terminal-shell/src/renderer/syntax-highlighter.ts`.
 */

export type SyntaxRole =
  | 'keyword'
  | 'string'
  | 'number'
  | 'comment'
  | 'function'
  | 'type'
  | 'operator'
  | 'property'
  | 'builtin'
  | 'plain';

export interface RoleToken {
  readonly text: string;
  readonly role: SyntaxRole;
}

export type RoleLine = readonly RoleToken[];

export interface RoleStyle {
  readonly fg: string;
  readonly italic?: boolean | undefined;
}

const DARK_ROLE_STYLES: Readonly<Record<SyntaxRole, RoleStyle>> = {
  keyword: { fg: '#ff7b72' },
  string: { fg: '#a5d6ff' },
  number: { fg: '#79c0ff' },
  comment: { fg: '#8b949e', italic: true },
  function: { fg: '#d2a8ff' },
  type: { fg: '#ffa657' },
  operator: { fg: '#ff7b72' },
  property: { fg: '#79c0ff' },
  builtin: { fg: '#7ee787' },
  plain: { fg: '#e6edf3' },
};

const LIGHT_ROLE_STYLES: Readonly<Record<SyntaxRole, RoleStyle>> = {
  keyword: { fg: '#cf222e' },
  string: { fg: '#0a3069' },
  number: { fg: '#0550ae' },
  comment: { fg: '#6e7781', italic: true },
  function: { fg: '#8250df' },
  type: { fg: '#953800' },
  operator: { fg: '#cf222e' },
  property: { fg: '#0550ae' },
  builtin: { fg: '#116329' },
  plain: { fg: '#1f2328' },
};

export function syntaxRoleStyle(role: SyntaxRole, isLight = false): RoleStyle {
  return isLight ? LIGHT_ROLE_STYLES[role] : DARK_ROLE_STYLES[role];
}

export const FENCE_TO_LANG_ID: Readonly<Record<string, string>> = {
  ts: 'typescript',
  typescript: 'typescript',
  tsx: 'tsx',
  js: 'javascript',
  javascript: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  py: 'python',
  python: 'python',
  json: 'json',
  json5: 'json',
  jsonc: 'json',
  css: 'css',
  scss: 'css',
};

const MAX_HIGHLIGHT_CACHE = 200;

const LEAF_LIKE_TYPES = new Set([
  'string',
  'string_fragment',
  'template_string',
  'comment',
  'line_comment',
  'block_comment',
  'raw_string',
  'shebang',
  'regex',
  'number',
  'integer',
  'float',
]);

const KEYWORD_TYPES = new Set([
  'import', 'export', 'from', 'default', 'function', 'return', 'const', 'let', 'var',
  'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'break', 'continue', 'try',
  'catch', 'finally', 'throw', 'new', 'class', 'extends', 'implements', 'interface',
  'type', 'enum', 'async', 'await', 'readonly', 'public', 'private', 'protected',
  'def', 'elif', 'pass', 'with', 'as', 'lambda', 'yield', 'raise', 'in', 'not', 'and', 'or',
  'true', 'false', 'null', 'undefined', 'None', 'True', 'False',
]);

interface TsNodeLike {
  readonly type: string;
  readonly startIndex: number;
  readonly endIndex: number;
  readonly childCount: number;
  readonly children: readonly TsNodeLike[];
  readonly text: string;
  childForFieldName?(fieldName: string): TsNodeLike | null;
}

interface TsTreeLike {
  readonly rootNode: TsNodeLike;
  delete(): void;
}

interface TsParserLike {
  setLanguage(lang: unknown): void;
  parse(source: string): TsTreeLike | null;
  delete(): void;
}

interface WebTreeSitterModuleLike {
  readonly Parser: {
    init(opts?: { locateFile?: (file: string) => string }): Promise<void>;
    new (): TsParserLike;
  };
  readonly Language: {
    load(path: string): Promise<unknown>;
  };
}

const FUNCTION_DECL_PARENTS = new Set([
  'function_declaration',
  'generator_function_declaration',
  'function_expression',
  'function_definition',
  'method_definition',
  'method_declaration',
]);

const CALL_EXPR_PARENTS = new Set([
  'call_expression',
  'call',
]);

function sameNodeSpan(a: TsNodeLike | null | undefined, b: TsNodeLike): boolean {
  return Boolean(a && a.startIndex === b.startIndex && a.endIndex === b.endIndex);
}

function isFunctionNameNode(node: TsNodeLike, parent?: TsNodeLike, grandParent?: TsNodeLike): boolean {
  const t = node.type;
  if (t !== 'identifier' && t !== 'property_identifier' && t !== 'field_identifier') {
    return false;
  }
  if (parent && FUNCTION_DECL_PARENTS.has(parent.type)) {
    const named = parent.childForFieldName?.('name');
    if (named) return sameNodeSpan(named, node);
    // Fallback when field lookup is unavailable: first identifier/property_identifier child
    const firstId = parent.children.find((c) => c.type === 'identifier' || c.type === 'property_identifier' || c.type === 'field_identifier');
    return sameNodeSpan(firstId, node);
  }
  if (parent && CALL_EXPR_PARENTS.has(parent.type)) {
    const fnChild = parent.childForFieldName?.('function') ?? parent.children[0];
    return sameNodeSpan(fnChild, node);
  }
  if (
    parent
    && (parent.type === 'member_expression' || parent.type === 'attribute')
    && grandParent
    && CALL_EXPR_PARENTS.has(grandParent.type)
  ) {
    const fnChild = grandParent.childForFieldName?.('function') ?? grandParent.children[0];
    if (sameNodeSpan(fnChild, parent)) {
      const prop = parent.childForFieldName?.('property') ?? parent.childForFieldName?.('attribute') ?? parent.children[parent.children.length - 1];
      return sameNodeSpan(prop, node);
    }
  }
  return false;
}

function classifyAstNode(node: TsNodeLike, parent?: TsNodeLike, grandParent?: TsNodeLike): SyntaxRole {
  const t = node.type;
  if (t.includes('comment') || t === 'shebang') return 'comment';
  if (t === 'type_identifier' || t === 'predefined_type' || t === 'primitive_type' || parent?.type === 'predefined_type') return 'type';
  if (t.includes('string') || t === 'regex') return 'string';
  if (t === 'number' || t === 'integer' || t === 'float' || t === 'number_literal') return 'number';
  if (isFunctionNameNode(node, parent, grandParent)) return 'function';
  if (t === 'property_identifier' || t === 'shorthand_property_identifier' || t === 'property_name') return 'property';
  if (t === 'true' || t === 'false' || t === 'null' || t === 'none' || t === 'undefined') return 'builtin';
  // Only check tree-sitter node.type (anonymous keyword token), NEVER node.text, so identifiers
  // and property names like `obj.from`, `obj.type`, or `let and = 1` are never misclassified as keywords.
  if (KEYWORD_TYPES.has(t)) return 'keyword';
  if (/^[=+\-*/<>!&|^~?:%]+$/.test(t)) return 'operator';
  return 'plain';
}

interface HighlightSpan {
  readonly start: number;
  readonly end: number;
  readonly role: SyntaxRole;
}

function collectAstSpans(node: TsNodeLike, out: HighlightSpan[], parent?: TsNodeLike, grandParent?: TsNodeLike): void {
  if (node.endIndex <= node.startIndex) return;
  if (LEAF_LIKE_TYPES.has(node.type) || node.childCount === 0) {
    const role = classifyAstNode(node, parent, grandParent);
    if (role !== 'plain') {
      out.push({ start: node.startIndex, end: node.endIndex, role });
    }
    return;
  }
  for (const child of node.children) {
    collectAstSpans(child, out, node, parent);
  }
}

function spansToRoleLines(code: string, spans: readonly HighlightSpan[]): RoleLine[] {
  const sorted = [...spans].sort((a, b) => a.start - b.start || b.end - a.end);
  const nonOverlapping: HighlightSpan[] = [];
  let cursor = 0;
  for (const s of sorted) {
    if (s.start < cursor || s.end <= s.start) continue;
    nonOverlapping.push(s);
    cursor = s.end;
  }

  const lines: RoleToken[][] = [[]];
  const pushText = (text: string, role: SyntaxRole): void => {
    if (!text) return;
    const parts = text.split('\n');
    for (let i = 0; i < parts.length; i += 1) {
      if (i > 0) lines.push([]);
      const seg = parts[i]!;
      if (seg.length > 0) lines[lines.length - 1]!.push({ text: seg, role });
    }
  };

  let pos = 0;
  for (const s of nonOverlapping) {
    if (s.start > pos) pushText(code.slice(pos, s.start), 'plain');
    pushText(code.slice(s.start, s.end), s.role);
    pos = s.end;
  }
  if (pos < code.length) pushText(code.slice(pos), 'plain');
  return lines;
}

function resolveWasmFile(langId: string): string | undefined {
  const req = createRequire(import.meta.url);
  const lookup = (pkg: string, wasmRel: string): string | undefined => {
    try {
      const pkgJson = req.resolve(`${pkg}/package.json`);
      const full = join(dirname(pkgJson), wasmRel);
      return existsSync(full) ? full : undefined;
    } catch {
      return undefined;
    }
  };
  switch (langId) {
    case 'typescript':
      return lookup('tree-sitter-typescript', 'tree-sitter-typescript.wasm');
    case 'tsx':
      return lookup('tree-sitter-typescript', 'tree-sitter-tsx.wasm');
    case 'javascript':
      return lookup('tree-sitter-javascript', 'tree-sitter-javascript.wasm');
    case 'python':
      return lookup('tree-sitter-python', 'tree-sitter-python.wasm');
    case 'json':
      return lookup('tree-sitter-json', 'tree-sitter-json.wasm');
    case 'css':
      return lookup('tree-sitter-css', 'tree-sitter-css.wasm');
    default:
      return undefined;
  }
}

/**
 * Lazy `web-tree-sitter` WASM loader that never throws and caches unavailable grammars.
 */
export class TreeSitterService {
  private initPromise: Promise<WebTreeSitterModuleLike | null> | undefined;
  private readonly languages = new Map<string, unknown>();
  private readonly unavailable = new Set<string>();

  private async ensureInit(): Promise<WebTreeSitterModuleLike | null> {
    if (!this.initPromise) {
      this.initPromise = (async () => {
        try {
          const req = createRequire(import.meta.url);
          const coreWasmDir = dirname(req.resolve('web-tree-sitter/package.json'));
          const mod = (await import('web-tree-sitter')) as unknown as WebTreeSitterModuleLike;
          await mod.Parser.init({
            locateFile: (file: string) => join(coreWasmDir, file),
          });
          return mod;
        } catch {
          return null;
        }
      })();
    }
    return this.initPromise;
  }

  async getLanguage(langId: string): Promise<{ readonly mod: WebTreeSitterModuleLike; readonly lang: unknown } | null> {
    if (this.unavailable.has(langId)) return null;
    const mod = await this.ensureInit();
    if (!mod) {
      this.unavailable.add(langId);
      return null;
    }
    if (this.languages.has(langId)) {
      return { mod, lang: this.languages.get(langId)! };
    }
    const wasmPath = resolveWasmFile(langId);
    if (!wasmPath) {
      this.unavailable.add(langId);
      return null;
    }
    try {
      const lang = await mod.Language.load(wasmPath);
      this.languages.set(langId, lang);
      return { mod, lang };
    } catch {
      this.unavailable.add(langId);
      return null;
    }
  }

  async parseSpans(code: string, langId: string): Promise<HighlightSpan[] | null> {
    const loaded = await this.getLanguage(langId);
    if (!loaded) return null;
    const parser = new loaded.mod.Parser();
    try {
      parser.setLanguage(loaded.lang);
      const tree = parser.parse(code);
      if (!tree) return null;
      try {
        const spans: HighlightSpan[] = [];
        collectAstSpans(tree.rootNode, spans);
        return spans;
      } finally {
        tree.delete();
      }
    } catch {
      return null;
    } finally {
      parser.delete();
    }
  }
}

const REGEX_KEYWORDS = new Set([
  'const', 'let', 'var', 'function', 'return', 'if', 'else', 'for', 'while', 'do', 'switch',
  'case', 'break', 'continue', 'class', 'extends', 'implements', 'interface', 'type', 'enum',
  'import', 'export', 'from', 'default', 'async', 'await', 'try', 'catch', 'finally', 'throw',
  'new', 'readonly', 'private', 'public', 'protected', 'def', 'elif', 'pass', 'with', 'as',
  'lambda', 'yield', 'raise', 'fn', 'pub', 'struct', 'impl', 'trait', 'match', 'mod', 'use',
  'func', 'package', 'defer', 'go', 'select', 'chan', 'struct', 'fi', 'then', 'done', 'esac',
]);

const REGEX_BUILTINS = new Set(['true', 'false', 'null', 'undefined', 'None', 'True', 'False', 'NaN', 'Infinity']);

/** Synchronous regex fallback tokenizer resolving through the same `SyntaxRole` map as tree-sitter. */
export function highlightCodeLinesRegex(code: string, lang = ''): RoleLine[] {
  const lower = lang.toLowerCase();
  const hashComments = lower === 'py' || lower === 'python' || lower === 'sh' || lower === 'bash' || lower === 'zsh' || lower === 'yaml' || lower === 'yml' || lower === 'toml';
  const tokenRe = hashComments
    ? /(#.*$|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b)/gm
    : /(\/\/.*$|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_]*\b)/gm;

  return code.split('\n').map((line) => {
    const tokens: RoleToken[] = [];
    let pos = 0;
    tokenRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = tokenRe.exec(line)) !== null) {
      if (m.index > pos) tokens.push({ text: line.slice(pos, m.index), role: 'plain' });
      const tok = m[0]!;
      let role: SyntaxRole = 'plain';
      if (tok.startsWith('//') || tok.startsWith('/*') || (hashComments && tok.startsWith('#'))) role = 'comment';
      else if (tok.startsWith('"') || tok.startsWith("'") || tok.startsWith('`')) role = 'string';
      else if (/^\d/.test(tok)) role = 'number';
      else if (REGEX_BUILTINS.has(tok)) role = 'builtin';
      else if (REGEX_KEYWORDS.has(tok)) role = 'keyword';
      else if (/^[A-Z]/.test(tok)) role = 'type';
      else if (line[m.index + tok.length] === '(') role = 'function';
      tokens.push({ text: tok, role });
      pos = m.index + tok.length;
    }
    if (pos < line.length) tokens.push({ text: line.slice(pos), role: 'plain' });
    return tokens;
  });
}

/** Convert theme-independent `RoleLine` tokens into typed `Cell[]` lines for the 2D compositor. */
export function roleLinesToCells(roleLines: readonly RoleLine[], isLight = false, width?: number): Line[] {
  return roleLines.map((tokens) => {
    const cells: Line = [];
    for (const tok of tokens) {
      const style = syntaxRoleStyle(tok.role, isLight);
      for (const ch of tok.text) {
        const cp = ch.codePointAt(0);
        if (cp === undefined) continue;
        if (cp === 0x09) {
          for (let t = 0; t < TAB_WIDTH; t += 1) {
            if (width !== undefined && cells.length + 1 > width) break;
            cells.push({
              char: ' ',
              fg: style.fg,
              bg: '',
              bold: false,
              dim: false,
              underline: false,
              italic: Boolean(style.italic),
              strikethrough: false,
            });
          }
          continue;
        }
        // Drop C0/C1 controls and Unicode bidi overrides so they never corrupt cells
        if (
          cp < 0x20
          || (cp >= 0x7f && cp < 0xa0)
          || (cp >= 0x202a && cp <= 0x202e)
          || (cp >= 0x2066 && cp <= 0x2069)
        ) {
          continue;
        }
        const w = getDisplayWidth(ch);
        if (w === 0) {
          // Attach combining mark to preceding lead cell (including wide glyphs)
          if (cells.length > 0) {
            const last = cells[cells.length - 1]!;
            if (last.char !== '') {
              last.char += ch;
            } else if (cells.length >= 2 && cells[cells.length - 2]!.char !== '') {
              cells[cells.length - 2]!.char += ch;
            }
          }
          continue;
        }
        if (width !== undefined && cells.length + w > width) break;
        const safeCh = sanitizeCellChar(ch);
        cells.push({
          char: safeCh,
          fg: style.fg,
          bg: '',
          bold: false,
          dim: false,
          underline: false,
          italic: Boolean(style.italic),
          strikethrough: false,
        });
        if (w === 2) {
          cells.push({
            char: '',
            fg: style.fg,
            bg: '',
            bold: false,
            dim: false,
            underline: false,
            italic: Boolean(style.italic),
            strikethrough: false,
          });
        }
      }
    }
    if (width !== undefined) {
      while (cells.length < width) cells.push(createEmptyCell());
    }
    if (cells.length > 0) cells[0]!.verbatim = true;
    return cells;
  });
}

/**
 * Synchronous-read / async-WASM-fill syntax highlighter with bounded FIFO cache (200 entries),
 * theme-independent cached `RoleLine[]`, repaint callbacks, and deterministic `settle()`.
 */
export class SyntaxHighlighter {
  private readonly cache = new Map<string, RoleLine[]>();
  private readonly failed = new Set<string>();
  private readonly pending = new Map<string, Promise<void>>();
  private readonly listeners = new Set<() => void>();
  private _generation = 0;

  constructor(private readonly service = new TreeSitterService()) {}

  get generation(): number {
    return this._generation;
  }

  onReady(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  highlight(code: string, lang: string, isStreaming = false): RoleLine[] | null {
    const langId = FENCE_TO_LANG_ID[lang.trim().toLowerCase()];
    if (!langId) return null;
    const key = `${langId}:${createHash('sha256').update(code).digest('hex').slice(0, 16)}`;
    const hit = this.cache.get(key);
    if (hit) return hit;

    if (!isStreaming && !this.failed.has(key) && !this.pending.has(key)) {
      const p = this.service
        .parseSpans(code, langId)
        .then((spans) => {
          if (!spans) {
            this.recordFailure(key);
            return;
          }
          const lines = spansToRoleLines(code, spans);
          if (this.cache.size >= MAX_HIGHLIGHT_CACHE) {
            const oldest = this.cache.keys().next().value;
            if (oldest !== undefined) this.cache.delete(oldest);
          }
          this.cache.set(key, lines);
          this._generation += 1;
          for (const fn of [...this.listeners]) fn();
        })
        .catch(() => {
          this.recordFailure(key);
        })
        .finally(() => {
          this.pending.delete(key);
        });
      this.pending.set(key, p);
    }
    return null;
  }

  highlightOrFallback(code: string, lang: string, isStreaming = false): RoleLine[] {
    return this.highlight(code, lang, isStreaming) ?? highlightCodeLinesRegex(code, lang);
  }

  async settle(): Promise<void> {
    while (this.pending.size > 0) {
      await Promise.allSettled([...this.pending.values()]);
    }
  }

  private recordFailure(key: string): void {
    if (this.failed.size >= MAX_HIGHLIGHT_CACHE) {
      const oldest = this.failed.values().next().value;
      if (oldest !== undefined) this.failed.delete(oldest);
    }
    this.failed.add(key);
  }
}
