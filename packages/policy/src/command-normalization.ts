/**
 * A command as the built-in rules read it. They look for names and paths in the words of a command and can't see
 * what a variable will hold, so a commit message was read as a command and `"$(pwd)/dist"` as a hidden path. Here
 * known values are filled in, and text that is only text becomes `x`. The user, the decision model, the rule about
 * deletions and the user's own rules always get the command as it is written.
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { isGitDir } from '@goodvibes/sandbox';
import { pathMatchesSensitivePattern, resolveCandidateWorkingDirs } from './command-expansion.ts';
import type { PolicyRequest } from './policy-types.ts';
import { extractCommandCandidatesFromRawInput } from './product-reach-paths.ts';
import { pathRunsByItself } from './autorun-files.ts';
import { braceValues } from './shell-ast/brace-values.ts';
import { findDollarParenClose } from './shell-ast/delimiters.ts';
import { lookAtDisk } from './shell-ast/disk-lookups.ts';
import { parseCommandASTBounded, type CommandNode, type ShellNode } from './shell-ast/parser.ts';
import { withTemporaryFolders, type KnownFolders, type TemporaryFolders } from './shell-ast/temporary-folder.ts';
import { makesPlainForm, realPathOf } from './shell-ast/walk-paths.ts';
import { functionsIn, ITSELF, NAMES_ITSELF_RE, onlyShows, takenNames, wordsIn } from './shell-ast/output-destination.ts';
import { shellTextAt, startedForEach, startsAt } from './shell-ast/started-program.ts';
import { otherReadings, parseShellWord, type Comment, type ShellWord } from './shell-ast/word-parser.ts';

interface Reading {
  readonly text: string;
  /** How often a word stands without a `$`, for each that was asked for. With `''` in it every word was counted. */
  readonly named: Map<string, number>;
  /** Files, and whether their names stand only once in the text. */
  readonly namedOnce: Map<string, boolean>;
  /** Whether it goes to another folder anywhere. */
  readonly changesFolder: () => boolean;
  /** What stands in the place of a word. */
  readonly edits: Map<ShellWord, string>;
  /** Here-documents that are only text. */
  readonly bodies: { readonly at: number; readonly raw: string }[];
  /** Commands that ran inside a text that was set aside. They are read on their own. */
  readonly inner: string[];
  values: Map<string, string>;
  /** Variables of a loop, which stand for a name and never for a program. */
  readonly loopNames: Set<string>;
  cwd: string | undefined;
  /** Where it is by now, as far as each `cd` names the folder. */
  folder: string | undefined;
  /** The command changes what its own words mean, so nothing in it is replaced. */
  asWritten: boolean;
  /** How many characters of values can still be put in, for this text and those in it together. */
  readonly room: { left: number };
  /** Whether something takes what the function of this name prints. */
  readonly isTaken: (name: string) => boolean;
  readonly functions: ReadonlySet<string>;
}

/** Variables that hold each other several times would come to a text without an end. One that comes to more is read as it is written. */
const MAX_PUT_IN_CHARS = 200_000;

/** A value that is the same with quotes around it and without. */
const PLAIN_VALUE_RE = /^[\w@%+=:,./-]+$/;
const REDEFINES: ReadonlySet<string> = new Set(['alias', 'enable', 'eval', 'exec']);
/** Without a variable, a here-document, a comment or one of these programs nothing in a command is replaced, so it isn't parsed for it. */
const canReplace = (command: string): boolean =>
  command.includes('$') || command.includes('<<') || /["'\\]~/.test(command) || REPLACEABLE_RE.test(command);
const REPLACEABLE_RE = /(?<![^\s;&|()])[#[]|\b(?:git|gh|glab|pytest|vitest|jest|mocha|bun\s+test|[efp]?grep|pkill|rg|ag|echo|printf|xargs|test|case|curl|wget|jq|notify-send|logger|(?:ba|da|z|s)?sh|which|whereis|whatis|type|command|hash|man|apropos|mkfs)\b/;

export function plainCommand(command: string, cwd: string | undefined): string {
  const home = process.env['HOME']?.trim() || homedir();
  return readText(command, cwd, new Map(PLAIN_VALUE_RE.test(home) ? [['HOME', home]] : []), 0, { left: MAX_PUT_IN_CHARS });
}
makesPlainForm(plainCommand);

/** The request with its one command in plain form. */
export const plainRequest = (req: PolicyRequest): PolicyRequest =>
  withCommand(req, (written) => plainCommand(written, resolveCandidateWorkingDirs(req.workspaceRoot, req.rawInput).dirs.at(-1)));

/** The request with the folders for temporary files written out in its one command, and what its scripts can know about them. */
export function withFoldersWrittenOut(req: PolicyRequest): { readonly req: PolicyRequest; readonly knownFolders?: KnownFolders | undefined } {
  if (!req.temporaryFolders) return { req };
  let folders: TemporaryFolders | undefined;
  let knownFolders: KnownFolders | undefined;
  const next = withCommand(req, (written) => {
    const { text, known } = withTemporaryFolders(written, () => (folders ??= req.temporaryFolders?.(req.sandboxed === true)));
    knownFolders = known;
    return text;
  });
  return { req: next, knownFolders };
}

/** A command without the line breaks and spaces around it, which the shell passes over. After a backslash they are part of it. */
function withoutBlankEnds(command: string): string {
  const bare = command.trim();
  const at = command.indexOf(bare);
  const isBlank = !/[^ \t\n]/.test(command.slice(0, at) + command.slice(at + bare.length));
  return isBlank && !bare.endsWith('\\') ? bare : command;
}

/** The one command among these texts, or nothing when there are several. */
export function theOneCommand(texts: readonly string[]): string | undefined {
  const [command, another] = new Set(texts.map(withoutBlankEnds));
  return another === undefined ? command : undefined;
}

function withCommand(req: PolicyRequest, change: (written: string) => string): PolicyRequest {
  const written = theOneCommand([...(req.command ? [req.command] : []), ...extractCommandCandidatesFromRawInput(req.rawInput, req.command)]);
  if (written === undefined) return req;
  const plain = change(written);
  if (plain === (req.command ?? written)) return req;
  const rawInput = req.rawInput && Object.fromEntries(Object.entries(req.rawInput)
    .map(([key, value]) => [key, typeof value === 'string' && value.trim() === written.trim() ? plain : value]));
  const next: PolicyRequest = { ...req, ...(req.command ? { command: plain } : {}), ...(rawInput ? { rawInput } : {}) };
  const left = extractCommandCandidatesFromRawInput(next.rawInput, next.command);
  return left.every((command) => command.trim() === plain.trim()) ? next : req;
}

/** A text in plain form, and in the same form the commands that ran inside what was set aside of it. */
interface Plain {
  readonly text: string;
  readonly inner: readonly string[];
}

function readText(...given: Parameters<typeof readParts>): string {
  const { text, inner } = readParts(...given);
  return [text, ...inner].join('\n');
}

function readParts(command: string, cwd: string | undefined, values: ReadonlyMap<string, string>, depth: number, room: Reading['room']): Plain {
  const asWritten: Plain = { text: command, inner: [] };
  const parsed = depth > 4 || !canReplace(command) ? undefined : parseCommandASTBounded(command);
  if (!parsed?.ok || !parsed.ast) return asWritten;
  const { ast, text: read, comments } = parsed;
  const own = readParsed(asWritten, { ast, text: read, comments }, cwd, values, depth, room);
  if (parsed.endsOtherwise !== 'in bash') return own;
  // A line of a commit message can be the end of the here-document for bash. It is only text when every shell has it in one.
  const { texts, isCut } = otherReadings(command, parsed, false);
  const others = texts.filter((other) => runsAnythingElse(other, ast)).map((other) => readParts(other, cwd, values, depth, { ...room }));
  if (isCut || others.some(({ text }) => text !== own.text)) return asWritten;
  return { text: own.text, inner: [...new Set([own, ...others].flatMap(({ inner }) => inner))] };
}

/** Whether anything comes of it read this way but the commands that `own` begins with too, each at the same place. */
function runsAnythingElse(other: string, own: ShellNode): boolean {
  const known = partsOf(own);
  return untilUnreadable(other)?.some((node, i) => JSON.stringify(node) !== JSON.stringify(known[i]?.node)) ?? true;
}

const partsOf = (node: ShellNode | undefined) => (node?.kind === 'list' ? node.items : node ? [{ node, operator: undefined }] : []);

/** What a shell carries out before it comes to a line that it can't read, where it ends. Nothing when it can read all of it. */
function untilUnreadable(text: string): readonly ShellNode[] | undefined {
  const read = parseCommandASTBounded(text, { readsWhatRuns: true });
  const parts = partsOf((read.ok ? read.ast : read.runs) ?? undefined);
  const broken = parts.findIndex(({ node }) => wordsIn(node).some(hasUnreadable));
  if (read.ok && broken < 0) return undefined;
  const line = parts.slice(0, broken < 0 ? parts.length : broken);
  // A line is read as a whole.
  if (broken >= 0) while (line.length > 0 && line.at(-1)?.operator !== '\n') line.pop();
  return line.map(({ node }) => node);
}

/** What stands in `$( )` is read with the line it is in, and what stands in backquotes only when it is carried out. */
const hasUnreadable = ({ raw, substitutions }: ShellWord): boolean => substitutions.some((inner) => {
  if (!raw.includes(`$(${inner})`)) return false;
  const read = parseCommandASTBounded(inner);
  return read.ok ? read.ast !== null && wordsIn(read.ast).some(hasUnreadable) : read.reason === 'truncated';
});

function readParsed(
  asWritten: Plain, { ast, text, comments }: { readonly ast: ShellNode; readonly text: string; readonly comments: readonly Comment[] },
  cwd: string | undefined, values: ReadonlyMap<string, string>, depth: number, room: Reading['room'],
): Plain {
  let isTaken: ((name: string) => boolean) | undefined;
  let changesFolder: boolean | undefined;
  const words = { text, named: new Map<string, number>() };
  const r: Reading = {
    ...words,
    namedOnce: new Map(),
    changesFolder: () => (changesFolder ??= /\b(?:cd|pushd|popd)\b/.test(text)),
    edits: new Map(),
    bodies: [],
    inner: [],
    values: new Map([...values].filter(([name]) => timesNamed(name, words) === 0)),
    loopNames: new Set(),
    cwd: timesNamed('PWD', words) === 0 ? cwd : undefined,
    folder: cwd,
    asWritten: false,
    room,
    isTaken: (name) => (isTaken ??= takenNames(ast, text))(name),
    functions: new Set(functionsIn(ast)),
  };
  if (NAMES_ITSELF_RE.test(text) && r.isTaken(ITSELF)) return asWritten;
  readNode(ast, r, false);
  const edits = [
    ...comments.map(({ at, end }) => ({ at, raw: text.slice(at, end), put: '' })),
    ...Array.from(r.edits, ([word, put]) => ({ at: word.at ?? -1, raw: word.raw, put })),
    ...r.bodies.map(({ at, raw }) => ({ at, raw, put: 'x\n' })),
  ].sort((a, b) => a.at - b.at);
  if (r.asWritten || (edits.length === 0 && r.inner.length === 0)) return asWritten;
  let out = '';
  let from = 0;
  for (const { at, raw, put } of edits) {
    if (at < from || !text.startsWith(raw, at)) return asWritten;
    out += text.slice(from, at) + put;
    from = at + raw.length;
  }
  out += text.slice(from);
  return { text: out, inner: r.inner.map((inner) => readText(inner, r.cwd, r.values, depth + 1, room)) };
}

const NAMED_RE = /(?<![\w${])[A-Za-z_]\w*/g;
/** So many names are each looked for by themselves. That is far quicker than to count all words. */
const FEW_NAMES = 16;

/** How often a command names a variable other than to use its value: to set it, to `read` into it, to unset it. */
function timesNamed(name: string, { text, named }: Pick<Reading, 'text' | 'named'>): number {
  const known = named.get(name);
  if (known !== undefined || named.has('')) return known ?? 0;
  if (named.size >= FEW_NAMES) {
    named.clear();
    for (const [word] of text.matchAll(NAMED_RE)) named.set(word, (named.get(word) ?? 0) + 1);
    named.set('', 0);
    return named.get(name) ?? 0;
  }
  let times = 0;
  for (let at = text.indexOf(name); at >= 0 && name !== ''; at = text.indexOf(name, at + name.length)) {
    if (!/[\w${]/.test(text[at - 1] ?? '') && !/\w/.test(text[at + name.length] ?? '')) times += 1;
  }
  named.set(name, times);
  return times;
}

const now = (word: ShellWord, r: Reading): string => r.edits.get(word) ?? word.raw;

function put(word: ShellWord, text: string, r: Reading): void {
  if (text !== now(word, r)) r.edits.set(word, text);
}

/** What is set inside does not hold after it. */
function scoped(r: Reading, read: () => void): void {
  const before = new Map(r.values);
  read();
  r.values = before;
}

/** What these are given is read here. A function of that name can do something else with it. */
const READ_BY_NAME_RE = /^(?:git|gh|glab|bun|npx|bunx|pytest|vitest|jest|mocha|[ef]?grep|rg|ag|echo|printf|cat|xargs|cd|pushd|popd|export|env|source|\.|read|date|pwd|seq|find|fd|ls|sort|uniq|head|tail|column|cut|less|more|nl|tee|tr|wc)$/;

/** `piped`: what the command prints goes to another program. */
function readNode(node: ShellNode, r: Reading, piped: boolean): void {
  if (node.kind === 'command') {
    readCommand(node, r, piped);
  } else if (node.kind === 'list') {
    let before: string | undefined;
    let certain = r.values;
    for (const { node: item, operator } of node.items) {
      // What was set after `&&` holds for the rest of that chain only.
      if (before !== '&&') r.values = new Map(certain);
      if (operator === '&') scoped(r, () => readNode(item, r, piped));
      else readNode(item, r, piped);
      if (before !== '&&' && before !== '||') certain = new Map(r.values);
      before = operator;
    }
    r.values = certain;
  } else if (node.kind === 'pipeline') {
    node.commands.forEach((part, i) => scoped(r, () => {
      const goesOn = piped || !node.commands.slice(i + 1).every((next) => next.kind === 'command' && leavesItText(next, r));
      const names = i > 0 && listsProjectFiles(node.commands.slice(0, i), r);
      if (names && part.kind === 'command' && part.words[0]?.raw === 'xargs') return readXargs(part, r, goesOn);
      if (names && part.kind === 'compound' && part.keyword === 'while') readNamesInto(part.body[0], r);
      readNode(part, r, goesOn);
    }));
  } else if (node.kind === 'compound') {
    const { name } = node;
    if (node.keyword === 'function' && (name === undefined || READ_BY_NAME_RE.test(name))) r.asWritten = true;
    if (r.changesFolder()) r.cwd = undefined;
    if (node.keyword === '[[' || node.keyword === 'case') setSentencesAside(node.headerWords ?? [], r);
    const goesOn = piped || node.redirects.length > 0 || (node.keyword === 'function' && r.isTaken(name ?? ''));
    scoped(r, () => {
      if (node.keyword === 'for') readLoopHeader(node.headerWords ?? [], r);
      for (const part of node.body) scoped(r, () => readNode(part, r, goesOn));
    });
  } else {
    scoped(r, () => readNode(node.body, r, piped || node.redirects.length > 0));
  }
}

function readCommand(node: CommandNode, r: Reading, piped: boolean): void {
  for (const word of [...node.assignments, ...node.words, ...node.redirects.map((redirect) => redirect.target)]) {
    const isProgram = word === node.words[0];
    put(word, fill(word.raw, r, (name) => (isProgram && r.loopNames.has(name) ? undefined : r.values.get(name))), r);
  }
  const program = node.words[0] ? now(node.words[0], r) : undefined;
  if (program !== undefined && REDEFINES.has(program)) r.asWritten = true;
  if (program === 'source' || program === '.') r.values.clear();
  if (program === 'cd' || program === 'pushd' || program === 'popd') {
    const to = parseShellWord(node.words[1] ? now(node.words[1], r) : '').value;
    r.folder = r.folder !== undefined && program !== 'popd' && /^[\w./]/.test(to) && PLAIN_VALUE_RE.test(to) ? resolve(r.folder, to) : undefined;
    r.cwd = undefined;
  }
  if (program === undefined || program === 'export' || program === 'env') {
    for (const word of [...node.assignments, ...node.words.slice(1)]) learn(word, program !== 'env', r);
  } else {
    for (const word of node.assignments) learn(word, false, r);
  }
  readArguments(node, node.words, r, piped);
}

/** Note what an assignment leaves in its variable. The project's own tools first in PATH change nothing. */
function learn(word: ShellWord, stays: boolean, r: Reading): void {
  const text = now(word, r);
  const tools = /^PATH="?(.*?)\/?node_modules\/\.bin\/?:\$(?:PATH|\{PATH\})"?$/.exec(text);
  if (tools && (tools[1] === '' || tools[1] === '.' || (r.cwd !== undefined && tools[1] === r.cwd))) {
    put(word, 'x=x', r);
    return;
  }
  const [, name, value] = /^([A-Za-z_]\w*)=([\s\S]*)$/.exec(parseShellWord(text).value) ?? [];
  if (!stays || name === undefined || value === undefined) return;
  if (PLAIN_VALUE_RE.test(value) && timesNamed(name, r) === 1) r.values.set(name, value);
  else r.values.delete(name);
}

/** One piece of a word: plain characters, an escaped one, a `$'…'` text, a variable, or a single character. */
const PIECE_RE = /[^\\'"$]+|\\[\s\S]|\$'[^'\\]*(?:\\[\s\S][^'\\]*)*'|\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))|[\s\S]/y;

/** A word with what is known about its variables and lookups put in. */
function fill(raw: string, r: Reading, valueOf: (name: string) => string | undefined): string {
  if (!raw.includes('$')) return raw;
  let out = '';
  let quoted = false;
  for (let at = 0; at < raw.length;) {
    PIECE_RE.lastIndex = at;
    const [found, braced, bare] = PIECE_RE.exec(raw)!;
    let piece = found;
    let value: string | undefined;
    if (piece === '"') {
      quoted = !quoted;
    } else if (piece === "'" && !quoted) {
      const close = raw.indexOf("'", at + 1);
      piece = close < 0 ? raw.slice(at) : raw.slice(at, close + 1);
    } else if (piece === '$' && raw[at + 1] === '(') {
      const close = findDollarParenClose(raw, at + 1);
      if (close < 0) return raw;
      piece = raw.slice(at, close + 1);
      value = knownOutput(raw.slice(at + 2, close), r);
    } else {
      const name = braced ?? bare;
      if (name === 'PWD') value = r.cwd !== undefined && PLAIN_VALUE_RE.test(r.cwd) ? r.cwd : undefined;
      else if (name !== undefined) value = valueOf(name);
    }
    if (value !== undefined && (r.room.left -= value.length) < 0) {
      r.asWritten = true;
      return raw;
    }
    out += value ?? piece;
    at += piece.length;
  }
  return out;
}

const DATE_RE = /^date(?: (?:-u|--utc|-d [\w-]+|-d '[\w -]+'|\+[\w%:-]+|'\+[\w%: -]+'|"\+[\w%: -]+"))*$/;
const GIT_NAME_RE = /^git (?:branch --show-current|(?:rev-parse|symbolic-ref)(?: --(?:short|abbrev-ref|verify|quiet))* [\w@][\w@^~/.-]*|merge-base [\w@][\w@^~/.-]* [\w@][\w@^~/.-]*)$/;

/** Words with which a command can give Git another project folder than the one that is found now. */
const MOVES_REPOSITORY_RE = /\bGIT_|\bgit\s[^;&|\n]*\b(?:init|config)\b|(?:^|[\s'"=(])[\w./~-]*\.git(?![\w.-])/;

/** The folder of the repository that `cwd` is in, or nothing when Git could take another one. */
const repositoryTop = lookAtDisk('repository top', (cwd): string | undefined => {
  try {
    for (let folder = cwd; ; folder = dirname(folder)) {
      const dotGit = join(folder, '.git');
      const isPointer = statSync(dotGit, { throwIfNoEntry: false })?.isFile();
      if (isPointer || isGitDir(dotGit)) {
        const pointer = isPointer ? /^gitdir: (.+)$/m.exec(readFileSync(dotGit, 'utf8'))?.[1] : '.git';
        const git = pointer === undefined ? undefined : resolve(folder, pointer);
        if (git === undefined || !isGitDir(git)) return undefined;
        const config = existsSync(join(git, 'config')) ? readFileSync(join(git, 'config'), 'utf8') : '';
        const top = /^\s*worktree\s*=\s*"?([^"\n]*?)"?\s*$/im.exec(config)?.[1];
        return /^\s*\[include/im.test(config) || (top !== undefined && resolve(git, top) !== folder) ? undefined : folder;
      }
      // In a Git folder there is no top to name, and Git looks no further.
      if (dirname(folder) === folder || isGitDir(folder)) return undefined;
    }
  } catch {
    return undefined;
  }
});

/** What a `$(…)` prints, or `x` for a date or for the name git has for a branch or a commit. */
function knownOutput(call: string, { cwd, text }: Reading): string | undefined {
  const words = call.trim().replace(/\s+/g, ' ').replace(/ 2> ?\/dev\/null$/, '');
  if (DATE_RE.test(words) || GIT_NAME_RE.test(words)) return 'x';
  if (cwd === undefined || !PLAIN_VALUE_RE.test(cwd)) return undefined;
  if (/^pwd(?: -P)?$/.test(words)) return cwd;
  return words === 'git rev-parse --show-toplevel' && !MOVES_REPOSITORY_RE.test(text) ? repositoryTop(cwd) : undefined;
}

const GIT_MESSAGE_RE = /^(?:commit|tag|merge|stash|notes|commit-tree)$/;
const GIT_TEXT_RE = /^--(?:author|date|since|until|after|before|grep)$/;
const GIT_NAMES_RE = /^(?:commit|tag|merge|push|pull|fetch|checkout|switch|branch|log|show|diff|rev-parse|rev-list|merge-base|cherry-pick|revert|reset|rebase|describe|shortlog|ls-remote)$/;
/** Options whose value is a program or a file. */
const NOT_A_NAME_RE = /^(?:-[xoF]|--(?:receive-pack|upload-pack|exec|output|template|file|body-file|git-dir|work-tree|ext-diff))(?:=|$)/;
const HOSTED_TEXT_RE = /^(?:--(?:title|body|notes|search|description|message)|-[tbnSdm])$/;
const TEST_NAME_RE = /^(?:-k|-t|-g|--grep|--testNamePattern|--test-name-pattern)$/;
/** What is sent to another computer. A value that begins with an `@` names a file. */
const SENT_TEXT_RE = /^(?:-[dHA]|--(?:data(?:-ascii|-binary|-raw|-urlencode)?|json|header|user-agent|post-data|body-data))$/;

function readArguments(node: CommandNode, given: readonly ShellWord[], r: Reading, piped: boolean): void {
  const words = startedWords(given, r);
  const raw = (i: number): string => (words[i] ? now(words[i]!, r) : '');
  const program = raw(0);
  const at = program === 'npx' || program === 'bunx' ? 1 : 0;
  let sub = 1;
  while (program === 'git' && raw(sub).startsWith('-')) sub += /^-[cC]$/.test(raw(sub)) ? 2 : 1;
  if (program === 'git') {
    const message = GIT_MESSAGE_RE.test(raw(sub));
    const looksFor = /^(?:log|diff|show|rev-list)$/.test(raw(sub));
    setTextAside(words, sub + 1, r, (option) =>
      GIT_TEXT_RE.test(option) || (message && (option === '--message' || /^-[a-ln-z]*m$/.test(option))) || (looksFor && /^-[SG]$/.test(option)));
    if (raw(sub) === 'grep') setPatternAside(words.slice(sub), SEARCH_VALUES['grep']!, r);
    if (GIT_NAMES_RE.test(raw(sub))) fillNames(words, sub + 1, r);
  } else if ((program === 'gh' || program === 'glab') && /^(?:pr|mr|issue|release|run)$/.test(raw(1))) {
    setTextAside(words, 2, r, (option) => HOSTED_TEXT_RE.test(option));
    // What `release create` and `release upload` are given are files.
    if (raw(1) !== 'release') fillNames(words, 2, r);
  } else if (/^(?:pytest|vitest|jest|mocha)$/.test(raw(at)) || (program === 'bun' && raw(1) === 'test')) {
    setTextAside(words, at + 1, r, (option) => TEST_NAME_RE.test(option));
  } else if (Object.hasOwn(SEARCH_VALUES, program)) {
    setPatternAside(words, SEARCH_VALUES[program]!, r);
  } else if (program !== undefined && !r.functions.has(program)) {
    readOthersArguments(program, words, r);
    if (/^(?:find|fd|xargs)$/.test(program)) searchForEach(words, r);
  }
  if (piped || !printsOnlyText(node, r)) return;
  const textAt = r.functions.has(program) ? undefined : shellTextAt(words.map((word) => now(word, r)));
  if (textAt !== undefined) readInnerShell(words.slice(textAt), program === 'ssh' ? undefined : r.folder, r);
  if (program === 'echo' || (program === 'printf' && raw(1) !== '-v')) {
    for (const word of words.slice(1)) put(word, parseShellWord(now(word, r)).built ? withoutText(now(word, r)) : 'x', r);
  } else if (Object.hasOwn(LOOKS_UP, program) && !r.functions.has(program)) {
    setNamesAside(words.slice(1), LOOKS_UP[program]!, r);
  } else if (TAKES_NAMES_RE.test(HAS_COMMANDS_RE.test(program) ? `${program} ${raw(sub)}` : program) && !r.functions.has(program)) {
    for (const word of words.slice(1)) {
      if (/^(["']?)(?!-)[\w.+@/~-]*\bmkfs\b[\w.+@/-]*\1$/.test(now(word, r))) put(word, now(word, r).replaceAll('mkfs', 'x'), r);
    }
  }
  setBodyAside(node, words, given === node.words, r);
}

/** The words from the program on that gets to work, without `sudo`, `timeout 5` or `docker exec web` in front of it. */
function startedWords(words: readonly ShellWord[], r: Reading): readonly ShellWord[] {
  const texts = words.map((word) => now(word, r));
  const at = startsAt(texts);
  return at === 0 || texts.slice(0, at).some((text) => r.functions.has(text)) ? words : words.slice(at);
}

/** These say where a program is or what it is for, and run nothing. With an option other than these they can. */
const LOOKS_UP: Readonly<Record<string, RegExp>> = {
  which: /^(?:-[as]|--all)$/, whereis: /^-[bmsu]+$/, type: /^-[afptP]+$/, command: /^-p?[vV]$/, hash: /^(?!)/,
  man: /^(?:-[akfwK]|--(?:all|apropos|whatis|where|path))$/, whatis: /^-[\w-]+$/, apropos: /^-[\w-]+$/,
};

/** What these are given are names of files, branches and of what is to be built, which they don't run: `ls /sbin/mkfs.ext4`, `make mkfs`. */
const TAKES_NAMES_RE = /^(?:cat|cd|clang(?:\+\+)?|diff|file|[cg]\+\+|g?cc|head|less|ls|make|mkdir|more|nano|ninja|n?vim?|pushd|rm|rmdir|stat|tail|touch|wc|git (?:add|blame|branch|checkout|cherry-pick|diff|fetch|log|ls-files|merge|mv|pull|push|rebase|reset|restore|rm|show|status|switch|tag|worktree)|go (?:build|test|vet)|cargo (?:build|check|clippy|test)|(?:bun|npm|pnpm|yarn) (?:run|test)|(?:docker|podman) build)$/;
/** With these the word behind them tells what they do. */
const HAS_COMMANDS_RE = /^(?:git|go|cargo|bun|npm|pnpm|yarn|docker|podman)$/;

/** Put `x` for each name of a program. One with a slash names a file, which `man` would show. */
function setNamesAside(words: readonly ShellWord[], options: RegExp, r: Reading): void {
  const texts = words.map((word) => now(word, r));
  if (texts.some((text) => text.startsWith('-') && !options.test(text))) return;
  words.forEach((word, i) => {
    if (/^[\w.+:@-]+$/.test(texts[i]!) && !texts[i]!.startsWith('-')) put(word, 'x', r);
  });
}

/** `"~"`, `\~` and `'$HOME'` are names of files like any other. */
const NAMED_LIKE_HOME_RE = /^(?:["'\\]~|(?:'|"?\\)\$(?:HOME\b|\{HOME\}))/;

/** What these programs are given and never run: something to compare, to send, to show or to look for. */
function readOthersArguments(program: string, words: readonly ShellWord[], r: Reading): void {
  if (/^(?:rm|rmdir|unlink|shred|chmod|find)$/.test(program)) {
    for (const word of words.slice(1)) if (NAMED_LIKE_HOME_RE.test(now(word, r))) put(word, `./${now(word, r)}`, r);
  } else if (program === '[' || program === 'test' || program === 'notify-send' || program === 'logger') {
    setSentencesAside(words.slice(1), r);
  } else if (program === 'curl' || program === 'wget') {
    setTextAside(words, 1, r,
      (option) => SENT_TEXT_RE.test(option) && (program === 'curl' || option.startsWith('--')),
      (value) => /^["']?[\w.-]*@/.test(value));
  } else if (program === 'jq') {
    words.forEach((word, i) => {
      if (/^--arg(?:json)?$/.test(now(word, r)) && words[i + 2]) setAside(words[i + 2]!, r);
    });
  } else if ((program === 'pgrep' || program === 'pkill') && words.length > 1 && !now(words.at(-1)!, r).startsWith('-')) {
    setAside(words.at(-1)!, r);
  }
}

/** Put `x` for each quoted word of several words. Behind an option such as `-f` it names a file. */
function setSentencesAside(words: readonly ShellWord[], r: Reading): void {
  words.forEach((word, i) => {
    if (word.at !== undefined && /\s/.test(word.value) && !/^-\w$/.test(words[i - 1]?.raw ?? '')) setAside(word, r);
  });
}

/** `bash -c '…'` and `ssh host '…'`: the command in it is read like this one. It knows no variables of this shell. */
function readInnerShell(words: readonly ShellWord[], folder: string | undefined, r: Reading): void {
  const [first, ...others] = words;
  const read = words.map((word) => parseShellWord(now(word, r)));
  if (!first || read.some((word) => word.built || word.hasUnquotedGlob || word.hasUnquotedBrace || word.substitutions.length > 0)) return;
  const text = read.map(({ value }) => value).join(' ');
  const inner = readText(text, folder, new Map(), 1, r.room);
  if (inner === text || writesForOutside(text, r)) return;
  put(first, `'${inner.replaceAll("'", "'\\''")}'`, r);
  for (const word of others) put(word, '', r);
}

/** Whether an inner command writes a file that is named outside of it too, where it can be run. */
const writesForOutside = (inner: string, { text }: Reading): boolean =>
  [...inner.matchAll(/(?:>|\btee\b(?:\s+-\w+)*)\s*(?!\/dev\/)([\w./~-]+)/g)].some(([, file = '']) => text.split(basename(file)).length > inner.split(basename(file)).length);

/** Whether a program only shows what a pipe brings it, or writes it to a file nothing else in the command names. */
function leavesItText(node: CommandNode, r: Reading): boolean {
  const [program, ...args] = startedWords(node.words, r);
  return onlyShows(node, (name) => r.functions.has(name)) && printsOnlyText(node, r)
    && (program?.raw !== 'tee' || args.every(({ raw }) => raw.startsWith('-') || isNamedOnce(raw, r)));
}

const isNamedOnce = (file: string, r: Reading): boolean => file.startsWith('/dev/') || standsOnce(basename(file), r);

function standsOnce(name: string, { text, namedOnce }: Reading): boolean {
  const known = namedOnce.get(name);
  if (known !== undefined) return known;
  const at = text.indexOf(name);
  const isOnce = at >= 0 && text.indexOf(name, at + name.length) < 0;
  namedOnce.set(name, isOnce);
  return isOnce;
}

/** A text in double quotes with its variables and commands, and `x` for all else in it. */
function withoutText(raw: string): string {
  if (!/^"[^]*"$/.test(raw) || raw.includes('`') || raw.includes('$[')) return raw;
  let out = '"';
  for (let at = 1; at < raw.length - 1;) {
    if (raw[at] === '\\') {
      at += 2;
    } else if (raw[at] === '"') {
      return raw;
    } else if (raw[at] === '$' && raw[at + 1] === '(') {
      const close = findDollarParenClose(raw, at + 1);
      if (close < 0) return raw;
      out += raw.slice(at, close + 1);
      at = close + 1;
      continue;
    } else if (raw[at] === '$') {
      const [name] = /^\$(?:\{[\w@*#?!-]+\}|\w+|[@*#?!-])/.exec(raw.slice(at, at + 200)) ?? [];
      if (name === undefined) return raw;
      out += name;
      at += name.length;
      continue;
    } else {
      at += 1;
    }
    if (!out.endsWith('x ')) out += 'x ';
  }
  return `${out.trimEnd()}"`;
}

/** Put `x` for the value of each option that `takes` accepts: `-m text`, `--message=text`. One that is a file stays. */
function setTextAside(
  words: readonly ShellWord[], from: number, r: Reading, takes: (option: string) => boolean, isFile: (value: string) => boolean = () => false,
): void {
  for (let i = from; i < words.length; i += 1) {
    const text = now(words[i]!, r);
    if (text === '--') return;
    const joined = /^(--[\w-]+)=/.exec(text)?.[1];
    if (joined !== undefined) {
      if (takes(joined) && !isFile(text.slice(joined.length + 1))) setAside(words[i]!, r, `${joined}=`);
    } else if (takes(text) && words[i + 1]) {
      i += 1;
      if (!isFile(now(words[i]!, r))) setAside(words[i]!, r);
    }
  }
}

/** Put `x` for a word that is only text. The commands that make the text are kept, to be read on their own. */
function setAside(word: ShellWord, r: Reading, option = ''): void {
  const text = now(word, r);
  const read = parseShellWord(text);
  // The shell makes several words of an unquoted value or pattern, and one of them could be an option.
  const unquoted = text.replace(/"[^"\\]*(?:\\[\s\S][^"\\]*)*"|'[^']*'/g, '');
  if (read.hasUnquotedGlob || read.hasUnquotedBrace || read.currentShellSubstitutions?.length || (read.built && /[$`]/.test(unquoted))) {
    return;
  }
  r.inner.push(...read.substitutions.filter((call) => !isHereText(call)));
  put(word, `${option}x`, r);
}

/** `cat <<'EOF'` with nothing after its text. */
function isHereText(call: string): boolean {
  const [, quote, end, body] = /^\s*cat[ \t]*<<-?[ \t]*(['"]?)(\w+)\1[ \t]*\n([\s\S]*)\n[ \t]*\2\s*$/.exec(call) ?? [];
  if (end === undefined || body === undefined) return false;
  return (quote !== '' || !/\$\(|`/.test(body)) && !body.split('\n').some((line) => line.trim() === end);
}

/** Put `x` for a variable the command doesn't set, where a program takes the name of a branch, a commit or a number. */
function fillNames(words: readonly ShellWord[], from: number, r: Reading): void {
  for (let i = from; i < words.length; i += 1) {
    const text = now(words[i]!, r);
    const option = NOT_A_NAME_RE.exec(text)?.[0];
    if (option === undefined) put(words[i]!, fill(text, r, (name) => (timesNamed(name, r) === 0 ? 'x' : undefined)), r);
    else if (!option.endsWith('=')) i += 1;
  }
}

/** The short options of each search program that take a value. */
const SEARCH_VALUES: Readonly<Record<string, string>> = {
  grep: 'ABCmdD', egrep: 'ABCmdD', fgrep: 'ABCmdD', rg: 'ABCmgtTjMrEd', ag: 'ABCGmp',
};
const SEARCH_LONG_RE = /^--(?:[\w-]+=[\s\S]*|recursive|line-number|ignore-case|files-with-matches|files-without-match|count|invert-match|word-regexp|line-regexp|extended-regexp|fixed-strings|perl-regexp|only-matching|with-filename|no-filename|quiet|no-messages|hidden|no-ignore|no-heading|heading|smart-case|multiline|color)$/;

/** Put `x` for what `grep` and its like look for. Anything else that could be a file is left as it stands. */
function setPatternAside(words: readonly ShellWord[], takesValue: string, r: Reading): void {
  const texts = words.map((word) => now(word, r));
  if (texts.some((text) => /^(?:-\w*f|--(?:file|files|pre|ignore-file))(?:=|$)/.test(text))) return;
  if (texts.some((text) => /^(?:-\w*e|--regexp(?:=[\s\S]*)?)$/.test(text))) {
    setTextAside(words, 1, r, (option) => option === '--regexp' || /^-\w*e$/.test(option));
    return;
  }
  let at = 1;
  while (texts[at]?.startsWith('-') && texts[at] !== '--') {
    const text = texts[at]!;
    if (text.startsWith('--') ? !SEARCH_LONG_RE.test(text) : !/^-\w+$/.test(text)) return;
    at += !text.startsWith('--') && takesValue.includes(text.at(-1)!) ? 2 : 1;
  }
  if (texts[at] === '--') at += 1;
  if (words[at]) setAside(words[at]!, r);
}

/** `find . -exec grep … {} +` and `xargs grep …` look for it in each file. */
function searchForEach(words: readonly ShellWord[], r: Reading): void {
  for (const [from, to] of startedForEach(words.map((word) => now(word, r)))) {
    const started = startedWords(words.slice(from, to), r);
    const program = started[0] ? now(started[0], r) : '';
    if (Object.hasOwn(SEARCH_VALUES, program)) setPatternAside(started, SEARCH_VALUES[program]!, r);
  }
}

/** Whether what the command prints is shown, or written to a file nothing else in the command names. */
function printsOnlyText(node: CommandNode, r: Reading): boolean {
  return node.redirects.every(({ operator, target }) => {
    if (operator.includes('<<')) return true;
    const file = now(target, r);
    if (operator.endsWith('>&')) return /^[12]$/.test(file);
    return /^(?:1|2|&)?>>?$/.test(operator) && /^[\w./-]+$/.test(file)
      && (file === '/dev/null' || standsOnce(basename(file), r));
  });
}

/** Put `x` for a here-document or a `<<<` text that is a message, or that a program such as `cat` or `wc` only shows or writes to a file. */
function setBodyAside(node: CommandNode, words: readonly ShellWord[], isWhole: boolean, r: Reading): void {
  const { operator, target } = node.redirects.find((redirect) => redirect.operator.includes('<<')) ?? {};
  const isWord = operator?.endsWith('<<<');
  const body = target?.quotedHeredocBodies?.[0] ?? target?.heredocBodies?.[0];
  if (!target || (!isWord && (target.at === undefined || body === undefined || (!target.quotedHeredocBodies && /\$\(|`/.test(body))))) return;
  const texts = words.map((word) => now(word, r));
  const takesText = texts.join(' ') === 'cat' || (isWhole && leavesItText(node, r))
    || /^(?:git|gh|glab)$/.test(texts[0] ?? '')
      && texts.some((text, i) => /^(?:-F|--(?:file|body-file|notes-file)=)-$/.test(text)
        || (/^(?:-F|--(?:file|body-file|notes-file))$/.test(text) && texts[i + 1] === '-'));
  if (!takesText) return;
  if (isWord) setAside(target, r);
  else r.bodies.push({ at: r.text.indexOf(`\n${body}`, target.at) + 1, raw: body! });
}

/** Whether a pipe hands on names of files in this project, as git, `find` and the search programs list them. */
function listsProjectFiles(parts: readonly ShellNode[], r: Reading): boolean {
  return parts.every((part, i) => {
    if (part.kind !== 'command' || part.assignments.length > 0) return false;
    const [program, ...args] = part.words.map((word) => now(word, r));
    const operands = args.filter((arg) => !arg.startsWith('-'));
    if (i > 0) {
      return program === 'grep' ? operands.length === 1 : /^(?:sort|uniq|head|tail)$/.test(program ?? '') && operands.every((arg) => /^\d+$/.test(arg));
    }
    const lists = program === 'git'
      ? /^(?:ls-files|diff --name-only|grep -l)\b/.test(args.join(' '))
      : program === 'find'
        ? !args.some((arg) => /^-(?:exec|ok|delete|fprint|fls)/.test(arg))
        : (program === 'rg' || program === 'grep')
          ? args.some((arg) => /^(?:-\w*l\w*|--files|--files-with-matches)$/.test(arg))
          : program === 'ls' || program === 'fd';
    return lists && operands.every((arg) => /^(?:'[^'$~]*'|"[^"$`~\\]*"|[^$`~\\'"]+)$/.test(arg) && !/^['"]?\/|\.\./.test(arg));
  });
}

/** `… | xargs prog args` reads as `prog args x`, with `x` for the names that are handed on. */
function readXargs(node: CommandNode, r: Reading, piped: boolean): void {
  const texts = node.words.map((word) => word.raw);
  let at = 1;
  let marker: string | undefined;
  while (texts[at]?.startsWith('-')) {
    const option = /^(?:(-0|-r|-t|--null|--no-run-if-empty|-0r|-r0)|(-[nPLId])(.*))$/.exec(texts[at]!);
    if (!option) return readNode(node, r, piped);
    const value = option[2] === undefined ? undefined : option[3] || texts[at + 1];
    if (option[2] === '-I') marker = value;
    at += option[2] !== undefined && !option[3] ? 2 : 1;
  }
  const words = node.words.slice(at);
  if (words.length === 0 || (marker !== undefined && !/^[\w{}%@]+$/.test(marker))) return readNode(node, r, piped);
  node.words.slice(0, at).forEach((word) => put(word, '', r));
  if (marker !== undefined) words.forEach((word) => put(word, now(word, r).replaceAll(marker!, 'x'), r));
  readArguments(node, words, r, piped);
  if (marker === undefined) put(words.at(-1)!, `${now(words.at(-1)!, r)} x`, r);
}

/** `… | while read -r name; do`: the variable stands for the names that are handed on. */
function readNamesInto(condition: ShellNode | undefined, r: Reading): void {
  if (condition?.kind !== 'command' || condition.words[0]?.raw !== 'read') return;
  const names = condition.words.slice(1).map((word) => word.raw).filter((raw) => !/^(?:-r|-d|-rd|''|\$'\\0')$/.test(raw));
  if (names.length === 1) standsFor(names[0]!, 'x', r);
}

function standsFor(name: string, value: string, r: Reading): void {
  if (!/^[A-Za-z_]\w*$/.test(name) || timesNamed(name, r) !== 1) return;
  r.values.set(name, value);
  r.loopNames.add(name);
}

/** What stands around a variable in the paths that a command makes of it: `['keys/', '']` for `"keys/$f"`. */
function pathsWith(name: string, text: string): readonly (readonly [before: string, after: string])[] {
  const found = new Map<string, readonly [string, string]>();
  const isPart = (char: string | undefined): boolean => char !== undefined && /[\w@%+,.~/"'-]/.test(char);
  for (const { index, 0: use } of text.matchAll(new RegExp(`\\$(?:\\{${name}\\}|${name}\\b)`, 'g'))) {
    let from = index;
    while (isPart(text[from - 1])) from -= 1;
    let to = index + use.length;
    while (isPart(text[to])) to += 1;
    // Before or behind it stands something that isn't known either.
    if (/[$})`]/.test(text[from - 1] ?? '') || text[to] === '$') continue;
    const [before, after] = [text.slice(from, index), text.slice(index + use.length, to)].map((part) => part.replace(/["']/g, ''));
    found.set(`${before}\0${after}`, [before!, after!]);
  }
  return [...found.values()];
}

/** What the rules look for in a path, the one first that counts for every program. */
const LOOKED_FOR: readonly ((path: string) => boolean)[] = [
  (path) => /\/\.goodvibes(?:\/|$)/.test(path) || pathMatchesSensitivePattern(path),
  (path) => pathRunsByItself(path),
];

/**
 * `for name in words`: the variable stands for one of the words, when all of them are ordinary names here. It is the first, or the
 * first with which it becomes a path that a rule looks for.
 */
function readLoopHeader(header: readonly ShellWord[], r: Reading): void {
  const [name, keyword, ...words] = header;
  const first = words[0];
  if (!name || keyword?.raw !== 'in' || !first) return;
  const call = words.length === 1 ? /^\$\(([\s\S]*)\)$/.exec(first.raw)?.[1] : undefined;
  if (call !== undefined) {
    const parsed = parseCommandASTBounded(call);
    if (!parsed.ok || !parsed.ast || parsed.endsOtherwise === 'in bash') return;
    const parts = parsed.ast.kind === 'pipeline' ? parsed.ast.commands : [parsed.ast];
    if (/^\s*seq(?: +\d+){1,3}\s*$/.test(call) || listsProjectFiles(parts, { ...r, edits: new Map() })) standsFor(name.raw, 'x', r);
    return;
  }
  const ordinary = (word: ShellWord): boolean => {
    const value = word.value.replace(/^\.\//, '');
    return !word.built && /^[\w@%+*?{][\w@%+=:,./*?[\]{}-]*$/.test(value) && !/(?:^|[/{,])\.|\.\.\/|[{,]\//.test(value)
      && !braceValues(value).isUnclear && !pathMatchesSensitivePattern(value) && !pathRunsByItself(value);
  };
  if (!words.every(ordinary)) return;
  const { folder } = r;
  const uses = folder === undefined ? [] : pathsWith(name.raw, r.text);
  const home = r.values.get('HOME') ?? homedir();
  const values = words.flatMap(({ value }) => braceValues(value).values).filter((value) => !/[*?[]/.test(value));
  /** With each word the paths that it stands in, and where they lead. */
  const paths = values.map((value) => uses.flatMap(([before, after]) => {
    const path = resolve(folder!, `${before}${value}${after}`.replace(/^~(?=\/)/, home));
    return [...new Set([path, realPathOf(path)])];
  }));
  const lookedFor = LOOKED_FOR.map((rule) => values[paths.findIndex((each) => each.some(rule))]).find((value) => value !== undefined);
  standsFor(name.raw, lookedFor ?? first.value.replace(/\{[^{}]*\}|\[[^\]]*\]|[*?]+/g, 'x'), r);
}
