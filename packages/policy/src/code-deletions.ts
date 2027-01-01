/**
 * Deletions in code for Python, JavaScript, Perl, Ruby and PHP. A path counts as named when it stands in the call as
 * a written-out text. What a variable, joined text, an argument or a loop stands for is only known while the code runs.
 */

import { readStringLiteral, splitTopLevelArgs } from './inline-code-inspection.ts';
import { shellQuoteArgv } from './product-reach-paths.ts';

export type CodeDeletion =
  | { readonly path: string }
  /** What stands for the path in the code; empty when it shows nothing. */
  | { readonly unnamed: string }
  /** A shell command in the code. `asWritten` is there when `$x` stands for a part that isn't written out. */
  | { readonly command: string; readonly asWritten?: string | undefined }
  /** From here on nothing was read: calls stand in calls so often that each part would be gone through again and again. */
  | { readonly isTooMuch: true };

export interface CodeDeletions {
  readonly found: readonly CodeDeletion[];
  /** The folder the code changes to first, or null when that isn't certain. */
  readonly folder?: string | null | undefined;
}

type Language = 'python' | 'javascript' | 'perl' | 'ruby' | 'php';

/** Where a text in quotes starts and ends. */
interface Quoted {
  readonly start: number;
  readonly end: number;
  readonly quote: string;
}

export interface Source {
  readonly language: Language;
  readonly code: string;
  /** The code with its texts and comments blanked out, every other character at its own place. */
  readonly bare: string;
  readonly texts: readonly Quoted[];
  readonly brackets: Brackets;
  /** How many characters may still be gone through, beside reading the code once from its start to its end. */
  left: number;
}

export const LANGUAGES: Readonly<Record<string, Language>> = {
  python: 'python', javascript: 'javascript', typescript: 'javascript', perl: 'perl', ruby: 'ruby', php: 'php',
};
const MAX_CHARS_AGAIN = 20_000_000;
/** Of a bracket that is never closed only this much is looked at. Such code doesn't run. */
const MAX_UNCLOSED_LENGTH = 1_000;

const NAMES: Readonly<Record<Language, string>> = {
  python: 'rmtree|removedirs|remove|unlink|rmdir',
  javascript: 'rmSync|rmdirSync|unlinkSync|removeSync|rm|rmdir|unlink|remove|delete',
  perl: 'unlink|rmdir|rmtree|remove_tree',
  ruby: 'delete|unlink|rmdir|rmtree|rm|rm_r|rm_f|rm_rf|remove|remove_dir|remove_file|remove_entry|remove_entry_secure|safe_unlink',
  php: 'unlink|rmdir',
};

const FS = `['"](?:node:)?fs(?:-extra|/promises)?['"]`;
const FS_NAMED_RE = new RegExp(`\\b([A-Za-z_$][\\w$]*)\\s*=\\s*(?:\\(?\\s*await\\s+)?(?:require|import)\\s*\\(\\s*${FS}|\\bimport\\s+(?:\\*\\s+as\\s+)?([A-Za-z_$][\\w$]*)\\s+from\\s+${FS}`, 'g');
const FS_PARTS_RE = new RegExp(`\\{([^{}]{0,500})\\}\\s*(?:=\\s*(?:(?:await\\s+)?(?:require|import)\\s*\\(\\s*)?|from\\s*)(?:${FS}|(?:fs|fsp|fsPromises)\\b)`, 'g');
const FS_MODULE_RE = new RegExp(`(?:^|\\.)(?:fs|fsp|fsPromises|promises)$|\\(\\s*${FS}\\s*\\)+$`);
const PYTHON_PARTS_RE = /\bfrom\s+(?:os|shutil)\s+import\s+\(?([^()\n;]{1,500})/g;
const PYTHON_OS_RE = /(?:^|\.)os$|\(\s*['"]os['"]\s*\)$/;

/** A call that only wraps a path, or reads it from the folder the code runs in. */
const PATH_CALL_RE = /^(?:new\s+)?(?:(?:pathlib\.)?(?:Pure)?(?:Posix)?Path|Pathname(?:\.new)?|str|os\.fspath|os\.path\.(?:expanduser|abspath|realpath|normpath)|path\.(?:resolve|normalize)|File\.expand_path|Bun\.file)\s*\(([\s\S]*)\)$/;
/** Part of an argument list that is no path: options, callbacks and settings by name. */
const NO_PATH_RE = /^(?:\{|(?:true|false|null|undefined|True|False|None|nil)$|(?:async\s+)?(?:function\b|\w+\s*=>|\([^()]*\)\s*=>)|:?\w+\s*=>|\w+:\s|\w+\s*=(?![=~]))/;

const RUNS_COMMANDS_RE = /(?<![\w$])(?:system|popen\w*|Popen|subprocess|exec\w*|spawn\w*|getoutput|getstatusoutput|shell_exec|passthru|proc_open|child_process|Open3|qx)(?!\w)|%x\W/;
const DELETER_RE = /^(?:\S*\/)?(?:rm|rmdir|unlink|shred)$/;
/** From the name backwards to where the command begins: from there on, a long text would be gone through again for each `;` in it. */
const DELETING_COMMAND_RE = /(?:rm|rmdir|unlink|shred|clean)(?=\s|$)(?<=(?:^|[;&|(\n]|\b(?:sudo|xargs|exec)[ \t])[ \t]*(?:-\S+[ \t]+)*(?:\S*\/)?(?:rm|rmdir|unlink|shred|git[ \t]+(?:rm|clean)))|\s-delete\b/;

/** Thrown when `left` is used up. */
export class TooMuch extends Error {}

export function deletionsInCode(code: string, languageName: string): CodeDeletions {
  const language = LANGUAGES[languageName];
  if (!language) return { found: [] };
  const source = readSource(code, language);
  const found: CodeDeletion[] = [];
  try {
    findCalls(source, found);
    findCommands(source, found);
    return { found, folder: folderOf(source) };
  } catch (err) {
    if (!(err instanceof TooMuch)) throw err;
    return { found: [...found, { isTooMuch: true }], folder: null };
  }
}

export function goThrough(source: Source, chars: number): void {
  source.left -= chars;
  if (source.left < 0) throw new TooMuch();
}

export function readSource(code: string, language: Language): Source {
  const texts: Quoted[] = [];
  let bare = '';
  let kept = 0;
  let at = 0;
  const blank = (to: number): void => {
    bare += code.slice(kept, at) + ' '.repeat(to - at);
    at = to;
    kept = to;
  };
  const lineEnd = (from: number): number => {
    const end = code.indexOf('\n', from);
    return end < 0 ? code.length : end;
  };
  while (at < code.length) {
    const ch = code[at]!;
    const next = code[at + 1];
    if (ch === "'" || ch === '"' || ch === '`') {
      const end = textEnd(code, at, language);
      if (end === undefined) {
        at += 1;
        continue;
      }
      const prefix = language === 'python' ? /(?<!\w)[rRuUbBfF]{1,2}$/.exec(code.slice(Math.max(0, at - 3), at))?.[0].length ?? 0 : 0;
      texts.push({ start: at - prefix, end, quote: ch });
      blank(end);
    } else if (ch === '#' && language !== 'javascript' && (at === 0 || /[\s;]/.test(code[at - 1]!))) {
      blank(lineEnd(at));
    } else if (ch === '/' && next === '/' && (language === 'javascript' || language === 'php')) {
      blank(lineEnd(at));
    } else if (ch === '/' && next === '*' && (language === 'javascript' || language === 'php')) {
      const end = code.indexOf('*/', at + 2);
      blank(end < 0 ? code.length : end + 2);
    } else if (ch === '/' && language === 'javascript' && /(?:^|[(,=:[!&|?{};\n]|\breturn)\s*$/.test(code.slice(Math.max(0, at - 12), at))) {
      blank(patternEnd(code, at));
    } else {
      at += 1;
    }
  }
  bare += code.slice(kept);
  return { language, code, bare, texts, brackets: bracketsIn(bare), left: MAX_CHARS_AGAIN };
}

/** Where a JavaScript pattern such as `/['"]/g` ends, or the place after the slash when it is none. */
function patternEnd(code: string, start: number): number {
  let isInSet = false;
  for (let at = start + 1; at < Math.min(code.length, start + 500) && code[at] !== '\n'; at += 1) {
    if (code[at] === '\\') at += 1;
    else if (code[at] === '[') isInSet = true;
    else if (code[at] === ']') isInSet = false;
    else if (code[at] === '/' && !isInSet) return at + 1;
  }
  return start + 1;
}

/** A quote in one line that is never closed is no text: it stands in a pattern or in words. */
function textEnd(code: string, start: number, language: Language): number | undefined {
  const quote = code[start]!;
  const isTriple = language === 'python' && quote !== '`' && code.startsWith(quote.repeat(3), start);
  const close = isTriple ? quote.repeat(3) : quote;
  const spansLines = isTriple || quote === '`';
  for (let at = start + close.length; at < code.length; at += 1) {
    if (code[at] === '\\') at += 1;
    else if (code[at] === '\n' && !spansLines) return undefined;
    else if (code.startsWith(close, at)) return at + close.length;
  }
  return spansLines ? code.length : undefined;
}

interface Brackets {
  /** Where each opening bracket is closed. Those that never are are missing. */
  readonly closed: ReadonlyMap<number, number>;
  /** The places of all brackets, and around what follows each of them the one that is open there, or -1. */
  readonly places: readonly number[];
  readonly around: readonly number[];
}

const OPENERS: Readonly<Record<string, string>> = { ')': '(', ']': '[', '}': '{' };

function bracketsIn(text: string): Brackets {
  const closed = new Map<number, number>();
  const places: number[] = [];
  const around: number[] = [];
  const open: number[] = [];
  // A bracket of another kind that doesn't fit in must not end a call.
  const openOfKind: Readonly<Record<string, number[]>> = { '(': [], '[': [], '{': [] };
  for (const { 0: mark, index } of text.matchAll(/[()[\]{}]/g)) {
    const opener = OPENERS[mark];
    if (opener === undefined) {
      open.push(index);
      openOfKind[mark]!.push(index);
    } else {
      open.pop();
      const start = openOfKind[opener]!.pop();
      if (start !== undefined) closed.set(start, index);
    }
    places.push(index);
    around.push(open.at(-1) ?? -1);
  }
  return { closed, places, around };
}

const closingOf = ({ closed }: Brackets, open: number, length: number): number =>
  closed.get(open) ?? Math.min(length, open + MAX_UNCLOSED_LENGTH);

/** The bracket around the place `from`, or the one that closes just before it. */
export function openingBefore({ places, around }: Brackets, from: number): number | undefined {
  let low = 0;
  let high = places.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (places[middle]! < from) low = middle + 1;
    else high = middle;
  }
  const open = around[low - 1] ?? -1;
  return open < 0 ? undefined : open;
}

/** What stands before the dot that ends at `end`: `pathlib.Path('x')`, `require('fs').promises`. */
export function receiverBefore(source: Source, end: number): string {
  const { bare, code, brackets } = source;
  let at = end;
  while (at > 0 && /\s/.test(bare[at - 1]!)) at -= 1;
  const last = at;
  for (;;) {
    while (at > 0 && /[)\]]/.test(bare[at - 1]!)) {
      const open = openingBefore(brackets, at - 1);
      if (open === undefined) return code.slice(at, last);
      goThrough(source, at - open);
      at = open;
    }
    while (at > 0 && /[\w$@]/.test(bare[at - 1]!)) at -= 1;
    const link = /(?:\?\.|\.|::|->)$/.exec(bare.slice(Math.max(0, at - 2), at));
    if (!link) return code.slice(at, last);
    at -= link[0].length;
  }
}

/** What a call is given, or undefined when the name is not called. Perl and Ruby also call without brackets. */
export function argumentsAt(source: Source, from: number): string[] | undefined {
  const { bare, code, language, brackets } = source;
  const split = (start: number, end: number): string[] => {
    goThrough(source, end - start);
    return splitTopLevelArgs(code.slice(start, end));
  };
  const gap = /^\s*/.exec(bare.slice(from, from + 200))![0].length;
  if (bare[from + gap] === '(') return split(from + gap + 1, closingOf(brackets, from + gap, bare.length));
  if (language !== 'perl' && language !== 'ruby') return undefined;
  const endRe = /[;\n()[\]{}]|\|\||&&|\b(?:if|unless|or|and|for|foreach|while|until|end)\b/g;
  endRe.lastIndex = from;
  for (let mark = endRe.exec(bare); mark; mark = endRe.exec(bare)) {
    if (!/[([{]/.test(mark[0])) return split(from, mark.index);
    const close = brackets.closed.get(mark.index);
    if (close === undefined) return split(from, closingOf(brackets, mark.index, bare.length));
    endRe.lastIndex = close + 1;
  }
  return split(from, bare.length);
}

/** Whether the language puts something into a text while the code runs. */
export function isFilledIn(raw: string, language: Language): boolean {
  if (language === 'python') return /^[rRbB]?[fF]/.test(raw) && raw.includes('{');
  if (language === 'javascript') return raw.startsWith('`') && raw.includes('${');
  if (raw.startsWith("'")) return false;
  return language === 'ruby' ? raw.includes('#{') : /[$@][\w{]/.test(raw);
}

function writtenPath(expr: string, language: Language, depth = 0): string | undefined {
  const text = expr.trim().replace(/\.(?:resolve|absolute|expanduser|expand_path)\(\)$/, '');
  const wrapped = PATH_CALL_RE.exec(text)?.[1];
  if (wrapped !== undefined) {
    const args = splitTopLevelArgs(wrapped);
    return args.length === 1 && depth < 4 ? writtenPath(args[0]!, language, depth + 1) : undefined;
  }
  const literal = readStringLiteral(text, 0);
  // A `$` or a backtick is left for the shell the code stands in.
  if (!literal || literal.endIndex !== text.length || !literal.value.trim() || isFilledIn(text, language) || /\$[\w{(]|`/.test(literal.value)) return undefined;
  return depth === 0 && literal.value.startsWith('~') && !/\.expand(?:user|_path)\(\)$/.test(expr) ? `./${literal.value}` : literal.value;
}

/** The items of a list that is written out, or the argument itself. */
function itemsOf(argument: string): string[] {
  const text = argument.trim();
  if (text.startsWith('[') && text.endsWith(']')) return splitTopLevelArgs(text.slice(1, -1)).flatMap(itemsOf);
  const words = /^(?:qw|%w)\s*[([{<]([^()[\]{}<>]*)[)\]}>]$/.exec(text)?.[1];
  return words === undefined ? [text] : words.split(/\s+/).filter(Boolean).map((word) => `'${word}'`);
}

const named = (expr: string, language: Language): CodeDeletion => {
  const path = writtenPath(expr, language);
  return path === undefined ? { unnamed: expr.trim() } : { path };
};

/** Names under which the code has the deleting functions, the modules they come from and files to delete. */
function importsOf({ code, language }: Source): { readonly functions: ReadonlySet<string>; readonly modules: ReadonlySet<string>; readonly files: ReadonlySet<string> } {
  const functions = new Set<string>();
  const modules = new Set<string>();
  const files = new Set<string>();
  const deletes = new RegExp(`^(?:${NAMES[language]})$`);
  const addParts = (parts: string): void => {
    for (const part of parts.split(',')) {
      const [name = '', alias = name] = part.trim().split(/\s+as\s+|\s*:\s*/);
      if (deletes.test(name) && /^[\w$]+$/.test(alias)) functions.add(alias);
    }
  };
  if (language === 'python') {
    for (const [, parts] of code.matchAll(PYTHON_PARTS_RE)) addParts(parts!);
    for (const [, alias] of code.matchAll(/\b(?:os|shutil)\s+as\s+(\w+)/g)) modules.add(alias!);
  } else if (language === 'javascript') {
    for (const [, parts] of code.matchAll(FS_PARTS_RE)) addParts(parts!);
    for (const [, assigned, imported] of code.matchAll(FS_NAMED_RE)) modules.add((assigned ?? imported)!);
    for (const [, file] of code.matchAll(/\b([\w$]+)\s*=\s*Bun\.file\s*\(/g)) files.add(file!);
  }
  return { functions, modules, files };
}

function findCalls(source: Source, found: CodeDeletion[]): void {
  const { bare, language } = source;
  const { functions, modules, files } = importsOf(source);
  const aliases = [...functions].map((name) => name.replaceAll('$', '\\$'));
  const nameRe = new RegExp(`(?<![\\w$@%&])(?:${[...aliases, NAMES[language]].join('|')})(?![\\w$])`, 'g');
  const includesFileUtils = language === 'ruby' && /\b(?:include|extend)\s+FileUtils\b/.test(bare);

  for (const match of bare.matchAll(nameRe)) {
    const [name] = match;
    const before = bare.slice(Math.max(0, match.index - 200), match.index);
    if (/\b(?:def|function|sub)\s+(?:self\.)?$|(?:^|[\n;])\s*(?:from\s+\S+\s+)?(?:import|use)\b(?!\s*\()[^\n;]*$/.test(before)) continue;
    const link = /(?:\?\.|\.|::|->)\s*$/.exec(before)?.[0];
    const receiver = link === undefined ? undefined : receiverBefore(source, match.index - link.length);
    const args = argumentsAt(source, match.index + name.length);
    const paths = (args ?? []).filter((arg) => !NO_PATH_RE.test(arg));

    /** The call deletes what it is given. */
    const deletesGiven = (takesAll: boolean): void => {
      const given = paths.length > 0 ? paths : (args ?? []).flatMap((arg) => /^path\s*=([\s\S]+)$/.exec(arg)?.[1] ?? []);
      if (given.length === 0) found.push({ unnamed: '' });
      for (const item of (takesAll ? given : given.slice(0, 1)).flatMap(itemsOf)) found.push(named(item, language));
    };
    /** Handed to something else that calls it, as in `map(os.remove, files)`. */
    const isHandedOn = args === undefined && (receiver !== undefined || /\(\s*$/.test(before));

    if (language === 'python') {
      const isModule = receiver !== undefined && (PYTHON_OS_RE.test(receiver) || modules.has(receiver) || receiver === 'shutil');
      if (receiver === undefined ? functions.has(name) || name === 'rmtree' : isModule || name === 'rmtree' || name === 'removedirs') {
        if (args !== undefined) deletesGiven(false);
        else if (isHandedOn) found.push({ unnamed: '' });
      } else if (receiver !== undefined && name !== 'remove') {
        if (args !== undefined) found.push(named(paths[0] ?? receiver, language));
        else if (/(?:^|\.)Path$/.test(receiver)) found.push({ unnamed: '' });
      }
    } else if (language === 'javascript') {
      const isOwnName = /^(?:rmSync|rmdirSync|unlinkSync)$/.test(name);
      const isFs = receiver !== undefined && (FS_MODULE_RE.test(receiver) || modules.has(receiver));
      if (receiver !== undefined && /^(?:delete|unlink)$/.test(name) && (receiver.startsWith('Bun.file') || files.has(receiver))) {
        found.push(named(receiver, language));
      } else if (isOwnName || (receiver === undefined ? functions.has(name) : receiver === 'Deno' || (isFs && name !== 'delete'))) {
        if (args !== undefined) deletesGiven(false);
        else if (isHandedOn) found.push({ unnamed: '' });
      }
    } else if (language === 'ruby') {
      if (receiver === undefined) {
        if (/^(?:rm_\w+|remove_\w+|safe_unlink)$/.test(name) || (includesFileUtils && /^(?:rm|rmtree|rmdir|remove)$/.test(name))) deletesGiven(false);
      } else if (/^(?:::)?(?:File|Dir|FileUtils(?:::\w+)?)$/.test(receiver)) {
        deletesGiven(!receiver.includes('FileUtils'));
      } else if (name !== 'delete' && name !== 'remove' ? !name.startsWith('rm_') : receiver.startsWith('Pathname')) {
        found.push(named(receiver, language));
      }
    } else if (receiver === undefined ? !/::Path=[\w,]*$/.test(before) : receiver === 'File::Path') {
      const isKey = /[\w>\]]\{\s*$/.test(before) && /^\s*\}/.test(bare.slice(match.index + name.length, match.index + name.length + 50));
      if (!isKey && (language === 'perl' || args !== undefined)) deletesGiven(language === 'perl');
    }
  }
  if (language === 'ruby' && /\b(?:File|Dir|FileUtils)\.method\s*\(\s*:(?:delete|unlink|rm|remove)/.test(bare)) found.push({ unnamed: '' });
}

/** Shell commands in the code that delete something. */
function findCommands(source: Source, found: CodeDeletion[]): void {
  const { bare, code, language, texts } = source;
  const runsCommands = RUNS_COMMANDS_RE.test(bare);
  for (const { start, end, quote } of texts) {
    const isShellText = quote === '`' && (language === 'javascript' ? bare[start - 1] === '$' : language !== 'python');
    if (!runsCommands && !isShellText) continue;
    const raw = code.slice(start, end);
    const value = readStringLiteral(raw, 0)?.value ?? '';
    const after = bare.slice(end, end + 50);
    if (DELETER_RE.test(value)) {
      found.push(...fromArgumentList(source, start));
      continue;
    }
    if (!DELETING_COMMAND_RE.test(value)) continue;
    let command = value;
    if (isFilledIn(raw, language)) {
      if (language === 'python') command = command.replace(/\{[^{}]*\}/g, () => '$x');
      else command = command.replace(/[$#]\{[^{}]*\}/g, () => '$x');
    }
    if (/^\s*(?:%|\.\s*format\s*\()/.test(after) || /\bsprintf\s*\(?\s*$/.test(bare.slice(Math.max(0, start - 20), start))) {
      command = command.replace(/%[-\d.]*[sdrif]|\{[^{}]*\}/g, () => '$x');
    } else if (/^\s*(?:\+|<<|\.\s*concat\s*\(|\.(?=\s*[$@\s]))/.test(after)) {
      command += '$x';
    }
    if (/(?:\+|<<|\.)\s*$/.test(bare.slice(Math.max(0, start - 20), start))) command = `$x${command}`;
    if (command !== value) found.push({ command, asWritten: code.slice(start, end + /^[^\n;,)]*/.exec(after)![0].length).trim() });
    else if (isShellText || (language !== 'python' && language !== 'javascript')) found.push({ command });
  }
  if (language !== 'ruby' && language !== 'perl') return;
  const shellTexts = [...bare.matchAll(/(?:%x|\bqx)\s*[([{]/g)];
  // Between these brackets quotes and `#` belong to the command.
  const asWritten = shellTexts.length > 0 ? bracketsIn(code) : undefined;
  for (const { index, 0: head } of shellTexts) {
    const open = index + head.length - 1;
    const close = asWritten?.closed.get(open) ?? code.length;
    goThrough(source, close - open);
    const raw = code.slice(open + 1, close);
    const command = raw.replace(/#\{[^{}]*\}/g, () => '$x');
    found.push({ command, ...(command !== raw ? { asWritten: raw } : {}) });
  }
}

/** `['rm', '-rf', path]` and `spawn('rm', [path])`. */
function fromArgumentList(source: Source, deleterAt: number): CodeDeletion[] {
  const { bare, code, language, brackets } = source;
  const open = openingBefore(brackets, deleterAt);
  if (open === undefined || bare[open] === '{') return [];
  const close = closingOf(brackets, open, bare.length);
  goThrough(source, close - deleterAt);
  if (/^\s*\+/.test(bare.slice(close + 1, close + 50))) return [{ unnamed: '' }];
  const items = splitTopLevelArgs(code.slice(deleterAt, close)).flatMap(itemsOf).filter((item) => !NO_PATH_RE.test(item));
  const written = items.map((item) => writtenPath(item, language));
  const unknown = written.indexOf(undefined);
  if (unknown >= 0) return [{ unnamed: items[unknown]! }];
  return language === 'python' || language === 'javascript' ? [] : [{ command: shellQuoteArgv(written.flatMap((item) => item ?? [])) }];
}

/** The folder the code changes to, or null when that isn't certain. */
export function folderOf(source: Source): string | null | undefined {
  let folder: string | null | undefined;
  for (const match of source.bare.matchAll(/(?<!\w)f?chdir(?!\w)/g)) {
    const target = argumentsAt(source, match.index + match[0].length)?.[0];
    folder = folder === undefined && target !== undefined ? writtenPath(target, source.language) ?? null : null;
    if (folder === null) break;
  }
  return folder;
}
