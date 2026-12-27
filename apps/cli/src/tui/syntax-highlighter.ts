import { createHash } from 'node:crypto';
import cssGrammar from 'tree-sitter-css/tree-sitter-css.wasm' with { type: 'file' };
import javascriptGrammar from 'tree-sitter-javascript/tree-sitter-javascript.wasm' with { type: 'file' };
import jsonGrammar from 'tree-sitter-json/tree-sitter-json.wasm' with { type: 'file' };
import pythonGrammar from 'tree-sitter-python/tree-sitter-python.wasm' with { type: 'file' };
import tsxGrammar from 'tree-sitter-typescript/tree-sitter-tsx.wasm' with { type: 'file' };
import typescriptGrammar from 'tree-sitter-typescript/tree-sitter-typescript.wasm' with { type: 'file' };
import parserWasm from 'web-tree-sitter/web-tree-sitter.wasm' with { type: 'file' };
import { appendZeroWidthCluster, createEmptyCell, sanitizeCellChar, type Line } from './cell-grid.ts';
import type { TuiThemeTokens } from './themes.ts';
import { graphemeDisplayWidth, segmentGraphemes, TAB_WIDTH } from './width.ts';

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

/** More pieces of code than one transcript holds: one that is dropped while still shown would be parsed again on every redraw. */
const MAX_HIGHLIGHT_CACHE = 2_000;
const MAX_HIGHLIGHT_CACHE_CHARS = 4 * 1024 * 1024;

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

function isWebTreeSitterModuleLike(mod: unknown): mod is WebTreeSitterModuleLike {
  if (!mod || typeof mod !== 'object') return false;
  const parser: unknown = Reflect.get(mod, 'Parser');
  const language: unknown = Reflect.get(mod, 'Language');
  return (
    typeof parser === 'function'
    && typeof Reflect.get(parser, 'init') === 'function'
    && Boolean(language)
    && (typeof language === 'object' || typeof language === 'function')
    && typeof Reflect.get(language as object, 'load') === 'function'
  );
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

/** Imported as files, so that a compiled program has them inside. */
const GRAMMARS: ReadonlyMap<string, string> = new Map([
  ['typescript', typescriptGrammar],
  ['tsx', tsxGrammar],
  ['javascript', javascriptGrammar],
  ['python', pythonGrammar],
  ['json', jsonGrammar],
  ['css', cssGrammar],
]);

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
          const rawMod: unknown = await import('web-tree-sitter');
          if (!isWebTreeSitterModuleLike(rawMod)) return null;
          await rawMod.Parser.init({ locateFile: () => parserWasm });
          return rawMod;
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
    const grammar = GRAMMARS.get(langId);
    if (!grammar) {
      this.unavailable.add(langId);
      return null;
    }
    try {
      const lang = await mod.Language.load(grammar);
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

const MAX_REGEX_HIGHLIGHT_LINE_CHARS = 4_096;

function isIdentStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function isIdentPart(code: number): boolean {
  return isIdentStart(code) || (code >= 48 && code <= 57);
}

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

/** Not `console`: there `#` stands in front of what is typed. */
const HASH_COMMENT_LANGS: ReadonlySet<string> = new Set([
  'py', 'python', 'sh', 'bash', 'zsh', 'shell', 'fish', 'yaml', 'yml', 'toml', 'ini', 'conf', 'cfg', 'properties', 'env', 'dotenv',
  'rb', 'ruby', 'perl', 'pl', 'r', 'julia', 'jl', 'elixir', 'ex', 'exs', 'nix', 'powershell', 'ps1', 'pwsh',
  'dockerfile', 'docker', 'make', 'makefile', 'cmake', 'nginx', 'gitignore',
]);

/**
 * Synchronous linear-time $O(N)$ fallback tokenizer resolving through the same `SyntaxRole`
 * map as tree-sitter. Uses bounded index scanning (zero regex backtracking) and skips
 * tokenization on ultra-long lines to guarantee the TUI event loop can never freeze.
 */
export function highlightCodeLinesRegex(code: string, lang = ''): RoleLine[] {
  const hashComments = HASH_COMMENT_LANGS.has(lang.toLowerCase());

  return code.split('\n').map((line) => {
    if (line.length === 0) return [];
    if (line.length > MAX_REGEX_HIGHLIGHT_LINE_CHARS) {
      return [{ text: line, role: 'plain' }];
    }
    const tokens: RoleToken[] = [];
    const len = line.length;
    let i = 0;
    let plainStart = 0;
    let noBlockCommentEnd = false;
    let noDoubleQuoteEnd = false;
    let noSingleQuoteEnd = false;
    let noBacktickEnd = false;

    const flushPlain = (end: number): void => {
      if (end > plainStart) {
        tokens.push({ text: line.slice(plainStart, end), role: 'plain' });
      }
    };

    while (i < len) {
      const ch = line.charCodeAt(i);

      // Behind anything but a blank it belongs to a word, as in `$#` or `page#part`.
      if (hashComments && ch === 35 /* # */ && (i === 0 || line.charCodeAt(i - 1) === 32 || line.charCodeAt(i - 1) === 9)) {
        flushPlain(i);
        tokens.push({ text: line.slice(i), role: 'comment' });
        plainStart = len;
        break;
      }

      // C-style line (`//`) and block (`/* ... */`) comments
      if (!hashComments && ch === 47 /* / */ && i + 1 < len) {
        const next = line.charCodeAt(i + 1);
        // Behind a colon it is the address of a page.
        if (next === 47 /* / */ && (i === 0 || line.charCodeAt(i - 1) !== 58 /* : */)) {
          flushPlain(i);
          tokens.push({ text: line.slice(i), role: 'comment' });
          plainStart = len;
          break;
        }
        if (next === 42 /* * */) {
          if (!noBlockCommentEnd) {
            const closeIdx = line.indexOf('*/', i + 2);
            if (closeIdx !== -1) {
              flushPlain(i);
              tokens.push({ text: line.slice(i, closeIdx + 2), role: 'comment' });
              i = closeIdx + 2;
              plainStart = i;
              continue;
            }
            noBlockCommentEnd = true;
          }
          i += 2;
          continue;
        }
      }

      // Quoted string literals (", ', and ` for non-hash languages)
      if (ch === 34 /* " */ || ch === 39 /* ' */ || (!hashComments && ch === 96 /* ` */)) {
        const alreadyUnclosed =
          ch === 34 ? noDoubleQuoteEnd : ch === 39 ? noSingleQuoteEnd : noBacktickEnd;
        if (!alreadyUnclosed) {
          let j = i + 1;
          let closed = false;
          while (j < len) {
            const c = line.charCodeAt(j);
            if (c === 92 /* \ */) {
              j += 2;
              continue;
            }
            if (c === ch) {
              flushPlain(i);
              tokens.push({ text: line.slice(i, j + 1), role: 'string' });
              i = j + 1;
              plainStart = i;
              closed = true;
              break;
            }
            j += 1;
          }
          if (closed) continue;
          if (ch === 34) noDoubleQuoteEnd = true;
          else if (ch === 39) noSingleQuoteEnd = true;
          else noBacktickEnd = true;
        }
        i += 1;
        continue;
      }

      // Numeric literals on word boundaries
      if (isDigit(ch) && (i === 0 || !isIdentPart(line.charCodeAt(i - 1)))) {
        let j = i + 1;
        while (j < len && isDigit(line.charCodeAt(j))) j += 1;
        if (j + 1 < len && line.charCodeAt(j) === 46 /* . */ && isDigit(line.charCodeAt(j + 1))) {
          j += 2;
          while (j < len && isDigit(line.charCodeAt(j))) j += 1;
        }
        if (j === len || !isIdentPart(line.charCodeAt(j))) {
          flushPlain(i);
          tokens.push({ text: line.slice(i, j), role: 'number' });
          i = j;
          plainStart = i;
          continue;
        }
        i = j;
        continue;
      }

      // Identifiers, keywords, builtins, types, and function calls
      if (isIdentStart(ch)) {
        let j = i + 1;
        while (j < len && isIdentPart(line.charCodeAt(j))) j += 1;
        const tok = line.slice(i, j);
        let role: SyntaxRole = 'plain';
        if (REGEX_BUILTINS.has(tok)) role = 'builtin';
        else if (REGEX_KEYWORDS.has(tok)) role = 'keyword';
        else if (ch >= 65 && ch <= 90) role = 'type';
        else if (j < len && line.charCodeAt(j) === 40 /* ( */) role = 'function';
        flushPlain(i);
        tokens.push({ text: tok, role });
        i = j;
        plainStart = i;
        continue;
      }

      i += 1;
    }

    flushPlain(len);
    return tokens;
  });
}

const themeRoleStyles = new WeakMap<TuiThemeTokens, Readonly<Record<SyntaxRole, RoleStyle>>>();

/** Code in the theme's own colours. */
export function codeRoleStyles(tokens: TuiThemeTokens): Readonly<Record<SyntaxRole, RoleStyle>> {
  let styles = themeRoleStyles.get(tokens);
  if (!styles) {
    styles = {
      keyword: { fg: tokens.secondary },
      string: { fg: tokens.success },
      number: { fg: tokens.warning },
      comment: { fg: tokens.textFaint, italic: true },
      function: { fg: tokens.info },
      type: { fg: tokens.primary },
      operator: { fg: tokens.textMuted },
      property: { fg: tokens.text },
      builtin: { fg: tokens.primary },
      plain: { fg: tokens.text },
    };
    themeRoleStyles.set(tokens, styles);
  }
  return styles;
}

/** Convert theme-independent `RoleLine` tokens into typed `Cell[]` lines for the 2D compositor. */
export function roleLinesToCells(
  roleLines: readonly RoleLine[],
  isLight = false,
  width?: number,
  styles: Readonly<Record<SyntaxRole, RoleStyle>> = isLight ? LIGHT_ROLE_STYLES : DARK_ROLE_STYLES,
): Line[] {
  return roleLines.map((tokens) => {
    const cells: Line = [];
    let lineOverflow = false;
    for (const tok of tokens) {
      if (lineOverflow) break;
      const style = styles[tok.role];
      for (const cluster of segmentGraphemes(tok.text)) {
        const cp = cluster.codePointAt(0);
        if (cp === undefined) continue;
        if (cp === 0x09) {
          for (let t = 0; t < TAB_WIDTH; t += 1) {
            if (width !== undefined && cells.length + 1 > width) {
              lineOverflow = true;
              break;
            }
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
          if (lineOverflow) break;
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
        const rawW = graphemeDisplayWidth(cluster);
        if (rawW === 0) {
          // Attach combining mark / VS16 / ZWJ to preceding lead cell (bounded length & O(1))
          if (cells.length > 0) {
            const last = cells[cells.length - 1]!;
            if (last.char !== '') {
              const attached = appendZeroWidthCluster(last.char, cluster, false);
              if (attached.widened) {
                if (width !== undefined && cells.length + 1 > width) {
                  cells.pop();
                  lineOverflow = true;
                  break;
                }
                last.char = attached.char;
                cells.push({
                  char: '',
                  fg: last.fg,
                  bg: last.bg,
                  bold: last.bold,
                  dim: last.dim,
                  underline: last.underline,
                  italic: last.italic,
                  strikethrough: last.strikethrough,
                });
              } else {
                last.char = attached.char;
              }
            } else if (cells.length >= 2 && cells[cells.length - 2]!.char !== '') {
              cells[cells.length - 2]!.char = appendZeroWidthCluster(cells[cells.length - 2]!.char, cluster, true).char;
            }
          }
          continue;
        }
        const safeCh = sanitizeCellChar(cluster);
        const w = Math.max(1, graphemeDisplayWidth(safeCh));
        if (width !== undefined && cells.length + w > width) {
          lineOverflow = true;
          break;
        }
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
 * Synchronous-read / async-WASM-fill syntax highlighter with a bounded FIFO cache,
 * theme-independent cached `RoleLine[]`, repaint callbacks, and deterministic `settle()`.
 */
export const MAX_HIGHLIGHT_INPUT_CHARS = 512 * 1024;

export class SyntaxHighlighter {
  private readonly cache = new Map<string, { readonly lines: RoleLine[]; readonly chars: number }>();
  private cachedChars = 0;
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
    if (code.length > MAX_HIGHLIGHT_INPUT_CHARS) return null;
    const langId = FENCE_TO_LANG_ID[lang.trim().toLowerCase()];
    if (!langId) return null;
    const key = `${langId}:${createHash('sha256').update(code).digest('hex').slice(0, 16)}`;
    const hit = this.cache.get(key);
    if (hit) return hit.lines;

    if (!isStreaming && !this.failed.has(key) && !this.pending.has(key)) {
      const p = this.service
        .parseSpans(code, langId)
        .then((spans) => {
          if (!spans) {
            this.recordFailure(key);
            return;
          }
          const lines = spansToRoleLines(code, spans);
          for (const [oldest, { chars }] of this.cache) {
            if (this.cache.size < MAX_HIGHLIGHT_CACHE && this.cachedChars + code.length <= MAX_HIGHLIGHT_CACHE_CHARS) break;
            this.cache.delete(oldest);
            this.cachedChars -= chars;
          }
          this.cache.set(key, { lines, chars: code.length });
          this.cachedChars += code.length;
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
