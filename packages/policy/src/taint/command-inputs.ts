import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { walkShellCommand, type ShellWord, type WalkedProgram } from '../shell-ast/index.ts';
import { AUTOSSH_VALUE_FLAG_CHARS, consumeSshClusteredFlag } from '../shell-ast/ssh-recipients.ts';

/** What a command that sends something could be sending: the files and folders it names, and the text it writes itself. */

/** Their words are for the other machine; only what is piped or redirected to them is from this one. */
const REMOTE_SHELLS: ReadonlySet<string> = new Set(['ssh', 'slogin', 'autossh']);
const COPY_PROGRAMS: ReadonlySet<string> = new Set(['scp', 'rsync']);
const PUT_PROGRAMS: ReadonlySet<string> = new Set(['put', 'mput', 'reput']);
/** Given a folder, these take what is in it. */
const FOLDER_PROGRAMS: ReadonlySet<string> = new Set([...COPY_PROGRAMS, ...PUT_PROGRAMS, 'tar', 'zip']);
const SHELLS: ReadonlySet<string> = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
/** A script that sends something is not itself sent. */
const SCRIPT_RUNNERS: ReadonlySet<string> = new Set([...SHELLS, 'source', '.', 'node', 'bun', 'deno', 'python', 'python3', 'ruby', 'perl', 'php']);
const FETCHERS: ReadonlySet<string> = new Set(['curl', 'wget']);
/** What these name is written, not read. */
const OUTPUT_FLAG_RE = /^(?:-[A-Za-z]*[oODc]|--output|--output-document|--dump-header|--cookie-jar)$/;
const OUTPUT_VALUE_RE = /^(?:-[oD].|--output=|--output-document=|--dump-header=|--cookie-jar=)/;
const MAX_BATCH_BYTES = 256 * 1024;
const MAX_REMOTE_DEPTH = 3;

const bodiesOf = (program: WalkedProgram): string[] => program.redirects.flatMap((r) => [
  ...(r.operator.endsWith('<<<') ? [r.target.value] : []),
  ...(r.target.heredocBodies ?? []),
  ...(r.target.quotedHeredocBodies ?? []),
]);

/** What a program is told in its words, here-documents and here-strings. */
export function programText(program: WalkedProgram): string {
  return [program.commandText, ...bodiesOf(program)].join('\n');
}

/** What an `ssh` command runs on the other machine. */
function remoteCommand(program: WalkedProgram): string {
  const { args } = program;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--') continue;
    if (!args[i]!.startsWith('-')) return args.slice(i + 1).join(' ');
    if (consumeSshClusteredFlag(args[i]!, args[i + 1], AUTOSSH_VALUE_FLAG_CHARS).consumedNext) i += 1;
  }
  return '';
}

/**
 * The text a program writes or passes on. A command run on another machine counts for what it writes there, not for
 * being a command: those are copied from instructions all the time, there as here.
 */
function writtenText(program: WalkedProgram, depth = 0): string[] {
  if (depth > MAX_REMOTE_DEPTH) return [];
  if (program.program === 'echo' || program.program === 'printf') return [program.args.join(' '), ...bodiesOf(program)];
  const written = (command: string): string[] =>
    walkShellCommand(command, { cwd: program.cwd, readScripts: false }).programs.flatMap((p) => writtenText(p, depth + 1));
  const isShell = (p: WalkedProgram): boolean => SHELLS.has(p.program);
  if (isShell(program)) return bodiesOf(program).flatMap(written);
  if (!REMOTE_SHELLS.has(program.program)) return bodiesOf(program);
  const remote = remoteCommand(program);
  const runsInput = !remote.trim() || walkShellCommand(remote, { cwd: program.cwd, readScripts: false }).programs.some(isShell);
  return [...written(remote), ...(runsInput ? bodiesOf(program).flatMap(written) : bodiesOf(program))];
}

/** The text that goes to another machine: what `ssh` is given, and what the rest of the command writes when it is piped there. */
export function textSentOverSsh(programs: readonly WalkedProgram[]): string {
  const remote = programs.filter((p) => REMOTE_SHELLS.has(p.program));
  return (remote.some((p) => p.hasPipedStdin) ? programs : remote).flatMap((p) => writtenText(p)).join('\n');
}

const inputRedirects = (program: WalkedProgram): ShellWord[] =>
  program.redirects.filter((r) => r.operator.replace(/^\d+/, '') === '<').map((r) => r.target);

const isRemotePlace = (word: ShellWord): boolean => /^(?:[a-z]+:\/\/|(?!-)[^\s:]+:)/i.test(word.value);

/** The words that can name something a program reads on this machine. */
function inputWords(program: WalkedProgram): readonly ShellWord[] {
  const redirected = inputRedirects(program);
  const words = program.words.slice(1);
  if (REMOTE_SHELLS.has(program.program)) return redirected;
  if (COPY_PROGRAMS.has(program.program)) {
    // What comes before the other machine goes there; what comes after it is where a copy from there goes.
    const there = words.findLastIndex(isRemotePlace);
    return [...redirected, ...(there >= 0 || !words.some((w) => w.built) ? words.slice(0, Math.max(0, there)) : words)];
  }
  const script = SCRIPT_RUNNERS.has(program.program) ? words.findIndex((w) => !w.value.startsWith('-')) : -1;
  const isWritten = (word: ShellWord, i: number): boolean => FETCHERS.has(program.program)
    && (OUTPUT_VALUE_RE.test(word.value) || (i > 0 && OUTPUT_FLAG_RE.test(words[i - 1]!.value)));
  return [...redirected, ...words.filter((word, i) => i !== script && !isWritten(word, i))];
}

/** The names a word can hold: `notes.txt`, `@notes.txt`, `file=@notes.txt;type=text/plain`, `--body-file=notes.txt`, `-Tnotes.txt`. */
function namesIn(value: string): string[] {
  const names = [value];
  const at = value.indexOf('@');
  if (at >= 0) names.push(value.slice(at + 1));
  const equals = value.indexOf('=');
  if (equals >= 0) names.push(value.slice(equals + 1));
  if (/^-[A-Za-z]./.test(value)) names.push(value.slice(2));
  return names
    .map((name) => name.replace(/^[@<]/, ''))
    .flatMap((name) => (name.includes(';') ? [name, name.slice(0, name.indexOf(';'))] : [name]))
    .filter((name) => name && !name.startsWith('-') && name.length <= 4_096 && !/[\n\0]/.test(name));
}

/** The upload lines of what `sftp` is told to do, in the folder each is in by then. */
function sftpUploads(text: string, cwd: string): WalkedProgram[] {
  let dir = cwd;
  const uploads: WalkedProgram[] = [];
  for (const line of text.split('\n')) {
    const program = walkShellCommand(line.trim().replace(/^[-@]+/, ''), { cwd: dir, readScripts: false }).programs[0];
    if (program?.program === 'lcd' && program.args[0]) dir = resolve(dir, program.args[0]);
    else if (program && PUT_PROGRAMS.has(program.program)) uploads.push(program);
  }
  return uploads;
}

function readBatch(path: string): string {
  try {
    const info = statSync(path);
    return info.isFile() && info.size <= MAX_BATCH_BYTES ? readFileSync(path, 'utf8') : '';
  } catch {
    return '';
  }
}

/** The uploads `sftp` is told in a here-document, a file or what is piped to it. */
function uploadsOfSftp(programs: readonly WalkedProgram[]): WalkedProgram[] {
  return programs.filter((p) => p.program === 'sftp').flatMap((sftp) => {
    const batches = inputRedirects(sftp).map((w) => w.value);
    sftp.args.forEach((arg, i) => {
      if (!arg.startsWith('-b')) return;
      const batch = arg.slice(2) || sftp.args[i + 1];
      if (batch) batches.push(batch);
    });
    const told = [
      ...bodiesOf(sftp),
      ...batches.map((path) => readBatch(resolve(sftp.cwd, path))),
      ...(sftp.hasPipedStdin ? programs.filter((p) => p !== sftp).flatMap((p) => writtenText(p)).map((t) => t.replaceAll('\\n', '\n')) : []),
    ];
    return told.flatMap((text) => sftpUploads(text, sftp.cwd));
  });
}

/** What a copy is told to leave out: `--exclude notes`, `--exclude=*.md`. */
function splitExcludes(words: readonly ShellWord[]): { readonly words: readonly ShellWord[]; readonly excludes: readonly string[] } {
  const excludes: string[] = [];
  const rest = words.filter((word, i) => {
    const excluded = word.value.startsWith('--exclude=')
      ? word.value.slice('--exclude='.length)
      : i > 0 && words[i - 1]!.value === '--exclude' ? word.value : undefined;
    if (excluded === undefined) return true;
    excludes.push(excluded.replace(/\/+$/, '').replace(/^\.\//, ''));
    return false;
  });
  return { words: rest, excludes };
}

export interface NamedInput {
  /** As the command has it. */
  readonly name: string;
  readonly path: string;
  readonly hasGlob: boolean;
  /** What is left out of a folder, or undefined when a folder by this name is not gone into. */
  readonly folderExcludes?: readonly string[] | undefined;
}

/** What these programs name on this machine, whether or not it is there. */
export function namedInputs(
  programs: readonly WalkedProgram[],
  assignments: readonly string[],
  cwd: string,
): NamedInput[] {
  const values = new Map(assignments.map((a): [string, string] => [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)]));
  const fillIn = (value: string): string => value.replace(/\$(?:\{(\w+)\}|(\w+))/g, (all, braced: string | undefined, plain: string | undefined) => {
    const name = braced ?? plain ?? '';
    return values.get(name) ?? (name === 'HOME' ? homedir() : all);
  });
  return [...programs, ...uploadsOfSftp(programs)].flatMap((program) => {
    const { words } = splitExcludes(inputWords(program));
    const { excludes } = splitExcludes(program.words);
    return words.flatMap((word) => namesIn(word.built ? fillIn(word.value) : word.value).flatMap((name) => {
      const expanded = name.startsWith('~/') ? join(homedir(), name.slice(2)) : name;
      return [...new Set([program.cwd, cwd])].map((dir) => ({
        name,
        path: resolve(dir, expanded),
        hasGlob: word.hasUnquotedGlob === true,
        ...(FOLDER_PROGRAMS.has(program.program) ? { folderExcludes: excludes } : {}),
      }));
    }));
  });
}
