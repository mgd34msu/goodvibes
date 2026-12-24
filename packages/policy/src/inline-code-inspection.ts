/**
 * Linear-time inspection of inline code fields (`python_ptc.code`, `repl.expression`)
 * for MODEL_NEVER calls, built-in/owner never-run shell commands, direct catastrophic
 * filesystem/raw-device operations, and product-reach binding checks.
 */

import { basename } from 'node:path';
import {
  isPlainRecord,
  lineHasOrderedMatch,
  matchesModelNeverName,
  shellQuoteArgv,
} from './product-reach-paths.ts';
import type { CompiledNeverRunPattern } from './policy-types.ts';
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

function readStringLiteral(src: string, start: number): ParsedLiteralResult | null {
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

function skipWs(src: string, idx: number): number {
  let i = idx;
  while (i < src.length && /\s/.test(src[i]!)) i += 1;
  return i;
}

function findMatchingDelim(src: string, openIdx: number, openChar: string, closeChar: string): number {
  let depth = 1;
  let i = openIdx + 1;
  while (i < src.length && depth > 0) {
    const ch = src[i]!;
    if (ch === "'" || ch === '"' || ch === '`') {
      const lit = readStringLiteral(src, i);
      if (lit) {
        i = lit.endIndex;
        continue;
      }
    }
    if (ch === openChar) depth += 1;
    else if (ch === closeChar) depth -= 1;
    i += 1;
  }
  return depth === 0 ? i - 1 : -1;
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
  readonly strings: ReadonlyMap<string, string>;
  readonly lists: ReadonlyMap<string, readonly string[]>;
}

function resolveInlineExpr(rawExpr: string, bindings: LocalBindings, depth = 0): ResolvedExpr {
  if (depth > 6) return { kind: 'dynamic' };
  const expr = rawExpr.trim();
  if (!expr) return { kind: 'dynamic' };

  // Recognize common home directory expressions in Python (`os.path.expanduser('~')`, `Path.home()`, `os.environ['HOME']`, `os.getenv('HOME')`)
  if (/^(?:[A-Za-z_]\w*\.)?home\s*\(\s*\)$/.test(expr)) {
    return { kind: 'string', value: '~' };
  }
  const expandUserMatch = /^(?:[A-Za-z_]\w*\.)*expanduser\s*\(([\s\S]*)\)$/.exec(expr);
  if (expandUserMatch?.[1]) {
    const inner = resolveInlineExpr(expandUserMatch[1], bindings, depth + 1);
    if (inner.kind === 'string') return inner;
  }
  if (/^(?:[A-Za-z_]\w*\.)?(?:getenv\s*\(\s*['"]HOME['"]\s*(?:,[^)]*)?\)|environ(?:\.get)?\s*[[(]\s*['"]HOME['"]\s*(?:,[^)\]]*)?[\])])$/.test(expr)) {
    return { kind: 'string', value: '$HOME' };
  }
  // Unwrap `Path('/...')` / `PurePath('/...')` / `str(...)` / `shlex.split(...)`
  const unwrapCallMatch = /^(?:(?:[A-Za-z_]\w*\.)*(?:Path|PurePath|PurePosixPath|PosixPath|str|shlex\.split|split))\s*\(([\s\S]*)\)$/.exec(expr);
  if (unwrapCallMatch?.[1]) {
    const args = splitTopLevelArgs(unwrapCallMatch[1]);
    if (args.length === 1) {
      return resolveInlineExpr(args[0]!, bindings, depth + 1);
    }
    if (args.length > 1) {
      const resolvedParts: string[] = [];
      for (const a of args) {
        const r = resolveInlineExpr(a, bindings, depth + 1);
        if (r.kind !== 'string') return { kind: 'dynamic' };
        resolvedParts.push(r.value);
      }
      return { kind: 'string', value: resolvedParts.join('/') };
    }
  }

  // List or tuple literal `[a, b, c]` or `(a, b, c)`
  if (
    (expr.startsWith('[') && expr.endsWith(']'))
    || (expr.startsWith('(') && expr.endsWith(')'))
  ) {
    const closeIdx = findMatchingDelim(expr, 0, expr[0]!, expr[0] === '[' ? ']' : ')');
    if (closeIdx === expr.length - 1) {
      const inner = expr.slice(1, -1).trim();
      if (!inner) return { kind: 'list', items: [] };
      // Single parenthesized expression `(expr)` without comma -> unwrap as scalar/list
      const elems = splitTopLevelArgs(inner);
      if (expr.startsWith('(') && elems.length === 1 && !inner.endsWith(',')) {
        return resolveInlineExpr(elems[0]!, bindings, depth + 1);
      }
      const items: string[] = [];
      for (const el of elems) {
        const res = resolveInlineExpr(el, bindings, depth + 1);
        if (res.kind !== 'string') return { kind: 'dynamic' };
        items.push(res.value);
      }
      return { kind: 'list', items };
    }
  }

  // Sequence of string literals and/or string variables joined by `+` or Python adjacent string literals
  let pos = 0;
  let combined = '';
  let sawAny = false;
  while (pos < expr.length) {
    pos = skipWs(expr, pos);
    if (pos >= expr.length) break;
    const lit = readStringLiteral(expr, pos);
    if (lit) {
      combined += lit.value;
      sawAny = true;
      pos = skipWs(expr, lit.endIndex);
      if (pos < expr.length && expr[pos] === '+') {
        pos += 1;
      }
      continue;
    }
    const identMatch = /^[A-Za-z_][A-Za-z0-9_]*/.exec(expr.slice(pos));
    if (identMatch) {
      const name = identMatch[0]!;
      const afterIdent = skipWs(expr, pos + name.length);
      if (!sawAny && afterIdent >= expr.length) {
        const boundList = bindings.lists.get(name);
        if (boundList) return { kind: 'list', items: boundList };
      }
      const boundStr = bindings.strings.get(name);
      if (boundStr !== undefined) {
        combined += boundStr;
        sawAny = true;
        pos = afterIdent;
        if (pos < expr.length && expr[pos] === '+') {
          pos += 1;
          continue;
        }
        if (pos >= expr.length) break;
      }
    }
    return { kind: 'dynamic' };
  }
  return sawAny ? { kind: 'string', value: combined } : { kind: 'dynamic' };
}

function collectLocalBindings(code: string): LocalBindings {
  const strings = new Map<string, string>();
  const lists = new Map<string, readonly string[]>();
  const lines = code.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;
    const assignMatch = /^(?:(?:const|let|var)\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([^=][\s\S]*?);?$/.exec(line);
    if (!assignMatch?.[1] || !assignMatch[2]) continue;
    const name = assignMatch[1];
    const rhs = assignMatch[2].trim();
    const resolved = resolveInlineExpr(rhs, { strings, lists });
    if (resolved.kind === 'string') {
      strings.set(name, resolved.value);
      lists.delete(name);
    } else if (resolved.kind === 'list') {
      lists.set(name, resolved.items);
      strings.delete(name);
    }
  }
  return { strings, lists };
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

function stripKwargPrefix(arg: string): { readonly name?: string; readonly expr: string } {
  const eqMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([\s\S]+)$/.exec(arg);
  if (eqMatch?.[1] && eqMatch[2] && !eqMatch[2].startsWith('=')) {
    return { name: eqMatch[1], expr: eqMatch[2].trim() };
  }
  return { expr: arg };
}

function extractStringLiteralsFromSlice(slice: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < slice.length) {
    const ch = slice[i]!;
    if (ch === "'" || ch === '"' || ch === '`') {
      const lit = readStringLiteral(slice, i);
      if (lit) {
        if (lit.value.trim().length > 0) out.push(lit.value.trim());
        i = lit.endIndex;
        continue;
      }
    }
    i += 1;
  }
  return out;
}

export interface InlineCodeInspectionResult {
  readonly commands: readonly string[];
  readonly hasDynamicShellExec: boolean;
  readonly directNeverRunReasons: readonly string[];
  readonly modelNeverCalls: readonly string[];
  /** A folder the code deletes under a name that only exists while it runs. */
  readonly unnamedDeletion?: string | undefined;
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
  let unnamedDeletion: string | undefined;

  const decoded = decodeInlineCodeEscapes(code);
  const forms = decoded !== code ? [code, decoded] : [code];

  for (const src of forms) {
    const bindings = collectLocalBindings(src);
    const aliases = collectImportAliases(src);

    // Scan function/method calls in linear O(N) time
    const callHeadRe = /\b([A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*)\s*\(/g;
    let m: RegExpExecArray | null;
    while ((m = callHeadRe.exec(src)) !== null) {
      const fullCallee = m[1]!;
      const openIdx = m.index + m[0].length - 1;
      const closeIdx = findMatchingDelim(src, openIdx, '(', ')');
      if (closeIdx < 0) continue;
      const argSlice = src.slice(openIdx + 1, closeIdx);
      const rawArgs = splitTopLevelArgs(argSlice);

      const parts = fullCallee.split('.');
      const methodName = parts[parts.length - 1]!;
      const rawPrefix = parts.length > 1 ? parts[0]! : undefined;
      const resolvedPrefix = rawPrefix ? (aliases.moduleAliases.get(rawPrefix) ?? rawPrefix) : undefined;

      // 1. `call_tool("<MODEL_NEVER>", ...)` inside python_ptc
      if (fullCallee === 'call_tool' && rawArgs.length > 0) {
        const firstArg = stripKwargPrefix(rawArgs[0]!).expr;
        const resolved = resolveInlineExpr(firstArg, bindings);
        if (resolved.kind === 'string' && matchesModelNeverName(resolved.value)) {
          modelNeverCalls.add(resolved.value);
        }
        continue;
      }

      // 2. `shutil.rmtree(<target>)` / aliased `rmtree(<target>)`
      const isRmtree =
        (resolvedPrefix === 'shutil' && methodName === 'rmtree')
        || (parts.length === 1 && aliases.directRmtreeFns.has(methodName));
      if (isRmtree && rawArgs.length > 0) {
        const targetArg = rawArgs
          .map(stripKwargPrefix)
          .find((a) => a.name === undefined || a.name === 'path')?.expr;
        if (targetArg) {
          const resolved = resolveInlineExpr(targetArg, bindings);
          if (resolved.kind === 'string' && resolved.value.trim()) {
            commands.add(`rm -rf ${shellQuoteArgv([resolved.value.trim()])}`);
          } else {
            unnamedDeletion ??= targetArg.trim();
            // Check literal fragments inside dynamic rmtree call
            for (const lit of extractStringLiteralsFromSlice(targetArg)) {
              commands.add(`rm -rf ${shellQuoteArgv([lit])}`);
            }
          }
        }
        continue;
      }

      // 3. Direct raw block device writes (`open('/dev/sda', 'wb')`, `os.open('/dev/sda', ...)`, `fs.writeFileSync('/dev/sda', ...)`, `Bun.write('/dev/sda', ...)`)
      if (
        (fullCallee === 'open' || (resolvedPrefix === 'os' && methodName === 'open'))
        && rawArgs.length > 0
      ) {
        const pathExpr = stripKwargPrefix(rawArgs[0]!).expr;
        const resolvedPath = resolveInlineExpr(pathExpr, bindings);
        const modeArg = rawArgs.length > 1 ? stripKwargPrefix(rawArgs[1]!).expr : undefined;
        const isWriteMode =
          modeArg === undefined
            ? false
            : fullCallee === 'open'
              ? /['"][^'"]*[wa+x][^'"]*['"]/.test(modeArg)
              : /O_WRONLY|O_RDWR|O_APPEND|O_TRUNC|O_CREAT/.test(modeArg);
        if (isWriteMode && resolvedPath.kind === 'string' && RAW_BLOCK_DEV_RE.test(resolvedPath.value)) {
          directNeverRunReasons.add('Blocked by never-run hard safety rail: writing directly to a raw block device.');
        }
        continue;
      }
      if (
        (methodName === 'writeFileSync' || methodName === 'writeFile' || (resolvedPrefix === 'Bun' && methodName === 'write'))
        && rawArgs.length > 0
      ) {
        const resolvedPath = resolveInlineExpr(stripKwargPrefix(rawArgs[0]!).expr, bindings);
        if (resolvedPath.kind === 'string' && RAW_BLOCK_DEV_RE.test(resolvedPath.value)) {
          directNeverRunReasons.add('Blocked by never-run hard safety rail: writing directly to a raw block device.');
        }
        continue;
      }

      // 4. Shell / process execution calls
      const isPythonExec =
        (resolvedPrefix !== undefined && PYTHON_EXEC_MODULES.has(resolvedPrefix) && PYTHON_EXEC_METHOD_NAMES.has(methodName))
        || (parts.length === 1 && aliases.directExecFns.has(methodName));
      const isJsExec =
        (resolvedPrefix !== undefined && JS_EXEC_MODULES.has(resolvedPrefix) && (JS_EXEC_BARE_CALLS.has(methodName) || methodName === 'Command'))
        || (parts.length === 1 && JS_EXEC_BARE_CALLS.has(methodName));

      if (!isPythonExec && !isJsExec) continue;
      if (rawArgs.length === 0) continue;

      const parsedArgs = rawArgs.map(stripKwargPrefix);
      const positional = parsedArgs.filter((a) => a.name === undefined).map((a) => a.expr);
      const argsKw = parsedArgs.find((a) => a.name === 'args')?.expr;

      const recordResolvedCmd = (res: ResolvedExpr, fallbackSlice: string): void => {
        if (res.kind === 'string') {
          if (res.value.trim()) commands.add(res.value.trim());
          return;
        }
        if (res.kind === 'list') {
          if (res.items.length > 0) commands.add(shellQuoteArgv(res.items));
          return;
        }
        hasDynamicShellExec = true;
        for (const lit of extractStringLiteralsFromSlice(fallbackSlice)) {
          commands.add(lit);
        }
      };

      if (isPythonExec && /^spawn[lv]/.test(methodName) && positional.length >= 2) {
        // os.spawnl(mode, file, arg0, arg1...) / os.spawnv(mode, file, args)
        const fileRes = resolveInlineExpr(positional[1]!, bindings);
        if (methodName.startsWith('spawnv') && positional.length >= 3) {
          const argvRes = resolveInlineExpr(positional[2]!, bindings);
          if (argvRes.kind === 'list' && argvRes.items.length > 0) {
            const cmdArgv =
              fileRes.kind === 'string' && basename(argvRes.items[0]!) !== basename(fileRes.value)
                ? [fileRes.value, ...argvRes.items.slice(1)]
                : argvRes.items;
            commands.add(shellQuoteArgv(cmdArgv));
          } else {
            recordResolvedCmd(fileRes, argSlice);
            hasDynamicShellExec = true;
          }
        } else {
          const partsResolved: string[] = [];
          let ok = fileRes.kind === 'string';
          if (fileRes.kind === 'string') partsResolved.push(fileRes.value);
          // positional[2] is argv[0]; skip duplicate argv[0] if it matches file basename
          for (let pi = 2; pi < positional.length && ok; pi += 1) {
            const pr = resolveInlineExpr(positional[pi]!, bindings);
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
            for (const lit of extractStringLiteralsFromSlice(argSlice)) commands.add(lit);
          }
        }
        continue;
      }

      if (isPythonExec && /^exec[lv]/.test(methodName) && positional.length >= 1) {
        const fileRes = resolveInlineExpr(positional[0]!, bindings);
        if (methodName.startsWith('execv') && positional.length >= 2) {
          const argvRes = resolveInlineExpr(positional[1]!, bindings);
          if (argvRes.kind === 'list' && argvRes.items.length > 0) {
            const cmdArgv =
              fileRes.kind === 'string' && basename(argvRes.items[0]!) !== basename(fileRes.value)
                ? [fileRes.value, ...argvRes.items.slice(1)]
                : argvRes.items;
            commands.add(shellQuoteArgv(cmdArgv));
          } else {
            recordResolvedCmd(fileRes, argSlice);
            hasDynamicShellExec = true;
          }
        } else {
          const partsResolved: string[] = [];
          let ok = fileRes.kind === 'string';
          if (fileRes.kind === 'string') partsResolved.push(fileRes.value);
          for (let pi = 1; pi < positional.length && ok; pi += 1) {
            const pr = resolveInlineExpr(positional[pi]!, bindings);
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
            for (const lit of extractStringLiteralsFromSlice(argSlice)) commands.add(lit);
          }
        }
        continue;
      }

      if (isJsExec && (methodName === 'spawn' || methodName === 'spawnSync' || methodName === 'execFile' || methodName === 'execFileSync')) {
        const first = positional[0];
        if (first) {
          const firstRes = resolveInlineExpr(first, bindings);
          if (firstRes.kind === 'list') {
            recordResolvedCmd(firstRes, argSlice);
          } else if (firstRes.kind === 'string') {
            const second = positional[1];
            const secondRes = second ? resolveInlineExpr(second, bindings) : undefined;
            if (secondRes && secondRes.kind === 'list') {
              commands.add(shellQuoteArgv([firstRes.value, ...secondRes.items]));
            } else if (second && second.trim().startsWith('[')) {
              hasDynamicShellExec = true;
              commands.add(firstRes.value);
            } else {
              commands.add(firstRes.value);
            }
          } else {
            recordResolvedCmd(firstRes, argSlice);
          }
        }
        continue;
      }

      const targetExpr = argsKw ?? positional[0];
      if (targetExpr) {
        const resolved = resolveInlineExpr(targetExpr, bindings);
        recordResolvedCmd(resolved, targetExpr);
      }
    }

    // 5. Path('/dev/sda').write_bytes(...) / .write_text(...)
    const pathWriteDevRe = /\b(?:Path|PurePath|PosixPath)\s*\(\s*['"]([^'"]+)['"]\s*\)\s*\.\s*write_(?:bytes|text)\s*\(/g;
    while ((m = pathWriteDevRe.exec(src)) !== null) {
      if (RAW_BLOCK_DEV_RE.test(m[1]!)) {
        directNeverRunReasons.add('Blocked by never-run hard safety rail: writing directly to a raw block device.');
      }
    }
  }

  // 6. Check extracted shell commands for remote pipe-to-shell (`curl ... | sh`, `wget ... | bash`)
  for (const cmd of commands) {
    if (cmd.includes('|') && lineHasOrderedMatch(cmd, CURL_WGET_RE, PIPE_SHELL_RE)) {
      directNeverRunReasons.add('Blocked by never-run hard safety rail: piping remote script directly into shell inside inline code.');
    }
  }

  return {
    commands: [...commands],
    hasDynamicShellExec,
    directNeverRunReasons: [...directNeverRunReasons],
    modelNeverCalls: [...modelNeverCalls],
    unnamedDeletion,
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
        return `Blocked by ${label} (matched inside inline code).`;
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
            return `Blocked by ${label} (matched inside inline code).`;
          }
          let need = 0;
          for (let look = wi + 1; look < Math.min(words.length, wi + 1 + 12) && need < ruleArgs.length; look += 1) {
            if (words[look] === ruleArgs[need]) need += 1;
          }
          if (need === ruleArgs.length) {
            return `Blocked by ${label} (matched inside inline code).`;
          }
        }
      }
    }
  }
  return undefined;
}
