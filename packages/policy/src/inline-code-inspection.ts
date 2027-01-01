/**
 * Linear-time inspection of inline code fields (`python_ptc.code`, `repl.expression`)
 * for MODEL_NEVER calls, built-in/owner never-run shell commands, direct catastrophic
 * filesystem/raw-device operations, and product-reach binding checks.
 */

import { basename } from 'node:path';
import { argumentsIn, closingBracket, findCodeEnds, trimmed, type CodeEnds, type Span } from './code-delimiters.ts';
import {
  isPlainRecord,
  lineHasOrderedMatch,
  matchesModelNeverName,
  shellQuoteArgv,
} from './product-reach-paths.ts';
import { neverRunAtAll, type CompiledNeverRunPattern } from './policy-types.ts';
import { unquoteShellRuleWord } from './command-expansion.ts';

const INLINE_CODE_TOOLS: ReadonlySet<string> = new Set(['python_ptc', 'repl']);

const RAW_BLOCK_DEV_RE =
  /\/dev\/(?:sd[a-z]\d*|nvme\d+n\d+(?:p\d+)?|hd[a-z]\d*|vd[a-z]\d*|xvd[a-z]\d*|mmcblk\d+(?:p\d+)?|r?disk\d+(?:s\d+)?|loop\d+|md\d+|dm-\d+)(?=$|[\s'"`)/;,])/;

const CURL_WGET_RE = /\b(?:curl|wget)\b/;
const PIPE_SHELL_RE = /\|\s*(?:\/[^\s;|&]*\/)?(?:sh|bash|zsh|dash|ksh|ash|python\d*(?:\.\d+)?)\b/;

const PYTHON_EXEC_METHOD_NAMES: ReadonlySet<string> = new Set([
  'system',
  'popen',
  'popen2',
  'popen3',
  'popen4',
  'run',
  'Popen',
  'call',
  'check_call',
  'check_output',
  'getoutput',
  'getstatusoutput',
  'spawn',
  'execl',
  'execle',
  'execlp',
  'execlpe',
  'execv',
  'execve',
  'execvp',
  'execvpe',
  'spawnl',
  'spawnle',
  'spawnlp',
  'spawnlpe',
  'spawnv',
  'spawnve',
  'spawnvp',
  'spawnvpe',
  'posix_spawn',
  'posix_spawnp',
]);

const PYTHON_EXEC_MODULES: ReadonlySet<string> = new Set([
  'os',
  'subprocess',
  'pty',
  'commands',
]);

const JS_EXEC_BARE_CALLS: ReadonlySet<string> = new Set([
  'execSync',
  'exec',
  'spawnSync',
  'spawn',
  'execFileSync',
  'execFile',
]);

const JS_EXEC_MODULES: ReadonlySet<string> = new Set([
  'child_process',
  'Bun',
  'Deno',
]);

export function decodeInlineCodeEscapes(code: string): string {
  if (!code.includes('\\')) return code;
  return code
    .replace(/\\x([0-9a-fA-F]{2})/g, (_, h: string) => String.fromCharCode(Number.parseInt(h, 16)))
    .replace(/\\u\{([0-9a-fA-F]{1,6})\}/g, (full, h: string) => {
      const cp = Number.parseInt(h, 16);
      return cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
    })
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, h: string) => String.fromCharCode(Number.parseInt(h, 16)))
    .replace(/\\U([0-9a-fA-F]{8})/g, (full, h: string) => {
      const cp = Number.parseInt(h, 16);
      return cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
    })
    .replace(/\\o\{([0-7]{1,6})\}/g, (full, o: string) => {
      const cp = Number.parseInt(o, 8);
      return cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
    })
    .replace(/\\([0-7]{2,3})/g, (_, o: string) => String.fromCharCode(Number.parseInt(o, 8)));
}

function normalizeBaseToolName(toolName: string): string {
  const trimmed = toolName.trim().toLowerCase();
  const colonIdx = trimmed.lastIndexOf(':');
  return colonIdx >= 0 ? trimmed.slice(colonIdx + 1) : trimmed;
}

/**
 * Extract inline source code strings from `python_ptc` (`code`) or `repl` (`expression` / `code`,
 * skipping `mode: 'history'`).
 */
export function extractInlineCodeForTool(
  toolName: string,
  rawInput?: Readonly<Record<string, unknown>>,
): readonly string[] {
  if (!rawInput) return [];
  const baseName = normalizeBaseToolName(toolName);
  if (!INLINE_CODE_TOOLS.has(baseName)) return [];

  const out: string[] = [];
  const pushStr = (val: unknown): void => {
    if (typeof val === 'string' && val.trim().length > 0) {
      out.push(val);
    }
  };

  const inspectContainer = (obj: Readonly<Record<string, unknown>>): void => {
    if (baseName === 'python_ptc') {
      pushStr(obj['code']);
      return;
    }
    if (baseName === 'repl') {
      if (obj['mode'] === 'history') return;
      pushStr(obj['expression']);
      pushStr(obj['code']);
    }
  };

  inspectContainer(rawInput);
  for (const nestedKey of ['metadata', 'subject'] as const) {
    const nested = rawInput[nestedKey];
    if (isPlainRecord(nested)) {
      inspectContainer(nested);
    }
  }
  return [...new Set(out)];
}

/**
 * Extract string values nested inside `rawInput.bindings` (bounded depth & count) so
 * product-reach checks catch paths passed via `python_ptc`/`repl` JSON bindings.
 */
export function extractBindingStringsForTool(
  toolName: string,
  rawInput?: Readonly<Record<string, unknown>>,
): readonly string[] {
  if (!rawInput) return [];
  const baseName = normalizeBaseToolName(toolName);
  if (!INLINE_CODE_TOOLS.has(baseName)) return [];
  const bindings = rawInput['bindings'];
  if (!isPlainRecord(bindings)) return [];

  const out: string[] = [];
  const MAX_ITEMS = 128;
  const walk = (val: unknown, depth: number): void => {
    if (depth > 4 || out.length >= MAX_ITEMS) return;
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed.length > 0) out.push(trimmed);
      return;
    }
    if (Array.isArray(val)) {
      for (const el of val) {
        if (out.length >= MAX_ITEMS) break;
        walk(el, depth + 1);
      }
      return;
    }
    if (val && typeof val === 'object') {
      for (const v of Object.values(val as Record<string, unknown>)) {
        if (out.length >= MAX_ITEMS) break;
        walk(v, depth + 1);
      }
    }
  };
  walk(bindings, 0);
  return out;
}

interface ParsedLiteralResult {
  readonly value: string;
  readonly endIndex: number;
}

export function readStringLiteral(src: string, start: number): ParsedLiteralResult | null {
  let i = start;
  // Optional Python string prefix (r, R, u, U, b, B, f, F, up to 2 chars)
  let prefixLen = 0;
  let isRaw = false;
  while (
    prefixLen < 2
    && i + prefixLen < src.length
    && /[rRuUbBfF]/.test(src[i + prefixLen]!)
  ) {
    if (src[i + prefixLen] === 'r' || src[i + prefixLen] === 'R') isRaw = true;
    prefixLen += 1;
  }
  const qIdx = i + prefixLen;
  if (qIdx >= src.length) return null;
  const quote = src[qIdx]!;
  if (quote !== "'" && quote !== '"' && quote !== '`') return null;
  if (quote === '`' && prefixLen > 0) return null;

  const isTriple =
    quote !== '`'
    && src[qIdx + 1] === quote
    && src[qIdx + 2] === quote;
  const delimLen = isTriple ? 3 : 1;
  let pos = qIdx + delimLen;
  let value = '';

  while (pos < src.length) {
    const ch = src[pos]!;
    if (ch === '\\' && pos + 1 < src.length) {
      const next = src[pos + 1]!;
      if (isRaw) {
        value += ch + next;
        pos += 2;
        continue;
      }
      if (next === 'n') value += '\n';
      else if (next === 'r') value += '\r';
      else if (next === 't') value += '\t';
      else if (next === '\\' || next === "'" || next === '"' || next === '`') value += next;
      else value += ch + next;
      pos += 2;
      continue;
    }
    if (isTriple) {
      if (src[pos] === quote && src[pos + 1] === quote && src[pos + 2] === quote) {
        return { value: isRaw ? value : decodeInlineCodeEscapes(value), endIndex: pos + 3 };
      }
    } else if (ch === quote) {
      return { value: isRaw ? value : decodeInlineCodeEscapes(value), endIndex: pos + 1 };
    }
    value += ch;
    pos += 1;
  }
  return null;
}

export function splitTopLevelArgs(argText: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let i = 0;
  while (i < argText.length) {
    const ch = argText[i]!;
    if (ch === "'" || ch === '"' || ch === '`') {
      const lit = readStringLiteral(argText, i);
      if (lit) {
        i = lit.endIndex;
        continue;
      }
    }
    if (ch === '(') parenDepth += 1;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === '{') braceDepth += 1;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    else if (ch === ',' && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
      parts.push(argText.slice(start, i).trim());
      start = i + 1;
    }
    i += 1;
  }
  const tail = argText.slice(start).trim();
  if (tail.length > 0) parts.push(tail);
  return parts;
}

type ResolvedExpr =
  | { readonly kind: 'string'; readonly value: string }
  | { readonly kind: 'list'; readonly items: readonly string[] }
  | { readonly kind: 'dynamic' };

interface LocalBindings {
  readonly strings: Map<string, string>;
  readonly lists: Map<string, readonly string[]>;
  /** Variables that hold each other several times would come to a text without an end. Behind this many characters it is left off. */
  readonly longest: number;
  /** The variables of which something was left off. */
  readonly cut: Set<string>;
  /** Whether something was left off since it was set to false. */
  wasCut: boolean;
}

const MAX_PUT_TOGETHER_CHARS = 200_000;

// Common ways to name the home folder in Python: `Path.home()`, `os.path.expanduser('~')`, `os.getenv('HOME')`, `os.environ['HOME']`.
const HOME_CALL_RE = /(?:[A-Za-z_]\w*\.)?home\s*\(\s*\)/y;
const EXPAND_USER_RE = /(?:[A-Za-z_]\w*\.)*expanduser\s*\(/y;
const HOME_VARIABLE_RE = /(?:[A-Za-z_]\w*\.)?(?:getenv\s*\(\s*['"]HOME['"]\s*(?:,[^)]*)?\)|environ(?:\.get)?\s*[[(]\s*['"]HOME['"]\s*(?:,[^)\]]*)?[\])])/y;
/** `Path('/...')`, `str(...)` and `shlex.split(...)` only wrap what they are given. */
const WRAPS_RE = /(?:[A-Za-z_]\w*\.)*(?:Path|PurePath|PurePosixPath|PosixPath|str|shlex\.split|split)\s*\(/y;
const TEXT_PREFIX_RE = /[rRuUbBfF]{0,2}/y;
const NAME_RE = /[A-Za-z_]\w*/y;
const SPACE_RE = /\s*/y;
const NAMED_ARGUMENT_RE = /([A-Za-z_]\w*)\s*=(?!=)\s*/y;

/** Where the pattern ends that begins at `at`, or -1 when it doesn't begin there. */
function endOf(re: RegExp, code: string, at: number): number {
  re.lastIndex = at;
  return re.test(code) ? re.lastIndex : -1;
}

function resolveInlineExpr(ends: CodeEnds, span: Span, bindings: LocalBindings, depth = 0): ResolvedExpr {
  const { code, textEnds } = ends;
  const { start, end } = trimmed(ends, span);
  if (depth > 6 || start === end) return { kind: 'dynamic' };
  const cut = (text: string): string => {
    if (text.length <= bindings.longest) return text;
    bindings.wasCut = true;
    return text.slice(0, bindings.longest);
  };
  const givenTo = (call: RegExp): Span | undefined => {
    const from = endOf(call, code, start);
    return from > 0 && from < end - 1 && code[end - 1] === ')' ? { start: from, end: end - 1 } : undefined;
  };

  if (endOf(HOME_CALL_RE, code, start) === end) return { kind: 'string', value: '~' };
  const expanded = givenTo(EXPAND_USER_RE);
  if (expanded) {
    const inner = resolveInlineExpr(ends, expanded, bindings, depth + 1);
    if (inner.kind === 'string') return inner;
  }
  if (endOf(HOME_VARIABLE_RE, code, start) === end) return { kind: 'string', value: '$HOME' };

  /** The texts of all parts, or nothing when one of them isn't known. */
  const allOf = (parts: readonly Span[]): string[] | undefined => {
    const texts: string[] = [];
    let length = 0;
    for (const part of parts) {
      const found = resolveInlineExpr(ends, part, bindings, depth + 1);
      if (found.kind !== 'string') return undefined;
      if (length > bindings.longest) {
        bindings.wasCut = true;
        break;
      }
      texts.push(found.value);
      length += found.value.length;
    }
    return texts;
  };
  const wrapped = givenTo(WRAPS_RE);
  if (wrapped) {
    const args = argumentsIn(ends, wrapped);
    if (args.length === 1) return resolveInlineExpr(ends, args[0]!, bindings, depth + 1);
    if (args.length > 1) {
      const parts = allOf(args);
      return parts ? { kind: 'string', value: cut(parts.join('/')) } : { kind: 'dynamic' };
    }
  }

  // List or tuple literal `[a, b, c]` or `(a, b, c)`
  if ((code[start] === '[' || code[start] === '(') && closingBracket(ends, start) === end - 1) {
    const inner = trimmed(ends, { start: start + 1, end: end - 1 });
    const elems = argumentsIn(ends, inner);
    // Single parenthesized expression `(expr)` without comma -> unwrap as scalar/list
    if (code[start] === '(' && elems.length === 1 && code[inner.end - 1] !== ',') {
      return resolveInlineExpr(ends, elems[0]!, bindings, depth + 1);
    }
    const items = allOf(elems);
    return items ? { kind: 'list', items } : { kind: 'dynamic' };
  }

  // Sequence of string literals and/or string variables joined by `+` or Python adjacent string literals
  let pos = start;
  let combined = '';
  let sawAny = false;
  while (pos < end) {
    const textEnd = textEnds[endOf(TEXT_PREFIX_RE, code, pos)]!;
    const lit = textEnd > 0 && textEnd <= end ? readStringLiteral(code, pos) : null;
    if (lit) {
      combined = cut(combined + lit.value);
      sawAny = true;
      pos = endOf(SPACE_RE, code, lit.endIndex);
      if (pos < end && code[pos] === '+') pos = endOf(SPACE_RE, code, pos + 1);
      continue;
    }
    const nameEnd = endOf(NAME_RE, code, pos);
    if (nameEnd > 0) {
      const name = code.slice(pos, nameEnd);
      const afterName = endOf(SPACE_RE, code, nameEnd);
      if (bindings.cut.has(name)) bindings.wasCut = true;
      if (!sawAny && afterName >= end) {
        const boundList = bindings.lists.get(name);
        if (boundList) return { kind: 'list', items: boundList };
      }
      const boundStr = bindings.strings.get(name);
      if (boundStr !== undefined) {
        combined = cut(combined + boundStr);
        sawAny = true;
        pos = afterName;
        if (pos < end && code[pos] === '+') {
          pos = endOf(SPACE_RE, code, pos + 1);
          continue;
        }
        if (pos >= end) break;
      }
    }
    return { kind: 'dynamic' };
  }
  return sawAny ? { kind: 'string', value: combined } : { kind: 'dynamic' };
}

function collectLocalBindings(code: string): LocalBindings {
  const strings = new Map<string, string>();
  const lists = new Map<string, readonly string[]>();
  const bindings: LocalBindings = { strings, lists, longest: Math.max(MAX_PUT_TOGETHER_CHARS, code.length), cut: new Set(), wasCut: false };
  const lines = code.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;
    const assignMatch = /^(?:(?:const|let|var)\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([^=][\s\S]*?);?$/.exec(line);
    if (!assignMatch?.[1] || !assignMatch[2]) continue;
    const name = assignMatch[1];
    const resolved = resolveInlineExpr(findCodeEnds(assignMatch[2]), { start: 0, end: assignMatch[2].length }, bindings);
    if (bindings.wasCut) bindings.cut.add(name);
    else if (resolved.kind !== 'dynamic') bindings.cut.delete(name);
    bindings.wasCut = false;
    if (resolved.kind === 'string') {
      strings.set(name, resolved.value);
      lists.delete(name);
    } else if (resolved.kind === 'list') {
      lists.set(name, resolved.items);
      strings.delete(name);
    }
  }
  return bindings;
}

interface ImportAliases {
  readonly moduleAliases: ReadonlyMap<string, string>;
  readonly directExecFns: ReadonlySet<string>;
  readonly directRmtreeFns: ReadonlySet<string>;
}

function collectImportAliases(code: string): ImportAliases {
  const moduleAliases = new Map<string, string>();
  const directExecFns = new Set<string>();
  const directRmtreeFns = new Set<string>();

  const importAsRe = /\bimport\s+([A-Za-z_][A-Za-z0-9_]*)\s+as\s+([A-Za-z_][A-Za-z0-9_]*)/g;
  let m: RegExpExecArray | null;
  while ((m = importAsRe.exec(code)) !== null) {
    moduleAliases.set(m[2]!, m[1]!);
  }

  const fromImportRe = /\bfrom\s+([A-Za-z_][A-Za-z0-9_.]*)\s+import\s+([^\n;#]+)/g;
  while ((m = fromImportRe.exec(code)) !== null) {
    const mod = m[1]!;
    const specList = m[2]!.replace(/[()]/g, '').split(',');
    for (const spec of specList) {
      const trimmed = spec.trim();
      if (!trimmed) continue;
      const parts = trimmed.split(/\s+as\s+/);
      const orig = parts[0]?.trim();
      const alias = (parts[1] ?? parts[0])?.trim();
      if (!orig || !alias) continue;
      if (PYTHON_EXEC_MODULES.has(mod) && PYTHON_EXEC_METHOD_NAMES.has(orig)) {
        directExecFns.add(alias);
      }
      if (mod === 'shutil' && orig === 'rmtree') {
        directRmtreeFns.add(alias);
      }
    }
  }

  // Also detect JS `const { execSync } = require('child_process')` / `import { execSync } from 'node:child_process'`
  const jsRequireAsRe = /\b(?:const|let|var)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*require\s*\(\s*['"](?:node:)?child_process['"]\s*\)/g;
  while ((m = jsRequireAsRe.exec(code)) !== null) {
    moduleAliases.set(m[1]!, 'child_process');
  }

  return { moduleAliases, directExecFns, directRmtreeFns };
}

/** What a call is given at one place, without the name in front: `shell=True`. */
function stripKwargPrefix(code: string, { start, end }: Span): { readonly name?: string; readonly expr: Span } {
  NAMED_ARGUMENT_RE.lastIndex = start;
  const name = NAMED_ARGUMENT_RE.exec(code)?.[1];
  const from = NAMED_ARGUMENT_RE.lastIndex;
  return name !== undefined && from < end && code[from] !== '=' ? { name, expr: { start: from, end } } : { expr: { start, end } };
}

/**
 * Each text in quotes in a part of the code. `readTo` says for each place how far it has been read from there: a call in a call
 * has none that the outer one didn't have.
 */
function textsIn({ code, textEnds }: CodeEnds, { start, end }: Span, readTo: Int32Array): string[] {
  const texts: string[] = [];
  let at = start;
  while (at < end && readTo[at]! < end) {
    readTo[at] = end;
    const textEnd = textEnds[at]!;
    if (textEnd > 0 && textEnd <= end) {
      const text = readStringLiteral(code, at)?.value.trim();
      if (text) texts.push(text);
      at = textEnd;
    } else {
      at += 1;
    }
  }
  return texts;
}

/** The names in front of an opening bracket, `os.path.join` in three parts. */
function calleeBefore(code: string, open: number): readonly string[] {
  let end = open;
  while (end > 0 && /\s/.test(code[end - 1]!)) end -= 1;
  let from = end;
  while (from > 0 && /[\w.]/.test(code[from - 1]!)) from -= 1;
  const names = code.slice(from, end).split('.');
  return names.slice(names.findLastIndex((name) => !/^[A-Za-z_]\w*$/.test(name)) + 1);
}

export interface InlineCodeInspectionResult {
  readonly commands: readonly string[];
  readonly hasDynamicShellExec: boolean;
  readonly directNeverRunReasons: readonly string[];
  readonly modelNeverCalls: readonly string[];
}

/**
 * Inspect inline Python / JS / TS code from `python_ptc` or `repl` for:
 * - `call_tool("<MODEL_NEVER>", ...)` invocations
 * - Shell commands passed to `os.system`, `os.popen`, `subprocess.*`, `pty.spawn`, `os.exec*`, `os.spawn*`, `child_process.*`, `Bun.spawn*`
 * - Direct catastrophic filesystem / device writes (`shutil.rmtree('/')`, `open('/dev/sda', 'wb')`, etc.)
 * - Direct pipe-to-shell commands (`curl ... | sh`, `wget ... | bash`)
 */
export function inspectInlineCode(code: string): InlineCodeInspectionResult {
  const commands = new Set<string>();
  const directNeverRunReasons = new Set<string>();
  const modelNeverCalls = new Set<string>();
  let hasDynamicShellExec = false;

  const decoded = decodeInlineCodeEscapes(code);
  const forms = decoded !== code ? [code, decoded] : [code];

  for (const src of forms) {
    const aliases = collectImportAliases(src);
    let read: { readonly ends: CodeEnds; readonly bindings: LocalBindings; readonly textsReadTo: Int32Array; readonly targetsReadTo: Int32Array } | undefined;

    for (let openIdx = src.indexOf('('); openIdx >= 0; openIdx = src.indexOf('(', openIdx + 1)) {
      const parts = calleeBefore(src, openIdx);
      const methodName = parts.at(-1);
      if (methodName === undefined) continue;
      const resolvedPrefix = parts.length > 1 ? (aliases.moduleAliases.get(parts[0]!) ?? parts[0]!) : undefined;
      const isBare = parts.length === 1;

      const isToolCall = isBare && methodName === 'call_tool';
      const isRmtree = isBare ? aliases.directRmtreeFns.has(methodName) : resolvedPrefix === 'shutil' && methodName === 'rmtree';
      const isOpen = methodName === 'open' && (isBare || resolvedPrefix === 'os');
      const isWrite = methodName === 'writeFileSync' || methodName === 'writeFile' || (resolvedPrefix === 'Bun' && methodName === 'write');
      const isPythonExec = isBare
        ? aliases.directExecFns.has(methodName)
        : PYTHON_EXEC_MODULES.has(resolvedPrefix!) && PYTHON_EXEC_METHOD_NAMES.has(methodName);
      const isJsExec = isBare
        ? JS_EXEC_BARE_CALLS.has(methodName)
        : JS_EXEC_MODULES.has(resolvedPrefix!) && (JS_EXEC_BARE_CALLS.has(methodName) || methodName === 'Command');
      if (!isToolCall && !isRmtree && !isOpen && !isWrite && !isPythonExec && !isJsExec) continue;

      read ??= {
        ends: findCodeEnds(src),
        bindings: collectLocalBindings(src),
        textsReadTo: new Int32Array(src.length),
        targetsReadTo: new Int32Array(src.length),
      };
      const { ends, bindings, textsReadTo, targetsReadTo } = read;
      const closeIdx = closingBracket(ends, openIdx);
      if (closeIdx < 0) continue;
      const given: Span = { start: openIdx + 1, end: closeIdx };
      const parsedArgs = argumentsIn(ends, given).map((arg) => stripKwargPrefix(src, arg));
      if (parsedArgs.length === 0) continue;
      const resolve = (span: Span): ResolvedExpr => {
        bindings.wasCut = false;
        const resolved = resolveInlineExpr(ends, span, bindings);
        if (bindings.wasCut) hasDynamicShellExec = true;
        return resolved;
      };

      // 1. `call_tool("<MODEL_NEVER>", ...)` inside python_ptc
      if (isToolCall) {
        const resolved = resolve(parsedArgs[0]!.expr);
        if (resolved.kind === 'string' && matchesModelNeverName(resolved.value)) {
          modelNeverCalls.add(resolved.value);
        }
        continue;
      }

      // 2. `shutil.rmtree(<target>)` / aliased `rmtree(<target>)`
      if (isRmtree) {
        const targetArg = parsedArgs.find((a) => a.name === undefined || a.name === 'path')?.expr;
        if (targetArg) {
          const resolved = resolve(targetArg);
          if (resolved.kind === 'string' && resolved.value.trim()) {
            commands.add(`rm -rf ${shellQuoteArgv([resolved.value.trim()])}`);
          } else {
            // Check literal fragments inside dynamic rmtree call
            for (const lit of textsIn(ends, targetArg, targetsReadTo)) {
              commands.add(`rm -rf ${shellQuoteArgv([lit])}`);
            }
          }
        }
        continue;
      }

      // 3. Direct raw block device writes (`open('/dev/sda', 'wb')`, `os.open('/dev/sda', ...)`, `fs.writeFileSync('/dev/sda', ...)`, `Bun.write('/dev/sda', ...)`)
      if (isOpen || isWrite) {
        const path = resolve(parsedArgs[0]!.expr);
        if (path.kind !== 'string' || !RAW_BLOCK_DEV_RE.test(path.value)) continue;
        const modeArg = parsedArgs[1]?.expr;
        const mode = modeArg ? src.slice(modeArg.start, modeArg.end) : '';
        const isWriteMode = isWrite || (isBare
          ? mode.split(/['"]/).slice(1, -1).some((text) => /[wa+x]/.test(text))
          : /O_WRONLY|O_RDWR|O_APPEND|O_TRUNC|O_CREAT/.test(mode));
        if (isWriteMode) directNeverRunReasons.add(neverRunAtAll('writing straight onto a disk'));
        continue;
      }

      // 4. Shell / process execution calls
      const positional = parsedArgs.filter((a) => a.name === undefined).map((a) => a.expr);
      const argsKw = parsedArgs.find((a) => a.name === 'args')?.expr;

      const recordResolvedCmd = (res: ResolvedExpr, fallback: Span): void => {
        if (res.kind === 'string') {
          if (res.value.trim()) commands.add(res.value.trim());
          return;
        }
        if (res.kind === 'list') {
          if (res.items.length > 0) commands.add(shellQuoteArgv(res.items));
          return;
        }
        hasDynamicShellExec = true;
        for (const lit of textsIn(ends, fallback, textsReadTo)) {
          commands.add(lit);
        }
      };

      if (isPythonExec && /^spawn[lv]/.test(methodName) && positional.length >= 2) {
        // os.spawnl(mode, file, arg0, arg1...) / os.spawnv(mode, file, args)
        const fileRes = resolve(positional[1]!);
        if (methodName.startsWith('spawnv') && positional.length >= 3) {
          const argvRes = resolve(positional[2]!);
          if (argvRes.kind === 'list' && argvRes.items.length > 0) {
            const cmdArgv =
              fileRes.kind === 'string' && basename(argvRes.items[0]!) !== basename(fileRes.value)
                ? [fileRes.value, ...argvRes.items.slice(1)]
                : argvRes.items;
            commands.add(shellQuoteArgv(cmdArgv));
          } else {
            recordResolvedCmd(fileRes, given);
            hasDynamicShellExec = true;
          }
        } else {
          const partsResolved: string[] = [];
          let ok = fileRes.kind === 'string';
          if (fileRes.kind === 'string') partsResolved.push(fileRes.value);
          // positional[2] is argv[0]; skip duplicate argv[0] if it matches file basename
          for (let pi = 2; pi < positional.length && ok; pi += 1) {
            const pr = resolve(positional[pi]!);
            if (pr.kind !== 'string') {
              ok = false;
              break;
            }
            if (pi === 2 && fileRes.kind === 'string' && basename(pr.value) === basename(fileRes.value)) {
              continue;
            }
            partsResolved.push(pr.value);
          }
          if (ok && partsResolved.length > 0) {
            commands.add(shellQuoteArgv(partsResolved));
          } else {
            hasDynamicShellExec = true;
            for (const lit of textsIn(ends, given, textsReadTo)) commands.add(lit);
          }
        }
        continue;
      }

      if (isPythonExec && /^exec[lv]/.test(methodName) && positional.length >= 1) {
        const fileRes = resolve(positional[0]!);
        if (methodName.startsWith('execv') && positional.length >= 2) {
          const argvRes = resolve(positional[1]!);
          if (argvRes.kind === 'list' && argvRes.items.length > 0) {
            const cmdArgv =
              fileRes.kind === 'string' && basename(argvRes.items[0]!) !== basename(fileRes.value)
                ? [fileRes.value, ...argvRes.items.slice(1)]
                : argvRes.items;
            commands.add(shellQuoteArgv(cmdArgv));
          } else {
            recordResolvedCmd(fileRes, given);
            hasDynamicShellExec = true;
          }
        } else {
          const partsResolved: string[] = [];
          let ok = fileRes.kind === 'string';
          if (fileRes.kind === 'string') partsResolved.push(fileRes.value);
          for (let pi = 1; pi < positional.length && ok; pi += 1) {
            const pr = resolve(positional[pi]!);
            if (pr.kind !== 'string') {
              ok = false;
              break;
            }
            if (pi === 1 && fileRes.kind === 'string' && basename(pr.value) === basename(fileRes.value)) {
              continue;
            }
            partsResolved.push(pr.value);
          }
          if (ok && partsResolved.length > 0) {
            commands.add(shellQuoteArgv(partsResolved));
          } else {
            hasDynamicShellExec = true;
            for (const lit of textsIn(ends, given, textsReadTo)) commands.add(lit);
          }
        }
        continue;
      }

      if (isJsExec && (methodName === 'spawn' || methodName === 'spawnSync' || methodName === 'execFile' || methodName === 'execFileSync')) {
        const first = positional[0];
        if (first) {
          const firstRes = resolve(first);
          if (firstRes.kind === 'list') {
            recordResolvedCmd(firstRes, given);
          } else if (firstRes.kind === 'string') {
            const second = positional[1];
            const secondRes = second ? resolve(second) : undefined;
            if (secondRes && secondRes.kind === 'list') {
              commands.add(shellQuoteArgv([firstRes.value, ...secondRes.items]));
            } else if (second && src[second.start] === '[') {
              hasDynamicShellExec = true;
              commands.add(firstRes.value);
            } else {
              commands.add(firstRes.value);
            }
          } else {
            recordResolvedCmd(firstRes, given);
          }
        }
        continue;
      }

      const targetExpr = argsKw ?? positional[0];
      if (targetExpr) {
        recordResolvedCmd(resolve(targetExpr), targetExpr);
      }
    }

    // 5. Path('/dev/sda').write_bytes(...) / .write_text(...)
    for (const m of src.matchAll(/\b(?:Path|PurePath|PosixPath)\s*\(\s*['"]([^'"]+)['"]\s*\)\s*\.\s*write_(?:bytes|text)\s*\(/g)) {
      if (RAW_BLOCK_DEV_RE.test(m[1]!)) {
        directNeverRunReasons.add(neverRunAtAll('writing straight onto a disk'));
      }
    }
  }

  // 6. Check extracted shell commands for remote pipe-to-shell (`curl ... | sh`, `wget ... | bash`)
  for (const cmd of commands) {
    if (cmd.includes('|') && lineHasOrderedMatch(cmd, CURL_WGET_RE, PIPE_SHELL_RE)) {
      directNeverRunReasons.add(neverRunAtAll('code that runs a script straight from the internet'));
    }
  }

  return {
    commands: [...commands],
    hasDynamicShellExec,
    directNeverRunReasons: [...directNeverRunReasons],
    modelNeverCalls: [...modelNeverCalls],
  };
}

/**
 * Match owner & policy-pack never-run rules directly against inline code snippets
 * (both regex match and ordered program+arg token-window match).
 */
export function checkInlineCodeAgainstCustomNeverRun(
  code: string,
  activeCustomNeverRun: readonly CompiledNeverRunPattern[],
): string | undefined {
  if (activeCustomNeverRun.length === 0) return undefined;
  const decoded = decodeInlineCodeEscapes(code);
  const forms = decoded !== code ? [code, decoded] : [code];

  for (const { re, pattern, label } of activeCustomNeverRun) {
    for (const text of forms) {
      if (re.test(text)) {
        return `Blocked by ${label}: this code does it.`;
      }
      const ruleTokens = pattern
        .trim()
        .split(/\s+/)
        .map((tok) => unquoteShellRuleWord(tok).toLowerCase())
        .filter(Boolean);
      if (ruleTokens.length > 0) {
        const ruleProg = basename(ruleTokens[0]!);
        const ruleArgs = ruleTokens.slice(1);
        const words = text
          .split(/[^A-Za-z0-9_./+:=@-]+/)
          .filter((word) => word.length > 0)
          .map((word) => word.toLowerCase());
        for (let wi = 0; wi < words.length; wi += 1) {
          if (basename(words[wi]!) !== ruleProg) continue;
          if (ruleArgs.length === 0) {
            return `Blocked by ${label}: this code does it.`;
          }
          let need = 0;
          for (let look = wi + 1; look < Math.min(words.length, wi + 1 + 12) && need < ruleArgs.length; look += 1) {
            if (words[look] === ruleArgs[need]) need += 1;
          }
          if (need === ruleArgs.length) {
            return `Blocked by ${label}: this code does it.`;
          }
        }
      }
    }
  }
  return undefined;
}
