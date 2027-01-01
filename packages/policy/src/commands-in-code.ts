/**
 * The commands that Python or JavaScript code starts, as far as they are certain: every word stands in the call as a written-out
 * text, or in a variable that is set once. Texts that the code only prints, searches for or hands to another program are none, nor
 * is what stands in a comment.
 */

import { argumentsAt, isFilledIn, openingBefore, readSource, receiverBefore, TooMuch, type Source } from './code-deletions.ts';
import { readStringLiteral, splitTopLevelArgs } from './inline-code-inspection.ts';
import { shellQuoteArgv } from './product-reach-paths.ts';

const PYTHON_STARTS = 'run|call|check_call|check_output|Popen|getoutput|getstatusoutput|system|popen|exec[lv]p?e?|spawn(?:[lv]p?e?)?|posix_spawnp?|create_subprocess_exec|create_subprocess_shell';
const PYTHON_MODULE_RE = /^(?:subprocess|os|pty|asyncio(?:\.subprocess)?)$/;
const LOADED_RE = /^(?:__import__|(?:importlib\.)?import_module|require)\s*\(\s*['"](?:node:)?(\w+)['"]\s*\)$/;
const JAVASCRIPT_STARTS = 'execSync|exec|spawnSync|spawn|execFileSync|execFile';
const HOME_RE = /^(?:(?:[\w.]+\.)?expanduser\s*\(\s*['"]~['"]\s*\)|(?:pathlib\.)?Path\.home\s*\(\s*\)|os\.environ\s*\[\s*['"]HOME['"]\s*\]|os\.(?:getenv|environ\.get)\s*\(\s*['"]HOME['"]\s*\)|process\.env\.HOME|(?:os|require\(\s*['"](?:node:)?os['"]\s*\))\.homedir\s*\(\s*\))$/;
const WRAPS_RE = /^(?:str|(?:pathlib\.)?Path|os\.fspath)\s*\(([\s\S]*)\)$/;
/** A name is set in each of these, or it isn't seen to what. */
const SETS_NAMES_RE = /\b(?:for|as|def|lambda|del|global|nonlocal|import|function|catch|class)\b[^\n;]*$/;
/** How much is gone through again for variables. What is not looked up then is not certain. */
const MAX_CHARS_FOR_NAMES = 20_000_000;

export interface Reader {
  readonly source: Source;
  readonly homeDir: string;
  readonly names: Map<string, string | undefined>;
  left: number;
}

export const readerOf = (code: string, language: Source['language'], homeDir: string): Reader =>
  ({ source: withoutComments(readSource(code, language)), homeDir, names: new Map(), left: MAX_CHARS_FOR_NAMES });

/** Each as a text for the shell. */
export function commandsStartedBy(code: string, languageName: string, homeDir: string): readonly string[] {
  const language = languageName === 'typescript' ? 'javascript' : languageName;
  if (language !== 'python' && language !== 'javascript') return [];
  const reader = readerOf(code, language, homeDir);
  try {
    return [...new Set(language === 'python' ? inPython(reader) : inJavaScript(reader))];
  } catch (err) {
    if (!(err instanceof TooMuch)) throw err;
    return [];
  }
}

function withoutComments(source: Source): Source {
  let code = '';
  let kept = 0;
  for (const { start, end } of source.texts) {
    code += source.bare.slice(kept, start) + source.code.slice(start, end);
    kept = end;
  }
  return { ...source, code: code + source.bare.slice(kept) };
}

function inPython(reader: Reader): string[] {
  const { source } = reader;
  const modules = new Map<string, string>();
  const functions = new Map<string, string>();
  for (const [, module, alias] of source.code.matchAll(/\b(subprocess|os|pty|asyncio)\s+as\s+(\w+)/g)) modules.set(alias!, module!);
  for (const [, parts] of source.code.matchAll(/\bfrom\s+(?:subprocess|os|pty|asyncio)\s+import\s+\(?([^()\n;]{1,500})/g)) {
    for (const part of parts!.split(',')) {
      const [name = '', alias = name] = part.trim().split(/\s+as\s+/);
      if (new RegExp(`^(?:${PYTHON_STARTS})$`).test(name) && /^\w+$/.test(alias)) functions.set(alias, name);
    }
  }
  const started: string[] = [];
  for (const { called, isBare, receiver, args } of callsOf(source, [...functions.keys(), PYTHON_STARTS])) {
    const name = isBare ? functions.get(called) : called;
    if (name === undefined || (!isBare && !PYTHON_MODULE_RE.test(modules.get(receiver) ?? LOADED_RE.exec(receiver)?.[1] ?? receiver))) continue;
    const settings = new Map<string, string>();
    const given: string[] = [];
    for (const arg of args) {
      const [, setting, value] = /^(\w+)\s*=(?!=)\s*([\s\S]+)$/.exec(arg) ?? [];
      if (setting === undefined) given.push(arg);
      else settings.set(setting, value!);
    }
    const add = (argv: readonly string[] | undefined): void => {
      if (argv && argv.length > 0) started.push(shellQuoteArgv(argv));
    };
    const addText = (text: string | undefined): void => {
      if (text !== undefined) started.push(text);
    };
    if (/^(?:system|popen|getoutput|getstatusoutput|create_subprocess_shell)$/.test(name)) {
      addText(textOf(reader, given[0] ?? settings.get('cmd') ?? settings.get('command')));
    } else if (name === 'spawn') {
      add(listOf(reader, given[0]));
    } else if (name === 'create_subprocess_exec') {
      add(allOf(reader, given));
    } else if (/^(?:exec|spawn|posix_spawn)/.test(name)) {
      // The program, and then what it is told that its name is.
      const [program, ...rest] = name.startsWith('spawn') ? given.slice(1) : given;
      const its = /^(?:exec|spawn)l/.test(name) ? allOf(reader, name.endsWith('e') ? rest.slice(0, -1) : rest) : listOf(reader, rest[0]);
      const path = textOf(reader, program);
      if (path !== undefined && its) add([path, ...its.slice(1)]);
    } else if (!settings.has('executable') && !given.some((arg) => arg.startsWith('**'))) {
      const target = settings.get('args') ?? given[0];
      const shell = settings.get('shell') ?? 'False';
      // With a shell, that gets the first one of a list as its command.
      if (/^(?:True|1)$/.test(shell)) addText(textOf(reader, target) ?? listOf(reader, target)?.[0]);
      else if (/^(?:False|None|0)$/.test(shell)) add(listOf(reader, target));
    }
  }
  return started;
}

function inJavaScript(reader: Reader): string[] {
  const { source } = reader;
  const modules = new Set<string>(['child_process']);
  const functions = new Map<string, string>();
  const from = `(?:(?:await\\s+)?(?:require|import)\\s*\\(\\s*)?['"](?:node:)?child_process['"]`;
  for (const [, required, imported] of source.code.matchAll(new RegExp(`\\b(\\w+)\\s*=\\s*${from}|\\bimport\\s+(?:\\*\\s+as\\s+)?(\\w+)\\s+from\\s+${from}`, 'g'))) modules.add((required ?? imported)!);
  for (const [, parts] of source.code.matchAll(new RegExp(`\\{([^{}]{0,500})\\}\\s*(?:=\\s*|from\\s+)${from}`, 'g'))) {
    for (const part of parts!.split(',')) {
      const [name = '', alias = name] = part.trim().split(/\s+as\s+|\s*:\s*/);
      if (new RegExp(`^(?:${JAVASCRIPT_STARTS})$`).test(name) && /^\w+$/.test(alias)) functions.set(alias, name);
    }
  }
  const started: string[] = [];
  for (const { called, isBare, receiver, args } of callsOf(source, [...functions.keys(), JAVASCRIPT_STARTS])) {
    const name = isBare ? functions.get(called) : called;
    const [first, second] = args;
    if (receiver === 'Bun' && name?.startsWith('spawn')) {
      const argv = listOf(reader, first?.startsWith('{') ? splitTopLevelArgs(first.slice(1, -1)).flatMap((part) => /^cmd\s*:([\s\S]+)$/.exec(part)?.[1] ?? [])[0] : first);
      if (argv && argv.length > 0) started.push(shellQuoteArgv(argv));
    } else if (name !== undefined && (isBare || modules.has(receiver) || LOADED_RE.exec(receiver)?.[1] === 'child_process')) {
      const program = textOf(reader, first);
      if (program === undefined) continue;
      const argv = listOf(reader, second);
      if (/^exec(?:Sync)?$/.test(name) || (!argv && /\bshell\s*:\s*(?:true|['"])/.test(second ?? ''))) started.push(program);
      else if (argv) started.push(shellQuoteArgv([program, ...argv]));
    }
  }
  return started;
}

interface Call {
  readonly called: string;
  readonly isBare: boolean;
  readonly receiver: string;
  readonly args: readonly string[];
}

function callsOf(source: Source, names: readonly string[]): Call[] {
  const { bare } = source;
  return [...bare.matchAll(new RegExp(`(?<![\\w$])(?:${names.join('|')})(?=\\s*\\()`, 'g'))].flatMap(({ 0: called, index }) => {
    const before = bare.slice(Math.max(0, index - 200), index);
    if (/\b(?:def|function|class)\s+$/.test(before)) return [];
    const link = /\??\.\s*$/.exec(before)?.[0];
    const args = argumentsAt(source, index + called.length);
    return args ? [{ called, isBare: link === undefined, receiver: link === undefined ? '' : receiverBefore(source, index - link.length).trim(), args }] : [];
  });
}

/** What a text comes to. */
export function textOf(reader: Reader, expr: string | undefined, depth = 0): string | undefined {
  const text = expr?.trim() ?? '';
  if (text === '' || depth > 6) return undefined;
  if (HOME_RE.test(text)) return reader.homeDir;
  const inside = WRAPS_RE.exec(text)?.[1] ?? (text.startsWith('(') && text.endsWith(')') ? text.slice(1, -1) : undefined);
  if (inside !== undefined) {
    const [only, ...more] = splitTopLevelArgs(inside);
    return more.length === 0 && !inside.trimEnd().endsWith(',') ? textOf(reader, only, depth + 1) : undefined;
  }
  if (/^[A-Za-z_$][\w$]*$/.test(text)) return textOf(reader, setTo(reader, text), depth + 1);
  // Texts beside each other, or with a plus between them.
  let whole = '';
  for (let at = 0; at < text.length;) {
    const part = readStringLiteral(text, at);
    if (!part || isFilledIn(text.slice(at, part.endIndex), reader.source.language)) return undefined;
    whole += part.value;
    at = part.endIndex;
    const between = /^\s*(\+?)\s*/.exec(text.slice(at, at + 1_000))!;
    at += between[0].length;
    if (at === text.length && between[1]) return undefined;
  }
  return whole;
}

function listOf(reader: Reader, expr: string | undefined, depth = 0): readonly string[] | undefined {
  const text = expr?.trim() ?? '';
  if (text === '' || depth > 6) return undefined;
  if (/^[A-Za-z_$][\w$]*$/.test(text)) return listOf(reader, setTo(reader, text), depth + 1);
  const split = /^(?:shlex\.)?split\s*\(([\s\S]*)\)$/.exec(text)?.[1] ?? /^([\s\S]*)\.split\(\s*(?:['"] ['"]\s*)?\)$/.exec(text)?.[1];
  if (split !== undefined) return textOf(reader, split, depth + 1)?.trim().split(/\s+/);
  const inside = /^\[([\s\S]*)\]$|^\(([\s\S]*)\)$/.exec(text);
  return inside ? allOf(reader, splitTopLevelArgs(inside[1] ?? inside[2] ?? ''), depth + 1) : undefined;
}

function allOf(reader: Reader, exprs: readonly string[], depth = 0): readonly string[] | undefined {
  const texts = exprs.map((expr) => textOf(reader, expr, depth));
  return texts.every((text) => text !== undefined) ? texts : undefined;
}

/** What a variable is set to in the code, if that happens at one place only. */
export function setTo(reader: Reader, name: string): string | undefined {
  if (reader.names.has(name)) return reader.names.get(name);
  const { bare, code, brackets } = reader.source;
  reader.left -= bare.length;
  if (reader.left < 0) return undefined;
  let found: string | undefined;
  let times = 0;
  for (const { index } of bare.matchAll(new RegExp(`(?<![\\w$.])${name.replaceAll('$', '\\$')}(?![\\w$])`, 'g'))) {
    const near = bare.slice(Math.max(0, index - 500), index);
    const before = near.slice(Math.max(near.lastIndexOf('\n'), near.lastIndexOf(';')) + 1);
    const after = bare.slice(index + name.length, index + name.length + 500);
    const around = openingBefore(brackets, index);
    const isInCall = around !== undefined && bare[around] === '(';
    const close = around === undefined ? undefined : brackets.closed.get(around);
    const isSet = /^\s*=(?![=>])/.test(after);
    if (isSet && !isInCall && /^\s*(?:(?:const|let|var)\s+)?$/.test(before)) {
      times += 1;
      const start = index + name.length + after.indexOf('=') + 1;
      found = code.slice(start, endOfStatement(reader.source, start));
    } else if (isInCall && (/\b(?:def|function)\s+[\w$]*\s*$/.test(bare.slice(Math.max(0, around - 200), around)) || (close !== undefined && /^\)\s*(?:=>|\{)/.test(bare.slice(close, close + 50))))) {
      // What a function is given.
      times = 2;
    } else if (SETS_NAMES_RE.test(before) || (!isInCall && /^[^\n;(]*?(?<![=!<>])=(?![=>])/.test(after)) || /^\s*(?::=|\+\+|--|=>)/.test(after)) {
      times = 2;
    }
    if (times > 1) break;
  }
  const value = times === 1 ? found : undefined;
  reader.names.set(name, value);
  return value;
}

function endOfStatement({ bare, brackets }: Source, start: number): number {
  const re = /[\n;()[\]{}]/g;
  re.lastIndex = start;
  for (let mark = re.exec(bare); mark; mark = re.exec(bare)) {
    if (!/[([{]/.test(mark[0])) return mark.index;
    const close = brackets.closed.get(mark.index);
    if (close === undefined) return mark.index;
    re.lastIndex = close + 1;
  }
  return bare.length;
}
