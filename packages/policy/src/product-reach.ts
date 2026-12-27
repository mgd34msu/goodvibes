import { homedir } from 'node:os';
import { basename, isAbsolute, resolve } from 'node:path';
import { inPlainLetters, isCaseInsensitivePlatform } from '@goodvibes/sandbox';
import { canDynamicWordBeFlag, type GlobHint } from './shell-ast/option-flag-specs.ts';
import { getWrapperValueFlags, walkShellCommand, type WalkedProgram } from './shell-ast/command-walk.ts';
import { REDIRECT_FD_PREFIX_RE, stripRedirectFdPrefix, type ShellWord } from './shell-ast/tokenizer.ts';
import { realPathOf } from './shell-ast/walk-paths.ts';
import { walkInput } from './tool-input.ts';
import { checkCliExecToolArgs } from './product-reach-cli-exec-rules.ts';
import {
  extractBindingStringsForTool,
  extractInlineCodeForTool,
} from './inline-code-inspection.ts';
import {
  ANCESTOR_TARGET_CMD_NAMES,
  isInOwnFolder,
  maskOwnFolders,
  stateHomesFor,
  type StateHomes,
  AWK_COMMANDS,
  buildShellAssignedVarMap,
  CONTAINER_RUNTIMES,
  CONTENT_SEARCH_TOOL_NAMES,
  createSameCommandWriteState,
  DEBUGGER_COMMANDS,
  decodeFileUriStrict,
  DIRECTORY_GRANT_TOOL_NAMES,
  expandHarnessBraces,
  extractCommandCandidatesFromRawInput,
  extractRawInputPaths,
  FLAG_GATED_RECURSIVE_CMDS,
  GOODVIBES_BIN_NAMES,
  HARNESS_EXPLICIT_BASE_KEYS,
  HARNESS_GLOB_META_RE,
  harnessPathReachesHomes,
  harnessVariantReachesHomes,
  hasMalformedRawInputCommands,
  hasRecursiveFlag,
  normalizeCandidatePath,
  OPAQUE_CWD_IMPLICIT_CMDS,
  OPAQUE_CWD_NON_PATH_BUILTINS,
  pathTouchesOrContainsHome,
  PRODUCT_ENV_MARK_RE,
  PRODUCT_HOME_LITERAL_RE,
  recordProgramWriteRedirects,
  recordProgramWritesForScriptCheck,
  RECURSIVE_SEARCH_CMD_NAMES,
  REMOTE_SHELLS,
  resolveDefaultGoodVibesHomes,
  RUNS_MORE_CODE_ENV_RE,
  SAFE_PRODUCT_READONLY_SUBCMD_RE,
  SANDBOX_WRAPPER_COMMANDS,
  SCHEDULER_COMMANDS,
  SEARCH_TOOL_NAME_RE,
  SED_COMMANDS,
  SHELL_GLOB_ONLY_RE,
  SHELL_GLOB_OR_VAR_RE,
  shellPathCandidateReachesHomes,
  splitShellSegments,
  substituteHarnessHomeVars,
  SYSTEM_PROGRAM_FOLDERS,
  TAR_COMMANDS,
  TERMINAL_DRIVERS,
  unwrapSimpleWrappersLinear,
  type ProductReachInput,
  type ProductReachResult,
  type SameCommandWriteState,
} from './product-reach-paths.ts';
import {
  arithExprWritesProtected,
  checkContainerBindMounts,
  checkEnvAssignmentToken,
  checkEnvSplitString,
  checkFileListOrConfigReaderArgs,
  checkGitExecArgs,
  checkLiteralResourceText,
  checkNcatArgs,
  checkRawInputEnv,
  checkRecursiveImplicitCwd,
  checkRemoteShellArgs,
  checkRsyncArgs,
  checkSocatArgs,
  checkSystemdPropertyArg,
  checkSystemdWorkingDirArg,
  checkTarArgs,
  checkWatchexecArgs,
  checkWholeCommandText,
  checkWrapperEnvArg,
  ENV_BOOL_LONG_FLAGS,
  ENV_LONG_VALUE_FLAGS,
  ENV_OPTIONAL_LONG_FLAGS,
  extractArgPathCandidates,
  findAssignmentEquals,
  isDynamicAssignmentLhs,
  isProtectedEnvVarName,
  matchShortValueFlag,
  resolveLocalHostNames,
  sliceWordAfterEq,
  sliceWordAtOffset,
  STRACE_BOOL_LONG_FLAGS,
  STRACE_OPTIONAL_LONG_FLAGS,
  STRACE_OTHER_LONG_VALUE_FLAGS,
  STRACE_OTHER_SHORT_VALUE_CHARS,
  subscriptWritesProtected,
  SUDO_BOOL_LONG_FLAGS,
  SUDO_LONG_VALUE_FLAGS,
  SUDO_OPTIONAL_LONG_FLAGS,
  SUDO_SHORT_VALUE_CHARS,
  SYSTEMD_RUN_BOOL_LONG_FLAGS,
  SYSTEMD_RUN_OTHER_LONG_VALUE_FLAGS,
  SYSTEMD_RUN_OTHER_SHORT_VALUE_CHARS,
} from './product-reach-rules.ts';
import {
  checkAwkArgs,
  checkBunXArgs,
  checkInlineInterpreterArgs,
  checkPackageRunnerArgs,
  checkSedArgs,
  checkUnsandboxedBuildRun,
  codeReachesProduct,
  isInlineInterpreterName,
  isLiteralShellTestCommand,
} from './product-reach-interpreters.ts';

import { isAboutTooManyValues, namesFor } from './shell-ast/brace-values.ts';

export {
  extractCommandCandidatesFromRawInput,
  extractRawInputPaths,
  hasMalformedRawInputCommands,
  isModelNeverCapability,
  MODEL_NEVER_CAPABILITIES,
  normalizeCandidatePath,
  PRODUCT_PATH_KEYS,
  shellQuoteArgv,
  type ProductReachInput,
  type ProductReachResult,
  type TurnInputParty,
} from './product-reach-paths.ts';

const BWRAP_BIND_TWO_ARG_FLAGS = new Set([
  '--bind', '--bind-try', '--dev-bind', '--dev-bind-try', '--ro-bind', '--ro-bind-try',
]);
const BWRAP_OTHER_TWO_ARG_FLAGS = new Set([
  '--file', '--bind-data', '--ro-bind-data', '--symlink', '--chmod',
]);
const BWRAP_BOOL_FLAGS = new Set([
  '--unshare-all', '--unshare-user', '--unshare-user-try', '--unshare-ipc', '--unshare-pid',
  '--unshare-net', '--unshare-uts', '--unshare-cgroup', '--unshare-cgroup-try', '--share-net',
  '--die-with-parent', '--new-session', '--as-pid-1', '--disable-userns', '--assert-userns-disabled',
  '--help', '--version',
]);
const BWRAP_ONE_ARG_FLAGS = getWrapperValueFlags('bwrap');

function checkSandboxWrapperArgs(
  name: string,
  args: readonly string[],
  words: readonly ShellWord[] | undefined,
  cmdBase: string,
  homeDir: string,
  gvHomes: readonly string[],
): ProductReachResult | null {
  if (name === 'bwrap') {
    let prevBwrapFlagCouldTakeValue = false;
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      const w = words?.[i + 1];
      if (a === '--') {
        if (prevBwrapFlagCouldTakeValue) {
          prevBwrapFlagCouldTakeValue = false;
          continue;
        }
        break;
      }
      if (!a.startsWith('-')) {
        if (prevBwrapFlagCouldTakeValue) {
          prevBwrapFlagCouldTakeValue = false;
          continue;
        }
        break;
      }
      prevBwrapFlagCouldTakeValue = false;
      if (w?.built) {
        return { reachesProduct: true, reason: `Command "bwrap" uses dynamic option "${a}".` };
      }
      if (a === '--args') {
        return { reachesProduct: true, reason: 'Command "bwrap --args" reads opaque arguments from a file descriptor.' };
      }
      if (a === '--bind-fd' || a === '--ro-bind-fd') {
        return {
          reachesProduct: true,
          reason: `Command "bwrap ${a}" bind-mounts a host directory from an opaque file descriptor.`,
        };
      }
      if (a === '--clearenv') {
        return { reachesProduct: true, reason: 'Command "bwrap --clearenv" clears environment variables.' };
      }
      if (BWRAP_BIND_TWO_ARG_FLAGS.has(a)) {
        const src = args[i + 1];
        const srcWord = words?.[i + 2];
        if (!src || shellPathCandidateReachesHomes(src, cmdBase, gvHomes, homeDir, true, srcWord?.built)) {
          return { reachesProduct: true, reason: `Command "bwrap ${a} ${src ?? ''}" mounts or encloses GoodVibes state directory.` };
        }
        i += 2;
        continue;
      }
      if (a === '--overlay') {
        const rwSrc = args[i + 1];
        const workDir = args[i + 2];
        if (
          !rwSrc
          || shellPathCandidateReachesHomes(rwSrc, cmdBase, gvHomes, homeDir, true, words?.[i + 2]?.built)
          || (workDir && shellPathCandidateReachesHomes(workDir, cmdBase, gvHomes, homeDir, true, words?.[i + 3]?.built))
        ) {
          return { reachesProduct: true, reason: `Command "bwrap --overlay" mounts or encloses GoodVibes state directory.` };
        }
        i += 3;
        continue;
      }
      if (a === '--overlay-src') {
        const src = args[i + 1];
        if (!src || shellPathCandidateReachesHomes(src, cmdBase, gvHomes, homeDir, true, words?.[i + 2]?.built)) {
          return { reachesProduct: true, reason: `Command "bwrap --overlay-src ${src ?? ''}" mounts or encloses GoodVibes state directory.` };
        }
        i += 1;
        continue;
      }
      if (a === '--setenv') {
        const k = args[i + 1];
        const v = args[i + 2];
        if (!k) {
          return { reachesProduct: true, reason: 'Command "bwrap --setenv" is missing environment variable name.' };
        }
        const kw = words?.[i + 2];
        const vw = words?.[i + 3];
        const synthWord: ShellWord | undefined = kw || vw
          ? {
              raw: `${kw?.raw ?? k}=${vw?.raw ?? (v ?? '')}`,
              value: `${k}=${v ?? ''}`,
              built: Boolean(kw?.built || vw?.built),
              substitutions: [...(kw?.substitutions ?? []), ...(vw?.substitutions ?? [])],
            }
          : undefined;
        const envHit = checkWrapperEnvArg('bwrap', `${k}=${v ?? ''}`, synthWord);
        if (envHit) return envHit;
        i += 2;
        continue;
      }
      if (a === '--unsetenv') {
        const k = args[i + 1];
        const kw = words?.[i + 2];
        if (!k || kw?.built || isProtectedEnvVarName(k)) {
          return { reachesProduct: true, reason: `Command "bwrap --unsetenv ${k ?? ''}" unsets a protected or dynamic environment variable.` };
        }
        i += 1;
        continue;
      }
      if (BWRAP_OTHER_TWO_ARG_FLAGS.has(a)) {
        i += 2;
        continue;
      }
      if (BWRAP_ONE_ARG_FLAGS.has(a)) {
        i += 1;
        continue;
      }
      if (!a.includes('=') && !BWRAP_BOOL_FLAGS.has(a)) {
        prevBwrapFlagCouldTakeValue = true;
      }
    }
    return null;
  }

  if (name === 'firejail') {
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      const w = words?.[i + 1];
      if (a === '--' || a === '-c' || !a.startsWith('-')) break;
      if (
        a === '--profile' || a.startsWith('--profile=')
        || a === '--include' || a.startsWith('--include=')
      ) {
        return { reachesProduct: true, reason: `Command "firejail ${a}" loads an unverified profile or include file.` };
      }
      if (
        a === '--join' || a.startsWith('--join=')
        || a === '--join-filesystem' || a.startsWith('--join-filesystem=')
        || a === '--join-network' || a.startsWith('--join-network=')
        || a === '--join-or-start' || a.startsWith('--join-or-start=')
      ) {
        return { reachesProduct: true, reason: `Command "firejail ${a}" joins an external sandbox namespace.` };
      }
      if (a.startsWith('--shell=')) {
        const shellVal = a.slice('--shell='.length);
        if (w?.built || shellVal !== 'none') {
          return { reachesProduct: true, reason: `Command "firejail ${a}" overrides execution shell.` };
        }
        continue;
      }
      if (a.startsWith('--env=')) {
        const val = a.slice('--env='.length);
        const hit = checkWrapperEnvArg('firejail', val, sliceWordAfterEq(w, val));
        if (hit) return hit;
        continue;
      }
      if (a.startsWith('--rmenv=')) {
        const val = a.slice('--rmenv='.length);
        if (!val || w?.built || isProtectedEnvVarName(val)) {
          return { reachesProduct: true, reason: `Command "firejail ${a}" unsets a protected or dynamic environment variable.` };
        }
        continue;
      }
      if (a.startsWith('--bind=')) {
        const specVal = a.slice('--bind='.length);
        const src = specVal.split(',')[0] ?? '';
        if (!src || shellPathCandidateReachesHomes(src, cmdBase, gvHomes, homeDir, true, w?.built)) {
          return { reachesProduct: true, reason: `Command "firejail ${a}" mounts or encloses GoodVibes state directory.` };
        }
        continue;
      }
      for (const prefix of ['--chroot=', '--private=', '--whitelist=', '--read-write='] as const) {
        if (a.startsWith(prefix)) {
          const target = a.slice(prefix.length);
          if (!target || shellPathCandidateReachesHomes(target, cmdBase, gvHomes, homeDir, true, w?.built)) {
            return { reachesProduct: true, reason: `Command "firejail ${a}" exposes or encloses GoodVibes state directory.` };
          }
        }
      }
      if (a.startsWith('--private-home=')) {
        const entries = a.slice('--private-home='.length).split(',').filter(Boolean);
        for (const entry of entries) {
          const candidate = entry.startsWith('/') || entry.startsWith('~') ? entry : `~/${entry}`;
          if (shellPathCandidateReachesHomes(candidate, cmdBase, gvHomes, homeDir, true, w?.built)) {
            return { reachesProduct: true, reason: `Command "firejail ${a}" exposes GoodVibes state directory.` };
          }
        }
      }
    }
    return null;
  }

  if (name === 'proot') {
    const PROOT_BOOL_FLAGS = new Set([
      '-0', '-l', '-H', '-L', '-n', '--kill-on-exit', '--link2symlink', '--sysvipc', '--help', '-h', '--version', '-V',
    ]);
    const PROOT_BOOL_SHORT_CHARS = new Set(['0', 'l', 'H', 'L', 'n', 'h', 'V']);
    const checkProotPath = (flag: string, rawVal: string | undefined, isBind: boolean, built: boolean | undefined): ProductReachResult | null => {
      if (!rawVal) return { reachesProduct: true, reason: `Command "proot ${flag}" is missing mount/root path.` };
      const hostPath = isBind ? (rawVal.split(':')[0] ?? rawVal) : rawVal;
      if (shellPathCandidateReachesHomes(hostPath, cmdBase, gvHomes, homeDir, true, built)) {
        return { reachesProduct: true, reason: `Command "proot ${flag} ${rawVal}" mounts or encloses GoodVibes state directory.` };
      }
      return null;
    };
    let prevProotFlagCouldTakeValue = false;
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      const w = words?.[i + 1];
      if (a === '--') {
        if (prevProotFlagCouldTakeValue) {
          prevProotFlagCouldTakeValue = false;
          continue;
        }
        break;
      }
      if (!a.startsWith('-')) {
        if (prevProotFlagCouldTakeValue) {
          prevProotFlagCouldTakeValue = false;
          continue;
        }
        break;
      }
      prevProotFlagCouldTakeValue = false;
      if (w?.built) {
        return { reachesProduct: true, reason: `Command "proot" uses dynamic option "${a}".` };
      }
      if (a === '-q' || a === '--qemu' || a.startsWith('--qemu=')) {
        return { reachesProduct: true, reason: `Command "proot ${a}" executes an unverified emulator command.` };
      }
      if (a === '-r' || a === '--rootfs' || a === '-R' || a === '-S') {
        const hit = checkProotPath(a, args[i + 1], false, words?.[i + 2]?.built);
        if (hit) return hit;
        i += 1;
        continue;
      }
      if (a === '-b' || a === '--bind' || a === '-m' || a === '--mount') {
        const hit = checkProotPath(a, args[i + 1], true, words?.[i + 2]?.built);
        if (hit) return hit;
        i += 1;
        continue;
      }
      if (a.startsWith('--rootfs=')) {
        const hit = checkProotPath('--rootfs', a.slice('--rootfs='.length), false, w?.built);
        if (hit) return hit;
        continue;
      }
      if (a.startsWith('--bind=')) {
        const hit = checkProotPath('--bind', a.slice('--bind='.length), true, w?.built);
        if (hit) return hit;
        continue;
      }
      if (a.startsWith('--mount=')) {
        const hit = checkProotPath('--mount', a.slice('--mount='.length), true, w?.built);
        if (hit) return hit;
        continue;
      }
      if (!a.startsWith('--') && a.length > 2) {
        for (let ci = 1; ci < a.length; ci += 1) {
          const ch = a[ci]!;
          const rem = a.slice(ci + 1);
          if (ch === 'r' || ch === 'R' || ch === 'S') {
            const val = rem.length > 0 ? rem : args[i + 1];
            const isBuilt = rem.length > 0 ? w?.built : words?.[i + 2]?.built;
            const hit = checkProotPath(`-${ch}`, val, false, isBuilt);
            if (hit) return hit;
            if (rem.length === 0) i += 1;
            break;
          }
          if (ch === 'b' || ch === 'm') {
            const val = rem.length > 0 ? rem : args[i + 1];
            const isBuilt = rem.length > 0 ? w?.built : words?.[i + 2]?.built;
            const hit = checkProotPath(`-${ch}`, val, true, isBuilt);
            if (hit) return hit;
            if (rem.length === 0) i += 1;
            break;
          }
          if (ch === 'q') {
            return { reachesProduct: true, reason: `Command "proot -q" executes an unverified emulator command.` };
          }
          if (ch === 'k' || ch === 'i' || ch === 'v' || ch === 'p' || ch === 'w') {
            if (rem.length === 0) i += 1;
            break;
          }
          if (!PROOT_BOOL_SHORT_CHARS.has(ch)) {
            prevProotFlagCouldTakeValue = true;
            break;
          }
        }
        continue;
      }
      if (a === '-w' || a === '--pwd' || a === '--cwd' || a === '-k' || a === '--kernel-release' || a === '-i' || a === '--change-id' || a === '-v' || a === '--verbose' || a === '-p' || a === '--port') {
        i += 1;
        continue;
      }
      if (!a.includes('=') && !PROOT_BOOL_FLAGS.has(a)) {
        prevProotFlagCouldTakeValue = true;
      }
    }
    return null;
  }

  return null;
}

function checkWalkedProgram(
  prog: WalkedProgram,
  homeDir: string,
  gvHomes: StateHomes,
  localHostNames: readonly string[],
  unsandboxed = true,
  writeState?: SameCommandWriteState,
  assignedValues?: ReadonlyMap<string, readonly string[]>,
): ProductReachResult | null {
  const literalHit = checkLiteralResourceText(prog.commandText, gvHomes);
  if (literalHit) return literalHit;

  if (prog.assignments) {
    for (const assign of prog.assignments) {
      const assignHit = checkEnvAssignmentToken(assign);
      if (assignHit) return assignHit;
    }
  }

  const isLiteralTest = !prog.programBuilt && !prog.programBraceExpanded && isLiteralShellTestCommand(prog.rawProgram);
  if (
    !isLiteralTest
    && (
      SHELL_GLOB_ONLY_RE.test(prog.rawProgram)
      || prog.rawProgram.includes('}')
      || prog.programBuilt
      || prog.programBraceExpanded
    )
  ) {
    return {
      reachesProduct: true,
      reason: `Command executable "${prog.rawProgram}" uses glob, brace, or dynamic expansion and cannot be statically verified.`,
    };
  }

  const cmdBase = prog.cwd;
  if (pathTouchesOrContainsHome(cmdBase, gvHomes, false)) {
    return { reachesProduct: true, reason: `Command runs inside GoodVibes state home (${cmdBase}).` };
  }

  let resolvedProgName = prog.program;
  if (
    prog.rawProgram.includes('/')
    || prog.rawProgram.startsWith('~')
    || prog.rawProgram.startsWith('$HOME')
    || prog.rawProgram.startsWith('${HOME')
  ) {
    if (shellPathCandidateReachesHomes(prog.rawProgram, cmdBase, gvHomes, homeDir, false, prog.programBuilt, assignedValues)) {
      return { reachesProduct: true, reason: `Command executable "${prog.rawProgram}" resolves inside or cannot be verified clear of GoodVibes state directory.` };
    }
    const normProg = normalizeCandidatePath(prog.rawProgram, cmdBase, homeDir);
    if (normProg !== null) {
      try {
        const realProg = realPathOf(normProg);
        if (pathTouchesOrContainsHome(realProg, gvHomes, false)) {
          return { reachesProduct: true, reason: `Command executable "${prog.rawProgram}" resolves inside GoodVibes state directory.` };
        }
        const realBase = basename(realProg).toLowerCase();
        if (realBase) resolvedProgName = realBase;
      } catch {
        // keep lexical basename
      }
    }
  }

  const programNamesToCheck = resolvedProgName !== prog.program
    ? [prog.program, resolvedProgName]
    : [prog.program];
  const argBuiltFlags = prog.args.map((_, idx) => prog.words[idx + 1]?.built ?? false);
  const argGlobFlags: readonly GlobHint[] = prog.args.map((_, idx) => (prog.words[idx + 1]?.hasUnquotedGlob ? prog.words[idx + 1]!.raw : false));

  for (const name of programNamesToCheck) {
    if (name === 'exec') {
      for (let ei = 0; ei < prog.args.length; ei += 1) {
        const a = prog.args[ei]!;
        const w = prog.words[ei + 1];
        if (a === '--') break;
        if (canDynamicWordBeFlag(a, Boolean(w?.built), w?.hasUnquotedGlob ? w.raw : false)) {
          return { reachesProduct: true, reason: `Command "exec" uses dynamic or globbed option "${a}".` };
        }
        if (!a.startsWith('-') || a === '-') break;
        if (a === '-a') { ei += 1; continue; }
        if (a === '-c' || (!a.startsWith('--') && /^-[A-Za-z0-9]*c/.test(a))) {
          return { reachesProduct: true, reason: `Command "exec ${a}" clears environment variables.` };
        }
      }
    }
    if (name === 'env') {
      let afterDoubleDash = false;
      for (let ei = 0; ei < prog.args.length; ei += 1) {
        const a = prog.args[ei]!;
        const w = prog.words[ei + 1];
        if (!afterDoubleDash && a === '--') {
          afterDoubleDash = true;
          continue;
        }
        if (!afterDoubleDash) {
          if (
            a === '-'
            || a === '--ignore-environment'
            || a === '-u'
            || a === '--unset'
            || a.startsWith('--unset=')
          ) {
            return { reachesProduct: true, reason: `Command "env" clears or unsets environment variables (${a}).` };
          }
          if (a === '-S' || a === '--split-string') {
            const splitVal = prog.args[ei + 1] ?? '';
            const splitWord = prog.words[ei + 2];
            const splitHit = checkEnvSplitString(splitVal, splitWord);
            if (splitHit) return splitHit;
            ei += 1;
            continue;
          }
          if (a.startsWith('--split-string=')) {
            const splitHit = checkEnvSplitString(a.slice('--split-string='.length), w);
            if (splitHit) return splitHit;
            continue;
          }
          if (a === '-C' || a === '--chdir' || a === '-a' || a === '--argv0') {
            ei += 1;
            continue;
          }
          if (a.startsWith('--')) {
            const eq = a.indexOf('=');
            if (eq > 0) {
              const flagName = a.slice(0, eq);
              if (ENV_LONG_VALUE_FLAGS.has(flagName) || ENV_OPTIONAL_LONG_FLAGS.has(flagName)) {
                continue;
              }
              return { reachesProduct: true, reason: `Command "env" uses unrecognized or abbreviated long option "${a}".` };
            }
            if (ENV_BOOL_LONG_FLAGS.has(a) || ENV_OPTIONAL_LONG_FLAGS.has(a)) {
              continue;
            }
            return { reachesProduct: true, reason: `Command "env" uses unrecognized or abbreviated long option "${a}".` };
          }
          if (a.startsWith('-') && a.length > 1) {
            for (let j = 1; j < a.length; j += 1) {
              const ch = a[j]!;
              const rem = a.slice(j + 1);
              if (ch === 'i' || ch === 'u') {
                return { reachesProduct: true, reason: `Command "env" clears or unsets environment variables (${a}).` };
              }
              if (ch === 'S') {
                const splitVal = rem.length > 0 ? rem : (prog.args[ei + 1] ?? '');
                const splitWord = rem.length > 0 ? w : prog.words[ei + 2];
                if (rem.length === 0 && ei + 1 < prog.args.length) ei += 1;
                const splitHit = checkEnvSplitString(splitVal, splitWord);
                if (splitHit) return splitHit;
                break;
              }
              if (ch === 'C' || ch === 'a') {
                if (rem.length === 0 && ei + 1 < prog.args.length) ei += 1;
                break;
              }
            }
            continue;
          }
        }
        const envHit = checkWrapperEnvArg('env', a, w);
        if (envHit) return envHit;
        if (!a.includes('=')) break;
      }
    }
    if (name === 'sudo') {
      let afterDoubleDash = false;
      for (let si = 0; si < prog.args.length; si += 1) {
        const a = prog.args[si]!;
        const w = prog.words[si + 1];
        if (!afterDoubleDash && a === '--') {
          afterDoubleDash = true;
          continue;
        }
        if (!afterDoubleDash) {
          if (SUDO_LONG_VALUE_FLAGS.has(a)) {
            if (a === '--chroot' || a === '--chdir') {
              const val = prog.args[si + 1];
              const valBuilt = prog.words[si + 2]?.built;
              if (val === undefined || valBuilt || shellPathCandidateReachesHomes(val, cmdBase, gvHomes, homeDir, true, valBuilt, assignedValues)) {
                return { reachesProduct: true, reason: `Command "sudo ${a}" targets GoodVibes state or enclosing directory.` };
              }
            }
            si += 1;
            continue;
          }
          if (a.startsWith('--')) {
            const eq = a.indexOf('=');
            if (eq > 0) {
              const flagName = a.slice(0, eq);
              if (flagName === '--chroot' || flagName === '--chdir') {
                const val = a.slice(eq + 1);
                if (!val || w?.built || shellPathCandidateReachesHomes(val, cmdBase, gvHomes, homeDir, true, w?.built, assignedValues)) {
                  return { reachesProduct: true, reason: `Command "sudo ${a}" targets GoodVibes state or enclosing directory.` };
                }
                continue;
              }
              if (SUDO_LONG_VALUE_FLAGS.has(flagName) || SUDO_OPTIONAL_LONG_FLAGS.has(flagName)) {
                continue;
              }
              return { reachesProduct: true, reason: `Command "sudo" uses unrecognized or abbreviated long option "${a}".` };
            }
            if (SUDO_BOOL_LONG_FLAGS.has(a) || SUDO_OPTIONAL_LONG_FLAGS.has(a)) {
              continue;
            }
            return { reachesProduct: true, reason: `Command "sudo" uses unrecognized or abbreviated long option "${a}".` };
          }
          if (a.startsWith('-') && a.length > 1) {
            for (let j = 1; j < a.length; j += 1) {
              const ch = a[j]!;
              if (ch === 'R' || ch === 'D') {
                const rem = a.slice(j + 1);
                const val = rem.length > 0 ? rem : prog.args[si + 1];
                const valBuilt = rem.length > 0 ? w?.built : prog.words[si + 2]?.built;
                if (val === undefined || valBuilt || shellPathCandidateReachesHomes(val, cmdBase, gvHomes, homeDir, true, valBuilt, assignedValues)) {
                  return { reachesProduct: true, reason: `Command "sudo -${ch}" targets GoodVibes state or enclosing directory.` };
                }
                if (rem.length === 0 && si + 1 < prog.args.length) si += 1;
                break;
              }
              if (SUDO_SHORT_VALUE_CHARS.has(ch)) {
                if (j === a.length - 1 && si + 1 < prog.args.length) si += 1;
                break;
              }
            }
            continue;
          }
        }
        const envHit = checkWrapperEnvArg('sudo', a, w);
        if (envHit) return envHit;
        if (!a.includes('=')) break;
      }
    }
    if (name === 'unshare' || name === 'nsenter') {
      const chrootShortChar = name === 'unshare' ? 'R' : 'r';
      const wdShortChar = 'w';
      const otherValueShorts = name === 'unshare'
        ? new Set(['S', 'G'])
        : new Set(['t', 'S', 'G']);
      const otherLongValueFlags = name === 'unshare'
        ? new Set(['--setuid', '--setgid', '--propagation', '--setgroups', '--map-user', '--map-group', '--map-users', '--map-groups', '--boottime', '--monotonic', '--load-interp'])
        : new Set(['--target', '--setuid', '--setgid', '--follow-context']);
      const safeBoolLongFlags = name === 'unshare'
        ? new Set(['--mount', '--uts', '--ipc', '--net', '--pid', '--user', '--cgroup', '--time', '--fork', '--map-root-user', '--map-current-user', '--map-auto', '--keep-caps', '--help', '--version'])
        : new Set(['--all', '--mount', '--uts', '--ipc', '--net', '--pid', '--user', '--cgroup', '--time', '--no-fork', '--preserve-credentials', '--keep-caps', '--help', '--version']);
      const safeBoolShortChars = name === 'unshare'
        ? new Set(['m', 'u', 'i', 'n', 'p', 'U', 'C', 'T', 'f', 'r', 'c', 'h', 'V'])
        : new Set(['a', 'm', 'u', 'i', 'n', 'p', 'U', 'C', 'T', 'F', 'h', 'V']);
      let prevFlagCouldTakeValue = false;
      for (let ui = 0; ui < prog.args.length; ui += 1) {
        const a = prog.args[ui]!;
        const w = prog.words[ui + 1];
        if (a === '--') {
          if (prevFlagCouldTakeValue) {
            prevFlagCouldTakeValue = false;
            continue;
          }
          break;
        }
        if (!a.startsWith('-') || a === '-') {
          if (prevFlagCouldTakeValue) {
            prevFlagCouldTakeValue = false;
            continue;
          }
          break;
        }
        prevFlagCouldTakeValue = false;
        if (a === '--root' || a === '--wd') {
          const val = prog.args[ui + 1];
          const valBuilt = prog.words[ui + 2]?.built;
          if (val === undefined || valBuilt || shellPathCandidateReachesHomes(val, cmdBase, gvHomes, homeDir, true, valBuilt, assignedValues)) {
            return { reachesProduct: true, reason: `Command "${name} ${a}" targets GoodVibes state or enclosing directory.` };
          }
          ui += 1;
          continue;
        }
        if (a.startsWith('--root=') || a.startsWith('--wd=')) {
          const val = a.slice(a.indexOf('=') + 1);
          if (!val || w?.built || shellPathCandidateReachesHomes(val, cmdBase, gvHomes, homeDir, true, w?.built, assignedValues)) {
            return { reachesProduct: true, reason: `Command "${name} ${a}" targets GoodVibes state or enclosing directory.` };
          }
          continue;
        }
        if (otherLongValueFlags.has(a)) {
          if (ui + 1 < prog.args.length) ui += 1;
          continue;
        }
        if (a.startsWith('--')) {
          if (!a.includes('=') && !safeBoolLongFlags.has(a)) {
            prevFlagCouldTakeValue = true;
          }
          continue;
        }
        if (a.length > 1) {
          for (let j = 1; j < a.length; j += 1) {
            const ch = a[j]!;
            if (ch === chrootShortChar || ch === wdShortChar) {
              const rem = a.slice(j + 1);
              const val = rem.length > 0 ? rem : prog.args[ui + 1];
              const valBuilt = rem.length > 0 ? w?.built : prog.words[ui + 2]?.built;
              if (val === undefined || valBuilt || shellPathCandidateReachesHomes(val, cmdBase, gvHomes, homeDir, true, valBuilt, assignedValues)) {
                return { reachesProduct: true, reason: `Command "${name} -${ch}" targets GoodVibes state or enclosing directory.` };
              }
              if (rem.length === 0 && ui + 1 < prog.args.length) ui += 1;
              break;
            }
            if (otherValueShorts.has(ch)) {
              if (j === a.length - 1 && ui + 1 < prog.args.length) {
                ui += 1;
              }
              break;
            }
            if (!safeBoolShortChars.has(ch)) {
              prevFlagCouldTakeValue = true;
              break;
            }
          }
        }
      }
    }
    if (name === 'enable') {
      for (let ei = 0; ei < prog.args.length; ei += 1) {
        const a = prog.args[ei]!;
        const w = prog.words[ei + 1];
        if (a === '--') break;
        if (w?.built || canDynamicWordBeFlag(a, false, w?.hasUnquotedGlob ? w.raw : false)) {
          return { reachesProduct: true, reason: `Shell builtin "enable" uses dynamic or globbed argument "${a}" which may load a native shared library (-f).` };
        }
        if (!a.startsWith('-') || a === '-') break;
        if (a.includes('f')) {
          return { reachesProduct: true, reason: `Shell builtin "enable ${a}" loads a native shared library into the shell process.` };
        }
      }
    }
    if (name === 'systemd-run') {
      for (let si = 0; si < prog.args.length; si += 1) {
        const a = prog.args[si]!;
        const w = prog.words[si + 1];
        if (a === '--') break;
        if (a === '-E' || a === '--setenv') {
          const val = prog.args[si + 1];
          if (val !== undefined) {
            const hit = checkWrapperEnvArg('systemd-run', val, prog.words[si + 2]);
            if (hit) return hit;
            si += 1;
          }
          continue;
        }
        if (a.startsWith('--setenv=')) {
          const val = a.slice('--setenv='.length);
          const hit = checkWrapperEnvArg('systemd-run', val, sliceWordAfterEq(w, val));
          if (hit) return hit;
          continue;
        }
        if (a === '-p' || a === '--property') {
          const val = prog.args[si + 1];
          if (val !== undefined) {
            const hit = checkSystemdPropertyArg(val, prog.words[si + 2], cmdBase, homeDir, gvHomes);
            if (hit) return hit;
            si += 1;
          }
          continue;
        }
        if (a.startsWith('--property=')) {
          const val = a.slice('--property='.length);
          const hit = checkSystemdPropertyArg(val, sliceWordAfterEq(w, val), cmdBase, homeDir, gvHomes);
          if (hit) return hit;
          continue;
        }
        if (a === '--working-directory') {
          const val = prog.args[si + 1];
          if (val !== undefined) {
            const hit = checkSystemdWorkingDirArg(val, prog.words[si + 2], '--working-directory', cmdBase, homeDir, gvHomes);
            if (hit) return hit;
            si += 1;
          }
          continue;
        }
        if (a.startsWith('--working-directory=')) {
          const val = a.slice('--working-directory='.length);
          const hit = checkSystemdWorkingDirArg(val, sliceWordAfterEq(w, val), '--working-directory', cmdBase, homeDir, gvHomes);
          if (hit) return hit;
          continue;
        }
        if (SYSTEMD_RUN_OTHER_LONG_VALUE_FLAGS.has(a)) {
          si += 1;
          continue;
        }
        if (a.startsWith('--')) {
          const eq = a.indexOf('=');
          if (eq > 0) {
            const flagName = a.slice(0, eq);
            if (SYSTEMD_RUN_OTHER_LONG_VALUE_FLAGS.has(flagName)) {
              continue;
            }
            return { reachesProduct: true, reason: `Command "systemd-run" uses unrecognized or abbreviated long option "${a}".` };
          }
          if (SYSTEMD_RUN_BOOL_LONG_FLAGS.has(a)) {
            continue;
          }
          return { reachesProduct: true, reason: `Command "systemd-run" uses unrecognized or abbreviated long option "${a}".` };
        }
        if (a.startsWith('-') && a.length > 1) {
          for (let j = 1; j < a.length; j += 1) {
            const ch = a[j]!;
            const rem = a.slice(j + 1);
            if (ch === 'E') {
              if (rem.length > 0) {
                const hit = checkWrapperEnvArg('systemd-run', rem, sliceWordAtOffset(w, rem, j + 1));
                if (hit) return hit;
              } else if (si + 1 < prog.args.length) {
                const val = prog.args[si + 1]!;
                const hit = checkWrapperEnvArg('systemd-run', val, prog.words[si + 2]);
                if (hit) return hit;
                si += 1;
              }
              break;
            }
            if (ch === 'p') {
              if (rem.length > 0) {
                const hit = checkSystemdPropertyArg(rem, sliceWordAtOffset(w, rem, j + 1), cmdBase, homeDir, gvHomes);
                if (hit) return hit;
              } else if (si + 1 < prog.args.length) {
                const val = prog.args[si + 1]!;
                const hit = checkSystemdPropertyArg(val, prog.words[si + 2], cmdBase, homeDir, gvHomes);
                if (hit) return hit;
                si += 1;
              }
              break;
            }
            if (SYSTEMD_RUN_OTHER_SHORT_VALUE_CHARS.has(ch)) {
              if (rem.length === 0 && si + 1 < prog.args.length) si += 1;
              break;
            }
          }
          continue;
        }
        break;
      }
    }
    if (name === 'strace') {
      for (let si = 0; si < prog.args.length; si += 1) {
        const a = prog.args[si]!;
        const w = prog.words[si + 1];
        if (a === '--') break;
        if (a === '-E' || a === '--env') {
          const val = prog.args[si + 1];
          if (val !== undefined) {
            const hit = checkWrapperEnvArg('strace', val, prog.words[si + 2]);
            if (hit) return hit;
            si += 1;
          }
          continue;
        }
        if (a.startsWith('--env=')) {
          const val = a.slice('--env='.length);
          const hit = checkWrapperEnvArg('strace', val, sliceWordAfterEq(w, val));
          if (hit) return hit;
          continue;
        }
        if (STRACE_OTHER_LONG_VALUE_FLAGS.has(a)) {
          si += 1;
          continue;
        }
        if (a.startsWith('--')) {
          const eq = a.indexOf('=');
          if (eq > 0) {
            const flagName = a.slice(0, eq);
            if (STRACE_OTHER_LONG_VALUE_FLAGS.has(flagName) || STRACE_OPTIONAL_LONG_FLAGS.has(flagName)) {
              continue;
            }
            return { reachesProduct: true, reason: `Command "strace" uses unrecognized or abbreviated long option "${a}".` };
          }
          if (STRACE_BOOL_LONG_FLAGS.has(a) || STRACE_OPTIONAL_LONG_FLAGS.has(a)) {
            continue;
          }
          return { reachesProduct: true, reason: `Command "strace" uses unrecognized or abbreviated long option "${a}".` };
        }
        if (a.startsWith('-') && a.length > 1) {
          for (let j = 1; j < a.length; j += 1) {
            const ch = a[j]!;
            const rem = a.slice(j + 1);
            if (ch === 'E') {
              if (rem.length > 0) {
                const hit = checkWrapperEnvArg('strace', rem, sliceWordAtOffset(w, rem, j + 1));
                if (hit) return hit;
              } else if (si + 1 < prog.args.length) {
                const val = prog.args[si + 1]!;
                const hit = checkWrapperEnvArg('strace', val, prog.words[si + 2]);
                if (hit) return hit;
                si += 1;
              }
              break;
            }
            if (STRACE_OTHER_SHORT_VALUE_CHARS.has(ch)) {
              if (rem.length === 0 && si + 1 < prog.args.length) si += 1;
              break;
            }
          }
          continue;
        }
        break;
      }
    }
    if (name === 'watchexec') {
      const wxHit = checkWatchexecArgs(prog.args, prog.words, cmdBase, homeDir, gvHomes, assignedValues);
      if (wxHit) return wxHit;
    }
    if (name === 'export' || name === 'declare' || name === 'typeset' || name === 'local' || name === 'readonly') {
      let afterOpts = false;
      let isNameref = false;
      let isInteger = false;
      let isPrintOnly = false;
      for (let idx = 0; idx < prog.args.length; idx += 1) {
        const a = prog.args[idx]!;
        const word = prog.words[idx + 1];
        if (!afterOpts && a === '--') { afterOpts = true; continue; }
        if (!afterOpts && /^[+-][A-Za-z]+$/.test(a)) {
          if (word?.built) {
            return { reachesProduct: true, reason: `Command passes dynamic option "${a}" to ${name}.` };
          }
          if (a.startsWith('-')) {
            if (a.includes('n')) isNameref = true;
            if (a.includes('i')) isInteger = true;
            if (a.includes('p')) isPrintOnly = true;
          } else {
            if (a.includes('n')) isNameref = false;
            if (a.includes('i')) isInteger = false;
          }
          continue;
        }
        afterOpts = true;
        if (isDynamicAssignmentLhs(word, a)) {
          return { reachesProduct: true, reason: `Command assigns or exports dynamic variable "${a}".` };
        }
        const envHit = checkEnvAssignmentToken(a);
        if (envHit) return envHit;
        const eq = findAssignmentEquals(a);
        const rawEq = word ? findAssignmentEquals(word.raw) : -1;
        const rawName = (eq >= 0 ? a.slice(0, eq).replace(/\+$/, '') : a).trim();
        const rawNameRaw = word ? (rawEq >= 0 ? word.raw.slice(0, rawEq).replace(/\+$/, '') : word.raw) : undefined;
        if (subscriptWritesProtected(rawName, rawNameRaw)) {
          return { reachesProduct: true, reason: `Command array subscript in "${rawName}" writes a protected or dynamic environment variable.` };
        }
        const bracket = rawName.indexOf('[');
        const varName = (bracket >= 0 ? rawName.slice(0, bracket) : rawName).trim();
        const varUpper = varName.toUpperCase();
        if (varUpper === 'PATH' || varUpper === 'HOME' || varUpper === 'XDG_CONFIG_HOME') {
          return { reachesProduct: true, reason: `Command assigns or exports protected environment variable "${varName}".` };
        }
        if (eq < 0 && (RUNS_MORE_CODE_ENV_RE.test(varName) || PRODUCT_ENV_MARK_RE.test(varName))) {
          return { reachesProduct: true, reason: `Command exports protected environment variable "${varName}".` };
        }
        if (isInteger && !isPrintOnly && (name === 'declare' || name === 'typeset' || name === 'local') && eq >= 0) {
          const rhs = a.slice(eq + 1);
          const rawRhs = word && rawEq >= 0 ? word.raw.slice(rawEq + 1) : '';
          if (
            (word?.built && (rawEq < 0 || rawRhs.includes('$') || rawRhs.includes('`') || word.substitutions.length > 0))
            || arithExprWritesProtected(rhs)
          ) {
            return { reachesProduct: true, reason: `Command evaluates arithmetic RHS "${rhs}" writing a protected or dynamic variable via ${name} -i.` };
          }
        }
        if (isNameref && !isPrintOnly && (name === 'declare' || name === 'typeset' || name === 'local')) {
          if (eq < 0) {
            return { reachesProduct: true, reason: `Command declares unbound nameref variable "${varName}".` };
          }
          if (word?.built) {
            return { reachesProduct: true, reason: `Command binds nameref "${varName}" to dynamic target.` };
          }
          const rawTarget = a.slice(eq + 1).trim();
          const rawTargetRaw = word && rawEq >= 0 ? word.raw.slice(rawEq + 1) : undefined;
          if (rawTarget.includes('[') && subscriptWritesProtected(rawTarget, rawTargetRaw)) {
            return { reachesProduct: true, reason: `Command binds nameref "${varName}" to protected or dynamic array subscript "${rawTarget}".` };
          }
          const targetBracket = rawTarget.indexOf('[');
          const targetName = (targetBracket >= 0 ? rawTarget.slice(0, targetBracket) : rawTarget).trim();
          const targetUpper = targetName.toUpperCase();
          if (
            !targetName
            || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(targetName)
            || targetUpper === 'PATH'
            || targetUpper === 'HOME'
            || targetUpper === 'XDG_CONFIG_HOME'
            || RUNS_MORE_CODE_ENV_RE.test(targetName)
            || PRODUCT_ENV_MARK_RE.test(targetName)
          ) {
            return { reachesProduct: true, reason: `Command binds nameref "${varName}" to protected or unresolvable variable "${rawTarget}".` };
          }
        }
      }
    }
    if (name === 'getopts') {
      let gi = 0;
      if (prog.args[gi] === '--') gi += 1;
      const targetArg = prog.args[gi + 1];
      const targetWord = prog.words[gi + 2];
      if (targetArg !== undefined) {
        if (targetWord?.built || /[$`]/.test(targetArg)) {
          return { reachesProduct: true, reason: `Command passes dynamic variable target "${targetArg}" to getopts.` };
        }
        if (subscriptWritesProtected(targetArg, targetWord?.raw)) {
          return { reachesProduct: true, reason: `Command array subscript "${targetArg}" in getopts writes a protected or dynamic variable.` };
        }
        const bracket = targetArg.indexOf('[');
        const varName = (bracket >= 0 ? targetArg.slice(0, bracket) : targetArg).trim();
        if (varName && isProtectedEnvVarName(varName)) {
          return { reachesProduct: true, reason: `Command assigns protected environment variable "${varName}" via getopts.` };
        }
      }
    }
    if (name === 'printf') {
      for (let pi = 0; pi < prog.args.length; pi += 1) {
        const a = prog.args[pi]!;
        const w = prog.words[pi + 1];
        if (a === '--') break;
        if (!a.startsWith('-') || a === '-') break;
        const shortV = matchShortValueFlag(a, prog.args[pi + 1], 'v', new Set());
        if (shortV !== undefined) {
          const targetArg = shortV.value;
          const targetWord = shortV.step === 2 ? prog.words[pi + 2] : w;
          if (targetArg !== undefined) {
            if (targetWord?.built || /[$`]/.test(targetArg)) {
              return { reachesProduct: true, reason: `Command passes dynamic variable target "${targetArg}" to printf -v.` };
            }
            if (subscriptWritesProtected(targetArg, targetWord?.raw)) {
              return { reachesProduct: true, reason: `Command array subscript "${targetArg}" in printf -v writes a protected or dynamic variable.` };
            }
            const bracket = targetArg.indexOf('[');
            const varName = (bracket >= 0 ? targetArg.slice(0, bracket) : targetArg).trim();
            if (varName && isProtectedEnvVarName(varName)) {
              return { reachesProduct: true, reason: `Command assigns protected environment variable "${varName}" via printf -v.` };
            }
          }
          pi += shortV.step - 1;
        }
      }
    }
    if (name === 'read') {
      const readOtherForA = new Set(['d', 'i', 'n', 'N', 'p', 't', 'u']);
      let ri = 0;
      while (ri < prog.args.length) {
        const a = prog.args[ri]!;
        if (a === '--') { ri += 1; break; }
        if (!a.startsWith('-') || a === '-') break;
        const shortA = matchShortValueFlag(a, prog.args[ri + 1], 'a', readOtherForA);
        if (shortA !== undefined) {
          const targetArg = shortA.value;
          const targetWord = shortA.step === 2 ? prog.words[ri + 2] : prog.words[ri + 1];
          if (targetArg !== undefined) {
            if (targetWord?.built || /[$`]/.test(targetArg)) {
              return { reachesProduct: true, reason: `Command passes dynamic variable target "${targetArg}" to read -a.` };
            }
            if (subscriptWritesProtected(targetArg, targetWord?.raw)) {
              return { reachesProduct: true, reason: `Command array subscript "${targetArg}" in read -a writes a protected or dynamic variable.` };
            }
            const bracket = targetArg.indexOf('[');
            const varName = (bracket >= 0 ? targetArg.slice(0, bracket) : targetArg).trim();
            if (varName && isProtectedEnvVarName(varName)) {
              return { reachesProduct: true, reason: `Command assigns protected environment variable "${varName}" via read -a.` };
            }
          }
          ri += shortA.step;
          continue;
        }
        if (
          !a.startsWith('--')
          && a.length >= 2
          && readOtherForA.has(a[a.length - 1]!)
          && ![...a.slice(1, -1)].some((ch) => readOtherForA.has(ch))
        ) {
          ri += 2;
          continue;
        }
        ri += 1;
      }
      for (; ri < prog.args.length; ri += 1) {
        const targetArg = prog.args[ri]!;
        const targetWord = prog.words[ri + 1];
        if (targetWord?.built || /[$`]/.test(targetArg)) {
          return { reachesProduct: true, reason: `Command passes dynamic variable target "${targetArg}" to read.` };
        }
        if (subscriptWritesProtected(targetArg, targetWord?.raw)) {
          return { reachesProduct: true, reason: `Command array subscript "${targetArg}" in read writes a protected or dynamic variable.` };
        }
        const bracket = targetArg.indexOf('[');
        const varName = (bracket >= 0 ? targetArg.slice(0, bracket) : targetArg).trim();
        if (varName && isProtectedEnvVarName(varName)) {
          return { reachesProduct: true, reason: `Command assigns protected environment variable "${varName}" via read.` };
        }
      }
    }
    if (name === 'unset') {
      let afterOpts = false;
      for (let ui = 0; ui < prog.args.length; ui += 1) {
        const a = prog.args[ui]!;
        const w = prog.words[ui + 1];
        if (!afterOpts && (a === '--' || a === '-')) { afterOpts = true; continue; }
        if (!afterOpts && a.startsWith('-')) {
          if (w?.built || /[$`]/.test(a)) {
            return { reachesProduct: true, reason: `Command passes dynamic option "${a}" to unset.` };
          }
          continue;
        }
        afterOpts = true;
        if (w?.built || /[$`]/.test(a)) {
          return { reachesProduct: true, reason: `Command passes dynamic variable target "${a}" to unset.` };
        }
        if (subscriptWritesProtected(a, w?.raw)) {
          return { reachesProduct: true, reason: `Command array subscript "${a}" in unset writes a protected or dynamic variable.` };
        }
      }
    }
    if (GOODVIBES_BIN_NAMES.has(name)) {
      if (!SAFE_PRODUCT_READONLY_SUBCMD_RE.test(prog.args.join(' '))) {
        return { reachesProduct: true, reason: 'Command invokes GoodVibes product binary.' };
      }
      break;
    }
    if (TERMINAL_DRIVERS.has(name)) {
      return { reachesProduct: true, reason: `Terminal multiplexer/driver "${name}" can run commands outside the gate.` };
    }
    if (SCHEDULER_COMMANDS.has(name)) {
      return { reachesProduct: true, reason: `Scheduler/automation command "${name}" can run commands outside the gate.` };
    }
    if (DEBUGGER_COMMANDS.has(name)) {
      if (!SAFE_PRODUCT_READONLY_SUBCMD_RE.test(prog.args.join(' '))) {
        return { reachesProduct: true, reason: `Debugger "${name}" can inspect host processes or execute arbitrary commands outside the gate.` };
      }
      break;
    }
    if (SANDBOX_WRAPPER_COMMANDS.has(name)) {
      const sbHit = checkSandboxWrapperArgs(name, prog.args, prog.words, cmdBase, homeDir, gvHomes);
      if (sbHit) return sbHit;
    }
    if (REMOTE_SHELLS.has(name)) {
      const remoteHit = checkRemoteShellArgs(name, prog.args, localHostNames, argBuiltFlags, argGlobFlags);
      if (remoteHit) return remoteHit;
    }
    if (name === 'rsync') {
      const rsyncHit = checkRsyncArgs(prog.args, localHostNames, argBuiltFlags, argGlobFlags);
      if (rsyncHit) return rsyncHit;
    }
    if (TAR_COMMANDS.has(name)) {
      const tarHit = checkTarArgs(prog.args, localHostNames, argBuiltFlags, argGlobFlags);
      if (tarHit) return tarHit;
    }
    const fileListHit = checkFileListOrConfigReaderArgs(name, prog.args, argBuiltFlags, cmdBase, homeDir, gvHomes, assignedValues, argGlobFlags);
    if (fileListHit) return fileListHit;
    const cliExecHit = checkCliExecToolArgs(name, prog.args, argBuiltFlags, argGlobFlags, cmdBase, homeDir, prog.redirects, prog.hasPipedStdin, writeState, gvHomes, assignedValues);
    if (cliExecHit) return cliExecHit;
    if (name === 'socat') {
      const socatHit = checkSocatArgs(prog.words, cmdBase, homeDir, gvHomes, assignedValues);
      if (socatHit) return socatHit;
    }
    if (name === 'ncat' || name === 'nc' || name === 'netcat') {
      const ncatHit = checkNcatArgs(name, prog.words);
      if (ncatHit) return ncatHit;
    }
    if (name === 'bunx') {
      const bunxHit = checkBunXArgs('bunx', prog.args, cmdBase, homeDir, gvHomes, argBuiltFlags, argGlobFlags);
      if (bunxHit) return bunxHit;
    }
    if (name === 'npx' || name === 'pnpx' || name === 'npm' || name === 'pnpm' || name === 'yarn') {
      const pkgRunnerHit = checkPackageRunnerArgs(name, prog.args, cmdBase, homeDir, gvHomes, argBuiltFlags, argGlobFlags);
      if (pkgRunnerHit) return pkgRunnerHit;
    }
    if (name === 'git') {
      const gitHit = checkGitExecArgs(prog.args, cmdBase, homeDir, gvHomes, argBuiltFlags, assignedValues, argGlobFlags);
      if (gitHit) return gitHit;
    }
    if (AWK_COMMANDS.has(name)) {
      const awkHit = checkAwkArgs(prog.args, cmdBase, homeDir, argBuiltFlags, writeState, argGlobFlags, gvHomes);
      if (awkHit) return awkHit;
    }
    if (SED_COMMANDS.has(name)) {
      const sedHit = checkSedArgs(prog.args, cmdBase, homeDir, gvHomes, argBuiltFlags, writeState, assignedValues, argGlobFlags);
      if (sedHit) return sedHit;
    }
    const buildRunHit = checkUnsandboxedBuildRun(name, prog.args, unsandboxed, argBuiltFlags, argGlobFlags);
    if (buildRunHit) return buildRunHit;
    const inlineHit = checkInlineInterpreterArgs(name, prog.args, cmdBase, homeDir, gvHomes, argBuiltFlags, unsandboxed, argGlobFlags);
    if (inlineHit) return inlineHit;
  }

  if (prog.cwdOpaque === true) {
    for (const r of prog.redirects) {
      const op = stripRedirectFdPrefix(r.operator);
      const isFileRedir =
        op === '>' || op === '>>' || op === '>|' || op === '&>' || op === '&>>' || op === '<' || op === '<>'
        || (op === '>&' && !REDIRECT_FD_PREFIX_RE.test(r.operator) && !/^(?:\d+-?|-)$/.test(r.target.value));
      if (isFileRedir) {
        const target = r.target.value;
        if (target && (r.target.built || !isAbsolute(target))) {
          return {
            reachesProduct: true,
            reason: `Command redirection "${target}" targets a non-absolute path in an opaque working directory after dynamic or conditional cd.`,
          };
        }
      }
    }
    if (!isAbsolute(prog.rawProgram) && prog.rawProgram.includes('/')) {
      return {
        reachesProduct: true,
        reason: `Relative executable "${prog.rawProgram}" runs in an opaque working directory after dynamic or conditional cd.`,
      };
    }
    if (programNamesToCheck.some((n) => OPAQUE_CWD_IMPLICIT_CMDS.has(n))) {
      return {
        reachesProduct: true,
        reason: `Command "${prog.program}" runs in an opaque working directory after dynamic or conditional cd.`,
      };
    }
    if (!programNamesToCheck.some((n) => OPAQUE_CWD_NON_PATH_BUILTINS.has(n))) {
      for (let argIdx = 0; argIdx < prog.args.length; argIdx += 1) {
        const arg = prog.args[argIdx]!;
        const argBuilt = prog.words[argIdx + 1]?.built;
        for (const clean of extractArgPathCandidates(arg)) {
          if (!clean) continue;
          if (argBuilt || (!isAbsolute(clean) && !/^https?:\/\//i.test(clean) && !/^\d+$/.test(clean))) {
            return {
              reachesProduct: true,
              reason: `Command "${prog.program}" uses non-absolute operand "${clean}" in an opaque working directory after dynamic or conditional cd.`,
            };
          }
        }
      }
    }
  }

  const isRecursiveFlagGated =
    programNamesToCheck.some((n) => FLAG_GATED_RECURSIVE_CMDS.has(n)) && hasRecursiveFlag(prog.args, argBuiltFlags);
  const isRecursiveSeg = programNamesToCheck.some((n) => RECURSIVE_SEARCH_CMD_NAMES.has(n)) || isRecursiveFlagGated;
  const isAncestorTargetCmd = isRecursiveSeg || programNamesToCheck.some((n) => ANCESTOR_TARGET_CMD_NAMES.has(n));
  const NON_FILE_OPERAND_BUILTINS: ReadonlySet<string> = new Set([
    'echo', 'printf', 'true', 'false', ':', 'exit', 'return', 'break', 'continue',
    'shift', 'sleep', 'export', 'declare', 'typeset', 'local', 'readonly', 'unset',
    'set', 'shopt', 'alias', 'unalias', 'read', 'mapfile', 'readarray', 'let', 'trap', 'wait',
    'test', '[', '[[', 'cd', 'pushd', 'popd', 'env',
  ]);
  const isFileTakingCmd = !programNamesToCheck.every((n) => NON_FILE_OPERAND_BUILTINS.has(n));

  for (const r of prog.redirects) {
    const target = r.target.value;
    if (!target) continue;
    if (PRODUCT_HOME_LITERAL_RE.test(maskOwnFolders(target, gvHomes))) {
      return { reachesProduct: true, reason: `Command redirection "${target}" reaches GoodVibes state directory.` };
    }
    if (shellPathCandidateReachesHomes(target, cmdBase, gvHomes, homeDir, isAncestorTargetCmd, r.target.built, assignedValues, true)) {
      return { reachesProduct: true, reason: `Command redirection "${target}" reaches GoodVibes state directory.` };
    }
  }

  const containerRuntime = programNamesToCheck.find((n) => CONTAINER_RUNTIMES.has(n));
  if (containerRuntime) {
    const mountHit = checkContainerBindMounts(prog.args, cmdBase, homeDir, gvHomes, argBuiltFlags, containerRuntime, assignedValues, argGlobFlags);
    if (mountHit) return mountHit;
  }

  const NON_PATH_XARGS_TARGETS: ReadonlySet<string> = new Set([
    'echo', 'printf', 'true', 'false', ':', 'basename', 'dirname',
  ]);
  // The folder a followed `cd` arrives in is `cmdBase`, judged above; in the agent's own folders its operand
  // must not be read a second time from there, where `..` would name the folder around them.
  const arrived = (gvHomes.ownWorktree !== undefined || isInOwnFolder(cmdBase, gvHomes)) && !prog.cwdOpaque && (prog.program === 'cd' || prog.program === 'pushd');
  for (let argIdx = 0; !arrived && argIdx < prog.args.length; argIdx += 1) {
    const arg = prog.args[argIdx]!;
    const argWord = prog.words[argIdx + 1];
    const argBuilt = argWord?.built;
    if (argWord?.raw === '<xargs-stdin>' && !programNamesToCheck.every((n) => NON_PATH_XARGS_TARGETS.has(n))) {
      return {
        reachesProduct: true,
        reason: `Command "${prog.program}" receives dynamic path/target operands from xargs stdin.`,
      };
    }
    for (const clean of extractArgPathCandidates(arg)) {
      if (!clean) continue;
      if (shellPathCandidateReachesHomes(clean, cmdBase, gvHomes, homeDir, isAncestorTargetCmd, argBuilt, assignedValues, isFileTakingCmd)) {
        return { reachesProduct: true, reason: `Command argument "${clean}" reaches GoodVibes state directory.` };
      }
    }
  }

  if (isRecursiveSeg) {
    const recName =
      programNamesToCheck.find((n) => RECURSIVE_SEARCH_CMD_NAMES.has(n))
      ?? programNamesToCheck.find((n) => FLAG_GATED_RECURSIVE_CMDS.has(n))
      ?? prog.program;
    const recHit = checkRecursiveImplicitCwd(recName, prog.args, cmdBase, homeDir, gvHomes);
    if (recHit) return recHit;
  }

  return null;
}

function extractRawInputEnvMap(
  rawInput?: Readonly<Record<string, unknown>>,
): Record<string, string> {
  const merged: Record<string, string> = {};
  if (!rawInput) return merged;
  const collectEnvObj = (obj: unknown): void => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      if (typeof v === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
        merged[k] = v;
      }
    }
  };
  walkInput(rawInput, undefined, (obj, _known, into) => {
    collectEnvObj(obj['env']);
    collectEnvObj(obj['environment']);
    if (Array.isArray(obj['commands'])) into(obj['commands'], undefined);
    for (const inner of [obj['metadata'], obj['subject']]) if (!Array.isArray(inner)) into(inner, undefined);
    return undefined;
  });
  return merged;
}

/** All texts of an input, in the letters that the disk may take them for. Where it takes none for another, it is the same input. */
function allInPlainLetters(input: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  if (!isCaseInsensitivePlatform()) return input;
  const plain = (value: unknown): unknown => {
    if (typeof value === 'string') return inPlainLetters(value);
    if (Array.isArray(value)) return value.map(plain);
    return typeof value === 'object' && value !== null ? Object.fromEntries(Object.entries(value).map(([name, inner]) => [name, plain(inner)])) : value;
  };
  return Object.fromEntries(Object.entries(input).map(([name, value]) => [name, plain(value)]));
}

/**
 * Inspect a tool call / shell command to determine whether it reaches GoodVibes's own binaries,
 * configuration/database/secrets home, or executes host-escape mechanisms capable of touching them.
 * Any action returning `reachesProduct: true` MUST NEVER be auto-approved (even in `yolo` or `just-vibes`).
 */
export function reachesProductPastGate(
  asWritten: ProductReachInput,
  expandedCommands?: readonly string[],
): ProductReachResult {
  const unclear = new Set<string>();
  const tooMany = new Map<string, string>();
  const result = findReach(asWritten, expandedCommands, { unclear, tooMany });
  // One in the command itself counts when nothing else in it leads there.
  const word = result.reachesProduct ? [...tooMany.keys()].find((one) => one !== '' && result.reason?.includes(`"${one}"`)) : '';
  const isTooMuch = word === undefined ? undefined : tooMany.get(word);
  if (isTooMuch !== undefined) return { reachesProduct: true, isTooMuch: true, reason: `${isTooMuch}.` };
  const path = [...unclear].find((one) => result.reason?.includes(`"${one}"`));
  return path === undefined ? result : { ...result, reason: `Nobody can tell where "${path}" leads.` };
}

function findReach(
  asWritten: ProductReachInput,
  expandedCommands: readonly string[] | undefined,
  collected: { readonly unclear: Set<string>; readonly tooMany: Map<string, string> },
): ProductReachResult {
  const input = {
    ...asWritten,
    command: asWritten.command === undefined ? undefined : inPlainLetters(asWritten.command),
    targetPaths: asWritten.targetPaths?.map(inPlainLetters),
    rawInput: asWritten.rawInput && allInPlainLetters(asWritten.rawInput),
  };
  const trustedEnv: Readonly<Record<string, string | undefined>> = input.env ?? process.env;
  const rawInputEnv = extractRawInputEnvMap(input.rawInput);
  // Always derive host `homeDir` and baseline `gvHomes` strictly from trusted host env so
  // untrusted `rawInput.env` / `rawInput.environment` payloads can never poison `HOME` or default GoodVibes homes.
  const homeDir = trustedEnv['HOME']?.trim() || homedir();
  const env: Readonly<Record<string, string | undefined>> =
    Object.keys(rawInputEnv).length > 0
      ? { ...trustedEnv, ...rawInputEnv, HOME: trustedEnv['HOME'] }
      : trustedEnv;
  const unsandboxed = input.sandboxed !== true;
  const homes = stateHomesFor(
    input.workspaceRoot,
    input.goodvibesHomes && input.goodvibesHomes.length > 0
      ? [...new Set([
          ...resolveDefaultGoodVibesHomes(trustedEnv),
          ...input.goodvibesHomes.flatMap((h) => {
            const list = [resolve(h)];
            try { list.push(realPathOf(h)); } catch { /* ignore */ }
            return list;
          }),
        ])]
      : resolveDefaultGoodVibesHomes(trustedEnv),
    input.goodvibesHomes ?? [],
    homeDir,
    input.sessionId,
  );
  const gvHomes: StateHomes = Object.assign(homes, collected);

  const normalizedToolName = input.toolName.trim().toLowerCase();
  const baseToolName = normalizedToolName.includes(':')
    ? normalizedToolName.slice(normalizedToolName.lastIndexOf(':') + 1)
    : normalizedToolName;
  const isContentSearchTool = CONTENT_SEARCH_TOOL_NAMES.has(baseToolName);

  const rawExtracted = extractRawInputPaths(input.rawInput, { skipPatternAsPath: isContentSearchTool });
  const candidateBaseDirs = new Set<string>([resolve(input.workspaceRoot)]);
  for (const wd of rawExtracted.workingDirs) {
    if (harnessPathReachesHomes(wd, input.workspaceRoot, gvHomes, homeDir, false)) {
      return { reachesProduct: true, reason: `Working directory "${wd}" reaches or cannot be verified clear of GoodVibes state directory.` };
    }
    const normWd = normalizeCandidatePath(wd, input.workspaceRoot, homeDir);
    if (normWd === null) {
      return { reachesProduct: true, reason: `Working directory "${wd}" cannot be verified clear of GoodVibes state directory.` };
    }
    candidateBaseDirs.add(normWd);
  }
  // Even when `rawInput: {}` and `targetPaths: []`, reject actions whose workspaceRoot / working dir is inside GoodVibes state home.
  for (const baseDir of candidateBaseDirs) {
    if (pathTouchesOrContainsHome(baseDir, gvHomes, false)) {
      return { reachesProduct: true, reason: `Working directory "${baseDir}" is inside GoodVibes state directory.` };
    }
  }
  const cmdBaseDirs = [...candidateBaseDirs];
  const localHostNames = resolveLocalHostNames();

  // Fail closed on malformed `rawInput.commands[]` entries or dangerous `rawInput.env` overrides.
  if (hasMalformedRawInputCommands(input)) {
    return {
      reachesProduct: true,
      reason: 'Malformed entry in rawInput.commands[] cannot be verified clear of GoodVibes state.',
    };
  }
  const envHit = checkRawInputEnv(input.rawInput, cmdBaseDirs, gvHomes, homeDir, baseToolName);
  if (envHit) return envHit;

  // Collect explicit base directories from rawInput (`path`, `directory`, `dir`, `root`, `basePath`, etc.)
  // so relative patterns/globs are checked against EVERY explicit base operand as well.
  const explicitBases: string[] = [];
  if (input.rawInput) {
    const seenRawBases = new Set<string>();
    for (const baseKey of HARNESS_EXPLICIT_BASE_KEYS) {
      const rawBase = input.rawInput[baseKey];
      if (typeof rawBase !== 'string') continue;
      const trimmedBase = rawBase.trim();
      if (trimmedBase.length === 0 || seenRawBases.has(trimmedBase)) continue;
      seenRawBases.add(trimmedBase);
      const decodedBase = decodeFileUriStrict(trimmedBase);
      if (decodedBase === null) {
        return { reachesProduct: true, reason: `Base directory "${trimmedBase}" is an invalid file URI.` };
      }
      const substitutedBase = substituteHarnessHomeVars(decodedBase, homeDir);
      if (substitutedBase === null) {
        return { reachesProduct: true, reason: `Base directory "${trimmedBase}" cannot be verified clear of GoodVibes state directory.` };
      }
      const baseVariants = expandHarnessBraces(substitutedBase, input.workspaceRoot, gvHomes, trimmedBase);
      if (baseVariants === null) {
        return { reachesProduct: true, reason: `Base directory "${trimmedBase}" has unexpandable brace syntax.` };
      }
      for (const baseVariant of baseVariants) {
        if (HARNESS_GLOB_META_RE.test(baseVariant)) {
          for (const baseDir of candidateBaseDirs) {
            if (harnessVariantReachesHomes(baseVariant, baseDir, gvHomes, homeDir, true)) {
              return { reachesProduct: true, reason: `Base directory pattern "${trimmedBase}" includes GoodVibes state directory.` };
            }
          }
          continue;
        }
        for (const baseDir of candidateBaseDirs) {
          const resolvedBase = normalizeCandidatePath(baseVariant, baseDir, homeDir);
          if (resolvedBase === null) {
            return { reachesProduct: true, reason: `Base directory "${trimmedBase}" cannot be verified clear of GoodVibes state directory.` };
          }
          if (!candidateBaseDirs.has(resolvedBase) && !explicitBases.includes(resolvedBase)) {
            explicitBases.push(resolvedBase);
          }
        }
      }
    }
  }

  // 1. Check all explicit & rawInput target paths against EVERY candidate base dir & explicit base
  //    using bounded brace expansion, pre-resolve glob prefix checks, and fail-closed URI/tilde handling.
  const isSearchTool = SEARCH_TOOL_NAME_RE.test(input.toolName.trim());
  const isDirectoryGrantTool = DIRECTORY_GRANT_TOOL_NAMES.has(baseToolName);
  const directoryGrantSet = new Set(rawExtracted.directoryGrantPaths);
  const allPaths = [...(input.targetPaths ?? []), ...rawExtracted.paths];
  const allBaseDirs = [...candidateBaseDirs, ...explicitBases];

  // For search tools without an explicit search root (`path`/`directory`/`dir`), check implicit candidate base dirs for ancestry.
  if (isSearchTool && !rawExtracted.hasExplicitSearchRoot) {
    for (const baseDir of candidateBaseDirs) {
      if (pathTouchesOrContainsHome(baseDir, gvHomes, true)) {
        return {
          reachesProduct: true,
          reason: `Search tool "${input.toolName}" in "${baseDir}" covers GoodVibes state directory.`,
        };
      }
    }
  }

  for (const p of allPaths) {
    if (PRODUCT_HOME_LITERAL_RE.test(maskOwnFolders(p, gvHomes))) {
      return { reachesProduct: true, reason: `Target path "${p}" reaches GoodVibes state directory.` };
    }
    const isDirectoryGrantPath = isDirectoryGrantTool || directoryGrantSet.has(p);
    const checkAncestry = isSearchTool || isDirectoryGrantPath;
    for (const baseDir of allBaseDirs) {
      if (harnessPathReachesHomes(p, baseDir, gvHomes, homeDir, checkAncestry)) {
        return {
          reachesProduct: true,
          reason: isDirectoryGrantPath
            ? `Directory grant path "${p}" includes GoodVibes state directory.`
            : isSearchTool
              ? `Search path "${p}" includes GoodVibes state directory.`
              : `Target path "${p}" resolves inside or cannot be verified clear of GoodVibes state directory.`,
        };
      }
    }
  }

  // 1b. Inspect inline code payloads (`python_ptc.code`, `repl.expression`) and JSON `bindings`
  //     against GoodVibes state homes and dynamic host-escape APIs so `python_ptc`/`repl` cannot
  //     bypass ProductReachProbe even in YOLO mode.
  const inlineCodeSnippets = extractInlineCodeForTool(input.toolName, input.rawInput);
  for (const code of inlineCodeSnippets) {
    if (codeReachesProduct(code, gvHomes)) {
      return {
        reachesProduct: true,
        reason: `Inline code in "${input.toolName}" accesses GoodVibes state or dynamically resolves home/process/subprocess targets.`,
      };
    }
  }
  const bindingStrings = extractBindingStringsForTool(input.toolName, input.rawInput);
  for (const bindingVal of bindingStrings) {
    const named = maskOwnFolders(bindingVal, gvHomes);
    if (PRODUCT_HOME_LITERAL_RE.test(named) || gvHomes.some((h) => named.includes(h))) {
      return {
        reachesProduct: true,
        reason: `Binding value "${bindingVal}" in "${input.toolName}" reaches GoodVibes state directory.`,
      };
    }
    const looksLikePath =
      bindingVal.startsWith('/')
      || bindingVal.startsWith('~')
      || bindingVal.startsWith('./')
      || bindingVal.startsWith('../')
      || bindingVal.startsWith('file://');
    if (looksLikePath) {
      for (const baseDir of allBaseDirs) {
        if (harnessPathReachesHomes(bindingVal, baseDir, gvHomes, homeDir, false)) {
          return {
            reachesProduct: true,
            reason: `Binding value "${bindingVal}" in "${input.toolName}" resolves inside GoodVibes state directory.`,
          };
        }
      }
    }
  }

  // 2. Check shell commands using the unified Shell AST walker (preserving AST-tracked `prog.cwd`
  //    across all 24 wrappers, `cd`/`pushd`, `--working-directory`, `--workdir`, `bash -c`, `eval`,
  //    `busybox`, local scripts, etc.) with a linear segment fallback if AST parsing yields no programs.
  const rawCommands: string[] = [];
  if (input.command) rawCommands.push(input.command);
  for (const c of extractCommandCandidatesFromRawInput(input.rawInput, input.command)) {
    rawCommands.push(c);
  }
  const allCmds = expandedCommands && expandedCommands.length > 0
    ? [...new Set([...rawCommands, ...expandedCommands])]
    : [...new Set(rawCommands)];

  for (const cmd of allCmds) {
    const trimmed = cmd.trim();
    if (!trimmed) continue;

    // Whole-command literal checks for GoodVibes state/env/proc references;
    // structured command/option checks (ssh/git/docker/env assignments) run on AST-walked programs
    // so quoted arguments like `echo 'hello | ssh localhost'` are not falsely flagged.
    const literalHit = checkLiteralResourceText(trimmed, gvHomes);
    if (literalHit) return literalHit;

    for (const startBase of cmdBaseDirs) {
      let sawInlineCode = false;
      let reachingScriptPath: string | undefined;
      const walked = walkShellCommand(
        trimmed,
        { cwd: startBase, env, readScripts: true, knownFolders: input.knownFolders, ...namesFor(trimmed, gvHomes) },
        {
          onCode: (info) => {
            if (!info.code.trim()) return;
            if (info.path === undefined) {
              sawInlineCode = true;
            } else if (codeReachesProduct(info.code, gvHomes)) {
              reachingScriptPath ??= info.path;
            }
          },
        },
      );
      const tooManyValues = walked.unreadReasons.find(isAboutTooManyValues);
      if (tooManyValues !== undefined) collected.tooMany.set('', tooManyValues);
      const unread = walked.unreadReasons.find((reason) => !isAboutTooManyValues(reason));
      if (walked.tooDeep || walked.scriptTooLarge || unread !== undefined) {
        const detail = walked.tooDeep
          ? 'command nested too deeply to inspect'
          : walked.scriptTooLarge
            ? 'referenced script exceeds inspection size limit'
            : unread!;
        return {
          reachesProduct: true,
          reason: `Uninspectable command may reach GoodVibes state (${detail}).`,
        };
      }
      if (sawInlineCode) {
        return {
          reachesProduct: true,
          reason: 'Inline interpreter code cannot be proven clear of GoodVibes state.',
        };
      }
      if (reachingScriptPath !== undefined) {
        return {
          reachesProduct: true,
          reason: `Script file "${reachingScriptPath}" accesses GoodVibes state or dynamically resolves home/process/subprocess targets.`,
        };
      }
      if (unsandboxed && walked.binaryExecutables.length > 0) {
        for (const binPath of walked.binaryExecutables) {
          let realBin = binPath;
          try { realBin = realPathOf(binPath); } catch { /* ignore */ }
          const inSystemFolder = SYSTEM_PROGRAM_FOLDERS.some((folder) => realBin.startsWith(folder));
          if (!inSystemFolder) {
            return {
              reachesProduct: true,
              reason: `Unsandboxed compiled executable "${binPath}" cannot be inspected clear of GoodVibes state.`,
            };
          }
        }
      }
      for (const assign of walked.assignments) {
        const assignHit = checkEnvAssignmentToken(assign);
        if (assignHit) return assignHit;
      }
      if (walked.programs.length > 0) {
        const combinedAssignments = [...walked.assignments];
        for (const prog of walked.programs) {
          if (
            prog.program === 'export'
            || prog.program === 'declare'
            || prog.program === 'typeset'
            || prog.program === 'local'
            || prog.program === 'readonly'
          ) {
            for (const a of prog.args) {
              if (/^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/.test(a)) {
                combinedAssignments.push(a);
              }
            }
          }
        }
        const assignedValues = buildShellAssignedVarMap(combinedAssignments, env);
        const writeState = createSameCommandWriteState();
        for (const prog of walked.programs) {
          recordProgramWriteRedirects(prog, writeState, homeDir);
          const progHit = checkWalkedProgram(
            prog,
            homeDir,
            gvHomes,
            localHostNames,
            unsandboxed,
            writeState,
            assignedValues,
          );
          if (progHit) return progHit;
          recordProgramWritesForScriptCheck(prog, writeState, homeDir);
        }
        continue;
      }

      // Linear fallback when shell syntax is unparseable by the AST walker
      const wholeFallbackHit = checkWholeCommandText(trimmed, gvHomes);
      if (wholeFallbackHit) return wholeFallbackHit;
      let cmdBase = startBase;
      const dirStack: string[] = [];
      const fallbackAssignments: string[] = [];
      const fallbackWriteState = createSameCommandWriteState();
      const segments = splitShellSegments(trimmed);
      for (const seg of segments) {
        const unwrapped = unwrapSimpleWrappersLinear(seg);
        if (/(?:>>?|>\||&>|<>)/.test(seg)) {
          fallbackWriteState.opaqueWrite = true;
        }
        for (const assign of unwrapped.envAssignments) {
          fallbackAssignments.push(assign);
          const assignHit = checkEnvAssignmentToken(assign);
          if (assignHit) return assignHit;
        }
        const fallbackAssignedValues = buildShellAssignedVarMap(fallbackAssignments, env);
        if (
          unwrapped.rawHead
          && !isLiteralShellTestCommand(unwrapped.rawHead)
          && (SHELL_GLOB_OR_VAR_RE.test(unwrapped.rawHead) || unwrapped.rawHead.includes('}'))
        ) {
          return {
            reachesProduct: true,
            reason: `Command executable "${unwrapped.rawHead}" uses glob, brace, or dynamic expansion and cannot be statically verified.`,
          };
        }
        for (const chdir of unwrapped.chdirArgs) {
          const nextDir = normalizeCandidatePath(chdir, cmdBase, homeDir);
          if (nextDir) {
            if (pathTouchesOrContainsHome(nextDir, gvHomes, false)) {
              return { reachesProduct: true, reason: `Command wrapper changes directory into GoodVibes state home (${chdir}).` };
            }
            cmdBase = nextDir;
          }
        }
        if (GOODVIBES_BIN_NAMES.has(unwrapped.headBase)) {
          if (!SAFE_PRODUCT_READONLY_SUBCMD_RE.test(unwrapped.restAfterHead)) {
            return { reachesProduct: true, reason: 'Command invokes GoodVibes product binary.' };
          }
        }
        if (unwrapped.headBase === 'cd' || unwrapped.headBase === 'pushd') {
          const cdArgs = unwrapped.restAfterHead.split(/\s+/).filter(Boolean);
          let dest: string | undefined;
          let afterOpts = false;
          for (let ci = 0; ci < cdArgs.length; ci += 1) {
            const ct = cdArgs[ci]!.replace(/^["']|["']$/g, '');
            if (!ct) continue;
            if (!afterOpts && ct === '--') {
              afterOpts = true;
              continue;
            }
            if (!afterOpts && /^-[PLen]+$/.test(ct)) {
              continue;
            }
            dest = ct;
            break;
          }
          const nextBase = normalizeCandidatePath(dest ?? '~', cmdBase, homeDir);
          if (nextBase) {
            if (unwrapped.headBase === 'pushd') dirStack.push(cmdBase);
            cmdBase = nextBase;
            if (pathTouchesOrContainsHome(cmdBase, gvHomes, false)) {
              return { reachesProduct: true, reason: `Command changes directory into GoodVibes state home (${dest ?? '~'}).` };
            }
          }
          continue;
        }
        if (unwrapped.headBase === 'popd') {
          const popped = dirStack.pop();
          if (popped) cmdBase = popped;
          continue;
        }
        if (CONTAINER_RUNTIMES.has(unwrapped.headBase)) {
          const rawContainerToks = unwrapped.restAfterHead.split(/\s+/).filter(Boolean);
          const containerGlobs: GlobHint[] = rawContainerToks.map((t) => (!(t.startsWith("'") && t.endsWith("'")) && !(t.startsWith('"') && t.endsWith('"')) && /[*?[]|[@+!*?]\(/.test(t) ? t : false));
          const mountHit = checkContainerBindMounts(rawContainerToks, cmdBase, homeDir, gvHomes, undefined, unwrapped.headBase, undefined, containerGlobs);
          if (mountHit) return mountHit;
        }
        if (unwrapped.headBase === 'enable') {
          const enableArgs = unwrapped.restAfterHead.split(/\s+/).filter(Boolean);
          for (const ea of enableArgs) {
            const clean = ea.replace(/^["']|["']$/g, '');
            if (clean === '--') break;
            if (!(ea.startsWith("'") && ea.endsWith("'")) && /[$`]/.test(ea)) {
              return { reachesProduct: true, reason: `Shell builtin "enable ${clean}" loads a native shared library or uses a dynamic option.` };
            }
            if (!clean.startsWith('-') || clean === '-') break;
            if (clean.includes('f')) {
              return { reachesProduct: true, reason: `Shell builtin "enable ${clean}" loads a native shared library or uses a dynamic option.` };
            }
          }
        }
        if (AWK_COMMANDS.has(unwrapped.headBase)) {
          const rawAwkArgs = unwrapped.restAfterHead.split(/\s+/).filter(Boolean);
          const awkArgs = rawAwkArgs.map((t) => t.replace(/^["']|["']$/g, ''));
          const awkBuiltFlags = rawAwkArgs.map((t) => !(t.startsWith("'") && t.endsWith("'")) && /[$`]/.test(t));
          const awkHit = checkAwkArgs(awkArgs, cmdBase, homeDir, awkBuiltFlags, fallbackWriteState, undefined, gvHomes);
          if (awkHit) return awkHit;
        }
        if (SED_COMMANDS.has(unwrapped.headBase)) {
          const rawSedArgs = unwrapped.restAfterHead.split(/\s+/).filter(Boolean);
          const sedArgs = rawSedArgs.map((t) => t.replace(/^["']|["']$/g, ''));
          const sedBuiltFlags = rawSedArgs.map((t) => !(t.startsWith("'") && t.endsWith("'")) && /[$`]/.test(t));
          const sedHit = checkSedArgs(
            sedArgs,
            cmdBase,
            homeDir,
            gvHomes,
            sedBuiltFlags,
            fallbackWriteState,
            fallbackAssignedValues,
          );
          if (sedHit) return sedHit;
        }
        if (
          unwrapped.headBase === 'tee' || unwrapped.headBase === 'sponge' || unwrapped.headBase === 'cp'
          || unwrapped.headBase === 'mv' || unwrapped.headBase === 'ln' || unwrapped.headBase === 'install'
          || unwrapped.headBase === 'dd' || unwrapped.headBase === 'curl' || unwrapped.headBase === 'wget'
          || unwrapped.headBase === 'rsync' || unwrapped.headBase === 'find'
        ) {
          fallbackWriteState.opaqueWrite = true;
        }
        if (TERMINAL_DRIVERS.has(unwrapped.headBase)) {
          return { reachesProduct: true, reason: `Terminal multiplexer/driver "${unwrapped.headBase}" can run commands outside the gate.` };
        }
        if (SCHEDULER_COMMANDS.has(unwrapped.headBase)) {
          return { reachesProduct: true, reason: `Scheduler/automation command "${unwrapped.headBase}" can run commands outside the gate.` };
        }
        if (DEBUGGER_COMMANDS.has(unwrapped.headBase)) {
          if (!SAFE_PRODUCT_READONLY_SUBCMD_RE.test(unwrapped.restAfterHead)) {
            return { reachesProduct: true, reason: `Debugger "${unwrapped.headBase}" can inspect host processes or execute arbitrary commands outside the gate.` };
          }
          continue;
        }
        if (SANDBOX_WRAPPER_COMMANDS.has(unwrapped.headBase)) {
          const sbHit = checkSandboxWrapperArgs(
            unwrapped.headBase,
            unwrapped.restAfterHead.split(/\s+/).filter(Boolean),
            undefined,
            cmdBase,
            homeDir,
            gvHomes,
          );
          if (sbHit) return sbHit;
        }
        const fallbackRawRest = unwrapped.restAfterHead.split(/\s+/).filter(Boolean);
        const fallbackRestBuilt = fallbackRawRest.map((t) => !(t.startsWith("'") && t.endsWith("'")) && /[$`]/.test(t));
        const fallbackRestGlobs = fallbackRawRest.map((t) =>
          !(t.startsWith("'") && t.endsWith("'")) && !(t.startsWith('"') && t.endsWith('"')) && /[*?[]|[@+!]\(/.test(t) ? t : false,
        );
        if (REMOTE_SHELLS.has(unwrapped.headBase)) {
          const remoteHit = checkRemoteShellArgs(
            unwrapped.headBase,
            fallbackRawRest,
            localHostNames,
            fallbackRestBuilt,
          );
          if (remoteHit) return remoteHit;
        }
        if (unwrapped.headBase === 'rsync') {
          const rsyncHit = checkRsyncArgs(fallbackRawRest, localHostNames, fallbackRestBuilt);
          if (rsyncHit) return rsyncHit;
        }
        if (TAR_COMMANDS.has(unwrapped.headBase)) {
          const tarHit = checkTarArgs(fallbackRawRest, localHostNames, fallbackRestBuilt);
          if (tarHit) return tarHit;
        }
        if (unwrapped.headBase === 'bunx') {
          const bunxHit = checkBunXArgs(
            'bunx',
            fallbackRawRest,
            cmdBase,
            homeDir,
            gvHomes,
            fallbackRestBuilt,
          );
          if (bunxHit) return bunxHit;
        }
        if (
          unwrapped.headBase === 'npx'
          || unwrapped.headBase === 'pnpx'
          || unwrapped.headBase === 'npm'
          || unwrapped.headBase === 'pnpm'
          || unwrapped.headBase === 'yarn'
        ) {
          const pkgRunnerHit = checkPackageRunnerArgs(
            unwrapped.headBase,
            fallbackRawRest,
            cmdBase,
            homeDir,
            gvHomes,
            fallbackRestBuilt,
          );
          if (pkgRunnerHit) return pkgRunnerHit;
        }
        const cliExecFallbackHit = checkCliExecToolArgs(unwrapped.headBase, fallbackRawRest, fallbackRestBuilt, undefined, cmdBase, homeDir, undefined, undefined, fallbackWriteState, gvHomes, fallbackAssignedValues);
        if (cliExecFallbackHit) return cliExecFallbackHit;
        const buildRunFallbackHit = checkUnsandboxedBuildRun(unwrapped.headBase, fallbackRawRest, unsandboxed, fallbackRestBuilt);
        if (buildRunFallbackHit) return buildRunFallbackHit;
        if (isInlineInterpreterName(unwrapped.headBase)) {
          const inlineHit = checkInlineInterpreterArgs(
            unwrapped.headBase,
            fallbackRawRest,
            cmdBase,
            homeDir,
            gvHomes,
            fallbackRestBuilt,
            unsandboxed,
            fallbackRestGlobs,
          );
          if (inlineHit) return inlineHit;
        }
        if (unwrapped.headBase === 'git') {
          const rawGitArgs = unwrapped.restAfterHead.split(/\s+/).filter(Boolean);
          const gitBuilt = rawGitArgs.map((t) => !(t.startsWith("'") && t.endsWith("'")) && /[$`]/.test(t));
          const gitHit = checkGitExecArgs(
            rawGitArgs.map((t) => t.replace(/^["']|["']$/g, '')),
            cmdBase,
            homeDir,
            gvHomes,
            gitBuilt,
            fallbackAssignedValues,
          );
          if (gitHit) return gitHit;
        }

        const normalizedSeg = seg.replace(/([^\s<>])(\d*(?:<<|>>|<>|<|>|&>|>&))([^\s<>])/g, '$1 $2 $3');
        const rawTokens = normalizedSeg.split(/\s+/).filter(Boolean);
        const headIdx = rawTokens.findIndex((t) => basename(t.replace(/^["']|["']$/g, '')).toLowerCase() === unwrapped.headBase);
        const argsAfterHead = headIdx >= 0 ? rawTokens.slice(headIdx + 1) : rawTokens.slice(1);
        const argsAfterHeadBuilt = argsAfterHead.map((t) => !(t.startsWith("'") && t.endsWith("'")) && /[$`]/.test(t));
        const isRecursiveFlagGated =
          FLAG_GATED_RECURSIVE_CMDS.has(unwrapped.headBase) && hasRecursiveFlag(argsAfterHead, argsAfterHeadBuilt);
        const isRecursiveSeg = RECURSIVE_SEARCH_CMD_NAMES.has(unwrapped.headBase) || isRecursiveFlagGated;
        const isAncestorTargetSeg = isRecursiveSeg || ANCESTOR_TARGET_CMD_NAMES.has(unwrapped.headBase);
        const isFileTakingSeg = !OPAQUE_CWD_NON_PATH_BUILTINS.has(unwrapped.headBase) && unwrapped.headBase !== 'env';
        const recCmd = isRecursiveSeg ? unwrapped.headBase : '';

        for (let i = 0; i < rawTokens.length; i += 1) {
          const rawTok = rawTokens[i]!;
          const tok = rawTok.replace(/^["']|["']$/g, '');
          if (!tok) continue;
          const redirStripped = tok.replace(/^(?:\d*(?:<<|>>|<>|<|>)|&>|>&)+/, '').replace(/^["']|["']$/g, '');
          const wasRedir = redirStripped !== tok;
          if (i === 0 && !wasRedir) continue;

          const candidatesToCheck = wasRedir
            ? (redirStripped ? [redirStripped] : [])
            : extractArgPathCandidates(rawTok);
          for (const clean of candidatesToCheck) {
            if (!clean) continue;
            if (shellPathCandidateReachesHomes(clean, cmdBase, gvHomes, homeDir, isAncestorTargetSeg, undefined, fallbackAssignedValues, wasRedir || isFileTakingSeg)) {
              return { reachesProduct: true, reason: `Command argument "${clean}" reaches GoodVibes state directory.` };
            }
          }
        }

        if (isRecursiveSeg) {
          const recIdx = rawTokens.findIndex((t) => basename(t.replace(/^["']|["']$/g, '')).toLowerCase() === recCmd);
          const argsAfterCmd = recIdx >= 0 ? rawTokens.slice(recIdx + 1) : rawTokens.slice(1);
          const recHit = checkRecursiveImplicitCwd(recCmd, argsAfterCmd, cmdBase, homeDir, gvHomes);
          if (recHit) return recHit;
        }
      }
    }
  }

  return { reachesProduct: false };
}
