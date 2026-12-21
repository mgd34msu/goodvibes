import { resolve } from 'node:path';
import { canDynamicWordBeFlag } from './option-flag-specs.ts';
import { stripRedirectFdPrefix, type ShellWord } from './tokenizer.ts';
import {
  applyShellCaseAttr,
  bumpFnMutation,
  cloneChildProcessState,
  cloneWalkState,
  CWD_BUILTIN_FN_NAMES,
  didCwdBuiltinFunctionChange,
  didStateChange,
  FIND_TWO_ARG_PREDICATES,
  findAssignmentEquals,
  hasInputRedirect,
  isFindOneArgPredicate,
  markDynamicVarMutation,
  markOpaqueControlFlow,
  MAX_PARALLEL_JOBS_TOTAL,
  mergeConservativeBranchFlags,
  mergeFilesystemWrites,
  parseSocatCliArgs,
  splitSocatAddressKeywordAndRest,
  splitSocatAddressParamAndOptions,
  splitSocatDualAddresses,
  stripArraySubscript,
  unquoteSocatArg,
  type WalkContext,
  type WalkProgramCallContext,
  type WalkState,
} from './walk-types.ts';
import { BUN_VALUE_FLAGS, BUNX_BOOL_FLAGS, BUNX_SHORT_BOOL_CHARS, BUSYBOX_QUERY_FLAGS, expandParallelInputGroups, matchParallelOption, NPX_BOOL_FLAGS, NPX_SHORT_BOOL_CHARS, NPX_VALUE_FLAGS, SHELL_VALUE_FLAGS } from './walk-wrappers.ts';

export function handleVarAndOptionBuiltins(
  ctx: WalkContext,
  call: WalkProgramCallContext,
): void {
  const {
    allAssignments,
    noteUnread,
    walkText,
    applyEnvAssignments,
    inspectArithmeticExpr,
    scanArraySubscripts,
  } = ctx;
  const { redirects, state, depth, prog, rest } = call;

  const recordTargetVar = (w: ShellWord | undefined, literalValues?: readonly ShellWord[]): void => {
    if (!w) return;
    if (w.built) {
      markDynamicVarMutation(state);
      noteUnread(`Dynamic variable assignment target "${w.value}"`);
      return;
    }
    scanArraySubscripts(w.value, w.raw, state, depth);
    const baseName = stripArraySubscript(w.value);
    if (baseName) {
      allAssignments.push(`${baseName}=`);
      if (!w.value.includes('[')) {
        state.varValues.delete(baseName);
      }
      state.opaqueVars.add(baseName);
      state.envRevision += 1;
      if (state.allexport) {
        state.exportedVars.add(baseName);
      }
    }
    if (baseName && state.namerefs.has(baseName)) {
      markDynamicVarMutation(state);
      noteUnread(`Builtin "${prog}" assigns to nameref variable "${baseName}"`);
    }
    if (baseName && state.integers.has(baseName)) {
      if (literalValues) {
        for (const lv of literalValues) {
          if (lv.value.length > 0) inspectArithmeticExpr(lv.value, state, depth);
        }
      }
      markDynamicVarMutation(state);
      noteUnread(`Builtin "${prog}" assigns arithmetic-evaluated value to integer variable "${baseName}"`);
    }
    if (baseName === 'CDPATH') {
      state.cdpathSet = true;
      state.mutations += 1;
    } else if (baseName === 'HOME') {
      state.homeMutated = true;
      state.mutations += 1;
    } else if (baseName === 'DIRSTACK') {
      markOpaqueControlFlow(state);
      state.mutations += 1;
    } else if (baseName === 'PATH') {
      state.pathMutated = true;
      state.mutations += 1;
    } else if (baseName === 'BASH_ENV' || baseName === 'ENV') {
      state.bashEnvWords.push({ raw: w.raw, value: '', built: true, substitutions: [] });
      state.mutations += 1;
      state.envRevision += 1;
    } else if (baseName === 'ZDOTDIR') {
      state.zdotdirWords.push({ raw: w.raw, value: '', built: true, substitutions: [] });
      state.mutations += 1;
      state.envRevision += 1;
    } else if (baseName === 'PS4') {
      ctx.inspectPs4IfXtrace(state, depth);
    }
  };
  if (prog === 'export' || prog === 'declare' || prog === 'typeset' || prog === 'local' || prog === 'readonly') {
    let hasF = false;
    let hasX = false;
    let hasN = false;
    let hasI = false;
    let caseAttr: 'lower' | 'upper' | 'cap' | 'clear' | undefined;
    let hasOpaqueTransform = false;
    let hasDynamicOpt = false;
    let afterOpts = false;
    const acceptsPlusOpts = prog === 'declare' || prog === 'typeset' || prog === 'local';
    const operandWords: ShellWord[] = [];
    for (let wi = 0; wi < rest.length; wi += 1) {
      const w = rest[wi]!;
      if (!afterOpts && (w.value === '--' || w.value === '-')) { afterOpts = true; continue; }
      if (!afterOpts && w.built) {
        hasDynamicOpt = true;
        operandWords.push(w);
        continue;
      }
      if (!afterOpts && (acceptsPlusOpts ? /^[+-][A-Za-z][A-Za-z0-9]*$/ : /^-[A-Za-z]+$/).test(w.value)) {
        if (w.value.startsWith('-')) {
          if (w.value.includes('f')) hasF = true;
          if (w.value.includes('x')) hasX = true;
          if (w.value.includes('n')) hasN = true;
          if (w.value.includes('i')) hasI = true;
          if (acceptsPlusOpts) {
            for (let ci = 1; ci < w.value.length; ci += 1) {
              const ch = w.value[ci]!;
              if (ch === 'l') caseAttr = 'lower';
              else if (ch === 'u') caseAttr = 'upper';
              else if (ch === 'c') caseAttr = 'cap';
              else if (ch === 'L' || ch === 'R' || ch === 'Z') {
                hasOpaqueTransform = true;
                // zsh `typeset -L 4 x=foo` takes an optional separate numeric width argument
                if (ci === w.value.length - 1 && rest[wi + 1] && /^\d+$/.test(rest[wi + 1]!.value)) {
                  wi += 1;
                }
                break;
              }
            }
          }
        } else {
          if (w.value.includes('i')) hasI = false;
          if (w.value.includes('n')) hasN = false;
          if (acceptsPlusOpts && (w.value.includes('l') || w.value.includes('u') || w.value.includes('c'))) {
            caseAttr = 'clear';
          }
        }
        continue;
      }
      afterOpts = true;
      operandWords.push(w);
    }
    if (
      (prog === 'export' && (hasF || hasDynamicOpt))
      || ((prog === 'declare' || prog === 'typeset' || prog === 'local') && ((hasF && hasX) || hasDynamicOpt))
    ) {
      state.exportedFunctions = true;
      state.mutations += 1;
      state.envRevision += 1;
    }
    if ((prog === 'declare' || prog === 'typeset' || prog === 'local') && (hasN || hasDynamicOpt)) {
      markDynamicVarMutation(state);
      if (hasDynamicOpt) {
        noteUnread(`${prog} uses dynamic option flag`);
      }
      if (hasN) {
        for (const w of operandWords) {
          const eq = findAssignmentEquals(w.value);
          const rawEq = findAssignmentEquals(w.raw);
          const lhs = (eq >= 0 ? w.value.slice(0, eq) : w.value).replace(/\+$/, '');
          const varName = stripArraySubscript(lhs);
          if (varName) {
            state.namerefs.add(varName);
            state.opaqueVars.add(varName);
            state.mutations += 1;
          }
          if (eq >= 0) {
            const rawTarget = w.value.slice(eq + 1);
            const rawTargetRaw = rawEq >= 0 ? w.raw.slice(rawEq + 1) : undefined;
            if (rawTarget.includes('[')) {
              scanArraySubscripts(rawTarget, rawTargetRaw ?? rawTarget, state, depth);
              noteUnread(`Nameref "${lhs}" targets array subscript "${rawTarget}"`);
            } else if (w.built) {
              noteUnread(`Nameref "${lhs}" targets dynamic variable "${rawTarget}"`);
            }
          } else {
            noteUnread(`Unbound nameref declaration "${w.value}"`);
          }
        }
      }
    }
    if (prog === 'export' || ((prog === 'declare' || prog === 'typeset' || prog === 'local') && hasX)) {
      for (const w of operandWords) {
        const eq = findAssignmentEquals(w.value);
        const lhs = (eq >= 0 ? w.value.slice(0, eq) : w.value).replace(/\+$/, '');
        const varName = stripArraySubscript(lhs);
        if (varName) {
          state.exportedVars.add(varName);
          state.envRevision += 1;
        }
      }
    }
    if (acceptsPlusOpts && hasI) {
      for (const w of operandWords) {
        const eq = findAssignmentEquals(w.value);
        const lhs = (eq >= 0 ? w.value.slice(0, eq) : w.value).replace(/\+$/, '');
        const varName = stripArraySubscript(lhs);
        if (varName) {
          state.integers.add(varName);
          state.mutations += 1;
        }
      }
    }
    if (acceptsPlusOpts && (caseAttr !== undefined || hasOpaqueTransform)) {
      for (const w of operandWords) {
        const eq = findAssignmentEquals(w.value);
        const lhsWithOp = eq >= 0 ? w.value.slice(0, eq) : w.value;
        const lhs = lhsWithOp.replace(/\+$/, '');
        const varName = stripArraySubscript(lhs);
        if (!varName) continue;
        if (hasOpaqueTransform) {
          state.opaqueVars.add(varName);
          allAssignments.push(`${varName}=`);
          state.envRevision += 1;
          continue;
        }
        if (caseAttr === 'clear') {
          state.varCaseAttrs.delete(varName);
          state.envRevision += 1;
        } else if (caseAttr !== undefined) {
          state.varCaseAttrs.set(varName, caseAttr);
          state.envRevision += 1;
          if (eq >= 0) {
            const rhs = w.value.slice(eq + 1);
            if (w.built || rhs.includes('$') || rhs.includes('`')) {
              allAssignments.push(`${varName}=`);
            } else {
              for (const transformed of applyShellCaseAttr(rhs, caseAttr)) {
                allAssignments.push(`${lhsWithOp}=${transformed}`);
              }
            }
          } else {
            const existing = state.varValues.get(varName);
            if (existing !== undefined) {
              const transformedList = applyShellCaseAttr(existing, caseAttr);
              if (transformedList[0] !== undefined) {
                state.varValues.set(varName, transformedList[0]);
              }
              for (const transformed of transformedList) {
                allAssignments.push(`${varName}=${transformed}`);
              }
            }
          }
        }
      }
    }
    const isNamerefDeclaration = (prog === 'declare' || prog === 'typeset' || prog === 'local') && hasN;
    applyEnvAssignments(operandWords, state, depth, false, isNamerefDeclaration);
  } else if (prog === 'let') {
    for (const w of rest) {
      if (w.built) {
        markDynamicVarMutation(state);
        noteUnread(`let evaluates dynamic arithmetic expression "${w.value}"`);
      }
      inspectArithmeticExpr(w.value, state, depth);
    }
  } else if (prog === 'read') {
    const readLiteralValues: ShellWord[] = [];
    for (const r of redirects) {
      if (stripRedirectFdPrefix(r.operator) === '<<<') {
        readLiteralValues.push(r.target);
      }
    }
    const READ_VALUE_CHARS = new Set(['p', 'd', 'n', 'N', 't', 'u', 'i']);
    let ri = 0;
    let sawDynamicReadOpt = false;
    let recordedExplicitTarget = false;
    while (ri < rest.length) {
      const w = rest[ri]!;
      if (w.value === '--') { ri += 1; break; }
      if (w.built) {
        sawDynamicReadOpt = true;
        markDynamicVarMutation(state);
        noteUnread(`Dynamic variable assignment target "${w.value}"`);
        ri += 1;
        continue;
      }
      if (w.value.startsWith('-') && !w.value.startsWith('--') && w.value.length > 1) {
        let consumedNext = false;
        for (let cIdx = 1; cIdx < w.value.length; cIdx += 1) {
          const ch = w.value[cIdx]!;
          const rem = w.value.slice(cIdx + 1);
          if (ch === 'a') {
            recordedExplicitTarget = true;
            if (rem.length > 0) {
              recordTargetVar({ ...w, raw: w.raw.slice(cIdx + 1), value: rem }, readLiteralValues);
            } else {
              recordTargetVar(rest[ri + 1], readLiteralValues);
              if (rest[ri + 1]) consumedNext = true;
            }
            break;
          }
          if (READ_VALUE_CHARS.has(ch)) {
            if (rem.length === 0 && rest[ri + 1]) consumedNext = true;
            break;
          }
        }
        ri += consumedNext ? 2 : 1;
        continue;
      }
      if (w.value.startsWith('-')) { ri += 1; continue; }
      break;
    }
    for (; ri < rest.length; ri += 1) {
      recordedExplicitTarget = true;
      recordTargetVar(rest[ri], readLiteralValues);
    }
    if (sawDynamicReadOpt) {
      for (const w of rest) {
        if (!w.built && !w.value.startsWith('-')) recordTargetVar(w, readLiteralValues);
      }
    }
    if (!recordedExplicitTarget || sawDynamicReadOpt) {
      // Bare `read` (no variable names / `-a`) assigns stdin to `REPLY` in Bash.
      recordTargetVar({ raw: 'REPLY', value: 'REPLY', built: false, substitutions: [] }, readLiteralValues);
    }
  } else if (prog === 'mapfile' || prog === 'readarray') {
    const MAPFILE_VALUE_CHARS = new Set(['d', 'n', 'O', 's', 'u', 'C', 'c']);
    let mi = 0;
    let sawDynamicOpt = false;
    while (mi < rest.length) {
      const w = rest[mi]!;
      if (w.value === '--') { mi += 1; break; }
      if (w.built) {
        sawDynamicOpt = true;
        markDynamicVarMutation(state);
        noteUnread(`${prog} uses dynamic option "${w.value}"`);
        mi += 1;
        continue;
      }
      if (w.value.startsWith('-') && !w.value.startsWith('--') && w.value.length > 1) {
        let consumedNext = false;
        for (let cIdx = 1; cIdx < w.value.length; cIdx += 1) {
          const ch = w.value[cIdx]!;
          const rem = w.value.slice(cIdx + 1);
          if (ch === 'C') {
            const cbWord: ShellWord | undefined = rem.length > 0
              ? { raw: w.raw.slice(cIdx + 1), value: rem, built: w.built, substitutions: w.substitutions }
              : rest[mi + 1];
            if (rem.length === 0 && cbWord) consumedNext = true;
            if (cbWord) {
              // Bash evaluates `callback <index> <line>` where `<line>` comes from stdin at runtime,
              // so callbacks like `eval :` execute arbitrary stdin content.
              noteUnread(`${prog} -C executes callback "${cbWord.value}" with runtime stdin arguments`);
              const cbState = cloneWalkState(state);
              walkText(cbWord.value, cbState, depth + 1, true);
              if (cbState.exitedEarly) state.exitedEarly = true;
              mergeConservativeBranchFlags(state, cbState);
              if (didStateChange(state, cbState)) {
                markOpaqueControlFlow(state);
                state.mutations += Math.max(1, cbState.mutations - state.mutations);
              }
            } else {
              noteUnread(`${prog} -C missing callback argument`);
            }
            break;
          }
          if (MAPFILE_VALUE_CHARS.has(ch)) {
            if (cIdx + 1 >= w.value.length && rest[mi + 1]) consumedNext = true;
            break;
          }
        }
        mi += consumedNext ? 2 : 1;
        continue;
      }
      if (w.value.startsWith('-')) { mi += 1; continue; }
      break;
    }
    if (sawDynamicOpt) {
      for (const w of rest) {
        if (!w.built && !w.value.startsWith('-')) recordTargetVar(w);
      }
      recordTargetVar({ raw: 'MAPFILE', value: 'MAPFILE', built: false, substitutions: [] });
    } else if (mi < rest.length) {
      recordTargetVar(rest[mi]);
    } else {
      // Bare `mapfile` / `readarray` (no array target) assigns stdin lines to `MAPFILE` in Bash.
      recordTargetVar({ raw: 'MAPFILE', value: 'MAPFILE', built: false, substitutions: [] });
    }
  } else if (prog === 'shopt') {
    if (rest.some((w) => w.built || w.value === 'lastpipe')) {
      state.lastpipeEnabled = true;
      state.mutations += 1;
    }
    const hasSetFlag = rest.some(
      (w) => w.built || (w.value.startsWith('-') && !w.value.startsWith('--') && w.value.includes('s')),
    );
    if (hasSetFlag && rest.some((w) => w.built || w.value === 'extglob')) {
      noteUnread('shopt -s extglob enables extended glob syntax');
      state.mutations += 1;
    }
    if (hasSetFlag && rest.some((w) => w.built || w.value === 'cdable_vars')) {
      state.cdpathSet = true;
      state.cwdBuiltinsOpaque = true;
      state.mutations += 1;
    }
    const hasUnsetFlag = rest.some(
      (w) => w.built || (w.value.startsWith('-') && !w.value.startsWith('--') && w.value.includes('u')),
    );
    if (hasUnsetFlag && rest.some((w) => w.built || w.value === 'globskipdots')) {
      noteUnread('shopt -u globskipdots enables glob expansion of "." and ".." parent directories');
      state.mutations += 1;
    }
  } else if (prog === 'set') {
    for (let si = 0; si < rest.length; si += 1) {
      const w = rest[si]!;
      if (w.value === '--' || w.value === '-') break;
      if (w.built) {
        state.allexport = true;
        state.xtraceEnabled = true;
        markDynamicVarMutation(state);
        noteUnread(`set uses dynamic option "${w.value}"`);
        ctx.inspectPs4IfXtrace(state, depth);
        continue;
      }
      if (!w.value.startsWith('-') && !w.value.startsWith('+')) break;
      if (w.value === '+') continue;
      if (w.value.startsWith('--')) continue;
      const enable = w.value.startsWith('-');
      let oCount = 0;
      for (let cIdx = 1; cIdx < w.value.length; cIdx += 1) {
        const ch = w.value[cIdx]!;
        if (ch === 'a') {
          state.allexport = enable;
          state.mutations += 1;
        } else if (ch === 'x') {
          state.xtraceEnabled = enable;
          state.mutations += 1;
          if (enable) ctx.inspectPs4IfXtrace(state, depth);
        } else if (ch === 'k' && enable) {
          markDynamicVarMutation(state);
          noteUnread('set -k promotes argument assignments to environment variables');
        } else if (ch === 'o') {
          oCount += 1;
          const optWord = rest[si + oCount];
          if (optWord) {
            if (optWord.built) {
              state.allexport = true;
              state.xtraceEnabled = true;
              markDynamicVarMutation(state);
              noteUnread(`set -o uses dynamic option "${optWord.value}"`);
              ctx.inspectPs4IfXtrace(state, depth);
            } else if (optWord.value === 'allexport') {
              state.allexport = enable;
              state.mutations += 1;
            } else if (optWord.value === 'xtrace') {
              state.xtraceEnabled = enable;
              state.mutations += 1;
              if (enable) ctx.inspectPs4IfXtrace(state, depth);
            } else if (enable && optWord.value === 'keyword') {
              markDynamicVarMutation(state);
              noteUnread('set -o keyword promotes argument assignments to environment variables');
            }
          }
        }
      }
      si += Math.min(oCount, Math.max(0, rest.length - 1 - si));
    }
  } else if (prog === 'enable') {
    let ei = 0;
    while (ei < rest.length) {
      const w = rest[ei]!;
      if (w.value === '--') break;
      if (w.built) {
        noteUnread(`enable uses dynamic option "${w.value}"`);
        state.mutations += 1;
        ei += 1;
        continue;
      }
      if (!w.value.startsWith('-') || w.value === '-') break;
      if (!w.value.startsWith('--')) {
        for (let cIdx = 1; cIdx < w.value.length; cIdx += 1) {
          const ch = w.value[cIdx]!;
          if (ch === 'f') {
            const rem = w.value.slice(cIdx + 1);
            const libWord: ShellWord | undefined = rem.length > 0
              ? { raw: w.raw.slice(cIdx + 1), value: rem, built: w.built, substitutions: w.substitutions }
              : rest[ei + 1];
            if (rem.length === 0 && libWord) ei += 1;
            const libLabel = libWord?.value ?? '';
            noteUnread(`enable -f loads native shared library "${libLabel}" into the shell process`);
            if (libWord && !libWord.built && libLabel.length > 0) {
              const resolvedLib =
                libLabel.startsWith('~/') && !state.homeMutated
                  ? resolve(ctx.homeDir, libLabel.slice(2))
                  : (!state.cwdOpaque ? resolve(state.cwd, libLabel) : libLabel);
              if (!ctx.binaryExecutables.includes(resolvedLib)) {
                ctx.binaryExecutables.push(resolvedLib);
              }
            }
            state.mutations += 1;
            break;
          }
        }
      }
      ei += 1;
    }
  } else if (prog === 'trap') {
    let ti = 0;
    let isQueryOnly = false;
    while (ti < rest.length) {
      const w = rest[ti]!;
      if (w.value === '--') { ti += 1; break; }
      if (w.value === '-l' || w.value === '-p') {
        isQueryOnly = true;
        ti += 1;
        continue;
      }
      if (w.value.startsWith('-') && w.value.length > 1) {
        if (w.built) noteUnread(`trap uses dynamic option "${w.value}"`);
        ti += 1;
        continue;
      }
      break;
    }
    if (!isQueryOnly && ti < rest.length) {
      const actionWord = rest[ti]!;
      // `trap - SIG` resets traps; any other action string executes shell code in the current shell
      // (e.g. `DEBUG`/`ERR`/`RETURN`/`EXIT`), so state mutations & file writes MUST propagate conservatively.
      if (actionWord.built) {
        noteUnread(`trap executes dynamic handler "${actionWord.value}"`);
        markOpaqueControlFlow(state);
        state.opaqueWrite = true;
        state.mutations += 1;
      }
      if (actionWord.value !== '-' && actionWord.value.trim().length > 0 && rest.length > ti + 1) {
        const trapState = cloneWalkState(state);
        walkText(actionWord.value, trapState, depth + 1);
        if (trapState.exitedEarly) state.exitedEarly = true;
        mergeConservativeBranchFlags(state, trapState);
        if (didStateChange(state, trapState)) {
          markOpaqueControlFlow(state);
          state.mutations += Math.max(1, trapState.mutations - state.mutations);
          if (didCwdBuiltinFunctionChange(state, trapState)) state.cwdBuiltinsOpaque = true;
        }
      }
    }
  } else if (prog === 'printf') {
    const printfTargets: ShellWord[] = [];
    let pi = 0;
    for (; pi < rest.length; pi += 1) {
      const w = rest[pi]!;
      if (w.value === '--') { pi += 1; break; }
      if (w.built) {
        markDynamicVarMutation(state);
        noteUnread(`printf uses dynamic option "${w.value}"`);
        continue;
      }
      if (w.value === '-v' || (w.value.startsWith('-v') && w.value.length > 2)) {
        const isSeparate = w.value === '-v';
        const varWord = isSeparate ? rest[pi + 1] : { ...w, value: w.value.slice(2), raw: w.raw.slice(2) };
        if (!varWord) {
          markDynamicVarMutation(state);
          noteUnread('printf -v missing variable target');
        } else {
          printfTargets.push(varWord);
          if (isSeparate) pi += 1;
        }
        continue;
      }
      if (w.value.startsWith('-') && w.value.length > 1) {
        continue;
      }
      break;
    }
    const printfValueWords = rest.slice(pi);
    for (const target of printfTargets) {
      recordTargetVar(target, printfValueWords);
    }
  } else if (prog === 'getopts') {
    let gi = 0;
    if (rest[gi]?.value === '--') gi += 1;
    const targetWord = rest[gi + 1];
    if (targetWord) {
      recordTargetVar(targetWord);
    }
    // `getopts` also populates `OPTARG` with option arguments from positional params.
    recordTargetVar({ raw: 'OPTARG', value: 'OPTARG', built: false, substitutions: [] });
  } else if (prog === 'unset') {
    // Monotonic fail-closed rule: `unset` NEVER clears `cdpathSet` or `cwdBuiltinsOpaque`, and any
    // `unset` targeting a function name taints that function in `opaqueFunctions` permanently.
    let afterOpts = false;
    for (const w of rest) {
      if (!afterOpts && (w.value === '--' || w.value === '-')) { afterOpts = true; continue; }
      if (w.built) {
        markDynamicVarMutation(state);
        state.cwdBuiltinsOpaque = true;
        noteUnread(`unset uses dynamic target "${w.value}"`);
        continue;
      }
      if (!afterOpts && w.value.startsWith('-')) {
        continue;
      }
      afterOpts = true;
      scanArraySubscripts(w.value, w.raw, state);
      const baseName = stripArraySubscript(w.value) || w.value;
      if (baseName === 'HOME') {
        state.homeMutated = true;
        state.mutations += 1;
      } else if (baseName === 'DIRSTACK') {
        markOpaqueControlFlow(state);
        state.mutations += 1;
      } else if (baseName === 'PATH') {
        state.pathMutated = true;
        state.mutations += 1;
      }
      if (CWD_BUILTIN_FN_NAMES.has(baseName)) {
        state.cwdBuiltinsOpaque = true;
        state.opaqueFunctions.add(baseName);
        state.mutations += 1;
        bumpFnMutation(state, baseName);
      } else if (state.functions.has(baseName)) {
        state.opaqueFunctions.add(baseName);
        state.mutations += 1;
        bumpFnMutation(state, baseName);
      }
    }
  } else if (prog === 'return' || prog === 'break' || prog === 'continue' || prog === 'exit') {
    state.exitedEarly = true;
    state.mutations += 1;
  }
}

export function handleDirectoryBuiltins(
  ctx: WalkContext,
  call: WalkProgramCallContext,
): void {
  const { homeDir, applyEnvAssignments, applyDirectoryChange } = ctx;
  const { state, optionsWalk, prog, rest } = call;

  if (prog === 'cd') {
    state.mutations += 1;
    if (state.exitedEarly || state.cwdBuiltinsOpaque) {
      state.cwdOpaque = true;
    } else {
      const cdState = optionsWalk?.prefixAssignments?.length ? cloneWalkState(state) : state;
      if (optionsWalk?.prefixAssignments?.length) {
        applyEnvAssignments(optionsWalk.prefixAssignments, cdState);
      }
      let destWord: ShellWord | undefined;
      let afterOpts = false;
      let unknownOpt = false;
      let physicalMode = false;
      for (const w of rest) {
        if (!afterOpts && w.value === '--') {
          afterOpts = true;
          continue;
        }
        if (!afterOpts && /^-[PLe@]+$/.test(w.value)) {
          for (let ci = 1; ci < w.value.length; ci += 1) {
            if (w.value[ci] === 'P') physicalMode = true;
            else if (w.value[ci] === 'L') physicalMode = false;
          }
          continue;
        }
        if (!afterOpts && w.value.startsWith('-') && w.value !== '-') {
          unknownOpt = true;
          break;
        }
        destWord = w;
        break;
      }
      if (unknownOpt) {
        cdState.cwdOpaque = true;
      } else if (!destWord) {
        if (cdState.homeMutated) {
          cdState.cwdOpaque = true;
        } else {
          cdState.cwd = homeDir;
          cdState.logicalCwd = homeDir;
          cdState.cwdOpaque = false;
        }
      } else {
        applyDirectoryChange(cdState, destWord, false, true, physicalMode);
      }
      state.cwd = cdState.cwd;
      state.logicalCwd = cdState.logicalCwd;
      state.cwdOpaque = cdState.cwdOpaque;
    }
  } else if (prog === 'pushd') {
    state.mutations += 1;
    if (state.exitedEarly || state.cwdBuiltinsOpaque || rest.some((w) => w.built)) {
      markOpaqueControlFlow(state);
    } else {
      const pushState = optionsWalk?.prefixAssignments?.length ? cloneWalkState(state) : state;
      if (optionsWalk?.prefixAssignments?.length) {
        applyEnvAssignments(optionsWalk.prefixAssignments, pushState);
      }
      let noChdir = false;
      let afterOpts = false;
      let rotationArg = false;
      let unknownOpt = false;
      let destWord: ShellWord | undefined;
      for (const w of rest) {
        if (!afterOpts && w.value === '--') {
          afterOpts = true;
          continue;
        }
        if (!afterOpts && w.value === '-n') {
          noChdir = true;
          continue;
        }
        if (!afterOpts && /^[+-]\d+$/.test(w.value)) {
          rotationArg = true;
          break;
        }
        if (!afterOpts && w.value.startsWith('-') && w.value !== '-') {
          unknownOpt = true;
          break;
        }
        destWord = w;
        break;
      }
      if (unknownOpt) {
        markOpaqueControlFlow(state);
      } else if (rotationArg || !destWord) {
        // Rotating or swapping directory stack invalidates our tracked stack order regardless of `-n`.
        state.dirStack = [];
        if (!noChdir) state.cwdOpaque = true;
      } else if (noChdir) {
        // `pushd -n <dir>` pushes onto stack WITHOUT changing current working directory.
        const pushed = cloneWalkState(pushState);
        applyDirectoryChange(pushed, destWord, false, true, false);
        state.dirStack.push({ cwd: pushed.cwd, logicalCwd: pushed.logicalCwd, opaque: true });
      } else {
        state.dirStack.push({ cwd: state.cwd, logicalCwd: state.logicalCwd, opaque: state.cwdOpaque });
        applyDirectoryChange(pushState, destWord, false, true, false);
        state.cwd = pushState.cwd;
        state.logicalCwd = pushState.logicalCwd;
        state.cwdOpaque = pushState.cwdOpaque;
      }
    }
  } else if (prog === 'popd') {
    state.mutations += 1;
    if (state.exitedEarly || state.cwdBuiltinsOpaque || rest.some((w) => w.built)) {
      markOpaqueControlFlow(state);
    } else {
      let noChdir = false;
      let afterOpts = false;
      let rotationOrUnknownArg = false;
      for (const w of rest) {
        if (!afterOpts && w.value === '--') {
          afterOpts = true;
          continue;
        }
        if (!afterOpts && w.value === '-n') {
          noChdir = true;
          continue;
        }
        // Any non-`-n` operand (`+N`, `-N`, or unrecognized arg) invalidates tracked stack order.
        rotationOrUnknownArg = true;
        break;
      }
      if (noChdir) {
        // `popd -n` mutates the stack without changing PWD; invalidate stack so future `popd` fails closed.
        state.dirStack = [];
      } else if (rotationOrUnknownArg) {
        markOpaqueControlFlow(state);
      } else {
        const prev = state.dirStack.pop();
        if (prev) {
          state.cwd = prev.cwd;
          state.logicalCwd = prev.logicalCwd ?? prev.cwd;
          state.cwdOpaque = prev.opaque;
        } else {
          state.cwdOpaque = true;
        }
      }
    }
  } else if (prog === 'dirs') {
    if (rest.some((w) => w.built || /^-[A-Za-z]*c[A-Za-z]*$/.test(w.value))) {
      state.dirStack = [];
      state.mutations += 1;
    }
  }
}

export function handleShellInterpreter(
  ctx: WalkContext,
  call: WalkProgramCallContext,
): void {
  const {
    noteUnread,
    walkText,
    inspectScriptFile,
    applyEnvAssignments,
  } = ctx;
  const { redirects, state, depth, optionsWalk, prog, rest } = call;

  const subShellState = cloneChildProcessState(state);
  if (optionsWalk?.prefixAssignments?.length) {
    applyEnvAssignments(optionsWalk.prefixAssignments, subShellState, depth, true);
  }
  // `BASH_ENV` / `ENV` startup files run in non-interactive subshells before `-c` or scripts!
  if (subShellState.bashEnvWords.length > 0) {
    const rcPiped = optionsWalk?.pipedStdin === true || state.stdinRedirected || hasInputRedirect(redirects);
    for (const bw of subShellState.bashEnvWords) {
      inspectScriptFile(bw, subShellState, depth, true, rcPiped, true);
    }
  }
  let i = 0;
  let sawCommandFlag = false;
  let sawStdinFlag = false;
  let shellRanInlineCommand = false;
  let zshNoRcs = false;
  const isZshProg = prog === 'zsh' || prog === 'zsh5';
  const inheritedShellopts = subShellState.varValues.get('SHELLOPTS');
  if (inheritedShellopts && /(?:^|:)xtrace(?::|$)/.test(inheritedShellopts)) {
    subShellState.xtraceEnabled = true;
  }
  const runShellCommandWord = (flagLabel: string, cmdWord: ShellWord | undefined, isMainCommand: boolean): void => {
    if (isMainCommand) shellRanInlineCommand = true;
    if (!cmdWord) {
      noteUnread(`${prog} ${flagLabel} option has no command text`);
      return;
    }
    if (cmdWord.built) {
      noteUnread(`${prog} ${flagLabel} executes dynamic command "${cmdWord.value}"`);
    }
    walkText(cmdWord.value, subShellState, depth + 1, optionsWalk?.pipedStdin === true || hasInputRedirect(redirects));
  };
  const SHELL_SAFE_BOOL_LONG_FLAGS = new Set([
    '--login', '--noprofile', '--norc', '--no-rcs', '--norcs', '--rcs', '--posix', '--verbose', '--version', '--help',
    '--noediting', '--no-config', '--no-config-file', '--no-std-lib', '--no-history',
    '--no-newline', '--interactive', '--stdin', '--private', '--restricted',
    '--dump-strings', '--dump-po-strings', '--wordexp', '--rpm-requires', '--protected',
  ]);
  while (i < rest.length) {
    const w = rest[i]!;
    // In POSIX `sh` and `bash`, BOTH `--` and standalone `-` terminate option processing
    // (standalone `-` does NOT set `-s`; `bash - <script>` executes `<script>`!).
    if (w.value === '--' || w.value === '-') {
      i += 1;
      break;
    }
    // Standalone `+` is accepted by `bash`/`sh` as an empty `+`-flag and continues option parsing.
    if (w.value === '+') {
      i += 1;
      continue;
    }
    // Handle `fish` `--command`, `--command=...`, `--init-command`, `--init-command=...`, `-C`, `-c`,
    // plus value-taking options (`-d`/`--debug`, `-p`/`--profile`, `-o`/`--profile-startup`, `--features`, `--debug-output`).
    if (prog === 'fish') {
      const FISH_VALUE_LONG = new Set(['--debug', '--profile', '--profile-startup', '--features', '--debug-output']);
      const FISH_VALUE_SHORT = new Set(['d', 'p', 'o']);
      const FISH_BOOL_SHORT = new Set(['P', 'l', 'i', 'n', 'N', 'v', 'h']);
      if (w.value === '--init-command' || w.value === '--command') {
        const isMain = w.value === '--command';
        const cmdWord = rest[i + 1];
        runShellCommandWord(w.value, cmdWord, isMain);
        i += cmdWord ? 2 : 1;
        continue;
      }
      if (w.value.startsWith('--init-command=') || w.value.startsWith('--command=')) {
        const eq = w.value.indexOf('=');
        const rawEq = w.raw.indexOf('=');
        const flagLabel = w.value.slice(0, eq);
        runShellCommandWord(
          flagLabel,
          {
            raw: rawEq >= 0 ? w.raw.slice(rawEq + 1) : w.value.slice(eq + 1),
            value: w.value.slice(eq + 1),
            built: w.built,
            substitutions: w.substitutions,
          },
          flagLabel === '--command',
        );
        i += 1;
        continue;
      }
      if (w.value.startsWith('--')) {
        const eq = w.value.indexOf('=');
        const flagLabel = eq > 0 ? w.value.slice(0, eq) : w.value;
        if (FISH_VALUE_LONG.has(flagLabel)) {
          i += eq > 0 ? 1 : (i + 1 < rest.length ? 2 : 1);
          continue;
        }
      }
      if (w.value.startsWith('-') && !w.value.startsWith('--') && w.value.length > 1) {
        let handledFishShort = false;
        let consumedNext = false;
        for (let cIdx = 1; cIdx < w.value.length; cIdx += 1) {
          const ch = w.value[cIdx]!;
          if (ch === 'C' || ch === 'c') {
            const rem = w.value.slice(cIdx + 1);
            if (rem.length > 0) {
              runShellCommandWord(
                `-${ch}`,
                {
                  raw: w.raw.slice(cIdx + 1),
                  value: rem,
                  built: w.built,
                  substitutions: w.substitutions,
                },
                ch === 'c',
              );
            } else {
              const cmdWord = rest[i + 1];
              runShellCommandWord(`-${ch}`, cmdWord, ch === 'c');
              if (cmdWord) consumedNext = true;
            }
            handledFishShort = true;
            break;
          }
          if (FISH_VALUE_SHORT.has(ch)) {
            if (cIdx === w.value.length - 1 && i + 1 < rest.length) consumedNext = true;
            handledFishShort = true;
            break;
          }
          if (!FISH_BOOL_SHORT.has(ch)) {
            noteUnread(`fish uses unrecognized short option "-${ch}"`);
            subShellState.cwdOpaque = true;
            subShellState.mutations += 1;
            handledFishShort = true;
            break;
          }
        }
        if (handledFishShort) {
          i += consumedNext ? 2 : 1;
          continue;
        }
        i += 1;
        continue;
      }
    }
    // Handle `nu` / `nushell` `--commands`/`-c`, `--execute`/`-e`, and value-taking options (`-I`, `-t`, `-m`, `--config`, etc.)
    if (prog === 'nu' || prog === 'nushell') {
      const NU_VALUE_LONG = new Set([
        '--include-path', '--threads', '--table-mode', '--log-level', '--log-target',
        '--error-style', '--config', '--env-config', '--plugin-config',
      ]);
      const NU_CONFIG_LONG = new Set(['--config', '--env-config', '--plugin-config']);
      const NU_VALUE_SHORT = new Set(['I', 't', 'm']);
      const NU_BOOL_SHORT = new Set(['i', 'l', 'n', 'v', 'h']);
      if (w.value === '--commands' || w.value === '--execute') {
        const cmdWord = rest[i + 1];
        runShellCommandWord(w.value, cmdWord, true);
        i += cmdWord ? 2 : 1;
        continue;
      }
      if (w.value.startsWith('--commands=') || w.value.startsWith('--execute=')) {
        const eq = w.value.indexOf('=');
        const rawEq = w.raw.indexOf('=');
        const flagLabel = w.value.slice(0, eq);
        runShellCommandWord(
          flagLabel,
          {
            raw: rawEq >= 0 ? w.raw.slice(rawEq + 1) : w.value.slice(eq + 1),
            value: w.value.slice(eq + 1),
            built: w.built,
            substitutions: w.substitutions,
          },
          true,
        );
        i += 1;
        continue;
      }
      if (w.value.startsWith('--')) {
        const eq = w.value.indexOf('=');
        const flagLabel = eq > 0 ? w.value.slice(0, eq) : w.value;
        if (NU_VALUE_LONG.has(flagLabel)) {
          if (NU_CONFIG_LONG.has(flagLabel)) {
            noteUnread(`${prog} ${flagLabel} loads external startup config`);
          }
          i += eq > 0 ? 1 : (i + 1 < rest.length ? 2 : 1);
          continue;
        }
      }
      if (w.value.startsWith('-') && !w.value.startsWith('--') && w.value.length > 1) {
        let consumedNext = false;
        for (let cIdx = 1; cIdx < w.value.length; cIdx += 1) {
          const ch = w.value[cIdx]!;
          if (ch === 'c' || ch === 'e') {
            const rem = w.value.slice(cIdx + 1);
            if (rem.length > 0) {
              runShellCommandWord(
                `-${ch}`,
                {
                  raw: w.raw.slice(cIdx + 1),
                  value: rem,
                  built: w.built,
                  substitutions: w.substitutions,
                },
                true,
              );
            } else {
              const cmdWord = rest[i + 1];
              runShellCommandWord(`-${ch}`, cmdWord, true);
              if (cmdWord) consumedNext = true;
            }
            break;
          }
          if (NU_VALUE_SHORT.has(ch)) {
            if (cIdx === w.value.length - 1 && i + 1 < rest.length) consumedNext = true;
            break;
          }
          if (!NU_BOOL_SHORT.has(ch)) {
            noteUnread(`${prog} uses unrecognized short option "-${ch}"`);
            subShellState.cwdOpaque = true;
            subShellState.mutations += 1;
            break;
          }
        }
        i += consumedNext ? 2 : 1;
        continue;
      }
    }
    // Handle `xonsh` short value flags (`-D`) and `--rc`
    if (prog === 'xonsh') {
      const XONSH_BOOL_SHORT = new Set(['i', 'l', 'v', 'h']);
      if (w.value === '--rc' || w.value.startsWith('--rc=')) {
        noteUnread(`xonsh ${w.value} loads external startup rc file`);
        i += w.value === '--rc' && i + 1 < rest.length ? 2 : 1;
        continue;
      }
      if (w.value.startsWith('-') && !w.value.startsWith('--') && w.value.length > 1) {
        let consumedNext = false;
        for (let cIdx = 1; cIdx < w.value.length; cIdx += 1) {
          const ch = w.value[cIdx]!;
          if (ch === 'c') {
            const rem = w.value.slice(cIdx + 1);
            if (rem.length > 0) {
              runShellCommandWord(
                '-c',
                { raw: w.raw.slice(cIdx + 1), value: rem, built: w.built, substitutions: w.substitutions },
                true,
              );
            } else {
              const cmdWord = rest[i + 1];
              runShellCommandWord('-c', cmdWord, true);
              if (cmdWord) consumedNext = true;
            }
            break;
          }
          if (ch === 'D') {
            if (cIdx === w.value.length - 1 && i + 1 < rest.length) consumedNext = true;
            break;
          }
          if (!XONSH_BOOL_SHORT.has(ch)) {
            noteUnread(`xonsh uses unrecognized short option "-${ch}"`);
            subShellState.cwdOpaque = true;
            subShellState.mutations += 1;
            break;
          }
        }
        i += consumedNext ? 2 : 1;
        continue;
      }
    }
    if ((prog === 'csh' || prog === 'tcsh') && w.value.startsWith('-') && !w.value.startsWith('--') && w.value.length > 1) {
      const CSH_BOOL_SHORT = new Set(['b', 'd', 'e', 'f', 'i', 'l', 'm', 'n', 'q', 's', 't', 'v', 'V', 'x', 'X']);
      let breakOptionLoop = false;
      let consumedNext = false;
      for (let cIdx = 1; cIdx < w.value.length; cIdx += 1) {
        const ch = w.value[cIdx]!;
        if (ch === 'c') {
          const rem = w.value.slice(cIdx + 1);
          if (rem.length > 0) {
            runShellCommandWord(
              '-c',
              { raw: w.raw, value: rem, built: w.built, substitutions: w.substitutions },
              true,
            );
          } else {
            const cmdWord = rest[i + 1];
            runShellCommandWord('-c', cmdWord, true);
            if (cmdWord) consumedNext = true;
          }
          breakOptionLoop = true;
          break;
        }
        if (ch === 'D') {
          // `tcsh -Dname[=value]` sets an environment variable using the remainder of the token.
          break;
        }
        if (ch === 'b') {
          breakOptionLoop = true;
          continue;
        }
        if (ch === 's') {
          sawStdinFlag = true;
          continue;
        }
        if (ch === 'x') {
          subShellState.xtraceEnabled = true;
          subShellState.mutations += 1;
          continue;
        }
        if (!CSH_BOOL_SHORT.has(ch)) {
          noteUnread(`${prog} uses unrecognized short option "-${ch}"`);
          subShellState.cwdOpaque = true;
          subShellState.mutations += 1;
          break;
        }
      }
      i += consumedNext ? 2 : 1;
      if (breakOptionLoop) break;
      continue;
    }
    if ((prog === 'elvish' || prog === 'ion') && w.value.startsWith('-') && !w.value.startsWith('--') && w.value.length > 1) {
      const NON_POSIX_ALLOWED = new Set(['c', 'i', 's', 'v', 'h', 'n']);
      for (let cIdx = 1; cIdx < w.value.length; cIdx += 1) {
        if (!NON_POSIX_ALLOWED.has(w.value[cIdx]!)) {
          noteUnread(`${prog} uses unrecognized short option "-${w.value[cIdx]!}"`);
          subShellState.cwdOpaque = true;
          subShellState.mutations += 1;
          break;
        }
      }
    }
    if (w.built) {
      noteUnread(`${prog} uses dynamic option/argument "${w.value}"`);
      if (w.value.startsWith('-') || w.value.startsWith('+')) {
        i += 1;
        continue;
      }
      break;
    }
    const applyShellNamedOption = (optFlag: 'o' | 'O', enableFlag: boolean, optWord: ShellWord): void => {
      if (optFlag === 'o' && enableFlag) {
        if (optWord.built || optWord.value === 'allexport') {
          subShellState.allexport = true;
          subShellState.mutations += 1;
        }
        if (optWord.built || optWord.value === 'xtrace') {
          subShellState.xtraceEnabled = true;
          subShellState.mutations += 1;
        }
        if (isZshProg && !optWord.built) {
          const normOpt = optWord.value.toLowerCase().replace(/_/g, '');
          if (normOpt === 'norcs') zshNoRcs = true;
          else if (normOpt === 'rcs') zshNoRcs = false;
        }
        if (optWord.built || optWord.value === 'keyword') {
          markDynamicVarMutation(subShellState);
          noteUnread(`${prog} -o ${optWord.value} enables keyword environment assignments`);
        }
      } else if (optFlag === 'o' && !enableFlag && isZshProg && !optWord.built) {
        const normOpt = optWord.value.toLowerCase().replace(/_/g, '');
        if (normOpt === 'rcs') zshNoRcs = true;
        else if (normOpt === 'norcs') zshNoRcs = false;
      } else if (optFlag === 'O' && enableFlag) {
        if (optWord.built || optWord.value === 'extglob') {
          noteUnread(`${prog} -O ${optWord.value} enables extended glob syntax`);
          subShellState.mutations += 1;
        }
        if (optWord.built || optWord.value === 'lastpipe') {
          subShellState.lastpipeEnabled = true;
          subShellState.mutations += 1;
        }
        if (optWord.built || optWord.value === 'cdable_vars') {
          subShellState.cdpathSet = true;
          subShellState.cwdBuiltinsOpaque = true;
          subShellState.mutations += 1;
        }
      } else if (optFlag === 'O' && !enableFlag && (optWord.built || optWord.value === 'globskipdots')) {
        noteUnread(`${prog} +O ${optWord.value} disables globskipdots`);
        subShellState.mutations += 1;
      }
    };
    const rcPipedStdin = optionsWalk?.pipedStdin === true || state.stdinRedirected || hasInputRedirect(redirects);
    if (SHELL_VALUE_FLAGS.has(w.value)) {
      const valWord = rest[i + 1];
      if (valWord && (w.value === '--rcfile' || w.value === '--init-file')) {
        inspectScriptFile(valWord, subShellState, depth, true, rcPipedStdin, true);
      } else if (valWord && (w.value === '-o' || w.value === '+o')) {
        applyShellNamedOption('o', w.value === '-o', valWord);
      } else if (valWord && (w.value === '-O' || w.value === '+O')) {
        if (prog === 'bash' || prog === 'bash5' || prog === 'sh') {
          applyShellNamedOption('O', w.value === '-O', valWord);
        } else {
          noteUnread(`${prog} uses unrecognized option "${w.value}"`);
          i += 1;
          continue;
        }
      }
      i += valWord ? 2 : 1;
      continue;
    }
    if (w.value.startsWith('--rcfile=') || w.value.startsWith('--init-file=')) {
      const eq = w.value.indexOf('=');
      const rawEq = w.raw.indexOf('=');
      inspectScriptFile(
        {
          raw: rawEq >= 0 ? w.raw.slice(rawEq + 1) : w.value.slice(eq + 1),
          value: w.value.slice(eq + 1),
          built: w.built,
          substitutions: w.substitutions,
        },
        subShellState,
        depth,
        true,
        rcPipedStdin,
        true,
      );
      i += 1;
      continue;
    }
    // Clustered short flags: handle `-c`, `-s`, `-a`, `-co noglob`, `-coo noglob errexit`, `-oc noglob`,
    // `-cO extglob`, `+o noglob`, AND attached `-o<optname>` (`sh`/`dash`/`ash`/`zsh`/`ksh`/`mksh`/`yash`).
    if ((w.value.startsWith('-') || w.value.startsWith('+')) && !w.value.startsWith('--') && w.value.length > 1) {
      const BASH_SHORT_FLAGS = new Set([
        'a', 'b', 'c', 'e', 'f', 'h', 'i', 'k', 'l', 'm', 'n', 'o', 'O', 'p', 'r', 's', 't', 'u', 'v', 'x',
        'B', 'C', 'E', 'H', 'P', 'T',
      ]);
      const ATTACHED_O_OPTION_NAMES = new Set([
        'allexport', 'braceexpand', 'bgnice', 'debug', 'emacs', 'errexit', 'errtrace', 'functrace',
        'hashall', 'histexpand', 'history', 'ignoreeof', 'interactive-comments', 'keyword', 'markdirs',
        'monitor', 'noclobber', 'noexec', 'noglob', 'nolog', 'norcs', 'notify', 'nounset', 'onecmd',
        'physical', 'pipefail', 'posix', 'privileged', 'rcs', 'stdin', 'trackall', 'verbose', 'vi', 'xtrace',
      ]);
      const isBashProg = prog === 'bash' || prog === 'bash5';
      const isAttachedOnlyOProg = !isBashProg && prog !== 'sh';
      const enableFlag = w.value.startsWith('-');
      let valueCount = 0;
      for (let cIdx = 1; cIdx < w.value.length; cIdx += 1) {
        const ch = w.value[cIdx]!;
        if (enableFlag && ch === 'c') sawCommandFlag = true;
        if (enableFlag && ch === 's') sawStdinFlag = true;
        if (isZshProg && ch === 'f') zshNoRcs = enableFlag;
        if (ch === 'a') {
          subShellState.allexport = enableFlag;
          subShellState.mutations += 1;
        }
        if (ch === 'x') {
          subShellState.xtraceEnabled = enableFlag;
          subShellState.mutations += 1;
        }
        if (enableFlag && ch === 'k') {
          markDynamicVarMutation(subShellState);
          noteUnread(`${prog} -k enables keyword environment assignments`);
        }
        if (ch === 'o') {
          const rem = w.value.slice(cIdx + 1);
          if (rem.length > 0 && isAttachedOnlyOProg) {
            applyShellNamedOption('o', enableFlag, { raw: rem, value: rem, built: w.built, substitutions: w.substitutions });
            break;
          }
          if (rem.length > 0 && prog === 'sh') {
            const remIsAllBashFlags = [...rem].every((c) => BASH_SHORT_FLAGS.has(c));
            const remIsKnownOOpt = ATTACHED_O_OPTION_NAMES.has(rem.toLowerCase().replace(/_/g, ''));
            if (remIsKnownOOpt || !remIsAllBashFlags) {
              applyShellNamedOption('o', enableFlag, { raw: rem, value: rem, built: w.built, substitutions: w.substitutions });
              if (remIsKnownOOpt && remIsAllBashFlags) {
                noteUnread(`${prog} uses ambiguous attached short option "${w.value}"`);
              }
              break;
            }
          }
          valueCount += 1;
          const optWord = rest[i + valueCount];
          if (optWord) {
            applyShellNamedOption('o', enableFlag, optWord);
          }
          continue;
        }
        if (ch === 'O') {
          if (isBashProg || prog === 'sh') {
            valueCount += 1;
            const optWord = rest[i + valueCount];
            if (optWord) {
              applyShellNamedOption('O', enableFlag, optWord);
            }
          } else {
            noteUnread(`${prog} uses unrecognized short option "${enableFlag ? '-' : '+'}O"`);
          }
          continue;
        }
        if (isBashProg && !BASH_SHORT_FLAGS.has(ch)) {
          noteUnread(`${prog} uses unrecognized short option "${enableFlag ? '-' : '+'}${ch}"`);
        }
      }
      i += 1 + Math.min(valueCount, Math.max(0, rest.length - 1 - i));
      continue;
    }
    if (w.value.startsWith('--')) {
      if (SHELL_SAFE_BOOL_LONG_FLAGS.has(w.value)) {
        if (w.value === '--stdin') sawStdinFlag = true;
        if (isZshProg && (w.value === '--no-rcs' || w.value === '--norcs')) zshNoRcs = true;
        if (isZshProg && w.value === '--rcs') zshNoRcs = false;
        i += 1;
        continue;
      }
      // Fail closed on unrecognized or abbreviated `--long` options (`fish --comm=...`, `nu --config=...`, etc.).
      noteUnread(`${prog} uses unrecognized or restricted long option "${w.value}"`);
      subShellState.cwdOpaque = true;
      subShellState.mutations += 1;
      i += 1;
      continue;
    }
    break;
  }
  // Non-interactive `zsh` unconditionally sources `$ZDOTDIR/.zshenv` unless `-f` / `--no-rcs` is passed.
  if (isZshProg && !zshNoRcs && subShellState.zdotdirWords.length > 0) {
    const rcPiped = optionsWalk?.pipedStdin === true || state.stdinRedirected || hasInputRedirect(redirects);
    for (const zw of subShellState.zdotdirWords) {
      if (zw.built || zw.hasUnquotedGlob || zw.hasUnquotedBrace) {
        noteUnread(`zsh sources .zshenv from dynamic ZDOTDIR "${zw.value}"`);
      } else if (zw.value.length > 0) {
        const zshenvPath = zw.value.endsWith('/') ? `${zw.value}.zshenv` : `${zw.value}/.zshenv`;
        inspectScriptFile(
          { raw: zshenvPath, value: zshenvPath, built: false, substitutions: [] },
          subShellState,
          depth,
          true,
          rcPiped,
          true,
        );
      }
    }
  }
  if (subShellState.xtraceEnabled) {
    ctx.inspectPs4IfXtrace(subShellState, depth);
  }
  if (sawCommandFlag) {
    const cmdWord = rest[i];
    if (cmdWord) {
      if (cmdWord.built) {
        noteUnread(`${prog} -c executes dynamic command "${cmdWord.value}"`);
      }
      walkText(cmdWord.value, subShellState, depth + 1, optionsWalk?.pipedStdin === true || hasInputRedirect(redirects));
    } else {
      noteUnread(`${prog} -c option has no command text`);
    }
  } else if (shellRanInlineCommand && !sawStdinFlag) {
    mergeFilesystemWrites(state, subShellState);
    return;
  } else {
    // Under `-s`, positional operands are `$1..$N` (NOT a script file!) — commands come from stdin / `<` redirects.
    const scriptWord = sawStdinFlag ? undefined : rest[i];
    if (scriptWord) {
      inspectScriptFile(scriptWord, subShellState, depth, false, optionsWalk?.pipedStdin === true || state.stdinRedirected || hasInputRedirect(redirects), true);
    } else {
      if (optionsWalk?.pipedStdin || state.stdinRedirected) {
        noteUnread(`Shell interpreter "${prog}" reads commands from piped/redirected stdin`);
      }
      // Check `<`, `<>`, `<&`, `<<`, `<<-`, `<<<` (with optional fd prefix `0<>`, `0<&`, `{fd}<`) redirections
      for (const redir of redirects) {
        const op = stripRedirectFdPrefix(redir.operator);
        if (op === '<' || op === '<>') {
          inspectScriptFile(redir.target, subShellState, depth, false, false, true);
        } else if (op === '<<<') {
          if (redir.target.built) {
            noteUnread(`${prog} reads commands from dynamic here-string (<<<)`);
          }
          if (redir.target.value.trim()) {
            walkText(redir.target.value, subShellState, depth + 1);
          }
        } else if (op.startsWith('<<') || op === '<&') {
          noteUnread(`${prog} reads commands from here-document/here-string/fd redirect (${redir.operator})`);
        }
      }
    }
  }
  mergeFilesystemWrites(state, subShellState);
  return;
}

export function handleBusyboxAndRunners(
  ctx: WalkContext,
  call: WalkProgramCallContext,
): boolean {
  const {
    noteUnread,
    walkText,
    walkProgramWords,
    inspectScriptFile,
    applyEnvAssignments,
    applyDirectoryChange,
  } = ctx;
  const { redirects, state, depth, optionsWalk, prog, rest } = call;

  if (prog === 'busybox' && rest.length > 0) {
    if (rest.every((w) => !w.built && BUSYBOX_QUERY_FLAGS.has(w.value))) {
      return true;
    }
    const busyboxState = cloneChildProcessState(state);
    if (optionsWalk?.prefixAssignments?.length) {
      applyEnvAssignments(optionsWalk.prefixAssignments, busyboxState, depth, true);
    }
    let appletIdx = 0;
    while (appletIdx < rest.length) {
      const w = rest[appletIdx]!;
      if (w.built) break;
      if (w.value === '--') {
        appletIdx += 1;
        break;
      }
      if (!w.value.startsWith('-') || w.value === '-') break;
      noteUnread(`busybox uses unrecognized leading option "${w.value}"`);
      appletIdx += 1;
    }
    const appletTail = rest.slice(appletIdx);
    if (appletTail.length > 0) {
      walkProgramWords(
        appletTail,
        redirects,
        busyboxState,
        depth + 1,
        optionsWalk?.pipedStdin ? { pipedStdin: true } : undefined,
      );
      mergeFilesystemWrites(state, busyboxState);
    }
    return true;
  }

  if (prog === 'bunx' || prog === 'bun') {
    const scanBunOptions = (
      args: readonly ShellWord[],
      targetState: WalkState,
      mode: 'bun' | 'bunx',
    ): {
      readonly index: number;
      readonly sawEvalFlag: boolean;
      readonly sawPackageFlag: boolean;
      readonly unknownOption: string | undefined;
      readonly sawDynamicOption: boolean;
    } => {
      let at = 0;
      let sawPackageFlag = false;
      let unknownOption: string | undefined;
      let sawDynamicOption = false;
      while (at < args.length) {
        const arg = args[at]!;
        if (arg.value.startsWith('--cwd=')) {
          const rawEq = arg.raw.indexOf('=');
          applyDirectoryChange(
            targetState,
            {
              raw: rawEq >= 0 ? arg.raw.slice(rawEq + 1) : arg.value.slice('--cwd='.length),
              value: arg.value.slice('--cwd='.length),
              built: arg.built,
              substitutions: arg.substitutions,
            },
            true,
          );
          at += 1;
          continue;
        }
        if (arg.built) {
          if (mode === 'bunx') sawDynamicOption = true;
          break;
        }
        if (arg.value === '--') {
          at += 1;
          break;
        }
        if (!arg.value.startsWith('-') || arg.value === '-') break;
        if (arg.value === '--cwd') {
          const target = args[at + 1];
          if (target) {
            applyDirectoryChange(targetState, target);
          } else {
            targetState.cwdOpaque = true;
          }
          at += target ? 2 : 1;
          continue;
        }
        if (
          arg.value === '--config'
          || arg.value === '-c'
          || arg.value === '--shell'
          || arg.value.startsWith('--config=')
          || arg.value.startsWith('--shell=')
        ) {
          const flagLabel = arg.value.includes('=') ? arg.value.slice(0, arg.value.indexOf('=')) : arg.value;
          noteUnread(`${mode} ${flagLabel} loads external config or shell override`);
          at += arg.value.includes('=') ? 1 : (at + 1 < args.length ? 2 : 1);
          continue;
        }
        if (mode === 'bunx') {
          if (arg.value === '-p' || arg.value === '--package') {
            sawPackageFlag = true;
            at += at + 1 < args.length ? 2 : 1;
            continue;
          }
          if (arg.value.startsWith('--package=') || /^-p./.test(arg.value)) {
            sawPackageFlag = true;
            at += 1;
            continue;
          }
          if (!arg.value.startsWith('--') && arg.value.length > 2) {
            let matchedCluster = false;
            let clusterUnknown = false;
            for (let k = 1; k < arg.value.length; k += 1) {
              const ch = arg.value[k]!;
              if (ch === 'p') {
                sawPackageFlag = true;
                matchedCluster = true;
                at += k === arg.value.length - 1 && at + 1 < args.length ? 2 : 1;
                break;
              }
              if (!BUNX_SHORT_BOOL_CHARS.has(ch)) {
                clusterUnknown = true;
                unknownOption ??= arg.value;
                break;
              }
            }
            if (matchedCluster) continue;
            if (clusterUnknown) {
              at += 1;
              continue;
            }
            at += 1;
            continue;
          }
          if (!arg.value.includes('=') && BUN_VALUE_FLAGS.has(arg.value)) {
            at += at + 1 < args.length ? 2 : 1;
            continue;
          }
          if (arg.value.startsWith('--') && arg.value.includes('=')) {
            at += 1;
            continue;
          }
          if (BUNX_BOOL_FLAGS.has(arg.value)) {
            at += 1;
            continue;
          }
          unknownOption ??= arg.value;
          at += 1;
          continue;
        }
        if (
          arg.value === '-e'
          || arg.value === '-p'
          || arg.value === '-r'
          || arg.value === '--eval'
          || arg.value === '--print'
          || arg.value === '--require'
          || arg.value === '--import'
          || arg.value === '--preload'
          || arg.value === '--loader'
          || arg.value === '--experimental-loader'
          || arg.value.startsWith('--eval=')
          || arg.value.startsWith('--print=')
          || arg.value.startsWith('--require=')
          || arg.value.startsWith('--import=')
          || arg.value.startsWith('--preload=')
          || arg.value.startsWith('--loader=')
          || arg.value.startsWith('--experimental-loader=')
          || (!arg.value.startsWith('--') && /^-[A-Za-z]*[epr]/.test(arg.value))
        ) {
          return { index: at, sawEvalFlag: true, sawPackageFlag: false, unknownOption, sawDynamicOption };
        }
        if (!arg.value.includes('=') && BUN_VALUE_FLAGS.has(arg.value)) {
          at += at + 1 < args.length ? 2 : 1;
          continue;
        }
        if (arg.value.startsWith('--') && arg.value.includes('=')) {
          at += 1;
          continue;
        }
        const BUN_BOOL_FLAGS = new Set([
          '--watch', '--hot', '--smol', '--bun', '--silent', '--verbose', '--no-clear-screen',
          '--no-macros', '--no-env-file', '--expose-gc', '--inspect', '--inspect-wait', '--inspect-brk',
          '--help', '-h', '--version', '-v', '-V', '--revision', '--prefer-offline', '--prefer-latest',
          '--no-install', '--zero-fill-buffers', '--use-system-ca', '--use-openssl-ca', '--use-bundled-ca',
        ]);
        if (!BUN_BOOL_FLAGS.has(arg.value) && !arg.value.startsWith('--no-')) {
          unknownOption ??= arg.value;
        }
        at += 1;
      }
      return { index: at, sawEvalFlag: false, sawPackageFlag, unknownOption, sawDynamicOption };
    };

    const bunState = cloneChildProcessState(state);
    if (optionsWalk?.prefixAssignments?.length) {
      applyEnvAssignments(optionsWalk.prefixAssignments, bunState, depth, true);
    }
    const bunPiped = optionsWalk?.pipedStdin === true || state.stdinRedirected || hasInputRedirect(redirects);
    if (prog === 'bunx') {
      const scanned = scanBunOptions(rest, bunState, 'bunx');
      if (scanned.unknownOption) {
        noteUnread(`bunx uses unrecognized option "${scanned.unknownOption}"`);
      }
      if (scanned.sawDynamicOption) {
        noteUnread('bunx uses dynamic option before command');
      }
      const tail = rest.slice(scanned.index);
      if (tail.length === 0) {
        if (bunPiped) noteUnread('bunx receives command from standard input');
        return true;
      }
      walkProgramWords(tail, redirects, bunState, depth + 1, {
        externalExec: true,
        ...(optionsWalk?.pipedStdin ? { pipedStdin: true } : {}),
      });
      mergeFilesystemWrites(state, bunState);
      return true;
    }
    const beforeVerb = scanBunOptions(rest, bunState, 'bun');
    let verbIdx = beforeVerb.index;
    let verbWord = beforeVerb.sawEvalFlag ? undefined : rest[verbIdx];
    if (
      beforeVerb.unknownOption
      && !beforeVerb.sawEvalFlag
      && verbWord
      && !verbWord.built
      && verbWord.value !== 'exec'
      && verbWord.value !== 'x'
      && verbWord.value !== 'run'
    ) {
      const nextCand = rest[verbIdx + 1];
      if (nextCand && !nextCand.built && (nextCand.value === 'exec' || nextCand.value === 'x' || nextCand.value === 'run')) {
        noteUnread(`bun uses unrecognized option "${beforeVerb.unknownOption}"`);
        verbIdx += 1;
        verbWord = nextCand;
      }
    }
    if (verbWord && !verbWord.built) {
      const verb = verbWord.value;
      const afterVerb = rest.slice(verbIdx + 1);
      if (verb === 'exec') {
        const afterExec = scanBunOptions(afterVerb, bunState, 'bun');
        if (afterExec.sawEvalFlag) {
          noteUnread('bun exec uses inline evaluation or preload option');
          return true;
        }
        const tail = afterVerb.slice(afterExec.index);
        if (tail.length === 0) {
          if (bunPiped) noteUnread('bun exec receives command from standard input');
          return true;
        }
        if (tail.some((w) => w.built)) {
          noteUnread('bun exec executes dynamic command');
        }
        walkText(tail.map((w) => w.value).join(' '), bunState, depth + 1, bunPiped);
        mergeFilesystemWrites(state, bunState);
        return true;
      }
      if (verb === 'x') {
        const afterX = scanBunOptions(afterVerb, bunState, 'bunx');
        if (afterX.unknownOption) {
          noteUnread(`bun x uses unrecognized option "${afterX.unknownOption}"`);
        }
        if (afterX.sawDynamicOption) {
          noteUnread('bun x uses dynamic option before command');
        }
        const tail = afterVerb.slice(afterX.index);
        if (tail.length === 0) {
          if (bunPiped) noteUnread('bun x receives command from standard input');
          return true;
        }
        walkProgramWords(tail, redirects, bunState, depth + 1, {
          externalExec: true,
          ...(optionsWalk?.pipedStdin ? { pipedStdin: true } : {}),
        });
        mergeFilesystemWrites(state, bunState);
        return true;
      }
      if (verb === 'run') {
        const afterRun = scanBunOptions(afterVerb, bunState, 'bun');
        if (afterRun.sawEvalFlag) {
          noteUnread('bun run uses inline evaluation or preload option');
          return true;
        }
        const tail = afterVerb.slice(afterRun.index);
        if (tail.length === 0) {
          if (bunPiped) noteUnread('bun run receives command from standard input');
          return true;
        }
        const target = tail[0]!;
        if (target.value === '-') {
          for (const redir of redirects) {
            const op = stripRedirectFdPrefix(redir.operator);
            if (op === '<' || op === '<>') {
              inspectScriptFile(redir.target, bunState, depth, false, false, false, 'javascript');
            } else if (op === '<<<' && redir.target.value.trim()) {
              ctx.visitor?.onCode?.({ language: 'javascript', code: redir.target.value });
            }
          }
          noteUnread('bun run - reads JavaScript from standard input');
          mergeFilesystemWrites(state, bunState);
          return true;
        }
        if (target.built || /\.[cm]?[jt]sx?$/.test(target.value) || target.value.includes('/')) {
          inspectScriptFile(target, bunState, depth, false, bunPiped, false, 'javascript');
          mergeFilesystemWrites(state, bunState);
          return true;
        }
        walkProgramWords(tail, redirects, bunState, depth + 1, {
          externalExec: true,
          ...(optionsWalk?.pipedStdin ? { pipedStdin: true } : {}),
        });
        mergeFilesystemWrites(state, bunState);
        return true;
      }
    }
  }

  const unwrapNpxLike = (label: string, argsSlice: readonly ShellWord[], baseState: WalkState): boolean => {
    const npxPiped = optionsWalk?.pipedStdin === true || state.stdinRedirected || hasInputRedirect(redirects);
    const callCommands: ShellWord[] = [];
    let at = 0;
    while (at < argsSlice.length) {
      const arg = argsSlice[at]!;
      if (arg.built) {
        noteUnread(`${label} uses dynamic option "${arg.value}"`);
        break;
      }
      if (arg.value === '--') {
        at += 1;
        break;
      }
      if (!arg.value.startsWith('-') || arg.value === '-') break;
      if (arg.value === '-c' || arg.value === '--call') {
        const cmdWord = argsSlice[at + 1];
        if (cmdWord) {
          callCommands.push(cmdWord);
        } else {
          noteUnread(`${label} ${arg.value} option has no command text`);
        }
        at += cmdWord ? 2 : 1;
        continue;
      }
      if (arg.value.startsWith('--call=')) {
        const rawEq = arg.raw.indexOf('=');
        callCommands.push({
          raw: rawEq >= 0 ? arg.raw.slice(rawEq + 1) : arg.value.slice('--call='.length),
          value: arg.value.slice('--call='.length),
          built: arg.built,
          substitutions: arg.substitutions,
        });
        at += 1;
        continue;
      }
      if (arg.value === '-p' || arg.value === '--package') {
        at += at + 1 < argsSlice.length ? 2 : 1;
        continue;
      }
      if (arg.value.startsWith('--package=') || /^-p./.test(arg.value)) {
        at += 1;
        continue;
      }
      if (arg.value === '--prefix' || arg.value === '--dir' || arg.value === '--cwd' || arg.value === '-C') {
        const target = argsSlice[at + 1];
        if (target) {
          applyDirectoryChange(baseState, target);
        } else {
          baseState.cwdOpaque = true;
        }
        at += target ? 2 : 1;
        continue;
      }
      if (arg.value.startsWith('--prefix=') || arg.value.startsWith('--dir=') || arg.value.startsWith('--cwd=')) {
        const eq = arg.value.indexOf('=');
        const rawEq = arg.raw.indexOf('=');
        applyDirectoryChange(
          baseState,
          {
            raw: rawEq >= 0 ? arg.raw.slice(rawEq + 1) : arg.value.slice(eq + 1),
            value: arg.value.slice(eq + 1),
            built: arg.built,
            substitutions: arg.substitutions,
          },
          true,
        );
        at += 1;
        continue;
      }
      if (!arg.value.startsWith('--') && arg.value.length > 2) {
        let handledCluster = false;
        let clusterUnknown = false;
        for (let k = 1; k < arg.value.length; k += 1) {
          const ch = arg.value[k]!;
          if (ch === 'c') {
            const rem = arg.value.slice(k + 1);
            if (rem.length > 0) {
              callCommands.push({
                raw: arg.raw.slice(k + 1),
                value: rem,
                built: arg.built,
                substitutions: arg.substitutions,
              });
              at += 1;
            } else {
              const cmdWord = argsSlice[at + 1];
              if (cmdWord) {
                callCommands.push(cmdWord);
              } else {
                noteUnread(`${label} -c option has no command text`);
              }
              at += cmdWord ? 2 : 1;
            }
            handledCluster = true;
            break;
          }
          if (ch === 'p') {
            at += k === arg.value.length - 1 && at + 1 < argsSlice.length ? 2 : 1;
            handledCluster = true;
            break;
          }
          if (!NPX_SHORT_BOOL_CHARS.has(ch) && ch !== 's') {
            clusterUnknown = true;
            noteUnread(`${label} uses unrecognized option "${arg.value}"`);
            break;
          }
        }
        if (handledCluster) continue;
        if (clusterUnknown) {
          at += 1;
          continue;
        }
        at += 1;
        continue;
      }
      if (!arg.value.includes('=') && (NPX_VALUE_FLAGS.has(arg.value) || arg.value === '--filter' || arg.value === '-F')) {
        if (arg.value === '--userconfig' || arg.value === '--shell' || arg.value === '--node-arg' || arg.value === '-n') {
          noteUnread(`${label} uses restricted option "${arg.value}"`);
        }
        at += at + 1 < argsSlice.length ? 2 : 1;
        continue;
      }
      if (arg.value.startsWith('--') && arg.value.includes('=')) {
        const flagName = arg.value.slice(0, arg.value.indexOf('='));
        if (
          flagName === '--userconfig'
          || flagName === '--shell'
          || flagName === '--node-arg'
          || (!NPX_VALUE_FLAGS.has(flagName) && flagName !== '--filter')
        ) {
          noteUnread(`${label} uses unrecognized or restricted option "${flagName}"`);
        }
        at += 1;
        continue;
      }
      if (NPX_BOOL_FLAGS.has(arg.value) || arg.value === '--shell-mode' || arg.value === '-s' || arg.value === '--recursive' || arg.value === '-r' || arg.value === '--parallel') {
        at += 1;
        continue;
      }
      noteUnread(`${label} uses unrecognized option "${arg.value}"`);
      at += 1;
    }
    if (callCommands.length > 0) {
      for (const cmdWord of callCommands) {
        if (cmdWord.built) {
          noteUnread(`${label} -c executes dynamic command "${cmdWord.value}"`);
        }
        walkText(cmdWord.value, baseState, depth + 1, npxPiped);
      }
      mergeFilesystemWrites(state, baseState);
      return true;
    }
    const tail = argsSlice.slice(at);
    if (tail.length === 0) {
      if (npxPiped) noteUnread(`${label} receives command from standard input`);
      return true;
    }
    walkProgramWords(tail, redirects, baseState, depth + 1, {
      externalExec: true,
      ...(optionsWalk?.pipedStdin ? { pipedStdin: true } : {}),
    });
    mergeFilesystemWrites(state, baseState);
    return true;
  };

  if (prog === 'npx' || prog === 'pnpx') {
    const npxState = cloneChildProcessState(state);
    if (optionsWalk?.prefixAssignments?.length) {
      applyEnvAssignments(optionsWalk.prefixAssignments, npxState, depth, true);
    }
    return unwrapNpxLike(prog, rest, npxState);
  }

  if (prog === 'npm' || prog === 'pnpm' || prog === 'yarn') {
    const pkgState = cloneChildProcessState(state);
    if (optionsWalk?.prefixAssignments?.length) {
      applyEnvAssignments(optionsWalk.prefixAssignments, pkgState, depth, true);
    }
    const PKG_GLOBAL_VAL_FLAGS = new Set([
      '--prefix', '--dir', '--cwd', '-C', '--workspace', '-w', '--filter', '-F',
      '--userconfig', '--globalconfig', '--shell', '--script-shell', '--node-options',
      '--cache', '--registry', '--loglevel', '--location',
      '--color', '--scope', '--tag', '--fetch-retries', '--fetch-retry-mintimeout',
      '--fetch-retry-maxtimeout', '--fetch-timeout', '--proxy', '--https-proxy', '--noproxy',
      '--store-dir', '--virtual-store-dir', '--modules-dir', '--ca', '--cafile', '--cert', '--key',
      '--otp', '--access', '--before', '--cpu', '--os', '--libc', '--maxsockets', '--npm-version',
      '--reporter', '--workspace-concurrency', '--config', '--env-file', '--depth', '-L',
    ]);
    const PKG_GLOBAL_BOOL_FLAGS = new Set([
      '--silent', '-s', '--quiet', '-q', '--verbose', '-v', '--version', '-V', '--help', '-h',
      '--yes', '-y', '--no', '--json', '--long', '-l', '--global', '-g', '--offline',
      '--prefer-offline', '--prefer-online', '--ignore-scripts', '--workspaces', '--ws',
      '--if-present', '--recursive', '-r', '--parallel', '--stream', '--save', '--save-dev',
      '-D', '--save-exact', '-E', '--frozen-lockfile', '--immutable', '--dry-run', '--parseable', '-p',
      '--fund', '--audit', '--engine-strict', '--package-lock-only',
    ]);
    const PKG_RESTRICTED_GLOBAL_FLAGS = new Set([
      '--userconfig', '--globalconfig', '--shell', '--script-shell', '--node-options',
    ]);
    const isExecSub = (s: string | undefined): boolean =>
      (prog === 'npm' && (s === 'exec' || s === 'x'))
      || ((prog === 'pnpm' || prog === 'yarn') && (s === 'exec' || s === 'dlx'));
    let pi = 0;
    let sawUnrecognizedGlobalFlag: string | undefined;
    while (pi < rest.length) {
      const arg = rest[pi]!;
      if (arg.built || arg.value === '--' || !arg.value.startsWith('-') || arg.value === '-') break;
      if (arg.value === '--prefix' || arg.value === '--dir' || arg.value === '--cwd' || arg.value === '-C') {
        const target = rest[pi + 1];
        if (target) applyDirectoryChange(pkgState, target);
        else pkgState.cwdOpaque = true;
        pi += target ? 2 : 1;
        continue;
      }
      if (arg.value.startsWith('--prefix=') || arg.value.startsWith('--dir=') || arg.value.startsWith('--cwd=')) {
        const eq = arg.value.indexOf('=');
        const rawEq = arg.raw.indexOf('=');
        applyDirectoryChange(
          pkgState,
          {
            raw: rawEq >= 0 ? arg.raw.slice(rawEq + 1) : arg.value.slice(eq + 1),
            value: arg.value.slice(eq + 1),
            built: arg.built,
            substitutions: arg.substitutions,
          },
          true,
        );
        pi += 1;
        continue;
      }
      const eq = arg.value.indexOf('=');
      const flagName = eq > 0 ? arg.value.slice(0, eq) : arg.value;
      if (PKG_RESTRICTED_GLOBAL_FLAGS.has(flagName)) {
        noteUnread(`${prog} uses restricted global option "${flagName}"`);
      }
      if (eq < 0 && PKG_GLOBAL_VAL_FLAGS.has(flagName)) {
        pi += pi + 1 < rest.length ? 2 : 1;
        continue;
      }
      if (eq < 0 && !PKG_GLOBAL_BOOL_FLAGS.has(flagName) && !flagName.startsWith('--no-')) {
        sawUnrecognizedGlobalFlag ??= arg.value;
        // If the next token is not itself an exec subcommand and the token after it is (or starts with `-`),
        // consume the value argument of this unlisted value-taking flag.
        const nextTok = rest[pi + 1];
        const afterNext = rest[pi + 2];
        if (
          nextTok
          && !nextTok.value.startsWith('-')
          && !isExecSub(nextTok.value)
          && afterNext
          && (afterNext.value.startsWith('-') || isExecSub(afterNext.value))
        ) {
          pi += 2;
          continue;
        }
      }
      pi += 1;
    }
    let subWord = rest[pi];
    if (sawUnrecognizedGlobalFlag && (!subWord || (!subWord.built && !isExecSub(subWord.value)))) {
      for (let scanIdx = pi + 1; scanIdx < rest.length; scanIdx += 1) {
        const cand = rest[scanIdx]!;
        if (cand.value === '--') break;
        if (!cand.built && isExecSub(cand.value)) {
          pi = scanIdx;
          subWord = cand;
          break;
        }
      }
    }
    if (subWord && !subWord.built && isExecSub(subWord.value)) {
      if (sawUnrecognizedGlobalFlag) {
        noteUnread(`${prog} uses unrecognized global option "${sawUnrecognizedGlobalFlag}"`);
      }
      return unwrapNpxLike(`${prog} ${subWord.value}`, rest.slice(pi + 1), pkgState);
    }
  }

  if (prog === 'fd' || prog === 'fdfind') {
    const fdBaseState = cloneChildProcessState(state);
    if (optionsWalk?.prefixAssignments?.length) {
      applyEnvAssignments(optionsWalk.prefixAssignments, fdBaseState, depth, true);
    }
    const FD_PLACEHOLDER_RE = /\{(?:\/|\/\/|\.|\/\.)?\}/;
    const FD_SHORT_VALUE_CHARS = new Set(['d', 'E', 't', 'e', 'S', 'o', 'c', 'j', 'C']);
    const FD_LONG_VALUE_FLAGS = new Set([
      '--max-depth', '--min-depth', '--exact-depth', '--exclude', '--type', '--extension', '--size',
      '--owner', '--color', '--threads', '--base-directory', '--changed-within', '--changed-before',
      '--max-results', '--format', '--path-separator', '--search-path', '--ignore-file', '--batch-size',
    ]);
    // Pre-scan `--base-directory` / `-C` because fd applies it globally regardless of option order,
    // while skipping `-x`/`-X`/`--exec`/`--exec-batch` command bodies and other value-taking options.
    for (let bi = 0; bi < rest.length; bi += 1) {
      const bw = rest[bi]!;
      if (bw.value === '--') break;
      if (bw.value === '-x' || bw.value === '-X' || bw.value === '--exec' || bw.value === '--exec-batch') {
        bi += 1;
        while (bi < rest.length && rest[bi]!.value !== ';') bi += 1;
        continue;
      }
      if (bw.value === '--base-directory' || bw.value === '-C') {
        const dirWord = rest[bi + 1];
        if (dirWord) { applyDirectoryChange(fdBaseState, dirWord); bi += 1; }
        else fdBaseState.cwdOpaque = true;
        continue;
      }
      if (bw.value.startsWith('--base-directory=')) {
        const rawEq = bw.raw.indexOf('=');
        applyDirectoryChange(
          fdBaseState,
          {
            raw: rawEq >= 0 ? bw.raw.slice(rawEq + 1) : bw.value.slice('--base-directory='.length),
            value: bw.value.slice('--base-directory='.length),
            built: bw.built,
            substitutions: bw.substitutions,
          },
          true,
        );
        continue;
      }
      if (bw.value.startsWith('--')) {
        if (!bw.value.includes('=') && FD_LONG_VALUE_FLAGS.has(bw.value) && bi + 1 < rest.length) {
          bi += 1;
        }
        continue;
      }
      if (bw.value.startsWith('-') && bw.value.length > 1) {
        for (let cIdx = 1; cIdx < bw.value.length; cIdx += 1) {
          const ch = bw.value[cIdx]!;
          if (ch === 'C') {
            const rem = bw.value.slice(cIdx + 1);
            if (rem.length > 0) {
              applyDirectoryChange(
                fdBaseState,
                { raw: bw.raw.slice(cIdx + 1), value: rem, built: bw.built, substitutions: bw.substitutions },
                true,
              );
            } else {
              const dirWord = rest[bi + 1];
              if (dirWord) { applyDirectoryChange(fdBaseState, dirWord); bi += 1; }
              else fdBaseState.cwdOpaque = true;
            }
            break;
          }
          if (ch === 'x' || ch === 'X') {
            if (cIdx === bw.value.length - 1) {
              bi += 1;
              while (bi < rest.length && rest[bi]!.value !== ';') bi += 1;
            }
            break;
          }
          if (FD_SHORT_VALUE_CHARS.has(ch)) {
            if (cIdx === bw.value.length - 1 && bi + 1 < rest.length) bi += 1;
            break;
          }
        }
      }
    }
    const runFdExec = (flagLabel: string, rawInner: readonly ShellWord[]): void => {
      if (rawInner.length === 0) return;
      let hasPlaceholder = false;
      const inner: ShellWord[] = rawInner.map((w) => {
        if (FD_PLACEHOLDER_RE.test(w.value)) {
          hasPlaceholder = true;
          return { ...w, built: true };
        }
        return w;
      });
      // When no `{}` placeholder is given, `fd` implicitly appends the matched path(s) as final argument(s).
      if (!hasPlaceholder) {
        inner.push({ raw: '{}', value: '{}', built: true, substitutions: [] });
      }
      if (FD_PLACEHOLDER_RE.test(inner[0]!.value)) {
        noteUnread(`${prog} ${flagLabel} executes dynamic matched path "${inner[0]!.value}"`);
      }
      const execState = cloneChildProcessState(fdBaseState);
      const fdPiped = optionsWalk?.pipedStdin === true || state.stdinRedirected || hasInputRedirect(redirects);
      walkProgramWords(inner, [], execState, depth + 1, {
        externalExec: true,
        ...(fdPiped ? { pipedStdin: true } : {}),
      });
      mergeFilesystemWrites(state, execState);
    };
    for (let fi = 0; fi < rest.length; fi += 1) {
      const wFlag = rest[fi]!;
      const flag = wFlag.value;
      if (flag === '--') break;
      if (wFlag.built || canDynamicWordBeFlag(flag, false, Boolean(wFlag.hasUnquotedGlob))) {
        noteUnread(`${prog} uses dynamic argument/option "${flag}"`);
      }
      if (flag === '-x' || flag === '-X' || flag === '--exec' || flag === '--exec-batch') {
        const collected: ShellWord[] = [];
        let j = fi + 1;
        while (j < rest.length) {
          const w = rest[j]!;
          if (w.value === ';') break;
          collected.push(w);
          j += 1;
        }
        runFdExec(flag, collected);
        fi = j;
        continue;
      }
      if (flag.startsWith('--exec=') || flag.startsWith('--exec-batch=')) {
        const eq = flag.indexOf('=');
        const rawEq = wFlag.raw.indexOf('=');
        const flagName = flag.slice(0, eq);
        const cmdVal = flag.slice(eq + 1);
        if (cmdVal.length > 0) {
          runFdExec(flagName, [{
            raw: rawEq >= 0 ? wFlag.raw.slice(rawEq + 1) : cmdVal,
            value: cmdVal,
            built: wFlag.built,
            substitutions: wFlag.substitutions,
          }]);
        } else {
          noteUnread(`${prog} ${flagName}= has empty command`);
        }
        continue;
      }
      if (flag.startsWith('--')) {
        if (!flag.includes('=') && FD_LONG_VALUE_FLAGS.has(flag) && fi + 1 < rest.length) {
          fi += 1;
        }
        continue;
      }
      if (flag.startsWith('-') && flag.length > 1) {
        for (let cIdx = 1; cIdx < flag.length; cIdx += 1) {
          const ch = flag[cIdx]!;
          if (ch === 'x' || ch === 'X') {
            const rem = flag.slice(cIdx + 1);
            if (rem.length > 0) {
              runFdExec(`-${ch}`, [{
                raw: wFlag.raw.slice(cIdx + 1),
                value: rem,
                built: wFlag.built,
                substitutions: wFlag.substitutions,
              }]);
            } else {
              const collected: ShellWord[] = [];
              let j = fi + 1;
              while (j < rest.length) {
                const w = rest[j]!;
                if (w.value === ';') break;
                collected.push(w);
                j += 1;
              }
              runFdExec(`-${ch}`, collected);
              fi = j;
            }
            break;
          }
          if (FD_SHORT_VALUE_CHARS.has(ch)) {
            if (cIdx === flag.length - 1 && fi + 1 < rest.length) fi += 1;
            break;
          }
        }
      }
    }
    return true;
  }

  if (prog === 'socat') {
    const socatState = cloneChildProcessState(state);
    if (optionsWalk?.prefixAssignments?.length) {
      applyEnvAssignments(optionsWalk.prefixAssignments, socatState, depth, true);
    }
    const { addresses } = parseSocatCliArgs(rest);
    let handled = false;
    for (const w of addresses) {
      for (const addrSegment of splitSocatDualAddresses(w.value)) {
        const parsed = splitSocatAddressKeywordAndRest(addrSegment);
        if (parsed && (parsed.keyword === 'SYSTEM' || parsed.keyword === 'EXEC' || parsed.keyword === 'SHELL')) {
          handled = true;
          if (w.built) {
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
    for (let ni = 0; ni < rest.length; ni += 1) {
      const w = rest[ni]!;
      if (w.value === '--') break;
      if (!w.value.startsWith('-') || w.value === '-') continue;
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
      if (w.value === '--exec' || w.value === '--sh-exec' || w.value === '--lua-exec') {
        const nextWord = rest[ni + 1];
        runNcExec(w.value, nextWord, w.value === '--lua-exec');
        if (nextWord) ni += 1;
        continue;
      }
      if (w.value.startsWith('--exec=') || w.value.startsWith('--sh-exec=') || w.value.startsWith('--lua-exec=')) {
        const eq = w.value.indexOf('=');
        const rawEq = w.raw.indexOf('=');
        const flagName = w.value.slice(0, eq);
        runNcExec(
          flagName,
          {
            raw: rawEq >= 0 ? w.raw.slice(rawEq + 1) : w.value.slice(eq + 1),
            value: w.value.slice(eq + 1),
            built: w.built,
            substitutions: w.substitutions,
          },
          flagName === '--lua-exec',
        );
        continue;
      }
      if (!w.value.startsWith('--') && w.value.length > 1) {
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
        }
      }
    }
    if (handled) return true;
  }

  if (prog === 'find') {
    const findBaseState = cloneChildProcessState(state);
    if (optionsWalk?.prefixAssignments?.length) {
      applyEnvAssignments(optionsWalk.prefixAssignments, findBaseState, depth, true);
    }
    for (let i = 0; i < rest.length; i += 1) {
      const wFlag = rest[i]!;
      const flag = wFlag.value;
      if (wFlag.built || canDynamicWordBeFlag(flag, false, Boolean(wFlag.hasUnquotedGlob))) {
        noteUnread(`find uses dynamic argument/predicate "${flag}"`);
      }
      if (flag === '-files0-from' || flag.startsWith('-files0-from=')) {
        const src = flag.includes('=') ? flag.slice(flag.indexOf('=') + 1) : (rest[i + 1]?.value ?? 'stdin');
        noteUnread(`find ${flag} reads starting paths dynamically from "${src}"`);
        if (flag === '-files0-from') i += 1;
        continue;
      }
      if (flag === '-exec' || flag === '-execdir' || flag === '-ok' || flag === '-okdir') {
        const inner: ShellWord[] = [];
        let j = i + 1;
        while (j < rest.length) {
          const w = rest[j]!;
          // POSIX/GNU `find` terminates `-exec` on `;` OR on `+` ONLY when immediately preceded by `{}`.
          if (w.value === ';' || (w.value === '+' && inner[inner.length - 1]?.value === '{}')) break;
          // Mark any `{}` placeholder word as dynamically `built` so `env {}` and `sh -c '{}'` fail closed.
          inner.push(w.value.includes('{}') ? { ...w, built: true } : w);
          j += 1;
        }
        if (inner.length > 0) {
          if (inner[0]!.value.includes('{}')) {
            noteUnread(`find ${flag} executes dynamic matched path "${inner[0]!.value}"`);
          }
          const execState =
            flag === '-execdir' || flag === '-okdir'
              ? { ...cloneChildProcessState(findBaseState), cwdOpaque: true }
              : cloneChildProcessState(findBaseState);
          const findPiped = optionsWalk?.pipedStdin === true || state.stdinRedirected || hasInputRedirect(redirects);
          walkProgramWords(inner, [], execState, depth + 1, {
            externalExec: true,
            ...(findPiped ? { pipedStdin: true } : {}),
          });
          mergeFilesystemWrites(state, execState);
        }
        i = j;
        continue;
      }
      if (FIND_TWO_ARG_PREDICATES.has(flag)) {
        if (rest[i + 1]?.built) noteUnread(`find ${flag} uses dynamic argument "${rest[i + 1]!.value}"`);
        if (rest[i + 2]?.built) noteUnread(`find ${flag} uses dynamic argument "${rest[i + 2]!.value}"`);
        i += 2;
        continue;
      }
      if (isFindOneArgPredicate(flag)) {
        if (rest[i + 1]?.built) noteUnread(`find ${flag} uses dynamic argument "${rest[i + 1]!.value}"`);
        i += 1;
        continue;
      }
    }
    return true;
  }

  if (prog === 'parallel') {
    const childState = cloneChildProcessState(state);
    if (optionsWalk?.prefixAssignments?.length) {
      applyEnvAssignments(optionsWalk.prefixAssignments, childState, depth, true);
    }
    let i = 0;
    let replaceToken = '{}';
    let quoteMode = false;
    while (i < rest.length) {
      const w = rest[i]!;
      const cur = w.value;
      if (cur === '--') { i += 1; break; }
      if (cur === ':::' || cur === ':::+' || cur === '::::' || cur === '::::+') break;
      if (!cur.startsWith('-')) break;
      if (cur === '-q' || cur === '--quote') {
        quoteMode = true;
        i += 1;
        continue;
      }
      if (cur === '--workdir' || cur === '--wd') {
        const dirWord = rest[i + 1];
        if (!dirWord || dirWord.value === '...') {
          childState.cwdOpaque = true;
        } else {
          applyDirectoryChange(childState, dirWord);
        }
        i += dirWord ? 2 : 1;
        continue;
      }
      if (cur.startsWith('--workdir=') || cur.startsWith('--wd=')) {
        const eq = cur.indexOf('=');
        const rawEq = w.raw.indexOf('=');
        const val = cur.slice(eq + 1);
        if (!val || val === '...') {
          childState.cwdOpaque = true;
        } else {
          applyDirectoryChange(
            childState,
            {
              raw: rawEq >= 0 ? w.raw.slice(rawEq + 1) : val,
              value: val,
              built: w.built,
              substitutions: w.substitutions,
            },
            true,
          );
        }
        i += 1;
        continue;
      }
      // Detect `-q` inside bundled short options BEFORE any value-taking option (`-0q`, `-qj 1`, `-qj+0`, `-rq`, `-kq`)
      if (cur.startsWith('-') && !cur.startsWith('--') && cur.length > 1 && /[0A-Za-z]/.test(cur[1]!)) {
        for (let cIdx = 1; cIdx < cur.length; cIdx += 1) {
          const ch = cur[cIdx]!;
          if (ch === 'q') { quoteMode = true; continue; }
          if ('aCJSdeEjilLnNPsI'.includes(ch)) break;
        }
      }
      const m = matchParallelOption(cur, rest[i + 1]?.value, w.built, rest[i + 1]?.built);
      if (!m) {
        i += 1;
        continue;
      }
      if (m.kind === 'opaque') {
        noteUnread(m.reason);
        return true;
      }
      if (m.kind === 'replace') {
        replaceToken = m.value;
        i += m.step;
        continue;
      }
      i += m.step;
    }
    // If `find -exec` passed a dynamic `{}` placeholder into `parallel` (e.g. `parallel ::: '{}'` or `parallel '{}' ::: 1`),
    // mark unread immediately before `parallel` overwrites or reparses `{}`.
    if (rest.slice(i).some((w) => w.built && w.value.includes('{}'))) {
      noteUnread('parallel receives dynamic find {} placeholder');
    }
    const fileSepIdx = rest.findIndex((w, idx) => idx >= i && (w.value === '::::' || w.value === '::::+'));
    if (fileSepIdx >= 0) {
      noteUnread(`parallel reads arguments from external file (${rest[fileSepIdx]!.value})`);
      const beforeFileSep = rest.slice(i, fileSepIdx);
      if (beforeFileSep.length > 0) {
        const jobState = cloneChildProcessState(childState);
        if (quoteMode) {
          walkProgramWords(beforeFileSep, [], jobState, depth + 1);
        } else {
          walkText(beforeFileSep.map((w) => w.value).join(' '), jobState, depth + 1);
        }
        mergeFilesystemWrites(state, jobState);
      }
      return true;
    }
    const sepIdx = rest.findIndex((w, idx) => idx >= i && (w.value === ':::' || w.value === ':::+'));
    const cmdTemplate = sepIdx >= 0 ? rest.slice(i, sepIdx) : rest.slice(i);
    if (sepIdx >= 0) {
      const expanded = expandParallelInputGroups(
        rest.slice(sepIdx),
        (w) => (w.value === ':::' || w.value === ':::+' ? w.value : undefined),
      );
      if (!expanded) {
        noteUnread('parallel input groups exceed expansion cap or are malformed');
        return true;
      }
      if (cmdTemplate.length === 0) {
        for (const combo of expanded.combinations) {
          ctx.totalParallelJobs += 1;
          if (ctx.totalParallelJobs > MAX_PARALLEL_JOBS_TOTAL) {
            ctx.budgetExhausted = true;
            ctx.noteTooDeep(`Total parallel job expansion budget (${MAX_PARALLEL_JOBS_TOTAL}) exceeded`);
            break;
          }
          const jobState = cloneChildProcessState(childState);
          walkText(combo.map((w) => w.value).join(' '), jobState, depth + 1);
          mergeFilesystemWrites(state, jobState);
        }
      } else {
        const anyBracePlaceholderRe = /\{[^}]*\}/;
        for (const combo of expanded.combinations) {
          ctx.totalParallelJobs += 1;
          if (ctx.totalParallelJobs > MAX_PARALLEL_JOBS_TOTAL) {
            ctx.budgetExhausted = true;
            ctx.noteTooDeep(`Total parallel job expansion budget (${MAX_PARALLEL_JOBS_TOTAL}) exceeded`);
            break;
          }
          const joined = combo.map((w) => w.value).join(' ');
          const hasPlaceholder = cmdTemplate.some(
            (w) => w.value.includes(replaceToken) || anyBracePlaceholderRe.test(w.value),
          );
          let opaqueTransform = false;
          const materialized: ShellWord[] = hasPlaceholder
            ? cmdTemplate.map((w) => {
                let usedComboBuilt = false;
                let val = w.value;
                if (val.includes(replaceToken)) {
                  if (combo.some((item) => item.built)) usedComboBuilt = true;
                  val = val.replaceAll(replaceToken, joined);
                }
                val = val.replace(/\{(\d+)\}/g, (_m, nStr: string) => {
                  const idx = Number(nStr) - 1;
                  const item = combo[idx];
                  if (!item) { opaqueTransform = true; return ''; }
                  if (item.built) usedComboBuilt = true;
                  return item.value;
                });
                // Any remaining `{...}` placeholder (`{1.}`, `{-1}`, `{/}`, `{//}`, `{.}`, `{/.}`, `{= ... =}`) is dynamic -> fail closed!
                if (anyBracePlaceholderRe.test(val)) {
                  opaqueTransform = true;
                }
                return { ...w, raw: val, value: val, built: w.built || usedComboBuilt };
              })
            : [...cmdTemplate, ...combo];
          if (opaqueTransform) {
            noteUnread(`parallel uses dynamic replacement transform in "${cmdTemplate.map((w) => w.value).join(' ')}"`);
          }
          // With `-q`/`--quote`, GNU parallel preserves per-argument quoting (argv semantics);
          // without `-q`, it joins tokens and runs them via `$SHELL -c`.
          const jobState = cloneChildProcessState(childState);
          if (quoteMode) {
            walkProgramWords(materialized, [], jobState, depth + 1, { externalExec: true });
          } else {
            walkText(materialized.map((w) => w.value).join(' '), jobState, depth + 1);
          }
          mergeFilesystemWrites(state, jobState);
        }
      }
    } else {
      // Without `:::` / `:::+`, GNU parallel reads arguments or commands from stdin -> unread!
      noteUnread('parallel reads arguments or commands from stdin');
      if (cmdTemplate.length > 0) {
        const jobState = cloneChildProcessState(childState);
        if (quoteMode) {
          walkProgramWords(cmdTemplate, [], jobState, depth + 1);
        } else {
          walkText(cmdTemplate.map((w) => w.value).join(' '), jobState, depth + 1);
        }
        mergeFilesystemWrites(state, jobState);
      }
    }
    return true;
  }

  return false;
}
