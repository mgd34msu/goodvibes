/**
 * Whether a command may change one of Git's hooks where its programs don't tell what they write: `chmod +x`, an editor, code.
 * What a copy, a redirect or `sed -i` writes is told by `detectRunByItselfMutation`.
 */

import { homedir } from 'node:os';
import { hasUnsafeReadOnlyFlags, namesGitHook } from './command-expansion.ts';
import { USES_GIT_HOOKS } from './command-reasons.ts';
import { normalizeCandidatePath } from './product-reach.ts';
import { CONTAINER_BUILD_RUNTIMES } from './shell-ast/container-build-flags.ts';
import { stripRedirectFdPrefix, walkShellCommand, type WalkedProgram } from './shell-ast/index.ts';
import type { KnownFolders } from './shell-ast/temporary-folder.ts';
import { SHELL_INTERPRETERS } from './shell-ast/walk-wrappers.ts';

/** What these are given they only read, as long as no option makes more of it. */
export const ONLY_READ: ReadonlySet<string> = new Set([
  'cat', 'tac', 'head', 'tail', 'nl', 'wc', 'ls', 'dir', 'vdir', 'stat', 'file', 'du', 'grep', 'egrep', 'fgrep', 'rg', 'find', 'diff', 'cmp', 'comm',
  'cut', 'tr', 'rev', 'paste', 'md5sum', 'sha1sum', 'sha256sum', 'sha512sum', 'b2sum', 'cksum', 'od', 'hexdump', 'strings', 'base64', 'jq',
  'readlink', 'realpath', 'basename', 'dirname', 'test', '[', '[[', 'which', 'type', 'echo', 'printf', 'true', 'false', ':', 'pwd', 'date', 'sleep',
  'cd', 'pushd', 'popd', 'export', 'set', 'read', 'return', 'exit', 'mkdir',
]);

const makesLinks = ({ program, args }: WalkedProgram): boolean => (
  program === 'ln' || (program === 'cp' && args.some((arg) => /^(?:-[a-zA-Z]*[ls]|--(?:li|sy))/.test(arg))));

/** `tellsWhatItWrites`: the programs whose targets are looked at already. */
export function mayChangeGitHook(
  commands: readonly string[],
  folders: readonly string[],
  tellsWhatItWrites: ReadonlySet<string>,
  knownFolders: KnownFolders | undefined,
): { readonly why: string } | undefined {
  const homeDir = process.env['HOME']?.trim() || homedir();
  const namesOne = (path: string, cwd: string): boolean => namesGitHook(path) || namesGitHook(normalizeCandidatePath(path, cwd, homeDir) ?? '');
  const isGivenOne = ({ args, redirects, cwd }: WalkedProgram): boolean => (
    namesGitHook(`${cwd}/`) || [...args, ...redirects.map(({ target }) => target.value)].some((path) => namesOne(path, cwd)));
  const isHarmless = ({ program, commandText }: WalkedProgram): boolean => (
    SHELL_INTERPRETERS.has(program)
    || (ONLY_READ.has(program) && !hasUnsafeReadOnlyFlags(commandText))
    || (tellsWhatItWrites.has(program) && !CONTAINER_BUILD_RUNTIMES.has(program)));
  const mayChangeOne = (command: string, cwd: string): boolean => {
    const { programs, unreadReasons, tooDeep, isCutShort } = walkShellCommand(command, { cwd, readScripts: true, knownFolders });
    if (unreadReasons.length > 0 || tooDeep || isCutShort) return true;
    const others = programs.filter((prog) => !isHarmless(prog));
    if (others.length === 0) return false;
    // Nobody can tell by a program which of them it gets when that isn't written there, or stands for it through a link.
    if (programs.some((prog) => makesLinks(prog) && isGivenOne(prog)) || !programs.some((prog) => isGivenOne(prog) || namesOne(prog.rawProgram, prog.cwd))) return true;
    return others.some((prog) => (
      prog.hasPipedStdin === true
      || prog.words.slice(1).some(({ built }) => built)
      || prog.redirects.some(({ operator }) => stripRedirectFdPrefix(operator).startsWith('<<'))
      || isGivenOne(prog)));
  };
  return commands.some((command) => folders.some((cwd) => mayChangeOne(command, cwd))) ? { why: USES_GIT_HOOKS } : undefined;
}
