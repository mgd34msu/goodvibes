/**
 * A command gets its TMPDIR, TEMP and TMP from GoodVibes. Here they are written out in its text, so that a path with one of
 * them is read as the path it is. Where anything in the text can have changed one of them, all of it stays as it is.
 */
import { basename } from 'node:path';
import { findDollarParenClose, findParamExpansionClose } from './delimiters.ts';
import { parseCommandASTBounded, type ParseShellResult, type ShellNode } from './parser.ts';
import { otherReadings, type ShellWord } from './word-parser.ts';

/** What stands in TMPDIR, TEMP and TMP. An empty text for one that isn't set. */
export type TemporaryFolders = Readonly<Record<string, string>>;

/** Looked up when they are needed. Nothing when they aren't known. */
export type KnownFolders = () => TemporaryFolders | undefined;

interface WrittenOut {
  readonly text: string;
  /** Whether the programs that the text starts get the same folders. */
  readonly isHandedOn: boolean;
}

const NAMES = 'TMPDIR|TEMP|TMP';
const USED_RE = new RegExp(`\\$\\{?(?:${NAMES})(?!\\w)`);
/** One of them named other than for its value: to set it, to read into it, to take it away. */
const NAMED_RE = new RegExp(`(?<!\\w|\\$|\\$\\{)(?:${NAMES})(?!\\w)|\\$\\{(?:${NAMES}):?=`);
/** The same with quotes around it and without. */
const PLAIN_RE = /^[\w@%+=:,./-]*$/;

/** They run what isn't read here, or change what the words after them mean. */
const CHANGES_UNSEEN: ReadonlySet<string> = new Set(['.', 'source', 'eval', 'alias', 'enable', 'builtin', 'fc']);
const SETS_VARIABLES: ReadonlySet<string> = new Set([
  'export', 'declare', 'typeset', 'local', 'readonly', 'unset', 'read', 'mapfile', 'readarray', 'getopts', 'let', 'printf', 'wait',
]);
const RUNS_THE_REST: ReadonlySet<string> = new Set(['command', 'exec', 'time']);
const SHELLS: ReadonlySet<string> = new Set(['sh', 'bash', 'dash']);

/** What may start a program with other variables than those of the text, wherever it stands in it. */
const STARTS_OTHERWISE_RE = new RegExp([
  NAMED_RE.source,
  '\\b(?:BASH_ENV|ENV|ZDOTDIR|source|eval|alias)\\b',
  '\\b(?:sudo|doas|su|runuser|pkexec|systemd-run|setpriv|unshare|nsenter|chroot|sg|newgrp|login|bwrap|sandbox-exec|firejail|proot)\\b',
  '\\b(?:strace|ltrace|gdb|lldb|watchexec|entr|direnv|dotenv|ssh|docker|podman|nix|nix-shell|busybox|zsh|ksh|fish|csh|tcsh)\\b',
  '\\b(?:env|exec)\\s+(?:-|\\S*[$`])',
  'sh\\s+(?:-\\S+\\s+)*-(?:-|\\w*[il])',
  '(?:^|[\\s;&|(\'"`])\\.\\s',
  '\\b(?:export|declare|typeset|local|readonly|unset|read)\\s+(?:-\\w+\\s+)*["\']?[$`]',
].join('|'));

/** A command or a script with the folders written out, and what the scripts that it runs can know about them. */
export function withTemporaryFolders(text: string, known: KnownFolders): { readonly text: string; readonly known: KnownFolders } {
  let written: WrittenOut | undefined;
  const writeOnce = (): WrittenOut | undefined => {
    const folders = written ? undefined : known();
    if (folders) written = writeOut(text, folders);
    return written;
  };
  return {
    text: USED_RE.test(text) ? writeOnce()?.text ?? text : text,
    known: () => (writeOnce()?.isHandedOn ? known() : undefined),
  };
}

function writeOut(text: string, folders: TemporaryFolders): WrittenOut {
  const parsed = parseCommandASTBounded(text);
  if (!parsed.ok) return { text, isHandedOn: false };
  const written = writeOutParsed(text, parsed, folders);
  if (parsed.endsOtherwise !== 'in bash') return written;
  // A here-document in it ends elsewhere in bash. There the same has to come of it.
  const before = otherReadings(text, parsed, false);
  const others = before.texts.map((other) => writeOut(other, folders));
  const { texts: after, isCut } = otherReadings(written.text, parsed, false);
  if (before.isCut || isCut || others.length !== after.length || others.some((other, i) => other.text !== after[i])) return { text, isHandedOn: false };
  return { text: written.text, isHandedOn: written.isHandedOn && others.every(({ isHandedOn }) => isHandedOn) };
}

function writeOutParsed(text: string, parsed: ParseShellResult, folders: TemporaryFolders): WrittenOut {
  // In `((…))` and after `coproc` a name alone is enough to set it.
  if (/(?<!\$)\(\(|\bcoproc\b/.test(text) && NAMED_RE.test(text)) return { text, isHandedOn: false };
  const nodes = parsed.ast ? [...nodesIn(parsed.ast)] : [];
  if (nodes.some(changesThem)) return { text, isHandedOn: false };
  let isHandedOn = !STARTS_OTHERWISE_RE.test(text);
  const edits: { readonly at: number; readonly raw: string; readonly put: string }[] = [];
  for (const node of nodes) {
    const script = isHandedOn && node.kind === 'command' ? scriptOf(node.words) : undefined;
    for (const word of wordsOf(node)) {
      let put: string;
      if (word === script) {
        const inner = writeOut(word.value, folders);
        isHandedOn &&= inner.isHandedOn;
        put = `'${inner.text}'`;
      } else {
        put = fill(word.raw, folders);
      }
      // Without a word something else would take its place.
      if (put !== word.raw && put !== '' && word.at !== undefined) edits.push({ at: word.at, raw: word.raw, put });
    }
  }
  let out = '';
  let from = 0;
  for (const { at, raw, put } of edits.sort((a, b) => a.at - b.at)) {
    if (at < from || !parsed.text.startsWith(raw, at)) continue;
    out += parsed.text.slice(from, at) + put;
    from = at + raw.length;
  }
  return { text: from === 0 ? text : out + parsed.text.slice(from), isHandedOn };
}

function* nodesIn(node: ShellNode): Generator<ShellNode> {
  yield node;
  if (node.kind === 'command') return;
  const inside = node.kind === 'list' ? node.items.map((item) => item.node)
    : node.kind === 'pipeline' ? node.commands
      : node.kind === 'compound' ? node.body
        : [node.body];
  for (const one of inside) yield* nodesIn(one);
}

const redirectsOf = (node: ShellNode) => ('redirects' in node ? node.redirects : []);

const wordsOf = (node: ShellNode): readonly ShellWord[] => [
  ...(node.kind === 'command' ? [...node.assignments, ...node.words] : []),
  ...(node.kind === 'compound' ? node.headerWords ?? [] : []),
  ...redirectsOf(node).map(({ target }) => target),
];

/** Whether something that is calculated in a word sets one of them. What `$(…)` does to them ends with it. */
function isSetInside(raw: string): boolean {
  const rest = raw.replace(/\$\{\w+\}/g, '');
  return /\$(?:\(\(|\[|\{)/.test(rest) && NAMED_RE.test(rest);
}

const isSetBy = (assignment: string): boolean =>
  NAMED_RE.test(assignment.slice(0, assignment.indexOf('=') + 1)) || isSetInside(assignment);

/** Without what goes before the program: `command`, `exec`, `time -p`. */
function programOf(words: readonly ShellWord[]): readonly ShellWord[] {
  let at = 0;
  while (RUNS_THE_REST.has(words[at]?.value ?? '')) {
    at += 1;
    while (words[at]?.value.startsWith('-')) at += 1;
  }
  return words.slice(at);
}

function changesThem(node: ShellNode): boolean {
  if (node.kind === 'command' && (isChangedByProgram(node.words) || node.assignments.some(({ raw }) => isSetBy(raw)))) return true;
  if (node.kind === 'compound' && (node.arithmeticHeader ? node.headerWords ?? [] : node.headerWords?.slice(0, 1) ?? []).some(({ raw }) => NAMED_RE.test(raw))) {
    return true;
  }
  return redirectsOf(node).some(({ operator }) => NAMED_RE.test(operator))
    || wordsOf(node).some(({ raw, truncated, currentShellSubstitutions, heredocBodies = [] }) =>
      truncated === true || (currentShellSubstitutions?.length ?? 0) > 0 || isSetInside(raw) || heredocBodies.some(isSetInside));
}

function isChangedByProgram(words: readonly ShellWord[]): boolean {
  const [program, ...rest] = programOf(words);
  if (!program) return false;
  // What is started by its path is no part of the shell.
  if (program.built) return !program.value.replace(/\$\([\s\S]*\)|`[\s\S]*`/g, '').includes('/');
  const name = program.value;
  if (CHANGES_UNSEEN.has(name)) return true;
  if (name === 'trap') {
    const at = rest.findIndex(({ value }) => !value.startsWith('-'));
    const script = rest[at];
    // At the end nothing comes after it.
    if (!script || rest.slice(at + 1).every(({ value }) => /^(?:EXIT|0)$/.test(value))) return false;
    if (script.built) return true;
    const parsed = parseCommandASTBounded(script.value);
    return !parsed.ok || parsed.endsOtherwise === 'in bash' || (parsed.ast !== null && [...nodesIn(parsed.ast)].some(changesThem));
  }
  if (!SETS_VARIABLES.has(name)) return false;
  if (name === 'printf' && !rest[0]?.built && !rest[0]?.value.startsWith('-v')) return false;
  // Another name for a variable, or a sum in which one is set.
  const isAnyWord = name === 'let' || name === 'printf' || rest.some(({ value }) => /^-\w*n/.test(value));
  return rest.some(({ raw, built }) => {
    if (!isAnyWord && /^[A-Za-z_]\w*\+?=/.test(raw)) return isSetBy(raw);
    return built || NAMED_RE.test(raw);
  });
}

/** The script of `sh -c '…'`. */
function scriptOf(words: readonly ShellWord[]): ShellWord | undefined {
  const [program, ...rest] = programOf(words);
  if (!program || program.built || !SHELLS.has(basename(program.value))) return undefined;
  for (let i = 0; i < rest.length; i += 1) {
    const option = rest[i]!.value;
    if (/^-[eux]*c$/.test(option)) return /^'[^']*'$/.test(rest[i + 1]?.raw ?? '') ? rest[i + 1] : undefined;
    if (/^-[eux]*o$/.test(option)) i += 1;
    else if (!/^-[eux]+$/.test(option)) return undefined;
  }
  return undefined;
}

/** One piece of a word: plain characters, an escaped one, a `$'…'` text, one of the variables, or a single character. */
const PIECE_RE = new RegExp(`[^\\\\'"$]+|\\\\[\\s\\S]|\\$'[^'\\\\]*(?:\\\\[\\s\\S][^'\\\\]*)*'|\\$\\$|\\$(?:${NAMES})(?!\\w)|[\\s\\S]`, 'y');
const BRACED_RE = new RegExp(`^\\$\\{(${NAMES})(?!\\w)([\\s\\S]*)\\}$`);

/** A word with the folders in it written out. What a word in backticks looks like inside isn't told apart here. */
function fill(raw: string, folders: TemporaryFolders): string {
  if (!USED_RE.test(raw) || raw.includes('`')) return raw;
  let out = '';
  let isQuoted = false;
  for (let at = 0; at < raw.length;) {
    PIECE_RE.lastIndex = at;
    let piece = PIECE_RE.exec(raw)![0];
    let value: string | undefined;
    if (piece === '"') {
      isQuoted = !isQuoted;
    } else if (piece === "'" && !isQuoted) {
      const close = raw.indexOf("'", at + 1);
      piece = close < 0 ? raw.slice(at) : raw.slice(at, close + 1);
    } else if (piece === '$' && (raw[at + 1] === '(' || raw[at + 1] === '{')) {
      const isCall = raw[at + 1] === '(';
      const close = isCall ? findDollarParenClose(raw, at + 1) : findParamExpansionClose(raw, at + 1, isQuoted);
      if (close < 0) return raw;
      piece = raw.slice(at, close + 1);
      const [, name, operation] = BRACED_RE.exec(piece) ?? [];
      if (name !== undefined) value = valueWith(folders[name], operation ?? '', folders);
      else if (isCall && raw[at + 2] !== '(') value = `$(${writeOut(raw.slice(at + 2, close), folders).text})`;
    } else if (/^\$[A-Z]/.test(piece)) {
      value = valueWith(folders[piece.slice(1)], '', folders);
    }
    out += value ?? piece;
    at += piece.length;
  }
  return out;
}

/** What `${TMPDIR…}` gives, with what comes after the name in it: `:-/tmp`, `%/`. */
function valueWith(folder: string | undefined, operation: string, folders: TemporaryFolders): string | undefined {
  if (folder === undefined || !PLAIN_RE.test(folder)) return undefined;
  if (operation === '') return folder;
  if (operation === '%/') return folder.replace(/\/$/, '');
  const [, colon, sign, otherwise = ''] = /^(:?)([-?])([\s\S]*)$/.exec(operation) ?? [];
  if (sign === undefined) return undefined;
  if (folder !== '') return folder;
  const other = fill(otherwise, folders);
  return colon && sign === '-' && PLAIN_RE.test(other) ? other : undefined;
}
