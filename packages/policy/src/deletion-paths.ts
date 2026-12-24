/**
 * A deletion has to name what it deletes. This reads which full paths a command deletes, and sends it back
 * when it leaves that open: a wildcard, a variable, or a list made by another command.
 */

import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { isCatastrophicRmTargetPath } from './destructive-ops.ts';
import { inspectInlineCode } from './inline-code-inspection.ts';
import { walkShellCommand, type ShellWord, type WalkedProgram } from './shell-ast/index.ts';
import { consumeSshClusteredFlag, SSH_VALUE_FLAG_CHARS } from './shell-ast/ssh-recipients.ts';
import { resolvePathFollowSymlinks } from './shell-ast/walk-paths.ts';

export interface Deletions {
  /** What to tell the agent when the actual path is not named. */
  readonly refused?: string | undefined;
  /** What it deletes is the root or home folder: the never-run list refuses that in its own words. */
  readonly rootOrHome: boolean;
  /** The full paths it deletes, links followed. */
  readonly paths: readonly string[];
}

export interface DeletionRequest {
  readonly commands: readonly string[];
  readonly inlineCode: readonly string[];
  readonly rawInput?: Readonly<Record<string, unknown>> | undefined;
  readonly cwd: string;
}

const DELETERS: ReadonlySet<string> = new Set(['rm', 'rmdir', 'unlink', 'shred']);
const SHRED_VALUE_OPTIONS: ReadonlySet<string> = new Set(['-n', '-s', '--iterations', '--size', '--random-source']);
const GIT_VALUE_OPTIONS: ReadonlySet<string> = new Set(['-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--exec-path']);
const CONTAINER_PROGRAMS: ReadonlySet<string> = new Set(['docker', 'podman', 'nerdctl', 'kubectl']);
const SHELLS: ReadonlySet<string> = new Set(['sh', 'bash', 'zsh', 'dash', 'ash', 'ksh']);
const MAX_PATHS = 50;

/** Most commands delete nothing: this keeps them from being read a second time. */
const mayDelete = (text: string): boolean =>
  text.includes("$'") || /rm|unlink|shred|-delete/.test(text.replace(/['"\\\r\n]/g, ''));

const notRun = (why: string): string => `Not run: a deletion has to name the actual path. ${why}`;
const HIDDEN = notRun("This command doesn't show which paths it deletes. List them first, then delete them by name with rm.");
const quoted = (raw: string): string => `\`${raw.length > 80 ? `${raw.slice(0, 80)}…` : raw}\``;
const isWildcard = (raw: string): string =>
  notRun(`${quoted(raw)} is a wildcard. List what it matches, then delete those paths by name, in quotes.`);
const isUnknown = (raw: string): string =>
  notRun(`${quoted(raw)} is only known while the command runs. Look up what it is first, then delete that path by name.`);

interface Operand {
  readonly value: string;
  readonly word: ShellWord | undefined;
}

/** What a program is given besides its options. */
function operandsOf(prog: WalkedProgram, from: number, valueOptions?: ReadonlySet<string>): Operand[] {
  const operands: Operand[] = [];
  let readsOptions = true;
  for (let i = from; i < prog.args.length; i += 1) {
    const value = prog.args[i]!;
    if (readsOptions && value === '--') {
      readsOptions = false;
    } else if (readsOptions && value.startsWith('-') && value.length > 1) {
      if (valueOptions?.has(value)) i += 1;
    } else {
      operands.push({ value, word: prog.words[i + 1] });
    }
  }
  return operands;
}

function unnamed({ value, word }: Operand): string | undefined {
  if (value === '{}' || (value === '' && word?.built)) return HIDDEN;
  const raw = word?.raw || value;
  if (word?.built || (word?.substitutions.length ?? 0) > 0 || /^~[^/]/.test(raw)) return isUnknown(raw);
  if (word?.hasUnquotedGlob || (/[@+!*?]\(/.test(raw) && !/['"\\]/.test(raw))) return isWildcard(raw);
  if (word?.fromBraceExpansion || word?.hasUnquotedBrace) {
    return notRun(`${quoted(value)} comes from a {…} pattern. Write out every path.`);
  }
  return undefined;
}

/** Where the path really is. The last part stays as written, because deleting a link deletes the link. */
function fullPath(cwd: string, value: string, homeDir: string): string {
  const path = value.replace(/^(?:~|\$HOME)(?=\/|$)/, () => homeDir);
  const last = basename(path);
  if (!last || last === '.' || last === '..') return resolvePathFollowSymlinks(cwd, path);
  return join(resolvePathFollowSymlinks(cwd, dirname(path)), last);
}

/** Which paths an action deletes, and why it is sent back when it doesn't say. */
export function findDeletions(req: DeletionRequest): Deletions {
  const homeDir = process.env['HOME']?.trim() || homedir();
  const paths = new Set<string>();
  let refused: string | undefined;
  let rootOrHome = false;

  const named = (operands: readonly Operand[], prog: WalkedProgram, cwd: string, machine?: { readonly name: string; readonly cwd: string }): void => {
    for (const operand of operands) {
      if (!machine && isCatastrophicRmTargetPath(operand.value, cwd, homeDir)) rootOrHome = true;
      const problem = unnamed(operand)
        ?? (prog.cwdOpaque && !/^(?:\/|~(?:\/|$))/.test(operand.value)
          ? notRun(`It isn't certain in which folder ${quoted(operand.value)} is. Give its full path.`)
          : undefined);
      if (problem) refused ??= problem;
      else if (!machine) paths.add(fullPath(cwd, operand.value, homeDir));
      else paths.add(`${machine.name}:${cwd === machine.cwd ? operand.value : resolve(cwd, operand.value)}`);
    }
  };

  const readGit = (prog: WalkedProgram, machine?: { readonly name: string; readonly cwd: string }): void => {
    let cwd = prog.cwd;
    let at = 0;
    while (at < prog.args.length && prog.args[at]!.startsWith('-')) {
      if (prog.args[at] === '-C') cwd = resolve(cwd, prog.args[at + 1] ?? '.');
      at += prog.args[at] === '-C' || GIT_VALUE_OPTIONS.has(prog.args[at]!) ? 2 : 1;
    }
    if (prog.args[at] !== 'rm') return;
    const options = prog.args.slice(at + 1);
    if (options.some((o) => o === '--cached' || o === '--dry-run' || /^-[a-z]*n[a-z]*$/.test(o))) return;
    if (options.some((o) => o.startsWith('--pathspec-from-file'))) refused ??= HIDDEN;
    const operands = operandsOf(prog, at + 1);
    // Git matches patterns by itself, in quotes too.
    const pattern = operands.find((o) => /[*?]|^:/.test(o.value));
    if (pattern) refused ??= isWildcard(pattern.value);
    named(operands, prog, cwd, machine);
  };

  /** A command handed to another machine or a container as text. */
  const readElsewhere = (command: string, name: string): void => {
    if (mayDelete(command)) readCommand(command, '/', { name, cwd: '/' });
  };

  const readRemote = (prog: WalkedProgram): void => {
    if (prog.program === 'ssh') {
      let at = 0;
      const skipOptions = (): void => {
        while (at < prog.args.length && prog.args[at]!.startsWith('-')) {
          at += consumeSshClusteredFlag(prog.args[at]!, prog.args[at + 1], SSH_VALUE_FLAG_CHARS).consumedNext ? 2 : 1;
        }
      };
      skipOptions();
      const host = prog.args[at] ?? '';
      at += 1;
      skipOptions();
      readElsewhere(prog.args.slice(at).join(' '), host);
      return;
    }
    const started = prog.args.findIndex((a) => a === 'exec' || a === 'run');
    if (started < 0) return;
    const at = prog.args.findIndex((a, i) => i > started && (DELETERS.has(basename(a)) || SHELLS.has(basename(a))));
    if (at < 0) return;
    if (DELETERS.has(basename(prog.args[at]!))) named(operandsOf(prog, at + 1), prog, '/', { name: prog.program, cwd: '/' });
    else readElsewhere(prog.args.slice(at + 1).find((a) => !a.startsWith('-')) ?? '', prog.program);
  };

  const readProgram = (prog: WalkedProgram, machine?: { readonly name: string; readonly cwd: string }): void => {
    if (DELETERS.has(prog.program)) {
      named(operandsOf(prog, 0, prog.program === 'shred' ? SHRED_VALUE_OPTIONS : undefined), prog, prog.cwd, machine);
    } else if (prog.program === 'git') {
      readGit(prog, machine);
    } else if (prog.program === 'find' && prog.args.includes('-delete')) {
      for (const start of prog.args) {
        if (/^[-(!]/.test(start)) break;
        if (!machine && isCatastrophicRmTargetPath(start, prog.cwd, homeDir)) rootOrHome = true;
      }
      refused ??= HIDDEN;
    } else if (!machine && (prog.program === 'ssh' || CONTAINER_PROGRAMS.has(prog.program))) {
      readRemote(prog);
    }
  };

  const readCode = (code: string, cwd: string): void => {
    const { commands, unnamedDeletion } = inspectInlineCode(code);
    if (unnamedDeletion !== undefined) refused ??= isUnknown(unnamedDeletion);
    for (const command of commands) {
      if (mayDelete(command)) readCommand(command, cwd);
    }
  };

  // What a script or a build command deletes is not looked at: only what this command itself says.
  const readCommand = (command: string, cwd: string, machine?: { readonly name: string; readonly cwd: string }): void => {
    const code: string[] = [];
    const { programs } = walkShellCommand(command, { cwd, readScripts: false }, { onCode: (info) => code.push(info.code) });
    for (const prog of programs) readProgram(prog, machine);
    if (!machine) for (const text of code) readCode(text, cwd);
  };

  const readFileOps = (input: Readonly<Record<string, unknown>>, depth: number): void => {
    const ops: unknown = input['file_ops'];
    for (const op of Array.isArray(ops) ? (ops as unknown[]) : [ops]) {
      if (!isRecord(op) || op['op'] !== 'delete' || op['dry_run'] === true) continue;
      const path = [op['path'], op['target'], op['source']].find((p) => typeof p === 'string');
      if (path === undefined) continue;
      if (isCatastrophicRmTargetPath(path, req.cwd, homeDir)) {
        refused ??= 'Blocked by never-run hard safety rail: deleting the root or home directory.';
      } else if (/[*?]/.test(path)) refused ??= isWildcard(path);
      else if (/\$|^~[^/]/.test(path)) refused ??= isUnknown(path);
      else paths.add(fullPath(req.cwd, path, homeDir));
    }
    for (const key of ['metadata', 'subject'] as const) {
      const nested = input[key];
      if (depth < 3 && isRecord(nested)) readFileOps(nested, depth + 1);
    }
  };

  for (const command of req.commands) {
    if (mayDelete(command)) readCommand(command, req.cwd);
  }
  for (const code of req.inlineCode) {
    if (mayDelete(code)) readCode(code, req.cwd);
  }
  if (req.rawInput) readFileOps(req.rawInput, 0);
  return { refused, rootOrHome, paths: [...paths].slice(0, MAX_PATHS) };
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
