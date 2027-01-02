/** Where what a command prints goes: only to be seen, or to something that can carry it out. */

import type { ShellNode, ShellRedirect } from './parser.ts';
import { startsAt } from './started-program.ts';
import type { ShellWord } from './word-parser.ts';

const SHOWS_RE = /^(?:awk|b2sum|base64|cat|cksum|cmp|column|comm|cut|diff|expand|[ef]?grep|fmt|fold|head|hexdump|iconv|jq|less|md5sum|more|nl|od|paste|rev|rg|sed|sha\d+sum|sort|strings|tac|tail|tee|tr|unexpand|uniq|wc|xxd)$/;
const SHOWN_FILE_RE = /^(?:\/dev\/(?:null|stderr|stdout|tty)|\/etc\/(?:motd|issue)|[\w./~-]+\.(?:log|txt|out|err|md))$/;

/** Whether what goes there is only looked at later. A file with another ending could be run. */
export const isOnlyShownAt = ({ operator, target }: ShellRedirect): boolean =>
  !operator.includes('>') || (/>&$/.test(operator) && /^[12]$/.test(target.raw)) || SHOWN_FILE_RE.test(target.raw);

/** Whether a program only shows what a pipe brings it. */
export function onlyShows(node: ShellNode, isRedefined: (name: string) => boolean = () => false): boolean {
  if (node.kind !== 'command' || node.assignments.length > 0 || !node.redirects.every(isOnlyShownAt)) return false;
  const words = node.words.map(({ raw }) => raw);
  const at = startsAt(words);
  if (words.slice(0, at).some((word) => isRedefined(word) || /^[A-Za-z_]\w*=/.test(word))) return false;
  const [program = '', ...args] = words.slice(at);
  if (!SHOWS_RE.test(program) || isRedefined(program)) return false;
  if (program === 'tee') return args.every((arg) => /^-[aip]+$|^--append$/.test(arg) || SHOWN_FILE_RE.test(arg));
  // These can also write a file.
  if (/^(?:iconv|sort|uniq|xxd)$/.test(program)) return args.every((arg) => /^-\w+$/.test(arg) && !/o/.test(arg));
  if (program === 'sed') return args.every((arg) => /^-[nErsuz]+$/.test(arg) || isSedThatShows(arg));
  if (program === 'awk') return args.every((arg) => /^-F/.test(arg) || (/^'[^']*'$/.test(arg) && !/system|getline|[|>@]/.test(arg)));
  return args.every((arg) => /^'[^']*'$/.test(arg) || (!/[(`]/.test(arg) && !arg.startsWith('--pre')));
}

/** Whether it only prints, leaves out or replaces lines. Another command of `sed`, or an `e` or `w` behind `s/a/b/`, runs or writes something. */
function isSedThatShows(script: string): boolean {
  const [, commands] = /^'([^'\n{}]*)'$/.exec(script) ?? [];
  if (commands === undefined) return false;
  const [, mark, flags] = /^[\d,$]*s([/|#,:@])[^\\]*\1([gIi\d]*p?)$/.exec(commands) ?? [];
  if (mark !== undefined && flags !== undefined) return commands.split(mark).length === 4 && !commands.includes(';');
  return /^(?:[\d,$]+|\/[^/\\;]*\/)?!?[pdq=]$/.test(commands);
}

/** The names of the functions that a command defines. */
export function functionsIn(node: ShellNode): readonly string[] {
  if (node.kind === 'command') return [];
  if (node.kind === 'pipeline') return node.commands.flatMap(functionsIn);
  if (node.kind === 'list') return node.items.flatMap((item) => functionsIn(item.node));
  if (node.kind !== 'compound') return functionsIn(node.body);
  return [...(node.keyword === 'function' && node.name !== undefined ? [node.name] : []), ...node.body.flatMap(functionsIn)];
}

export function wordsIn(node: ShellNode): readonly ShellWord[] {
  if (node.kind === 'pipeline') return node.commands.flatMap(wordsIn);
  if (node.kind === 'list') return node.items.flatMap((item) => wordsIn(item.node));
  const own = node.redirects.map(({ target }) => target);
  if (node.kind === 'command') return [...own, ...node.assignments, ...node.words];
  return [...own, ...(node.kind === 'compound' ? [...node.headerWords ?? [], ...node.body.flatMap(wordsIn)] : wordsIn(node.body))];
}

interface Taken {
  /** The commands whose output something takes, and what each function does. */
  readonly texts: string[];
  readonly functions: Map<string, string>;
}

const rawOf = (words: readonly ShellWord[]): string => words.map(({ raw }) => raw).join(' ');

function collect(node: ShellNode, isTaken: boolean, found: Taken): void {
  if (node.kind === 'list') {
    for (const item of node.items) collect(item.node, isTaken, found);
    return;
  }
  if (node.kind === 'pipeline') {
    node.commands.forEach((part, i) => collect(part, isTaken || !node.commands.slice(i + 1).every((next) => onlyShows(next)), found));
    return;
  }
  const isTakenHere = isTaken || !node.redirects.every(isOnlyShownAt);
  const own = node.redirects.map(({ target }) => target);
  if (node.kind === 'command') own.push(...node.assignments, ...node.words);
  else if (node.kind === 'compound') own.push(...node.headerWords ?? []);
  for (const { substitutions, currentShellSubstitutions = [] } of own) found.texts.push(...substitutions, ...currentShellSubstitutions);
  if (node.kind === 'command') {
    if (isTakenHere) found.texts.push(rawOf(node.words));
  } else if (node.kind === 'compound') {
    if (node.keyword === 'function' && node.name !== undefined) {
      found.functions.set(node.name, `${found.functions.get(node.name) ?? ''}\n${rawOf(node.body.flatMap(wordsIn))}`);
    }
    for (const part of node.body) collect(part, isTakenHere, found);
  } else {
    collect(node.body, isTakenHere, found);
  }
}

const namesIn = (text: string): readonly string[] => text.replace(/["'\\]/g, '').split(/[\s;&|(){}`$<>=]+/);

/** Something is run whose name isn't written there: that can be any function, and the script itself. */
const RUNS_ANY_RE = /(?:^|[;&|({\n]|\b(?:(?:ba|da|z|k)?sh|env|exec|source|sudo)\s+(?:-\w+\s+)*)\s*["']?[$`]/;
export const ITSELF = '$0';
export const NAMES_ITSELF_RE = /\$\{?(?:0\b|BASH_SOURCE)/;

/** Tells of each name whether the output of what it stands for is taken by something else, also by way of another function. */
export function takenNames(ast: ShellNode, text: string): (name: string) => boolean {
  const found: Taken = { texts: [], functions: new Map() };
  collect(ast, false, found);
  if (/\bcoproc\b/.test(text) || found.texts.some((each) => RUNS_ANY_RE.test(each))) return () => true;
  const taken = new Set<string>();
  const open = found.texts.flatMap(namesIn);
  for (let name = open.pop(); name !== undefined; name = open.pop()) {
    if (taken.has(name)) continue;
    taken.add(name);
    const does = found.functions.get(name);
    if (does !== undefined) open.push(...namesIn(does));
  }
  return (name) => taken.has(name);
}
