/**
 * Code that a command hands to Python or JavaScript and that has nothing with which it could run a program. A text in it that
 * reads like a command is only a text, such as in a script that edits a page of the docs.
 */

import { basename } from 'node:path';
import { readStringLiteral } from './inline-code-inspection.ts';
import { pathRunsByItself } from './autorun-files.ts';
import { parseCommandASTBounded, type CommandNode, type ShellNode } from './shell-ast/parser.ts';
import { onlyShows, wordsIn } from './shell-ast/output-destination.ts';
import type { ShellWord } from './shell-ast/word-parser.ts';

/** They don't run what stands in a file. */
const ORDINARY_RE = /^(?:cat|cd|cp|diff|echo|[ef]?grep|git|head|ls|mkdir|mv|printf|pwd|rg|set|sort|tail|true|wc)$/;

/** With one of these, Python can run a program, delete a whole folder, or do something by a name that isn't written there. */
const PYTHON_ACTS_RE = /\b(?:system|popen|exec\w*|(?:posix_|p)?spawn\w*|eval|compile|getattr|globals|locals|vars|startfile|rmtree)\s*[.(,]|\bfrom\s+(?:os|shutil)\s+import\b|__(?!(?:name|file|init|main)__)\w+/;
/** The same names outside of texts, where they can also be given another name first: `run = os.system`. */
const PYTHON_ACTS_BY_NAME_RE = /\b(?:system|popen|exec\w*|(?:posix_|p)?spawn\w*|eval|getattr|globals|locals|vars|startfile|rmtree|modules)\b/;
const PYTHON_IMPORT_RE = /(?:^|[;:\n])[^\S\n]*(?:from\s+([\w.]+)\s+import\b|import\s+([^;\n]+))/g;
/** The modules of Python that only work with files and texts. `os` and `shutil` do more, but only by the names above. */
const HARMLESS_PYTHON_RE =
  /^(?:argparse|base64|binascii|bisect|calendar|collections|colorsys|configparser|copy|csv|dataclasses|datetime|decimal|difflib|enum|errno|filecmp|fileinput|fnmatch|fractions|functools|glob|gzip|hashlib|heapq|html|io|itertools|json|locale|math|os|pathlib|pprint|random|re|secrets|shutil|statistics|stat|string|struct|sys|tarfile|tempfile|textwrap|time|tokenize|tomllib|typing|unicodedata|urllib|uuid|xml|zipfile|zlib|__future__)(?:\.|$)/;
const SCRIPT_ACTS_RE = /child_process|worker_threads|cluster|\bBun\b|\bDeno\b|\beval\b|\bFunction\b|constructor|\bimport\s*\(|\bprocess\s*(?:\[|\.\s*(?:binding|dlopen|mainModule|getBuiltinModule))|\bglobalThis\s*\[|\b(?:module|createRequire)\b|\brm(?:Sync)?\s*\(|\brmdir\w*/;
/** The modules that only work with files and texts. */
const HARMLESS_MODULE_RE = /^(?:node:)?(?:assert|buffer|crypto|events|fs|fs\/promises|os|path|readline|string_decoder|url|util)$/;

/** Python code without its texts and comments. */
function withoutTexts(code: string): string {
  const next = /[#'"]/g;
  let outside = '';
  let from = 0;
  for (let found = next.exec(code); found; found = next.exec(code)) {
    const { index } = found;
    // A text that never ends is no text, and all behind it counts.
    const lineEnd = code.indexOf('\n', index);
    const end = found[0] === '#' ? (lineEnd < 0 ? code.length : lineEnd) : readStringLiteral(code, index)?.endIndex;
    if (end === undefined) continue;
    outside += `${code.slice(from, index)} `;
    from = end;
    next.lastIndex = end;
  }
  return outside + code.slice(from);
}

function canPythonAct(code: string): boolean {
  if (PYTHON_ACTS_RE.test(code)) return true;
  const outside = withoutTexts(code);
  if (PYTHON_ACTS_BY_NAME_RE.test(outside)) return true;
  const imported = [...outside.matchAll(PYTHON_IMPORT_RE)].flatMap(([, from, list = '']) => (from === undefined ? list.split(',') : [from]));
  return !imported.every((name) => HARMLESS_PYTHON_RE.test(name.trim().split(/\s/, 1)[0]!));
}

function isHarmless(code: string, isPython: boolean): boolean {
  if (/\/dev\/(?!null|std|tty)/.test(code) || (isPython ? canPythonAct(code) : SCRIPT_ACTS_RE.test(code))) return false;
  if (!isPython) {
    const named = [...code.matchAll(/\brequire\b\s*(?:\(\s*(['"])([^'"]*)\1\s*\))?|\bfrom\s*(['"])([^'"]*)\3|\bimport\s*(['"])([^'"]*)\5/g)];
    if (!named.every((found) => HARMLESS_MODULE_RE.test(found[2] ?? found[4] ?? found[6] ?? ''))) return false;
  }
  return !(code.match(/[\w.~/-]+/g) ?? []).some((name) => /[./]/.test(name) && pathRunsByItself(name));
}

interface Part {
  readonly at: number;
  readonly raw: string;
  readonly put: string;
}

/** What stands there as it is, when no value comes into it. */
const known = (word: ShellWord | undefined): string | undefined =>
  word && word.at !== undefined && !word.built && word.substitutions.length === 0 ? word.value : undefined;

/** The code that the program is given and what it reads, or nothing when it isn't known or can run something. */
function codeOf(node: CommandNode, text: string): readonly Part[] | undefined {
  const [program, ...args] = node.words;
  const name = basename(program?.value ?? '');
  const isPython = /^python[\d.]*$/.test(name);
  if (!program || program.built || !(isPython || /^(?:node|bun)$/.test(name)) || node.assignments.length > 0) return undefined;
  const parts: Part[] = [];
  const given: string[] = [];
  for (const { operator, target } of node.redirects) {
    if (!operator.includes('<')) continue;
    const body = target.quotedHeredocBodies?.[0];
    if (operator.endsWith('<<<')) {
      const value = known(target);
      if (value === undefined) return undefined;
      given.push(value);
      parts.push({ at: target.at!, raw: target.raw, put: 'x' });
    } else {
      if (!operator.includes('<<') || body === undefined || target.at === undefined) return undefined;
      given.push(body);
      parts.push({ at: text.indexOf(`\n${body}`, target.at) + 1, raw: body, put: 'x\n' });
    }
  }
  const at = args.findIndex(({ raw }) => !/^--?[\w-]+(?:=[\w-]+)?$/.test(raw) || /^(?:-[a-zA-Z]*[cep]|--(?:eval|print))$/.test(raw));
  const isOption = at >= 0 && args[at]!.raw.startsWith('-') && args[at]!.raw !== '-';
  const code = isOption ? known(args[at + 1]) : at < 0 || args[at]!.raw === '-' ? given.at(-1) : undefined;
  if (code === undefined || !isHarmless(code, isPython)) return undefined;
  const word = isOption ? args[at + 1] : undefined;
  return word ? [...parts, { at: word.at!, raw: word.raw, put: 'x' }] : parts;
}

function partsOf(node: ShellNode, text: string): readonly Part[] | undefined {
  const all = (nodes: readonly ShellNode[]): readonly Part[] | undefined => {
    const found = nodes.map((each) => partsOf(each, text));
    return found.some((each) => each === undefined) ? undefined : found.flatMap((each) => each ?? []);
  };
  if (node.kind === 'list') return all(node.items.map((item) => item.node));
  if (node.kind === 'pipeline') return node.commands.slice(1).every((next) => onlyShows(next)) ? partsOf(node.commands[0]!, text) : undefined;
  if (node.kind !== 'command') return undefined;
  return node.words.length === 0 || ORDINARY_RE.test(node.words[0]!.raw) ? [] : codeOf(node, text);
}

/** The command with `x` in the place of such code. It stays as it is where anything else in it could run what the code writes or prints. */
export function withoutHarmlessCode(command: string): string {
  if (!/\b(?:python[\d.]*|node|bun)\b/.test(command)) return command;
  const parsed = parseCommandASTBounded(command);
  if (!parsed.ok || !parsed.ast || parsed.endsOtherwise || wordsIn(parsed.ast).some(({ substitutions }) => substitutions.length > 0)) return command;
  const { text } = parsed;
  const parts = [...partsOf(parsed.ast, text) ?? []].sort((a, b) => a.at - b.at);
  if (parts.length === 0) return command;
  let out = '';
  let from = 0;
  for (const { at, raw, put } of parts) {
    if (at < from || !text.startsWith(raw, at)) return command;
    out += text.slice(from, at) + put;
    from = at + raw.length;
  }
  return out + text.slice(from);
}
