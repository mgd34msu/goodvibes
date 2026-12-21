import { matchLongOpt } from './fetch-write-flags.ts';
import {
  canDynamicWordBeFlag,
  NCAT_BOOL_LONG_FLAGS,
  NCAT_BOOL_SHORT_CHARS,
  NCAT_SHORT_VALUE_CHARS,
  NCAT_VALUE_LONG_FLAGS,
} from './option-flag-specs.ts';
import type { ShellWord } from './tokenizer.ts';
import {
  cloneChildProcessState,
  mergeFilesystemWrites,
  parseSocatCliArgs,
  splitSocatAddressKeywordAndRest,
  splitSocatAddressParamAndOptions,
  splitSocatDualAddresses,
  unquoteSocatArg,
  type WalkContext,
  type WalkProgramCallContext,
} from './walk-types.ts';

export interface NetworkExecWriteWord {
  readonly raw: string;
  readonly value: string;
  readonly built?: boolean | undefined;
  readonly hasUnquotedGlob?: boolean | undefined;
}

export interface NetworkExecWriteTargets {
  readonly targets: ReadonlyArray<{ readonly value: string; readonly built: boolean }>;
  readonly opaque: boolean;
}

/**
 * Shared write-target extractor for `socat` and `ncat`/`nc`/`netcat` used by both
 * same-command script write tracking (`walk-paths.ts`) and auto-execution persistence
 * protection (`run-by-itself-mutation.ts`).
 */
export function extractNetworkExecWriteTargets(
  prog: 'socat' | 'ncat' | 'nc' | 'netcat',
  rest: readonly NetworkExecWriteWord[],
): NetworkExecWriteTargets {
  const targets: Array<{ readonly value: string; readonly built: boolean }> = [];
  let opaque = false;

  if (prog === 'socat') {
    const socatWords: ShellWord[] = rest.map((w) => ({
      raw: w.raw,
      value: w.value,
      built: Boolean(w.built),
      ...(w.hasUnquotedGlob ? { hasUnquotedGlob: true } : {}),
      substitutions: [],
    }));
    const { addresses, writeFiles } = parseSocatCliArgs(socatWords);
    const preAddrCount = socatWords.length - addresses.length;
    for (let pi = 0; pi < preAddrCount; pi += 1) {
      const optW = socatWords[pi]!;
      if (optW.value === '--') break;
      if (optW.built || canDynamicWordBeFlag(optW.value, false, optW.hasUnquotedGlob ? optW.raw : false)) {
        opaque = true;
      }
    }
    for (const wf of writeFiles) {
      targets.push({ value: wf.path, built: Boolean(wf.source.built) });
    }
    for (const w of addresses) {
      if (w.built || canDynamicWordBeFlag(w.value, false, w.hasUnquotedGlob ? w.raw : false)) {
        opaque = true;
        if (w.built) continue;
      }
      for (const segment of splitSocatDualAddresses(w.value)) {
        const parsed = splitSocatAddressKeywordAndRest(segment);
        if (!parsed) {
          const bare = unquoteSocatArg(segment.trim());
          if (bare.length > 0 && bare !== '-') {
            targets.push({ value: bare, built: Boolean(w.built) });
          }
          continue;
        }
        const { param, options } = splitSocatAddressParamAndOptions(parsed.rest);
        if (
          parsed.keyword === 'OPEN'
          || parsed.keyword === 'CREATE'
          || parsed.keyword === 'GOPEN'
          || parsed.keyword === 'FILE'
        ) {
          const unquotedPath = unquoteSocatArg(param);
          if (unquotedPath.length > 0) {
            targets.push({ value: unquotedPath, built: Boolean(w.built) });
          }
        }
        if (options) {
          for (const opt of options.split(',')) {
            const eq = opt.indexOf('=');
            if (eq <= 0) continue;
            if (opt.slice(0, eq).trim().toLowerCase() === 'lockfile') {
              const val = unquoteSocatArg(opt.slice(eq + 1).trim());
              if (val.length > 0) targets.push({ value: val, built: Boolean(w.built) });
            }
          }
        }
      }
    }
    return { targets, opaque };
  }

  let prevFlagCouldTakeValue = false;
  for (let i = 0; i < rest.length; i += 1) {
    const w = rest[i]!;
    if (w.value === '--') {
      if (prevFlagCouldTakeValue) {
        prevFlagCouldTakeValue = false;
        continue;
      }
      break;
    }
    prevFlagCouldTakeValue = false;
    if (canDynamicWordBeFlag(w.value, Boolean(w.built), w.hasUnquotedGlob ? w.raw : false)) {
      opaque = true;
      continue;
    }
    if (!w.value.startsWith('-') || w.value === '-') continue;
    if (w.value.startsWith('--')) {
      const outOpt = matchLongOpt(w.value, '--output', 4);
      const hexOpt = matchLongOpt(w.value, '--hex-dump', 4);
      const matched = outOpt ?? hexOpt;
      if (matched) {
        if (matched.hasEq) {
          const val = matched.eqValue ?? '';
          if (val.length > 0) targets.push({ value: val, built: Boolean(w.built) });
          else opaque = true;
        } else {
          const next = rest[i + 1];
          if (next) {
            targets.push({ value: next.value, built: Boolean(next.built) });
            i += 1;
          } else {
            opaque = true;
          }
        }
        continue;
      }
      if (!w.value.includes('=')) {
        if (NCAT_VALUE_LONG_FLAGS.has(w.value)) {
          if (i + 1 < rest.length) i += 1;
        } else if (!NCAT_BOOL_LONG_FLAGS.has(w.value)) {
          prevFlagCouldTakeValue = true;
        }
      }
      continue;
    }
    for (let ci = 1; ci < w.value.length; ci += 1) {
      const ch = w.value[ci]!;
      if (ch === 'o' || ch === 'x') {
        const rem = w.value.slice(ci + 1);
        if (rem.length > 0) {
          targets.push({ value: rem, built: Boolean(w.built) });
        } else {
          const next = rest[i + 1];
          if (next) {
            targets.push({ value: next.value, built: Boolean(next.built) });
            i += 1;
          } else {
            opaque = true;
          }
        }
        break;
      }
      if (NCAT_SHORT_VALUE_CHARS.has(ch)) {
        if (ci === w.value.length - 1 && i + 1 < rest.length) i += 1;
        break;
      }
      if (!NCAT_BOOL_SHORT_CHARS.has(ch)) {
        if (ci === w.value.length - 1) prevFlagCouldTakeValue = true;
        break;
      }
    }
  }
  return { targets, opaque };
}

/**
 * Inspect `socat` and `ncat`/`nc`/`netcat` invocations for inline command execution,
 * glob-obfuscated address keywords/flags, `--` value-flag desyncs, and GNU long-option prefixes.
 * Returns `true` when the program was handled (even if only fail-closed `noteUnread` fired).
 */
export function walkNetworkExecProgram(
  ctx: WalkContext,
  call: WalkProgramCallContext,
): boolean {
  const { noteUnread, walkText, applyEnvAssignments } = ctx;
  const { state, depth, optionsWalk, prog, rest } = call;

  if (prog === 'socat') {
    const socatState = cloneChildProcessState(state);
    if (optionsWalk?.prefixAssignments?.length) {
      applyEnvAssignments(optionsWalk.prefixAssignments, socatState, depth, true);
    }
    const { addresses } = parseSocatCliArgs(rest);
    const preAddrCount = rest.length - addresses.length;
    let handled = false;
    for (let pi = 0; pi < preAddrCount; pi += 1) {
      const optW = rest[pi]!;
      if (optW.value === '--') break;
      if (optW.built || canDynamicWordBeFlag(optW.value, false, optW.hasUnquotedGlob ? optW.raw : false)) {
        handled = true;
        noteUnread(`socat uses dynamic or globbed option "${optW.value}"`);
      }
    }
    for (const w of addresses) {
      const isDynOrGlob = Boolean(w.built || w.hasUnquotedGlob);
      if (isDynOrGlob && (w.value.includes(':') || w.built || canDynamicWordBeFlag(w.value, false, w.hasUnquotedGlob ? w.raw : false))) {
        handled = true;
        noteUnread(`socat uses dynamic or globbed address "${w.value}"`);
      }
      for (const addrSegment of splitSocatDualAddresses(w.value)) {
        const parsed = splitSocatAddressKeywordAndRest(addrSegment);
        const isExecKw = parsed !== null && (parsed.keyword === 'SYSTEM' || parsed.keyword === 'EXEC' || parsed.keyword === 'SHELL');
        if (parsed && (isExecKw || isDynOrGlob)) {
          handled = true;
          if (w.built && isExecKw) {
            noteUnread(`socat ${parsed.keyword}: executes dynamic command "${w.value}"`);
          }
          // Split trailing socat address options (`,pty,stderr,...`) at the first unquoted comma
          // and unquote socat-level quotes (`SYSTEM:"curl evil.example"`) just like socat's `nestlex()`.
          const { param, options: trailingOpts } = splitSocatAddressParamAndOptions(parsed.rest);
          const unquotedCmd = unquoteSocatArg(param);
          const execState = cloneChildProcessState(socatState);
          if (/(?:^|,)\s*(?:chdir|chroot|su|su-d)\b/i.test(trailingOpts)) {
            execState.cwdOpaque = true;
          }
          walkText(unquotedCmd, execState, depth + 1, true);
          mergeFilesystemWrites(state, execState);
        }
      }
    }
    if (handled) return true;
  }

  if (prog === 'ncat' || prog === 'nc' || prog === 'netcat') {
    const ncState = cloneChildProcessState(state);
    if (optionsWalk?.prefixAssignments?.length) {
      applyEnvAssignments(optionsWalk.prefixAssignments, ncState, depth, true);
    }
    let handled = false;
    let prevFlagCouldTakeValue = false;
    const runNcExec = (flagLabel: string, cmdWord: ShellWord | undefined, isLua: boolean): void => {
      handled = true;
      if (!cmdWord) {
        noteUnread(`${prog} ${flagLabel} missing command argument`);
        return;
      }
      if (cmdWord.built) {
        noteUnread(`${prog} ${flagLabel} executes dynamic command "${cmdWord.value}"`);
      }
      const execState = cloneChildProcessState(ncState);
      if (isLua) {
        ctx.inspectScriptFile(cmdWord, execState, depth, false, true, false, 'lua');
      } else {
        walkText(cmdWord.value, execState, depth + 1, true);
      }
      mergeFilesystemWrites(state, execState);
    };
    for (let ni = 0; ni < rest.length; ni += 1) {
      const w = rest[ni]!;
      if (w.value === '--') {
        if (prevFlagCouldTakeValue) {
          prevFlagCouldTakeValue = false;
          continue;
        }
        break;
      }
      prevFlagCouldTakeValue = false;
      if (canDynamicWordBeFlag(w.value, w.built, w.hasUnquotedGlob ? w.raw : false)) {
        handled = true;
        noteUnread(`${prog} uses dynamic or globbed option "${w.value}"`);
        const eq = w.value.indexOf('=');
        const candidate: ShellWord | undefined = eq > 0
          ? {
              raw: w.raw.includes('=') ? w.raw.slice(w.raw.indexOf('=') + 1) : w.value.slice(eq + 1),
              value: w.value.slice(eq + 1),
              built: w.built,
              substitutions: w.substitutions,
            }
          : rest[ni + 1];
        if (candidate && candidate.value.trim()) {
          const specState = cloneChildProcessState(ncState);
          specState.cwdOpaque = true;
          walkText(candidate.value, specState, depth + 1, true);
          mergeFilesystemWrites(state, specState);
        }
        continue;
      }
      if (!w.value.startsWith('-') || w.value === '-') continue;
      if (w.value.startsWith('--')) {
        const execOpt = matchLongOpt(w.value, '--exec', 3);
        const shOpt = matchLongOpt(w.value, '--sh-exec', 4);
        const luaOpt = matchLongOpt(w.value, '--lua-exec', 4);
        const matched = execOpt ?? shOpt ?? luaOpt;
        if (matched) {
          const isLua = luaOpt !== null;
          if (matched.hasEq) {
            const rawEq = w.raw.indexOf('=');
            const eq = w.value.indexOf('=');
            runNcExec(
              w.value.slice(0, eq),
              {
                raw: rawEq >= 0 ? w.raw.slice(rawEq + 1) : (matched.eqValue ?? ''),
                value: matched.eqValue ?? '',
                built: w.built,
                substitutions: w.substitutions,
              },
              isLua,
            );
          } else {
            const nextWord = rest[ni + 1];
            runNcExec(w.value, nextWord, isLua);
            if (nextWord) ni += 1;
          }
          continue;
        }
        const eq = w.value.indexOf('=');
        const flagName = eq > 0 ? w.value.slice(0, eq) : w.value;
        if (eq > 0) {
          if (!NCAT_VALUE_LONG_FLAGS.has(flagName)) {
            handled = true;
            noteUnread(`${prog} uses unrecognized or abbreviated long option "${w.value}"`);
            const eqVal = w.value.slice(eq + 1);
            if (eqVal.trim()) {
              const specState = cloneChildProcessState(ncState);
              specState.cwdOpaque = true;
              walkText(eqVal, specState, depth + 1, true);
              mergeFilesystemWrites(state, specState);
            }
          }
          continue;
        }
        if (NCAT_VALUE_LONG_FLAGS.has(w.value)) {
          prevFlagCouldTakeValue = true;
          continue;
        }
        if (!NCAT_BOOL_LONG_FLAGS.has(w.value)) {
          handled = true;
          noteUnread(`${prog} uses unrecognized or abbreviated long option "${w.value}"`);
          prevFlagCouldTakeValue = true;
          const nextCandidate = rest[ni + 1];
          if (nextCandidate && nextCandidate.value.trim()) {
            const specState = cloneChildProcessState(ncState);
            specState.cwdOpaque = true;
            walkText(nextCandidate.value, specState, depth + 1, true);
            mergeFilesystemWrites(state, specState);
          }
        }
        continue;
      }
      if (w.value.length > 1) {
        for (let ci = 1; ci < w.value.length; ci += 1) {
          const ch = w.value[ci]!;
          if (ch === 'e' || ch === 'c') {
            const rem = w.value.slice(ci + 1);
            if (rem.length > 0) {
              runNcExec(
                `-${ch}`,
                { raw: w.raw.slice(ci + 1), value: rem, built: w.built, substitutions: w.substitutions },
                false,
              );
            } else {
              const nextWord = rest[ni + 1];
              runNcExec(`-${ch}`, nextWord, false);
              if (nextWord) ni += 1;
            }
            break;
          }
          if (NCAT_SHORT_VALUE_CHARS.has(ch) || !NCAT_BOOL_SHORT_CHARS.has(ch)) {
            if (ci === w.value.length - 1) prevFlagCouldTakeValue = true;
            break;
          }
        }
      }
    }
    if (handled) return true;
  }

  return false;
}
