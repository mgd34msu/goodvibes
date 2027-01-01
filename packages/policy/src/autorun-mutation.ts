/**
 * Self-executing write/mutation detector (`detectRunByItselfMutation`) covering
 * shell writers, `sed` write targets, `curl`/`wget`, `patch`, `cp`/`mv`/`ln`/`install`, etc.
 */

import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import type { RiskClass } from '@goodvibes/contracts';
import {
  fileChangedBefore,
  fileUnchecked,
  hasNothing,
  namedByServer,
  onlyWhenRun,
  runsFromElsewhere,
  scriptOnlyWhenRun,
  scriptUsesMore,
  usesMore,
  worksFromElsewhere,
  writesUnknown,
} from './command-reasons.ts';
import { extractRawInputPaths, normalizeCandidatePath } from './product-reach.ts';
import {
  buildShellAssignedVarMap,
  createSameCommandWriteState,
  expandShellAssignedVars,
  matchesBoolLongOpt,
  matchesLongOpt,
  matchLongOpt,
  ownFolders,
  recordProgramWriteRedirects,
  recordProgramWritesForScriptCheck,
  stateHomesFor,
  wasPathWrittenInCommand,
} from './product-reach-paths.ts';
import { analyzeSedScript, classifyBsdInPlaceSecondPositional } from './product-reach-interpreters.ts';
import { parseSearchPath, pathRunsByItself, writesRunByItself } from './autorun-files.ts';
import { extractArchiveDirTreeWriteTargets } from './autorun-archive-writers.ts';
import { namesFor } from './shell-ast/brace-values.ts';
import { CONTAINER_BUILD_RUNTIMES, extractContainerBuildWriteTargets } from './shell-ast/container-build-flags.ts';
import { extractNetworkExecWriteTargets } from './shell-ast/walk-network-exec.ts';
import {
  REDIRECT_FD_PREFIX_RE,
  stripRedirectFdPrefix,
  walkShellCommand,
  type ShellWord,
} from './shell-ast/index.ts';
import type { KnownFolders } from './shell-ast/temporary-folder.ts';
import { isFolder } from './shell-ast/walk-paths.ts';
import { ONLY_READ } from './git-hook-changes.ts';
import type { PolicyRequest } from './policy-types.ts';
import { inputWithPaths } from './tool-input.ts';
import { collectCombinedShellAssignments } from './destructive-ops.ts';
import { readTextFileBounded } from './command-expansion.ts';
import {
  CURL_LONG_VALUE_FLAGS,
  CURL_SAFE_BOOL_LONG_FLAGS,
  CURL_SAFE_BOOL_SHORT_CHARS,
  CURL_SHORT_VALUE_FLAGS,
  expandCurlBlockTargets,
  extractSshLogWriteTargets,
  extractUrlBasename,
  inspectCurlWriteOutValue,
  inspectWgetExecuteDirective,
  matchCurlFailClosedFlag,
  matchCurlSideOutputLongOpt,
  matchWgetFailClosedFlag,
  matchWgetSideOutputLongOpt,
  WGET_LONG_VALUE_FLAGS,
  WGET_SAFE_BOOL_LONG_FLAGS,
  WGET_SAFE_BOOL_SHORT_CHARS,
  WGET_SHORT_VALUE_FLAGS,
} from './shell-ast/fetch-write-flags.ts';
import {
  canDynamicWordBeFlag,
  PATCH_LONG_VALUE_SPECS,
  PATCH_SAFE_BOOL_LONG_FLAGS,
  PATCH_SAFE_BOOL_SHORT_CHARS,
  PATCH_SHORT_VALUE_FLAGS,
  SORT_LONG_VALUE_FLAGS,
  SORT_SAFE_BOOL_LONG_FLAGS,
  SORT_SAFE_BOOL_SHORT_CHARS,
  SORT_SHORT_VALUE_CHARS,
} from './shell-ast/option-flag-specs.ts';


const TAR_MUTATION_SHORT_VALUE_CHARS: ReadonlySet<string> = new Set([
  'f', 'T', 'X', 'b', 'V', 'L', 'F', 'K', 'N', 'H', 'g', 'I',
]);
const TAR_MUTATION_BOOL_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--gzip', '--gunzip', '--ungzip', '--bzip2', '--xz', '--lzip', '--lzma', '--lzop', '--zstd',
  '--auto-compress', '--no-auto-compress', '--compress', '--uncompress', '--verbose',
  '--preserve-permissions', '--same-permissions', '--same-owner', '--no-same-owner',
  '--no-same-permissions', '--numeric-owner', '--keep-old-files', '--skip-old-files',
  '--overwrite', '--unlink-first', '--recursive-unlink', '--remove-files', '--dereference',
  '--hard-dereference', '--one-file-system', '--sparse', '--to-stdout', '--force-local',
  '--help', '--version',
]);
const TAR_MUTATION_VAL_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--exclude', '--exclude-from', '--files-from', '--strip-components', '--strip',
  '--transform', '--xform', '--format', '--blocking-factor', '--record-size',
  '--tape-length', '--label', '--newer', '--after-date', '--newer-mtime', '--mtime',
  '--owner', '--group', '--mode', '--sort', '--quoting-style', '--add-file',
  '--starting-file', '--listed-incremental', '--level', '--suffix', '--warning',
]);

const GIT_CONFIG_READONLY_LONG_SPECS: ReadonlyArray<readonly [string, number]> = [
  ['--list', 4],
  ['--get', 4],
  ['--get-all', 4],
  ['--get-regexp', 4],
  ['--get-urlmatch', 4],
  ['--get-color', 4],
  ['--get-colorbool', 4],
  ['--help', 3],
];
const GIT_CONFIG_MUTATING_LONG_SPECS: ReadonlyArray<readonly [string, number]> = [
  ['--add', 4],
  ['--replace-all', 5],
  ['--unset', 4],
  ['--unset-all', 8],
  ['--rename-section', 5],
  ['--remove-section', 5],
  ['--edit', 3],
];
const GIT_CONFIG_VALUE_LONG_SPECS: ReadonlyArray<readonly [string, number]> = [
  ['--file', 4],
  ['--blob', 4],
  ['--type', 3],
  ['--default', 3],
  ['--comment', 3],
  ['--value', 3],
  ['--url', 4],
  ['--get-color', 10],
  ['--get-colorbool', 10],
  ['--get-urlmatch', 10],
];
const GIT_CONFIG_BOOL_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--global', '--system', '--local', '--worktree', '--list', '--get', '--get-all',
  '--get-regexp', '--null', '--includes', '--no-includes', '--show-origin',
  '--show-scope', '--name-only', '--fixed-value', '--bool', '--int',
  '--bool-or-int', '--path', '--expiry-date', '--help',
]);

/** Programs whose targets are looked at here. */
export const RUN_BY_ITSELF_WRITER_PROGS: ReadonlySet<string> = new Set([
  'tee', 'cp', 'mv', 'install', 'ln', 'touch', 'dd', 'sed', 'gsed', 'sort', 'sponge', 'curl', 'wget', 'rsync', 'patch', 'crontab',
  'tar', 'gtar', 'bsdtar', 'unzip', '7z', '7za', '7zz', 'cpio', 'git', 'ssh', 'slogin', 'autossh', 'socat', 'ncat', 'nc', 'netcat', 'docker', 'podman', 'nerdctl', 'finch',
]);

function extractSedWriteTargets(script: string): readonly string[] {
  return analyzeSedScript(script).writeFiles;
}

const CP_MV_LN_SHORT_VALUE_FLAGS: ReadonlySet<string> = new Set(['S']);
const INSTALL_SHORT_VALUE_FLAGS: ReadonlySet<string> = new Set(['g', 'm', 'o', 'S', 'Z']);

/** What it changes and runs by itself later, or why nobody can tell whether it changes something like that. */
export type RunByItselfChange = string | { readonly why: string };

const unsure = (why: string): RunByItselfChange => ({ why });

/** A link that the command makes itself: what is written to it later in the command goes to what it leads to. */
interface LinkMade {
  readonly at: string;
  readonly leadsTo: string;
  readonly built: boolean;
  /** The folder that `leadsTo` counts from. */
  readonly from: string;
}

/** A folder on another computer, other than the home folder there. */
const ELSEWHERE_RE = /^(?:rsync:\/\/[^/]+\/.*[^/]|(?!\/)[^/]*::?(?!~?(?:\.?\/)*$).+)/;

export function detectRunByItselfMutation(
  req: PolicyRequest,
  effectiveRiskClass: RiskClass,
  allRawCommands: readonly string[],
  candidateCwds: readonly string[],
  allCommandsReadOnly: boolean,
  knownFolders?: KnownFolders,
  otherNames?: ReadonlyMap<string, readonly string[]>,
): RunByItselfChange | undefined {
  const homeDir = process.env['HOME']?.trim() || homedir();
  /** With what else the files at these paths are called. */
  const byAllNames = (paths: readonly string[], cwd: string): readonly string[] => (!otherNames?.size ? paths : [
    ...paths,
    ...paths.flatMap((path) => {
      const at = normalizeCandidatePath(path, cwd, homeDir);
      return at === null ? [] : otherNames.get(at) ?? [];
    }),
  ]);
  const searchPath = parseSearchPath(process.env['PATH']);
  const own = ownFolders(stateHomesFor(req.workspaceRoot, [], req.goodvibesHomes ?? [], homeDir, req.sessionId)).flat();
  const rawExtracted = extractRawInputPaths(inputWithPaths(req));
  const workingDirSet = new Set(rawExtracted.workingDirs);
  const nonWorkingDirRawPaths = rawExtracted.paths.filter((p) => !workingDirSet.has(p));

  if (effectiveRiskClass !== 'exec' || !allCommandsReadOnly) {
    const directPaths = [...(req.targetPaths ?? []), ...nonWorkingDirRawPaths];
    if (directPaths.length > 0) {
      for (const cwd of candidateCwds) {
        const hit = writesRunByItself(byAllNames(directPaths, cwd), cwd, searchPath, homeDir, false, own);
        if (hit) return hit;
      }
    }
  }

  const cmdsToInspect = allCommandsReadOnly
    ? allRawCommands.filter((c) => /\bgit\b/.test(c) && /--out/i.test(c))
    : allRawCommands;
  if (cmdsToInspect.length > 0) {
    for (const rawCmd of cmdsToInspect) {
      for (const startCwd of candidateCwds) {
        const walked = walkShellCommand(rawCmd, { cwd: startCwd, readScripts: true, knownFolders, ...namesFor(rawCmd, searchPath) });
        const assignedMap = buildShellAssignedVarMap(
          collectCombinedShellAssignments(walked.assignments, walked.programs),
          process.env,
        );
        const linksMade: LinkMade[] = [];
        const checkWriteTarget = (rawTarget: string, built: boolean, cwd: string, isDirTree = false, links: readonly LinkMade[] = linksMade): RunByItselfChange | undefined => {
          const trimmed = rawTarget.trim();
          if (!trimmed) return undefined;
          const exp = expandShellAssignedVars(trimmed, assignedMap, homeDir, cwd);
          const candidates = byAllNames([...new Set([trimmed, ...exp.values])], cwd);
          const hit = writesRunByItself(candidates, cwd, searchPath, homeDir, isDirTree, own);
          if (hit) return hit;
          if (links.length > 0) {
            for (const candidate of candidates) {
              const at = normalizeCandidatePath(candidate, cwd, homeDir);
              const link = at === null ? undefined : links.find((one) => at === one.at || at.startsWith(`${one.at}/`));
              if (!link) continue;
              const behind = checkWriteTarget(`${link.leadsTo}${at!.slice(link.at.length)}`, link.built, link.from, isDirTree, links.filter((one) => one !== link));
              if (behind) return behind;
            }
          }
          if (
            built
            && (
              exp.truncated
              || exp.hasOpaqueAssignedVar
              || exp.hasUnresolvedVar
              || exp.hasUnsupportedExpansion
              || trimmed.includes('$(')
              || trimmed.includes('`')
            )
          ) {
            return unsure(onlyWhenRun(trimmed));
          }
          return undefined;
        };
        const writeState = createSameCommandWriteState();
        const foldersMade = new Set<string>();
        /** By a program before, of which that isn't known here. */
        let folderMayBeMade = false;
        for (const prog of walked.programs) {
          recordProgramWriteRedirects(prog, writeState, homeDir);
          const cwd = prog.cwd || startCwd;
          for (const r of prog.redirects) {
            const op = stripRedirectFdPrefix(r.operator);
            const isFileWrite =
              op === '>' || op === '>>' || op === '>|' || op === '&>' || op === '&>>' || op === '<>'
              || (op === '>&' && !REDIRECT_FD_PREFIX_RE.test(r.operator) && !/^(?:\d+-?|-)$/.test(r.target.value));
            if (isFileWrite) {
              const hit = checkWriteTarget(r.target.value, r.target.built, cwd);
              if (hit) return hit;
            }
          }
          if (!RUN_BY_ITSELF_WRITER_PROGS.has(prog.program)) {
            if (prog.program === 'mkdir' && !prog.words.some(({ built }) => built)) {
              for (const arg of prog.args) foldersMade.add(normalizeCandidatePath(arg, cwd, homeDir) ?? arg);
            } else if (!ONLY_READ.has(prog.program)) {
              folderMayBeMade = true;
            }
            recordProgramWritesForScriptCheck(prog, writeState, homeDir);
            continue;
          }
          const p = prog.program;
          const newLinks: LinkMade[] = [];
          const isDynamicOption = (rawArg: string, word: ShellWord | undefined, built: boolean): boolean => {
            if (word?.hasUnquotedGlob && canDynamicWordBeFlag(rawArg, false, word.raw)) return true;
            if (!canDynamicWordBeFlag(rawArg, built)) return false;
            const exp = expandShellAssignedVars(rawArg, assignedMap, homeDir, cwd);
            if (
              exp.truncated
              || exp.hasOpaqueAssignedVar
              || exp.hasUnresolvedVar
              || exp.hasUnsupportedExpansion
              || Boolean(word?.truncated)
              || (word?.substitutions.length ?? 0) > 0
              || exp.values.length === 0
            ) {
              return true;
            }
            return exp.values.some((v) => v.startsWith('-') && v !== '-');
          };
          const writeTargets: Array<{ readonly value: string; readonly built: boolean; readonly isDirTree: boolean }> = [];
          const pushTarget = (value: string, built = false, isDirTree = false): void => {
            writeTargets.push({ value, built, isDirTree });
          };
          if (p === 'dd') {
            for (let i = 0; i < prog.args.length; i += 1) {
              const a = prog.args[i]!;
              const built = Boolean(prog.words[i + 1]?.built);
              const ddExp = built ? expandShellAssignedVars(a, assignedMap, homeDir, cwd) : undefined;
              const ddCands = ddExp ? [...new Set([a, ...ddExp.values])] : [a];
              let matchedOf = false;
              for (const cand of ddCands) {
                if (cand.startsWith('of=')) {
                  matchedOf = true;
                  pushTarget(cand.slice(3), built);
                }
              }
              if (
                !matchedOf
                && built
                && (
                  (ddExp && (ddExp.truncated || ddExp.hasOpaqueAssignedVar || ddExp.hasUnresolvedVar || ddExp.hasUnsupportedExpansion))
                  || a.includes('$(')
                  || a.includes('`')
                )
              ) {
                pushTarget(a, true);
              }
            }
          } else if (p === 'sed' || p === 'gsed') {
            const SED_BOOL_LONG_FLAGS = new Set([
              '--quiet', '--silent', '--regexp-extended', '--posix', '--separate', '--unbuffered',
              '--null-data', '--zero-terminated', '--sandbox', '--follow-symlinks', '--debug',
              '--binary', '--help', '--version',
            ]);
            const SED_BOOL_SHORT_CHARS = new Set(['n', 'E', 'r', 's', 'u', 'z', 'b', 'c', 'h', 'V']);
            let isInPlace = false;
            let sawBareShortInPlace = false;
            let sawScriptOpt = false;
            const sedScripts: Array<{ readonly text: string; readonly built: boolean }> = [];
            const sedScriptFiles: Array<{ readonly path: string; readonly built: boolean }> = [];
            const positionalArgs: Array<{ readonly value: string; readonly built: boolean }> = [];
            let afterDoubleDash = false;
            let prevSedFlagCouldTakeValue = false;
            for (let i = 0; i < prog.args.length; i += 1) {
              const a = prog.args[i]!;
              const built = Boolean(prog.words[i + 1]?.built);
              if (!afterDoubleDash && a === '--') {
                if (prevSedFlagCouldTakeValue) {
                  prevSedFlagCouldTakeValue = false;
                  continue;
                }
                afterDoubleDash = true;
                continue;
              }
              prevSedFlagCouldTakeValue = false;
              if (!afterDoubleDash && isDynamicOption(a, prog.words[i + 1], built)) {
                return unsure(onlyWhenRun(a, p));
              }
              if (afterDoubleDash || !a.startsWith('-') || a === '-') {
                positionalArgs.push({ value: a, built });
                continue;
              }
              if (a.startsWith('--')) {
                if (matchesLongOpt(a, '--in-place', 3)) {
                  isInPlace = true;
                  continue;
                }
                const exprOpt = matchLongOpt(a, '--expression', 3);
                if (exprOpt) {
                  sawScriptOpt = true;
                  if (exprOpt.hasEq) {
                    sedScripts.push({ text: exprOpt.eqValue ?? '', built });
                  } else if (prog.args[i + 1] !== undefined) {
                    const nextIdx = ++i;
                    sedScripts.push({ text: prog.args[nextIdx]!, built: Boolean(prog.words[nextIdx + 1]?.built) });
                  }
                  continue;
                }
                const fileOpt = matchLongOpt(a, '--file', 4);
                if (fileOpt) {
                  sawScriptOpt = true;
                  if (fileOpt.hasEq) {
                    sedScriptFiles.push({ path: fileOpt.eqValue ?? '', built });
                  } else if (prog.args[i + 1] !== undefined) {
                    const nextIdx = ++i;
                    sedScriptFiles.push({ path: prog.args[nextIdx]!, built: Boolean(prog.words[nextIdx + 1]?.built) });
                  } else {
                    return unsure(hasNothing(a, p));
                  }
                  continue;
                }
                const lineLenOpt = matchLongOpt(a, '--line-length', 4);
                if (lineLenOpt) {
                  if (!lineLenOpt.hasEq && prog.args[i + 1] !== undefined) i += 1;
                  continue;
                }
                if (!a.includes('=') && !SED_BOOL_LONG_FLAGS.has(a)) {
                  prevSedFlagCouldTakeValue = true;
                }
                continue;
              }
              if (!a.startsWith('--') && a.length > 1) {
                for (let j = 1; j < a.length; j += 1) {
                  const ch = a[j]!;
                  if (ch === 'e') {
                    sawScriptOpt = true;
                    const attached = a.slice(j + 1);
                    if (attached.length > 0) {
                      sedScripts.push({ text: attached, built });
                    } else if (prog.args[i + 1] !== undefined) {
                      const nextIdx = ++i;
                      sedScripts.push({ text: prog.args[nextIdx]!, built: Boolean(prog.words[nextIdx + 1]?.built) });
                    }
                    break;
                  }
                  if (ch === 'f') {
                    sawScriptOpt = true;
                    const attached = a.slice(j + 1);
                    if (attached.length > 0) {
                      sedScriptFiles.push({ path: attached, built });
                    } else if (prog.args[i + 1] !== undefined) {
                      const nextIdx = ++i;
                      sedScriptFiles.push({ path: prog.args[nextIdx]!, built: Boolean(prog.words[nextIdx + 1]?.built) });
                    } else {
                      return unsure(hasNothing('-f', p));
                    }
                    break;
                  }
                  if (ch === 'i') {
                    isInPlace = true;
                    if (j === a.length - 1) {
                      // Standalone `-i` (or cluster ending in `i`): on macOS/BSD `sed`, the next token
                      // is the backup extension (e.g. `sed -i '' 'w .envrc' foo.txt`), NOT the script!
                      sawBareShortInPlace = true;
                    }
                    break;
                  }
                  if (ch === 'l') {
                    if (j === a.length - 1 && prog.args[i + 1] !== undefined) i += 1;
                    break;
                  }
                  if (!SED_BOOL_SHORT_CHARS.has(ch)) {
                    prevSedFlagCouldTakeValue = true;
                    break;
                  }
                }
              }
            }
            for (const scriptFile of sedScriptFiles) {
              if (
                scriptFile.built
                || prog.cwdOpaque === true
                || !scriptFile.path
                || scriptFile.path === '-'
                || /[$`]/.test(scriptFile.path)
              ) {
                return unsure(!scriptFile.path || scriptFile.path === '-' ? runsFromElsewhere(p) : fileUnchecked(scriptFile.path, p));
              }
              const resolvedScript = normalizeCandidatePath(scriptFile.path, cwd, homeDir);
              if (!resolvedScript) {
                return unsure(fileUnchecked(scriptFile.path, p));
              }
              if (wasPathWrittenInCommand(resolvedScript, writeState)) {
                return unsure(fileChangedBefore(scriptFile.path));
              }
              const readRes = readTextFileBounded(resolvedScript, 256 * 1024);
              if (!readRes.ok) {
                return unsure(fileUnchecked(scriptFile.path, p));
              }
              sedScripts.push({ text: readRes.content, built: false });
            }
            if (!sawScriptOpt && positionalArgs.length > 0) {
              sedScripts.push({ text: positionalArgs[0]!.value, built: positionalArgs[0]!.built });
              if (sawBareShortInPlace) {
                const bsdMode = classifyBsdInPlaceSecondPositional(positionalArgs.map((p) => p.value));
                if (bsdMode !== 'filename') {
                  // On macOS/BSD `sed -i '' 'w .envrc' foo.txt`, positionalArgs[0] is the backup suffix
                  // and positionalArgs[1] is the actual sed script: inspect BOTH so neither GNU nor BSD sed slips past.
                  sedScripts.push({ text: positionalArgs[1]!.value, built: positionalArgs[1]!.built });
                }
              }
            }
            if (isInPlace) {
              const fileTargets = sawScriptOpt ? positionalArgs : positionalArgs.slice(1);
              for (const pos of fileTargets) pushTarget(pos.value, pos.built);
            }
            for (const scriptEntry of sedScripts) {
              const sedExp = scriptEntry.built
                ? expandShellAssignedVars(scriptEntry.text, assignedMap, homeDir, cwd)
                : undefined;
              if (
                scriptEntry.built
                && (
                  (sedExp && (sedExp.truncated || sedExp.hasOpaqueAssignedVar || sedExp.hasUnresolvedVar || sedExp.hasUnsupportedExpansion))
                  || scriptEntry.text.includes('$(')
                  || scriptEntry.text.includes('`')
                )
              ) {
                return unsure(scriptOnlyWhenRun(p));
              }
              const scriptForms = sedExp
                ? [...new Set([scriptEntry.text, ...sedExp.values])]
                : [scriptEntry.text];
              for (const script of scriptForms) {
                const sedAnalysis = analyzeSedScript(script);
                if (sedAnalysis.hasExec) {
                  return unsure(scriptUsesMore(p));
                }
                for (const target of extractSedWriteTargets(script)) {
                  pushTarget(target, scriptEntry.built);
                }
              }
            }
          } else if (p === 'sort') {
            let afterDoubleDash = false;
            let prevSortFlagCouldTakeValue = false;
            for (let i = 0; i < prog.args.length; i += 1) {
              const a = prog.args[i]!;
              const built = Boolean(prog.words[i + 1]?.built);
              if (!afterDoubleDash && a === '--') {
                if (prevSortFlagCouldTakeValue) {
                  prevSortFlagCouldTakeValue = false;
                  continue;
                }
                afterDoubleDash = true;
                break;
              }
              prevSortFlagCouldTakeValue = false;
              if (isDynamicOption(a, prog.words[i + 1], built)) {
                return unsure(onlyWhenRun(a, p));
              }
              const sortOutOpt = matchLongOpt(a, '--output', 3);
              if (a === '-o' || (sortOutOpt !== null && !sortOutOpt.hasEq)) {
                if (prog.args[i + 1] !== undefined) {
                  const nextIdx = ++i;
                  pushTarget(prog.args[nextIdx]!, Boolean(prog.words[nextIdx + 1]?.built));
                }
              } else if (sortOutOpt !== null && sortOutOpt.hasEq) {
                const target = sortOutOpt.eqValue ?? '';
                if (target) pushTarget(target, built);
              } else if (a.startsWith('--')) {
                if (!a.includes('=')) {
                  if (SORT_LONG_VALUE_FLAGS.has(a)) {
                    if (i + 1 < prog.args.length) i += 1;
                  } else if (!SORT_SAFE_BOOL_LONG_FLAGS.has(a)) {
                    prevSortFlagCouldTakeValue = true;
                  }
                }
              } else if (a.startsWith('-') && a.length > 1) {
                for (let j = 1; j < a.length; j += 1) {
                  const ch = a[j]!;
                  if (ch === 'o') {
                    const attached = a.slice(j + 1);
                    if (attached.length > 0) {
                      pushTarget(attached, built);
                    } else if (prog.args[i + 1] !== undefined) {
                      const nextIdx = ++i;
                      pushTarget(prog.args[nextIdx]!, Boolean(prog.words[nextIdx + 1]?.built));
                    }
                    break;
                  }
                  if (SORT_SHORT_VALUE_CHARS.has(ch)) {
                    if (j === a.length - 1 && i + 1 < prog.args.length) i += 1;
                    break;
                  }
                  if (!SORT_SAFE_BOOL_SHORT_CHARS.has(ch)) {
                    prevSortFlagCouldTakeValue = true;
                    break;
                  }
                }
              }
            }
          } else if (p === 'sponge') {
            let afterDoubleDash = false;
            for (let i = 0; i < prog.args.length; i += 1) {
              const a = prog.args[i]!;
              const built = Boolean(prog.words[i + 1]?.built);
              if (!afterDoubleDash && a === '--') { afterDoubleDash = true; continue; }
              if (!afterDoubleDash && isDynamicOption(a, prog.words[i + 1], built)) {
                return unsure(onlyWhenRun(a, p));
              }
              if (!afterDoubleDash && a.startsWith('-') && a.length > 1) continue;
              pushTarget(a, built);
            }
          } else if (p === 'git') {
            const GIT_ARCHIVE_VAL_LONGS = new Set(['--format', '--prefix', '--remote', '--exec', '--add-file', '--add-virtual-file']);
            const GIT_ARCHIVE_BOOL_FLAGS = new Set(['-l', '--list', '-v', '--verbose', '--worktree-attributes', '--help']);
            let gitSub: string | undefined;
            let gitSubAction: string | undefined;
            let gitSubIdx = -1;
            let gitDirPrefix: { readonly value: string; readonly built: boolean } | undefined;
            let afterDoubleDash = false;
            let prevGitFlagCouldTakeValue = false;
            const pushGitTarget = (target: string, targetBuilt: boolean): void => {
              pushTarget(target, targetBuilt);
              if (gitDirPrefix !== undefined && !isAbsolute(target) && !target.startsWith('~') && !target.startsWith('$HOME') && !target.startsWith('${HOME}')) {
                pushTarget(join(gitDirPrefix.value, target), gitDirPrefix.built || targetBuilt);
              }
            };
            for (let i = 0; i < prog.args.length; i += 1) {
              const a = prog.args[i]!;
              const built = Boolean(prog.words[i + 1]?.built);
              if (!afterDoubleDash && a === '--') {
                if (prevGitFlagCouldTakeValue) {
                  prevGitFlagCouldTakeValue = false;
                  continue;
                }
                afterDoubleDash = true;
                break;
              }
              prevGitFlagCouldTakeValue = false;
              if (!afterDoubleDash && isDynamicOption(a, prog.words[i + 1], built)) {
                return unsure(onlyWhenRun(a, p));
              }
              if (gitSub === undefined) {
                if (a === '-C' && prog.args[i + 1] !== undefined) {
                  const nextIdx = ++i;
                  const dirVal = prog.args[nextIdx]!;
                  const dirBuilt = Boolean(prog.words[nextIdx + 1]?.built);
                  gitDirPrefix = gitDirPrefix && !isAbsolute(dirVal) && !dirVal.startsWith('~')
                    ? { value: join(gitDirPrefix.value, dirVal), built: gitDirPrefix.built || dirBuilt }
                    : { value: dirVal, built: dirBuilt };
                  continue;
                }
                if (!a.startsWith('--') && a.startsWith('-C') && a.length > 2) {
                  const dirVal = a.slice(2);
                  gitDirPrefix = gitDirPrefix && !isAbsolute(dirVal) && !dirVal.startsWith('~')
                    ? { value: join(gitDirPrefix.value, dirVal), built: gitDirPrefix.built || built }
                    : { value: dirVal, built };
                  continue;
                }
                if (a === '-c' || a === '--git-dir' || a === '--work-tree' || a === '--namespace' || a === '--config-env' || a === '--attr-source') {
                  if (prog.args[i + 1] !== undefined) i += 1;
                  continue;
                }
                if (a.startsWith('-')) continue;
                gitSub = a;
                gitSubIdx = i;
                continue;
              }
              if (gitSub === 'maintenance' && gitSubAction === undefined && !a.startsWith('-')) {
                gitSubAction = a;
              }
              const gitOutOpt = matchLongOpt(a, '--output', 5);
              if (gitOutOpt !== null && !gitOutOpt.hasEq && prog.args[i + 1] !== undefined) {
                const nextIdx = ++i;
                pushGitTarget(prog.args[nextIdx]!, Boolean(prog.words[nextIdx + 1]?.built));
              } else if (gitOutOpt !== null && gitOutOpt.hasEq) {
                const target = gitOutOpt.eqValue ?? '';
                if (target) pushGitTarget(target, built);
              } else if (gitSub === 'bundle' && a === 'create' && prog.args[i + 1] !== undefined) {
                const nextIdx = ++i;
                pushGitTarget(prog.args[nextIdx]!, Boolean(prog.words[nextIdx + 1]?.built));
              } else if (gitSub === 'format-patch' && matchLongOpt(a, '--output-directory', 9) !== null) {
                const fpDirOpt = matchLongOpt(a, '--output-directory', 9)!;
                if (fpDirOpt.hasEq) {
                  const target = fpDirOpt.eqValue ?? '';
                  if (target) pushGitTarget(target, built);
                } else if (prog.args[i + 1] !== undefined) {
                  const nextIdx = ++i;
                  pushGitTarget(prog.args[nextIdx]!, Boolean(prog.words[nextIdx + 1]?.built));
                }
              } else if ((gitSub === 'archive' || gitSub === 'format-patch') && !a.startsWith('--') && /^-[a-zA-Z0-9]*o$/.test(a) && prog.args[i + 1] !== undefined) {
                const nextIdx = ++i;
                pushGitTarget(prog.args[nextIdx]!, Boolean(prog.words[nextIdx + 1]?.built));
              } else if ((gitSub === 'archive' || gitSub === 'format-patch') && !a.startsWith('--') && /^-[a-zA-Z0-9]*o(.+)$/.test(a)) {
                pushGitTarget(/^-[a-zA-Z0-9]*o(.+)$/.exec(a)![1]!, built);
              } else if (a.startsWith('-') && a !== '-' && !a.includes('=')) {
                if (gitSub === 'archive' && GIT_ARCHIVE_VAL_LONGS.has(a)) {
                  if (prog.args[i + 1] !== undefined) i += 1;
                } else if (!GIT_ARCHIVE_BOOL_FLAGS.has(a)) {
                  prevGitFlagCouldTakeValue = true;
                }
              }
            }
            if (gitSub === 'maintenance' && (gitSubAction === 'start' || gitSubAction === 'register' || gitSubAction === undefined)) {
              return 'git maintenance';
            }
            if (gitSub === 'config') {
              const configArgs = prog.args.slice(gitSubIdx + 1);
              let hasReadOnlyFlag = false;
              let hasMutatingFlag = false;
              let cfgAfterDash = false;
              let prevCfgFlagCouldTakeValue = false;
              const cfgPositionals: string[] = [];
              const configFileTargets: Array<{ readonly value: string; readonly built: boolean }> = [];
              for (let ci = 0; ci < configArgs.length; ci += 1) {
                const rawCa = configArgs[ci]!;
                const caWord = prog.words[gitSubIdx + 2 + ci];
                const caBuilt = Boolean(caWord?.built);
                let ca = rawCa;
                if (caBuilt) {
                  const exp = expandShellAssignedVars(rawCa, assignedMap, homeDir, cwd);
                  if (
                    exp.truncated
                    || exp.hasOpaqueAssignedVar
                    || exp.hasUnresolvedVar
                    || exp.hasUnsupportedExpansion
                    || Boolean(caWord?.truncated)
                    || (caWord?.substitutions.length ?? 0) > 0
                    || exp.values.length !== 1
                    || exp.values.some((v) => /[\s$`]/.test(v))
                  ) {
                    hasMutatingFlag = true;
                    continue;
                  }
                  ca = exp.values[0]!;
                }
                if (!cfgAfterDash && ca === '--') {
                  if (prevCfgFlagCouldTakeValue) {
                    prevCfgFlagCouldTakeValue = false;
                    continue;
                  }
                  cfgAfterDash = true;
                  continue;
                }
                prevCfgFlagCouldTakeValue = false;
                if (!cfgAfterDash && ca.startsWith('-') && ca.length > 1) {
                  if (ca.startsWith('--')) {
                    if (GIT_CONFIG_MUTATING_LONG_SPECS.some(([full, min]) => matchesBoolLongOpt(ca, full, min))) {
                      hasMutatingFlag = true;
                      continue;
                    }
                    if (GIT_CONFIG_READONLY_LONG_SPECS.some(([full, min]) => matchesBoolLongOpt(ca, full, min))) {
                      hasReadOnlyFlag = true;
                      const matchedRoVal = GIT_CONFIG_VALUE_LONG_SPECS.map(([full, min]) => matchLongOpt(ca, full, min)).find((m) => m !== null);
                      if (matchedRoVal && !matchedRoVal.hasEq && ci + 1 < configArgs.length) {
                        ci += 1;
                      }
                      continue;
                    }
                    const fileOpt = matchLongOpt(ca, '--file', 4);
                    if (fileOpt) {
                      if (fileOpt.hasEq) {
                        if (fileOpt.eqValue) configFileTargets.push({ value: fileOpt.eqValue, built: caBuilt });
                      } else if (ci + 1 < configArgs.length) {
                        const nextIdx = ++ci;
                        configFileTargets.push({ value: configArgs[nextIdx]!, built: Boolean(prog.words[gitSubIdx + 2 + nextIdx]?.built) });
                      }
                      continue;
                    }
                    const matchedVal = GIT_CONFIG_VALUE_LONG_SPECS.map(([full, min]) => matchLongOpt(ca, full, min)).find((m) => m !== null);
                    if (matchedVal) {
                      if (!matchedVal.hasEq && ci + 1 < configArgs.length) {
                        ci += 1;
                      }
                      continue;
                    }
                    if (!ca.includes('=') && !GIT_CONFIG_BOOL_LONG_FLAGS.has(ca)) {
                      prevCfgFlagCouldTakeValue = true;
                    }
                    continue;
                  }
                  // Short option cluster: parse char-by-char and stop immediately on `-f` or `-b`
                  // so filename characters (e.g. `-f.zlogin`, `-f.bash_login`, `-fl.pth`) are NEVER
                  // misread as read-only `-l` or mutating `-e`.
                  for (let j = 1; j < ca.length; j += 1) {
                    const ch = ca[j]!;
                    if (ch === 'f') {
                      const attached = ca.slice(j + 1);
                      if (attached.length > 0) {
                        configFileTargets.push({ value: attached, built: caBuilt });
                      } else if (ci + 1 < configArgs.length) {
                        const nextIdx = ++ci;
                        configFileTargets.push({ value: configArgs[nextIdx]!, built: Boolean(prog.words[gitSubIdx + 2 + nextIdx]?.built) });
                      }
                      break;
                    }
                    if (ch === 'b') {
                      if (j === ca.length - 1 && ci + 1 < configArgs.length) {
                        prevCfgFlagCouldTakeValue = true;
                      }
                      break;
                    }
                    if (ch === 'e') {
                      hasMutatingFlag = true;
                      continue;
                    }
                    if (ch === 'l') {
                      hasReadOnlyFlag = true;
                      continue;
                    }
                    if (ch === 'z' || ch === 'h') {
                      continue;
                    }
                    prevCfgFlagCouldTakeValue = true;
                    break;
                  }
                  continue;
                }
                cfgPositionals.push(ca);
              }
              const firstPos = cfgPositionals[0];
              const isMutatingSub =
                firstPos === 'set'
                || firstPos === 'unset'
                || firstPos === 'rename-section'
                || firstPos === 'remove-section'
                || firstPos === 'edit';
              const isReadOnlySub = firstPos === 'list' || firstPos === 'get';
              const isReadOnlyConfig =
                !hasMutatingFlag
                && !isMutatingSub
                && (hasReadOnlyFlag || isReadOnlySub || cfgPositionals.length <= 1);
              if (!isReadOnlyConfig) {
                for (const ft of configFileTargets) pushTarget(ft.value, ft.built);
                return configFileTargets.length > 0
                  ? `git config (${configFileTargets[0]!.value})`
                  : 'git config (.git/config or ~/.gitconfig)';
              }
            }
          } else if (p === 'curl') {
            let remoteName = false;
            let anyRemoteName = false;
            let outputDir: { readonly value: string; readonly built: boolean } | undefined;
            const outputDirs: Array<{ readonly value: string; readonly built: boolean }> = [];
            let explicitOutputs: Array<{ readonly value: string; readonly built: boolean }> = [];
            let urls: string[] = [];
            const allExplicitOutputs: Array<{ readonly value: string; readonly built: boolean }> = [];
            const allUrls: string[] = [];
            let afterDoubleDash = false;
            let prevCurlFlagCouldTakeValue = false;
            const flushCurlBlock = (): void => {
              expandCurlBlockTargets(explicitOutputs, urls, remoteName, outputDir, cwd, pushTarget);
              allExplicitOutputs.push(...explicitOutputs);
              allUrls.push(...urls);
              if (remoteName) anyRemoteName = true;
              remoteName = false;
              outputDir = undefined;
              explicitOutputs = [];
              urls = [];
              afterDoubleDash = false;
              prevCurlFlagCouldTakeValue = false;
            };
            for (let i = 0; i < prog.args.length; i += 1) {
              const a = prog.args[i]!;
              const built = Boolean(prog.words[i + 1]?.built);
              if (!afterDoubleDash && a === '--') {
                if (prevCurlFlagCouldTakeValue) { prevCurlFlagCouldTakeValue = false; continue; }
                afterDoubleDash = true;
                continue;
              }
              prevCurlFlagCouldTakeValue = false;
              if (!afterDoubleDash && (a === '--next' || a === '-:')) {
                flushCurlBlock();
                continue;
              }
              if (!afterDoubleDash && isDynamicOption(a, prog.words[i + 1], built)) {
                return unsure(onlyWhenRun(a, p));
              }
              if (afterDoubleDash || !a.startsWith('-') || a === '-') {
                urls.push(a);
                continue;
              }
              const curlFailClosed = matchCurlFailClosedFlag(a);
              if (curlFailClosed) return unsure(curlFailClosed);
              if (a === '--remote-header-name') return unsure(namedByServer(a, p));
              const curlSideOpt = matchCurlSideOutputLongOpt(a);
              if ((a === '--output' && prog.args[i + 1] !== undefined) || a.startsWith('--output=')) {
                const isEq = a.startsWith('--output=');
                const target = isEq ? a.slice('--output='.length) : prog.args[++i]!;
                const targetBuilt = isEq ? built : Boolean(prog.words[i + 1]?.built);
                if (target !== '-') explicitOutputs.push({ value: target, built: targetBuilt });
              } else if (curlSideOpt !== null && (curlSideOpt.hasEq || prog.args[i + 1] !== undefined)) {
                const target = curlSideOpt.hasEq ? (curlSideOpt.eqValue ?? '') : prog.args[++i]!;
                const targetBuilt = curlSideOpt.hasEq ? built : Boolean(prog.words[i + 1]?.built);
                if (target && target !== '-') pushTarget(target, targetBuilt);
              } else if ((a === '--write-out' && prog.args[i + 1] !== undefined) || a.startsWith('--write-out=')) {
                const isEq = a.startsWith('--write-out=');
                const valBuilt = isEq ? built : Boolean(prog.words[i + 2]?.built);
                const val = isEq ? a.slice('--write-out='.length) : prog.args[++i]!;
                const wo = inspectCurlWriteOutValue(val, valBuilt);
                if (wo.failClosedReason) return unsure(wo.failClosedReason);
                for (const t of wo.targets) pushTarget(t.value, t.built);
              } else if ((a === '--output-dir' && prog.args[i + 1] !== undefined) || a.startsWith('--output-dir=')) {
                const isEq = a.startsWith('--output-dir=');
                const dirVal = isEq ? a.slice('--output-dir='.length) : prog.args[++i]!;
                outputDir = { value: dirVal, built: isEq ? built : Boolean(prog.words[i + 1]?.built) };
                outputDirs.push(outputDir);
                pushTarget(outputDir.value, outputDir.built);
              } else if ((a === '--url' && prog.args[i + 1] !== undefined) || a.startsWith('--url=')) {
                urls.push(a.startsWith('--url=') ? a.slice('--url='.length) : prog.args[++i]!);
              } else if (a === '--remote-name' || a === '--remote-name-all') {
                remoteName = true;
              } else if (a.startsWith('--')) {
                if (!a.includes('=')) {
                  if (CURL_LONG_VALUE_FLAGS.has(a)) { if (prog.args[i + 1] !== undefined) i += 1; }
                  else if (!CURL_SAFE_BOOL_LONG_FLAGS.has(a) && !a.startsWith('--no-')) prevCurlFlagCouldTakeValue = true;
                }
              } else if (!a.startsWith('--') && a.length > 1) {
                for (let j = 1; j < a.length; j += 1) {
                  const ch = a[j]!;
                  if (ch === 'K') return unsure(usesMore('-K', p));
                  if (ch === 'J') return unsure(namedByServer('-J', p));
                  if (ch === 'o') {
                    const attached = a.slice(j + 1);
                    if (attached.length > 0) {
                      if (attached !== '-') explicitOutputs.push({ value: attached, built });
                    } else if (prog.args[i + 1] !== undefined) {
                      const nextIdx = ++i;
                      const next = prog.args[nextIdx]!;
                      if (next !== '-') explicitOutputs.push({ value: next, built: Boolean(prog.words[nextIdx + 1]?.built) });
                    }
                    break;
                  }
                  if (ch === 'D' || ch === 'c') {
                    const attached = a.slice(j + 1);
                    const targetBuilt = attached.length > 0 ? built : Boolean(prog.words[i + 2]?.built);
                    const target = attached.length > 0 ? attached : prog.args[++i];
                    if (target && target !== '-') pushTarget(target, targetBuilt);
                    break;
                  }
                  if (ch === 'w') {
                    const attached = a.slice(j + 1);
                    const valBuilt = attached.length > 0 ? built : Boolean(prog.words[i + 2]?.built);
                    const val = attached.length > 0 ? attached : prog.args[++i];
                    if (val !== undefined) {
                      const wo = inspectCurlWriteOutValue(val, valBuilt);
                      if (wo.failClosedReason) return unsure(wo.failClosedReason);
                      for (const t of wo.targets) pushTarget(t.value, t.built);
                    }
                    break;
                  }
                  if (ch === 'O') {
                    remoteName = true;
                    continue;
                  }
                  if (CURL_SHORT_VALUE_FLAGS.has(ch)) {
                    if (j === a.length - 1 && prog.args[i + 1]) i += 1;
                    break;
                  }
                  if (!CURL_SAFE_BOOL_SHORT_CHARS.has(ch)) {
                    if (j === a.length - 1) prevCurlFlagCouldTakeValue = true;
                    continue;
                  }
                }
              }
            }
            flushCurlBlock();
            for (const dir of outputDirs) {
              expandCurlBlockTargets(allExplicitOutputs, allUrls, anyRemoteName, dir, cwd, pushTarget);
            }
          } else if (p === 'wget') {
            let isSpider = false;
            let outputToStdout = false;
            let hasExplicitOutput = false;
            const outputDirs: Array<{ readonly value: string; readonly built: boolean }> = [];
            const urls: string[] = [];
            let afterDoubleDash = false;
            let prevWgetFlagCouldTakeValue = false;
            for (let i = 0; i < prog.args.length; i += 1) {
              const a = prog.args[i]!;
              const built = Boolean(prog.words[i + 1]?.built);
              if (!afterDoubleDash && a === '--') {
                if (prevWgetFlagCouldTakeValue) { prevWgetFlagCouldTakeValue = false; continue; }
                afterDoubleDash = true;
                continue;
              }
              prevWgetFlagCouldTakeValue = false;
              if (!afterDoubleDash && isDynamicOption(a, prog.words[i + 1], built)) {
                return unsure(onlyWhenRun(a, p));
              }
              if (afterDoubleDash || !a.startsWith('-') || a === '-') {
                urls.push(a);
                continue;
              }
              const wgetFailClosed = matchWgetFailClosedFlag(a);
              if (wgetFailClosed) return unsure(wgetFailClosed);
              if (
                matchesBoolLongOpt(a, '--content-disposition', 10)
                || matchesBoolLongOpt(a, '--trust-server-names', 4)
                || matchesBoolLongOpt(a, '--recursive', 5)
                || matchesBoolLongOpt(a, '--mirror', 4)
                || matchesBoolLongOpt(a, '--page-requisites', 6)
              ) {
                return unsure(namedByServer(a, p));
              }
              const wgetOutOpt = matchLongOpt(a, '--output-document', 10);
              const wgetDirOpt = matchLongOpt(a, '--directory-prefix', 5);
              const wgetSideOpt = matchWgetSideOutputLongOpt(a);
              const wgetExecOpt = matchLongOpt(a, '--execute', 4);
              const applyWgetExec = (dirVal: string, dirBuilt: boolean): RunByItselfChange | undefined => {
                const ex = inspectWgetExecuteDirective(dirVal, dirBuilt);
                if (ex.failClosedReason) return unsure(ex.failClosedReason);
                if (ex.dynamicWrite) return unsure(namedByServer(dirVal.trim(), p));
                if (ex.spiderOverride !== undefined) isSpider = ex.spiderOverride;
                if (ex.outputToStdout) outputToStdout = true;
                if (ex.hasExplicitOutput) hasExplicitOutput = true;
                for (const t of ex.targets) pushTarget(t.value, t.built);
                for (const d of ex.outputDirs ?? []) outputDirs.push(d);
                return undefined;
              };
              if (matchesBoolLongOpt(a, '--spider', 4)) {
                isSpider = true;
              } else if (matchesBoolLongOpt(a, '--no-spider', 7)) {
                isSpider = false;
              } else if (wgetOutOpt !== null && !wgetOutOpt.hasEq && prog.args[i + 1] !== undefined) {
                const nextIdx = ++i;
                const target = prog.args[nextIdx]!;
                if (target === '-') {
                  outputToStdout = true;
                } else {
                  hasExplicitOutput = true;
                  pushTarget(target, Boolean(prog.words[nextIdx + 1]?.built));
                }
              } else if (wgetOutOpt !== null && wgetOutOpt.hasEq) {
                const target = wgetOutOpt.eqValue ?? '';
                if (target === '-') {
                  outputToStdout = true;
                } else if (target) {
                  hasExplicitOutput = true;
                  pushTarget(target, built);
                }
              } else if (wgetSideOpt !== null && !wgetSideOpt.hasEq && prog.args[i + 1] !== undefined) {
                const nextIdx = ++i;
                const target = prog.args[nextIdx]!;
                if (target && target !== '-') pushTarget(target, Boolean(prog.words[nextIdx + 1]?.built));
              } else if (wgetSideOpt !== null && wgetSideOpt.hasEq) {
                const target = wgetSideOpt.eqValue ?? '';
                if (target && target !== '-') pushTarget(target, built);
              } else if (wgetDirOpt !== null && !wgetDirOpt.hasEq && prog.args[i + 1] !== undefined) {
                const nextIdx = ++i;
                outputDirs.push({ value: prog.args[nextIdx]!, built: Boolean(prog.words[nextIdx + 1]?.built) });
              } else if (wgetDirOpt !== null && wgetDirOpt.hasEq) {
                outputDirs.push({ value: wgetDirOpt.eqValue ?? '', built });
              } else if (wgetExecOpt !== null && (!wgetExecOpt.hasEq ? prog.args[i + 1] !== undefined : true)) {
                const valBuilt = wgetExecOpt.hasEq ? built : Boolean(prog.words[i + 2]?.built);
                const val = wgetExecOpt.hasEq ? (wgetExecOpt.eqValue ?? '') : prog.args[++i]!;
                const hit = applyWgetExec(val, valBuilt);
                if (hit) return hit;
              } else if (a.startsWith('--')) {
                if (!a.includes('=')) {
                  if (WGET_LONG_VALUE_FLAGS.has(a)) { if (prog.args[i + 1] !== undefined) i += 1; }
                  else if (!WGET_SAFE_BOOL_LONG_FLAGS.has(a)) prevWgetFlagCouldTakeValue = true;
                }
              } else if (!a.startsWith('--') && a.length > 1) {
                for (let j = 1; j < a.length; j += 1) {
                  const ch = a[j]!;
                  if (ch === 'O') {
                    const attached = a.slice(j + 1);
                    const targetBuilt = attached.length > 0 ? built : Boolean(prog.words[i + 2]?.built);
                    const target = attached.length > 0 ? attached : prog.args[++i];
                    if (target === '-') {
                      outputToStdout = true;
                    } else if (target) {
                      hasExplicitOutput = true;
                      pushTarget(target, targetBuilt);
                    }
                    break;
                  }
                  if (ch === 'o' || ch === 'a') {
                    const attached = a.slice(j + 1);
                    const targetBuilt = attached.length > 0 ? built : Boolean(prog.words[i + 2]?.built);
                    const target = attached.length > 0 ? attached : prog.args[++i];
                    if (target && target !== '-') pushTarget(target, targetBuilt);
                    break;
                  }
                  if (ch === 'P') {
                    const attached = a.slice(j + 1);
                    const targetBuilt = attached.length > 0 ? built : Boolean(prog.words[i + 2]?.built);
                    const target = attached.length > 0 ? attached : prog.args[++i];
                    if (target) outputDirs.push({ value: target, built: targetBuilt });
                    break;
                  }
                  if (ch === 'i') return unsure(worksFromElsewhere('-i', p));
                  if (ch === 'r' || ch === 'm' || ch === 'p') return unsure(namedByServer(`-${ch}`, p));
                  if (ch === 'e') {
                    const attached = a.slice(j + 1);
                    const valBuilt = attached.length > 0 ? built : Boolean(prog.words[i + 2]?.built);
                    const val = attached.length > 0 ? attached : prog.args[++i];
                    if (val !== undefined) {
                      const hit = applyWgetExec(val, valBuilt);
                      if (hit) return hit;
                    }
                    break;
                  }
                  if (WGET_SHORT_VALUE_FLAGS.has(ch)) {
                    if (j === a.length - 1 && prog.args[i + 1]) i += 1;
                    break;
                  }
                  if (!WGET_SAFE_BOOL_SHORT_CHARS.has(ch)) {
                    if (j === a.length - 1) prevWgetFlagCouldTakeValue = true;
                    continue;
                  }
                }
              }
            }
            if (!isSpider && !outputToStdout) {
              if (outputDirs.length > 0) {
                for (const dir of outputDirs) {
                  pushTarget(dir.value, dir.built);
                  for (const u of urls) {
                    const base = extractUrlBasename(u);
                    if (base) pushTarget(join(dir.value, base), dir.built);
                  }
                }
              } else if (!hasExplicitOutput && urls.length > 0) {
                pushTarget(cwd, false);
                for (const u of urls) {
                  const base = extractUrlBasename(u);
                  if (base) pushTarget(join(cwd, base), false);
                }
              }
            }
          } else if (p === 'patch') {
            const patchDirs: Array<{ readonly value: string; readonly built: boolean }> = [];
            const positionalFiles: Array<{ readonly value: string; readonly built: boolean }> = [];
            const outputFiles: Array<{ readonly value: string; readonly built: boolean }> = [];
            let isDryRun = false;
            let afterDoubleDash = false;
            let prevPatchFlagCouldTakeValue = false;
            for (let i = 0; i < prog.args.length; i += 1) {
              const a = prog.args[i]!;
              const built = Boolean(prog.words[i + 1]?.built);
              if (!afterDoubleDash && a === '--') {
                if (prevPatchFlagCouldTakeValue) { prevPatchFlagCouldTakeValue = false; continue; }
                afterDoubleDash = true;
                continue;
              }
              prevPatchFlagCouldTakeValue = false;
              if (!afterDoubleDash && isDynamicOption(a, prog.words[i + 1], built)) {
                return unsure(onlyWhenRun(a, p));
              }
              if (afterDoubleDash || !a.startsWith('-')) {
                positionalFiles.push({ value: a, built });
                pushTarget(a, built);
                continue;
              }
              if (matchesBoolLongOpt(a, '--dry-run', 4)) {
                isDryRun = true;
                continue;
              }
              const patchOutOpt = matchLongOpt(a, '--output', 3);
              const patchRejOpt = matchLongOpt(a, '--reject-file', 11);
              const patchDirOpt = matchLongOpt(a, '--directory', 4);
              const patchOutOrRej = patchOutOpt ?? patchRejOpt;
              if (patchOutOrRej !== null && !patchOutOrRej.hasEq && prog.args[i + 1] !== undefined) {
                const nextIdx = ++i;
                const target = prog.args[nextIdx]!;
                if (target !== '-') outputFiles.push({ value: target, built: Boolean(prog.words[nextIdx + 1]?.built) });
              } else if (patchOutOrRej !== null && patchOutOrRej.hasEq) {
                const target = patchOutOrRej.eqValue ?? '';
                if (target && target !== '-') outputFiles.push({ value: target, built });
              } else if (patchDirOpt !== null && !patchDirOpt.hasEq && prog.args[i + 1] !== undefined) {
                const nextIdx = ++i;
                const dir = prog.args[nextIdx]!;
                const dirBuilt = Boolean(prog.words[nextIdx + 1]?.built);
                patchDirs.push({ value: dir, built: dirBuilt });
                pushTarget(dir, dirBuilt);
              } else if (patchDirOpt !== null && patchDirOpt.hasEq) {
                const dir = patchDirOpt.eqValue ?? '';
                if (dir) {
                  patchDirs.push({ value: dir, built });
                  pushTarget(dir, built);
                }
              } else if (a.startsWith('--')) {
                if (!a.includes('=')) {
                  if (PATCH_LONG_VALUE_SPECS.some(([full, min]) => matchesBoolLongOpt(a, full, min))) {
                    if (prog.args[i + 1] !== undefined) i += 1;
                  } else if (!PATCH_SAFE_BOOL_LONG_FLAGS.has(a)) {
                    prevPatchFlagCouldTakeValue = true;
                  }
                }
              } else if (!a.startsWith('--') && a.length > 1) {
                for (let j = 1; j < a.length; j += 1) {
                  const ch = a[j]!;
                  if (ch === 'o' || ch === 'r') {
                    const attached = a.slice(j + 1);
                    const targetBuilt = attached.length > 0 ? built : Boolean(prog.words[i + 2]?.built);
                    const target = attached.length > 0 ? attached : prog.args[++i];
                    if (target && target !== '-') outputFiles.push({ value: target, built: targetBuilt });
                    break;
                  }
                  if (ch === 'd') {
                    const attached = a.slice(j + 1);
                    const targetBuilt = attached.length > 0 ? built : Boolean(prog.words[i + 2]?.built);
                    const target = attached.length > 0 ? attached : prog.args[++i];
                    if (target) {
                      patchDirs.push({ value: target, built: targetBuilt });
                      pushTarget(target, targetBuilt);
                    }
                    break;
                  }
                  if (PATCH_SHORT_VALUE_FLAGS.has(ch)) {
                    if (j === a.length - 1 && prog.args[i + 1]) i += 1;
                    break;
                  }
                  if (!PATCH_SAFE_BOOL_SHORT_CHARS.has(ch)) {
                    if (j === a.length - 1) prevPatchFlagCouldTakeValue = true;
                    continue;
                  }
                }
              }
            }
            for (const file of outputFiles) {
              pushTarget(file.value, file.built);
            }
            for (const dir of patchDirs) {
              for (const file of [...positionalFiles, ...outputFiles]) {
                if (!isAbsolute(file.value) && !file.value.startsWith('~') && !file.value.startsWith('$HOME') && !file.value.startsWith('${HOME}')) {
                  pushTarget(join(dir.value, file.value), dir.built || file.built);
                }
              }
            }
            if (!isDryRun && patchDirs.length === 0 && outputFiles.length === 0 && positionalFiles.length === 0) {
              pushTarget(cwd, false);
            }
          } else if (p === 'tar' || p === 'gtar' || p === 'bsdtar') {
            let isList = false;
            let isCreate = false;
            let isExtract = false;
            const extractDirs: Array<{ readonly value: string; readonly built: boolean }> = [];
            const archiveFiles: Array<{ readonly value: string; readonly built: boolean }> = [];
            let startIdx = 0;
            // Support legacy un-dashed BSD option bundle as args[0] (e.g. `tar xf archive.tar`, `tar xCf dir archive.tar`, `tar cf ~/.bashrc /tmp/foo`).
            const firstArg = prog.args[0];
            if (firstArg && isDynamicOption(firstArg, prog.words[1], Boolean(prog.words[1]?.built))) {
              return unsure(onlyWhenRun(firstArg, p));
            }
            if (firstArg && !firstArg.startsWith('-') && /^[A-Za-z]+$/.test(firstArg)) {
              startIdx = 1;
              let cursor = 1;
              for (let j = 0; j < firstArg.length; j += 1) {
                const ch = firstArg[j]!;
                if (ch === 't') isList = true;
                else if (ch === 'c' || ch === 'r' || ch === 'u') isCreate = true;
                else if (ch === 'x') isExtract = true;
                else if (ch === 'C') {
                  const dir = prog.args[cursor];
                  if (dir) {
                    extractDirs.push({ value: dir, built: Boolean(prog.words[cursor + 1]?.built) });
                    cursor += 1;
                  }
                } else if (ch === 'f') {
                  const archive = prog.args[cursor];
                  if (archive) {
                    if (archive !== '-') archiveFiles.push({ value: archive, built: Boolean(prog.words[cursor + 1]?.built) });
                    cursor += 1;
                  }
                } else if (TAR_MUTATION_SHORT_VALUE_CHARS.has(ch)) {
                  if (cursor < prog.args.length) cursor += 1;
                }
              }
              startIdx = cursor;
            }
            let afterDoubleDash = false;
            let prevTarFlagCouldTakeValue = false;
            for (let i = startIdx; i < prog.args.length; i += 1) {
              const a = prog.args[i]!;
              const built = Boolean(prog.words[i + 1]?.built);
              if (!afterDoubleDash && a === '--') {
                if (prevTarFlagCouldTakeValue) {
                  prevTarFlagCouldTakeValue = false;
                  continue;
                }
                afterDoubleDash = true;
                continue;
              }
              prevTarFlagCouldTakeValue = false;
              if (!afterDoubleDash && isDynamicOption(a, prog.words[i + 1], built)) {
                return unsure(onlyWhenRun(a, p));
              }
              if (afterDoubleDash || !a.startsWith('-') || a === '-') continue;
              const tarDirOpt = matchLongOpt(a, '--directory', 5);
              const tarFileOpt = matchLongOpt(a, '--file', 4);
              const tarIndexOpt = matchLongOpt(a, '--index-file', 4);
              if (matchesBoolLongOpt(a, '--list', 4)) {
                isList = true;
              } else if (matchesBoolLongOpt(a, '--create', 4) || matchesBoolLongOpt(a, '--append', 4) || matchesBoolLongOpt(a, '--update', 4)) {
                isCreate = true;
              } else if (matchesBoolLongOpt(a, '--extract', 4) || matchesBoolLongOpt(a, '--get', 4)) {
                isExtract = true;
              } else if (tarIndexOpt !== null && !tarIndexOpt.hasEq) {
                if (prog.args[i + 1] !== undefined) {
                  const nextIdx = ++i;
                  const target = prog.args[nextIdx]!;
                  if (target && target !== '-') pushTarget(target, Boolean(prog.words[nextIdx + 1]?.built));
                } else {
                  return unsure(hasNothing(a, p));
                }
              } else if (tarIndexOpt !== null && tarIndexOpt.hasEq) {
                const target = tarIndexOpt.eqValue ?? '';
                if (target && target !== '-') pushTarget(target, built);
              } else if (tarDirOpt !== null && !tarDirOpt.hasEq && prog.args[i + 1] !== undefined) {
                const nextIdx = ++i;
                extractDirs.push({ value: prog.args[nextIdx]!, built: Boolean(prog.words[nextIdx + 1]?.built) });
              } else if (tarDirOpt !== null && tarDirOpt.hasEq) {
                extractDirs.push({ value: tarDirOpt.eqValue ?? '', built });
              } else if (tarFileOpt !== null && !tarFileOpt.hasEq && prog.args[i + 1] !== undefined) {
                const nextIdx = ++i;
                const archive = prog.args[nextIdx]!;
                if (archive !== '-') archiveFiles.push({ value: archive, built: Boolean(prog.words[nextIdx + 1]?.built) });
              } else if (tarFileOpt !== null && tarFileOpt.hasEq) {
                const archive = tarFileOpt.eqValue ?? '';
                if (archive && archive !== '-') archiveFiles.push({ value: archive, built });
              } else if (a.startsWith('--')) {
                if (!a.includes('=')) {
                  if (TAR_MUTATION_VAL_LONG_FLAGS.has(a)) {
                    if (prog.args[i + 1] !== undefined) i += 1;
                  } else if (!TAR_MUTATION_BOOL_LONG_FLAGS.has(a)) {
                    prevTarFlagCouldTakeValue = true;
                  }
                }
              } else if (!a.startsWith('--') && a.length > 1) {
                for (let j = 1; j < a.length; j += 1) {
                  const ch = a[j]!;
                  if (ch === 't') {
                    isList = true;
                    continue;
                  }
                  if (ch === 'c' || ch === 'r' || ch === 'u') {
                    isCreate = true;
                    continue;
                  }
                  if (ch === 'x') {
                    isExtract = true;
                    continue;
                  }
                  if (ch === 'C') {
                    const attached = a.slice(j + 1);
                    if (attached.length > 0) {
                      extractDirs.push({ value: attached, built });
                    } else if (prog.args[i + 1] !== undefined) {
                      const nextIdx = ++i;
                      extractDirs.push({ value: prog.args[nextIdx]!, built: Boolean(prog.words[nextIdx + 1]?.built) });
                    }
                    break;
                  }
                  if (ch === 'f') {
                    const attached = a.slice(j + 1);
                    const archBuilt = attached.length > 0 ? built : Boolean(prog.words[i + 2]?.built);
                    const archive = attached.length > 0 ? attached : prog.args[++i];
                    if (archive && archive !== '-') {
                      archiveFiles.push({ value: archive, built: archBuilt });
                    }
                    break;
                  }
                  if (TAR_MUTATION_SHORT_VALUE_CHARS.has(ch)) {
                    if (j === a.length - 1 && prog.args[i + 1]) i += 1;
                    break;
                  }
                }
              }
            }
            const isExtracting = isExtract || (!isList && !isCreate);
            if (isExtracting) {
              if (extractDirs.length > 0) {
                for (const d of extractDirs) pushTarget(d.value, d.built, true);
              } else {
                pushTarget(cwd, false, true);
              }
            }
            if (isCreate && archiveFiles.length > 0) {
              for (const af of archiveFiles) pushTarget(af.value, af.built);
            }
          } else if (p === 'unzip') {
            let isReadOnlyUnzip = false;
            let sawArchiveOrExclude = false;
            const extractDirs: Array<{ readonly value: string; readonly built: boolean }> = [];
            let afterDoubleDash = false;
            for (let i = 0; i < prog.args.length; i += 1) {
              const a = prog.args[i]!;
              const built = Boolean(prog.words[i + 1]?.built);
              if (!afterDoubleDash && a === '--') { afterDoubleDash = true; sawArchiveOrExclude = true; continue; }
              if (!afterDoubleDash && isDynamicOption(a, prog.words[i + 1], built)) {
                return unsure(onlyWhenRun(a, p));
              }
              if (afterDoubleDash || !a.startsWith('-') || a === '-') { sawArchiveOrExclude = true; continue; }
              if (a === '-x') { sawArchiveOrExclude = true; continue; }
              if (a === '-d' && prog.args[i + 1] !== undefined) {
                const nextIdx = ++i;
                extractDirs.push({ value: prog.args[nextIdx]!, built: Boolean(prog.words[nextIdx + 1]?.built) });
                continue;
              }
              if (!a.startsWith('--') && a.length > 1) {
                for (let j = 1; j < a.length; j += 1) {
                  const ch = a[j]!;
                  if (!sawArchiveOrExclude && !built && (ch === 'l' || ch === 'Z' || ch === 't' || ch === 'v' || ch === 'p')) {
                    isReadOnlyUnzip = true;
                    continue;
                  }
                  if (ch === 'd') {
                    const attached = a.slice(j + 1);
                    if (attached.length > 0) extractDirs.push({ value: attached, built });
                    else if (prog.args[i + 1] !== undefined) {
                      const nextIdx = ++i;
                      extractDirs.push({ value: prog.args[nextIdx]!, built: Boolean(prog.words[nextIdx + 1]?.built) });
                    }
                    break;
                  }
                  if (ch === 'P' || ch === 'O' || ch === 'I') {
                    if (j === a.length - 1 && prog.args[i + 1]) i += 1;
                    break;
                  }
                }
              }
            }
            if (!isReadOnlyUnzip) {
              if (extractDirs.length > 0) {
                for (const d of extractDirs) pushTarget(d.value, d.built, true);
              } else {
                pushTarget(cwd, false, true);
              }
            }
          } else if (p === 'crontab') {
            let sawListFlag = false;
            let sawMutatingOrUnknown = false;
            let afterDoubleDash = false;
            for (let ci = 0; ci < prog.args.length; ci += 1) {
              const a = prog.args[ci]!;
              if (!afterDoubleDash && a === '--') {
                afterDoubleDash = true;
                continue;
              }
              if (afterDoubleDash || !a.startsWith('-') || a === '-') {
                // Any positional file operand (e.g. `crontab -- -l` or `crontab file`) installs a crontab!
                sawMutatingOrUnknown = true;
                break;
              }
              if (a === '-u') {
                if (ci + 1 >= prog.args.length) { sawMutatingOrUnknown = true; break; }
                ci += 1;
                continue;
              }
              if (a === '-l') {
                sawListFlag = true;
                continue;
              }
              if (!a.startsWith('--') && /^-[a-zA-Z]+$/.test(a)) {
                for (let j = 1; j < a.length; j += 1) {
                  const ch = a[j]!;
                  if (ch === 'l') { sawListFlag = true; }
                  else if (ch === 'u') { if (j === a.length - 1) { if (ci + 1 >= prog.args.length) sawMutatingOrUnknown = true; else ci += 1; } break; }
                  else { sawMutatingOrUnknown = true; break; }
                }
                if (sawMutatingOrUnknown) break;
                continue;
              }
              sawMutatingOrUnknown = true;
              break;
            }
            if (!sawListFlag || sawMutatingOrUnknown) return 'crontab';
          } else if (p === 'ssh' || p === 'slogin' || p === 'autossh') {
            for (let i = 0; i < prog.args.length; i += 1) {
              const a = prog.args[i]!;
              if (a === '--') break;
              if (isDynamicOption(a, prog.words[i + 1], Boolean(prog.words[i + 1]?.built))) return unsure(onlyWhenRun(a, p));
              if (!a.startsWith('-') || a === '-') break;
            }
            for (const t of extractSshLogWriteTargets(p, prog.args, prog.words)) pushTarget(t.value, t.built);
          } else if (p === 'socat' || p === 'ncat' || p === 'nc' || p === 'netcat') {
            const netRes = extractNetworkExecWriteTargets(p, prog.words.slice(1));
            for (const t of netRes.targets) pushTarget(t.value, t.built);
            if (netRes.opaque) return unsure(writesUnknown(p));
          } else if (CONTAINER_BUILD_RUNTIMES.has(p)) {
            const buildRes = extractContainerBuildWriteTargets(prog.words.slice(1));
            for (const t of buildRes.targets) pushTarget(t.value, t.built, t.isDirectoryTree);
            if (buildRes.opaque) return unsure(writesUnknown(p));
          } else if (p === '7z' || p === '7za' || p === '7zz' || p === 'cpio') {
            const archRes = extractArchiveDirTreeWriteTargets(p, prog.args, prog.words, cwd, isDynamicOption);
            if (archRes.dynamicError) return unsure(archRes.dynamicError);
            for (const t of archRes.targets) pushTarget(t.value, t.built, t.isDirTree);
          } else {
            const shortValueFlags = p === 'install' ? INSTALL_SHORT_VALUE_FLAGS : CP_MV_LN_SHORT_VALUE_FLAGS;
            const supportsTargetDirFlag = p === 'cp' || p === 'mv' || p === 'install' || p === 'ln';
            let hasParents = false;
            let isRecursiveDirTree = false;
            // What is copied or linked is only read. What is moved is gone afterward.
            let areAllTargets = p !== 'cp' && p !== 'install' && p !== 'ln' && p !== 'rsync';
            let links: 'symbolic' | 'hard' | undefined = p === 'ln' ? 'hard' : undefined;
            const explicitTargetDirs: Array<{ readonly value: string; readonly built: boolean }> = [];
            const positionals: Array<{ readonly value: string; readonly built: boolean }> = [];
            let afterDoubleDash = false;
            let prevCopyFlagCouldTakeValue = false;
            for (let i = 0; i < prog.args.length; i += 1) {
              const a = prog.args[i]!;
              const built = Boolean(prog.words[i + 1]?.built);
              if (!afterDoubleDash && a === '--') {
                if (prevCopyFlagCouldTakeValue) { prevCopyFlagCouldTakeValue = false; continue; }
                afterDoubleDash = true;
                continue;
              }
              prevCopyFlagCouldTakeValue = false;
              if (!afterDoubleDash && isDynamicOption(a, prog.words[i + 1], built)) {
                return unsure(onlyWhenRun(a, p));
              }
              if (afterDoubleDash || !a.startsWith('-')) {
                positionals.push({ value: a, built });
                continue;
              }
              if (p === 'install' && /^(?:-[a-zA-Z]*d|--dir)/.test(a)) areAllTargets = true;
              if (p === 'rsync' && a.startsWith('--remove-s')) areAllTargets = true;
              if (p === 'cp' && /^(?:-[a-zA-Z]*s|--sy)/.test(a)) links = 'symbolic';
              if (p === 'cp' && /^(?:-[a-zA-Z]*l|--li)/.test(a)) links = 'hard';
              if (p === 'ln' && /^(?:-[a-zA-Z]*s|--sy)/.test(a)) links = 'symbolic';
              if (p === 'cp' && matchesBoolLongOpt(a, '--parents', 4)) { hasParents = true; continue; }
              if ((p === 'cp' || p === 'rsync') && (a === '--recursive' || a === '--archive' || a === '--relative' || (!a.startsWith('--') && /^-[^-]*[rRa]/.test(a)))) isRecursiveDirTree = true;
              const targetDirOpt = supportsTargetDirFlag ? matchLongOpt(a, '--target-directory', 3) : null;
              const eq = a.indexOf('=');
              if (targetDirOpt !== null && targetDirOpt.hasEq) {
                const dir = targetDirOpt.eqValue ?? '';
                if (dir) { explicitTargetDirs.push({ value: dir, built }); pushTarget(dir, built); }
              } else if (targetDirOpt !== null && !targetDirOpt.hasEq && prog.args[i + 1] !== undefined) {
                const dir = prog.args[++i]!;
                const dirBuilt = Boolean(prog.words[i + 1]?.built);
                explicitTargetDirs.push({ value: dir, built: dirBuilt });
                pushTarget(dir, dirBuilt);
              } else if (supportsTargetDirFlag && !a.startsWith('--') && a.length > 1) {
                for (let j = 1; j < a.length; j += 1) {
                  const ch = a[j]!;
                  if (ch === 't') {
                    const attached = a.slice(j + 1);
                    if (attached.length > 0) {
                      explicitTargetDirs.push({ value: attached, built });
                      pushTarget(attached, built);
                    } else if (prog.args[i + 1] !== undefined) {
                      const dir = prog.args[++i]!;
                      const dirBuilt = Boolean(prog.words[i + 1]?.built);
                      explicitTargetDirs.push({ value: dir, built: dirBuilt });
                      pushTarget(dir, dirBuilt);
                    }
                    break;
                  }
                  if (shortValueFlags.has(ch)) { if (j === a.length - 1 && prog.args[i + 1]) i += 1; break; }
                  if (!/[A-Za-z0-9]/.test(ch)) break;
                }
              } else if (eq > 0 && eq < a.length - 1) {
                pushTarget(a.slice(eq + 1), built);
              } else if (a.startsWith('--') && eq < 0 && a !== '--archive' && a !== '--recursive' && a !== '--force' && a !== '--verbose' && a !== '--interactive' && a !== '--no-clobber' && a !== '--update') {
                prevCopyFlagCouldTakeValue = true;
              }
            }
            const targetDirs: Array<{ readonly value: string; readonly built: boolean }> = explicitTargetDirs.length > 0
              ? explicitTargetDirs
              : positionals.length >= 2
                ? [positionals.at(-1)!]
                : (p === 'ln' && positionals.length === 1 ? [{ value: cwd, built: false }] : []);
            const sources = explicitTargetDirs.length > 0 || (p === 'ln' && positionals.length === 1)
              ? positionals
              : positionals.slice(0, -1);
            const last = explicitTargetDirs.length === 0 && positionals.length >= 2 ? positionals.at(-1) : undefined;
            for (const { value, built } of areAllTargets ? positionals : last ? [last] : []) pushTarget(value, built);
            /** Whether a file put there keeps the name it has, as in a folder. */
            const canBeFolder = (path: string, built: boolean): boolean => {
              if (last === undefined || positionals.length > 2 || built || folderMayBeMade || /[*?[{]|\/\.{0,2}$|^\.{1,2}$/.test(path)) return true;
              const at = normalizeCandidatePath(path, cwd, homeDir);
              return at === null || isFolder(at) || foldersMade.has(at);
            };
            if (targetDirs.length > 0 && (p === 'cp' || p === 'mv' || p === 'ln' || p === 'install' || p === 'rsync')) {
              for (const targetDirEntry of targetDirs) {
                const expandedDirs = targetDirEntry.built
                  ? [...new Set([targetDirEntry.value, ...expandShellAssignedVars(targetDirEntry.value, assignedMap, homeDir, cwd).values])]
                  : [targetDirEntry.value];
                for (const targetDir of expandedDirs) {
                  if (!targetDir) continue;
                  if (isRecursiveDirTree) pushTarget(targetDir, targetDirEntry.built, true);
                  for (const srcEntry of sources) {
                    const expandedSrcs = srcEntry.built
                      ? [...new Set([srcEntry.value, ...expandShellAssignedVars(srcEntry.value, assignedMap, homeDir, cwd).values])]
                      : [srcEntry.value];
                    for (const src of expandedSrcs) {
                      if (!src) continue;
                      if (
                        p === 'cp'
                        && hasParents
                        && !src.startsWith('~')
                        && !src.startsWith('$HOME')
                        && !src.startsWith('${HOME}')
                      ) {
                        pushTarget(join(targetDir, isAbsolute(src) ? src.replace(/^\/+/, '') : src), targetDirEntry.built || srcEntry.built);
                      }
                      if (p === 'rsync' && (src.endsWith('/') || ELSEWHERE_RE.test(targetDir))) continue;
                      const trimmedSrc = src.replace(/\/+$/, '');
                      if (!trimmedSrc) continue;
                      const srcBase = basename(trimmedSrc);
                      const isInFolder = canBeFolder(targetDir, targetDirEntry.built);
                      if ((isInFolder || !pathRunsByItself(srcBase)) && srcBase && srcBase !== '.' && srcBase !== '..') {
                        pushTarget(join(targetDir, srcBase), targetDirEntry.built || srcEntry.built);
                      }
                      if (!links) continue;
                      for (const path of isInFolder ? [join(targetDir, srcBase), targetDir] : [targetDir]) {
                        const at = normalizeCandidatePath(path, cwd, homeDir);
                        if (at !== null) newLinks.push({ at, leadsTo: trimmedSrc, built: srcEntry.built, from: links === 'hard' ? cwd : dirname(at) });
                      }
                    }
                  }
                }
              }
            }
          }
          for (const wt of writeTargets) {
            const hit = checkWriteTarget(wt.value, wt.built, cwd, wt.isDirTree);
            if (hit) return hit;
          }
          linksMade.push(...newLinks);
          if (p !== 'touch' && p !== 'tee') folderMayBeMade = true;
          recordProgramWritesForScriptCheck(prog, writeState, homeDir);
        }
      }
    }
  }
  return undefined;
}
