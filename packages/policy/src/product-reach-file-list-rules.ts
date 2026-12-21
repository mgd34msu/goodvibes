import {
  inspectCurlWriteOutValue,
  inspectWgetExecuteDirective,
  matchesLongOpt,
  matchLongOpt,
} from './shell-ast/fetch-write-flags.ts';
import {
  canDynamicWordBeAtList,
  canDynamicWordBeFlag,
  CPIO_LONG_VALUE_FLAGS,
  CPIO_SAFE_BOOL_LONG_FLAGS,
  CPIO_SAFE_BOOL_SHORT_CHARS,
  CPIO_SHORT_VALUE_CHARS,
  CURL_LONG_VALUE_FLAGS,
  CURL_SAFE_BOOL_LONG_FLAGS,
  CURL_SAFE_BOOL_SHORT_CHARS,
  CURL_SHORT_VALUE_FLAGS,
  DU_LONG_VALUE_FLAGS,
  DU_SAFE_BOOL_LONG_FLAGS,
  DU_SAFE_BOOL_SHORT_CHARS,
  DU_SHORT_VALUE_CHARS,
  SORT_LONG_VALUE_FLAGS,
  SORT_SAFE_BOOL_LONG_FLAGS,
  SORT_SAFE_BOOL_SHORT_CHARS,
  SORT_SHORT_VALUE_CHARS,
  WC_LONG_VALUE_FLAGS,
  WC_SAFE_BOOL_LONG_FLAGS,
  WC_SAFE_BOOL_SHORT_CHARS,
  WC_SHORT_VALUE_CHARS,
  WGET_LONG_VALUE_FLAGS,
  WGET_SAFE_BOOL_LONG_FLAGS,
  WGET_SAFE_BOOL_SHORT_CHARS,
  WGET_SHORT_VALUE_FLAGS,
  ZIP_SAFE_BOOL_LONG_FLAGS,
  ZIP_SAFE_BOOL_SHORT_CHARS,
  ZIP_SHORT_VALUE_CHARS,
} from './shell-ast/option-flag-specs.ts';
import { FIND_TWO_ARG_PREDICATES, isFindOneArgPredicate } from './shell-ast/walk-types.ts';
import { matchShortValueFlag } from './short-flag-paths.ts';
import { shellPathCandidateReachesHomes, type ProductReachResult } from './product-reach-paths.ts';

const CURL_SHORT_VALUE_FLAGS_OTHER_THAN_KW: ReadonlySet<string> = new Set(
  [...CURL_SHORT_VALUE_FLAGS].filter((ch) => ch !== 'K' && ch !== 'w'),
);
const WGET_SHORT_VALUE_FLAGS_OTHER_THAN_I: ReadonlySet<string> = new Set(
  [...WGET_SHORT_VALUE_FLAGS].filter((ch) => ch !== 'i'),
);
const CPIO_SHORT_VALUE_FLAGS_OTHER_THAN_OPE: ReadonlySet<string> = new Set(
  [...CPIO_SHORT_VALUE_CHARS].filter((ch) => ch !== 'E'),
);

/**
 * Fail closed on utilities that read arbitrary target file paths or URLs from stdin,
 * external file lists, or config files (`find -files0-from`, `sort`/`wc`/`du --files0-from`,
 * `curl -K`/`--config`/`--expand-*`, `wget -i`/`--input-file`/`--config`/`--use-askpass`/`-e`,
 * `cpio -o`/`-p`/`-E`, `zip -@`/`--names-stdin`, `7z`/`jar @listfile`).
 *
 * Every option loop tracks `prevFlagCouldTakeValue` so any value flag or GNU-abbreviated
 * non-boolean option preceding `--` consumes `--` as its value rather than prematurely
 * terminating option parsing.
 */
export function checkFileListOrConfigReaderArgs(
  name: string,
  args: readonly string[],
  argBuiltFlags?: readonly boolean[],
  cmdBase?: string,
  homeDir?: string,
  gvHomes?: readonly string[],
  assignedValues?: ReadonlyMap<string, readonly string[]>,
  argGlobFlags?: readonly boolean[],
): ProductReachResult | null {
  if (name === 'find') {
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      if (canDynamicWordBeFlag(a, Boolean(argBuiltFlags?.[i]), Boolean(argGlobFlags?.[i]))) {
        return {
          reachesProduct: true,
          reason: `Command "find" uses dynamic or globbed predicate/option "${a}".`,
        };
      }
      if (a === '-files0-from' || a.startsWith('-files0-from=')) {
        return {
          reachesProduct: true,
          reason: `Command "find" reads starting paths dynamically via ${a}.`,
        };
      }
      if (FIND_TWO_ARG_PREDICATES.has(a)) {
        i += 2;
      } else if (isFindOneArgPredicate(a)) {
        i += 1;
      }
    }
    return null;
  }

  if (name === 'sort' || name === 'wc' || name === 'du') {
    const valShorts = name === 'sort' ? SORT_SHORT_VALUE_CHARS : name === 'du' ? DU_SHORT_VALUE_CHARS : WC_SHORT_VALUE_CHARS;
    const boolShorts = name === 'sort' ? SORT_SAFE_BOOL_SHORT_CHARS : name === 'du' ? DU_SAFE_BOOL_SHORT_CHARS : WC_SAFE_BOOL_SHORT_CHARS;
    const valLongs = name === 'sort' ? SORT_LONG_VALUE_FLAGS : name === 'du' ? DU_LONG_VALUE_FLAGS : WC_LONG_VALUE_FLAGS;
    const boolLongs = name === 'sort' ? SORT_SAFE_BOOL_LONG_FLAGS : name === 'du' ? DU_SAFE_BOOL_LONG_FLAGS : WC_SAFE_BOOL_LONG_FLAGS;
    let prevFlagCouldTakeValue = false;
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      if (a === '--') {
        if (prevFlagCouldTakeValue) {
          prevFlagCouldTakeValue = false;
          continue;
        }
        break;
      }
      prevFlagCouldTakeValue = false;
      if (canDynamicWordBeFlag(a, Boolean(argBuiltFlags?.[i]), Boolean(argGlobFlags?.[i]))) {
        return { reachesProduct: true, reason: `Command "${name}" uses dynamic option "${a}".` };
      }
      if (!a.startsWith('-') || a === '-') continue;
      if (matchesLongOpt(a, '--files0-from', name === 'sort' ? 4 : 3)) {
        return {
          reachesProduct: true,
          reason: `Command "${name}" reads target file paths dynamically via ${a}.`,
        };
      }
      if (name === 'sort' && matchesLongOpt(a, '--compress-program', 4)) {
        return {
          reachesProduct: true,
          reason: `Command "sort" executes arbitrary compression program via ${a}.`,
        };
      }
      if (a.startsWith('--')) {
        if (!a.includes('=')) {
          if (valLongs.has(a)) {
            if (i + 1 < args.length) i += 1;
          } else if (!boolLongs.has(a)) {
            prevFlagCouldTakeValue = true;
          }
        }
        continue;
      }
      for (let pos = 1; pos < a.length; pos += 1) {
        const ch = a[pos]!;
        if (valShorts.has(ch)) {
          if (pos === a.length - 1 && i + 1 < args.length) i += 1;
          break;
        }
        if (!boolShorts.has(ch)) {
          if (pos === a.length - 1) prevFlagCouldTakeValue = true;
          continue;
        }
      }
    }
    return null;
  }

  if (name === 'curl') {
    const checkCurlWriteOut = (val: string | undefined, valBuilt: boolean, flagLabel: string): ProductReachResult | null => {
      if (val === undefined) {
        return { reachesProduct: true, reason: `Command "curl" uses incomplete ${flagLabel} option.` };
      }
      const wo = inspectCurlWriteOutValue(val, valBuilt);
      if (wo.failClosedReason) {
        return {
          reachesProduct: true,
          reason: `Command "curl" writes via ${wo.failClosedReason}.`,
        };
      }
      if (cmdBase && gvHomes && homeDir !== undefined) {
        for (const t of wo.targets) {
          if (shellPathCandidateReachesHomes(t.value, cmdBase, gvHomes, homeDir, false, t.built, assignedValues, true)) {
            return {
              reachesProduct: true,
              reason: `Command "curl" ${flagLabel} target "${t.value}" reaches GoodVibes state.`,
            };
          }
        }
      }
      return null;
    };
    let prevFlagCouldTakeValue = false;
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      if (a === '--') {
        if (prevFlagCouldTakeValue) {
          prevFlagCouldTakeValue = false;
          continue;
        }
        break;
      }
      prevFlagCouldTakeValue = false;
      if (canDynamicWordBeFlag(a, Boolean(argBuiltFlags?.[i]), Boolean(argGlobFlags?.[i]))) {
        return { reachesProduct: true, reason: `Command "curl" uses dynamic option "${a}".` };
      }
      if (!a.startsWith('-') || a === '-') continue;
      if (a === '-K' || a === '--config' || a.startsWith('--config=') || a.startsWith('--expand-')) {
        return {
          reachesProduct: true,
          reason: `Command "curl" reads URLs/options dynamically via ${a}.`,
        };
      }
      if (a === '--write-out' || a.startsWith('--write-out=')) {
        const isEq = a.startsWith('--write-out=');
        const val = isEq ? a.slice('--write-out='.length) : args[i + 1];
        const valBuilt = isEq ? Boolean(argBuiltFlags?.[i]) : Boolean(argBuiltFlags?.[i + 1]);
        if (!isEq && i + 1 < args.length) i += 1;
        const woHit = checkCurlWriteOut(val, valBuilt, a);
        if (woHit) return woHit;
        continue;
      }
      if (a.startsWith('--')) {
        if (!a.includes('=')) {
          if (CURL_LONG_VALUE_FLAGS.has(a)) {
            if (i + 1 < args.length) i += 1;
          } else if (!CURL_SAFE_BOOL_LONG_FLAGS.has(a) && !a.startsWith('--no-')) {
            prevFlagCouldTakeValue = true;
          }
        }
        continue;
      }
      if (a.length >= 2) {
        // Advance past separate value of curl short value flags (e.g. `-H`, `-d`, `-u`, `-A`) while catching `-K` and `-w`.
        for (let pos = 1; pos < a.length; pos += 1) {
          const ch = a[pos]!;
          if (ch === 'K') {
            return {
              reachesProduct: true,
              reason: `Command "curl" reads URLs/options dynamically via ${a}.`,
            };
          }
          if (ch === 'w') {
            const attached = a.slice(pos + 1);
            const val = attached.length > 0 ? attached : args[i + 1];
            const valBuilt = attached.length > 0 ? Boolean(argBuiltFlags?.[i]) : Boolean(argBuiltFlags?.[i + 1]);
            if (attached.length === 0 && i + 1 < args.length) i += 1;
            const woHit = checkCurlWriteOut(val, valBuilt, '-w');
            if (woHit) return woHit;
            break;
          }
          if (CURL_SHORT_VALUE_FLAGS_OTHER_THAN_KW.has(ch)) {
            if (pos === a.length - 1 && i + 1 < args.length) i += 1;
            break;
          }
          if (!CURL_SAFE_BOOL_SHORT_CHARS.has(ch)) {
            if (pos === a.length - 1) prevFlagCouldTakeValue = true;
            continue;
          }
        }
      }
    }
    return null;
  }

  if (name === 'wget') {
    let prevFlagCouldTakeValue = false;
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      if (a === '--') {
        if (prevFlagCouldTakeValue) {
          prevFlagCouldTakeValue = false;
          continue;
        }
        break;
      }
      prevFlagCouldTakeValue = false;
      if (canDynamicWordBeFlag(a, Boolean(argBuiltFlags?.[i]), Boolean(argGlobFlags?.[i]))) {
        return { reachesProduct: true, reason: `Command "wget" uses dynamic option "${a}".` };
      }
      if (!a.startsWith('-') || a === '-') continue;
      if (
        a === '-i'
        || matchLongOpt(a, '--input-file', 4) !== null
        || matchLongOpt(a, '--config', 4) !== null
      ) {
        return {
          reachesProduct: true,
          reason: `Command "wget" reads URLs/options dynamically via ${a}.`,
        };
      }
      if (matchLongOpt(a, '--use-askpass', 5) !== null) {
        return {
          reachesProduct: true,
          reason: `Command "wget" executes external askpass helper via ${a}.`,
        };
      }
      const execOpt = matchLongOpt(a, '--execute', 4);
      if (execOpt !== null) {
        const dirVal = execOpt.hasEq ? (execOpt.eqValue ?? '') : args[i + 1];
        const dirBuilt = execOpt.hasEq ? Boolean(argBuiltFlags?.[i]) : Boolean(argBuiltFlags?.[i + 1]);
        if (!execOpt.hasEq && i + 1 < args.length) i += 1;
        if (dirVal === undefined) {
          return { reachesProduct: true, reason: `Command "wget" uses incomplete ${a} directive.` };
        }
        const ex = inspectWgetExecuteDirective(dirVal, dirBuilt);
        if (ex.failClosedReason) {
          return {
            reachesProduct: true,
            reason: `Command "wget" executes or loads dynamic config via ${a} (${ex.failClosedReason}).`,
          };
        }
        continue;
      }
      if (a.startsWith('--')) {
        if (!a.includes('=')) {
          if (WGET_LONG_VALUE_FLAGS.has(a)) {
            if (i + 1 < args.length) i += 1;
          } else if (!WGET_SAFE_BOOL_LONG_FLAGS.has(a)) {
            prevFlagCouldTakeValue = true;
          }
        }
        continue;
      }
      if (a.length >= 2) {
        if (matchShortValueFlag(a, args[i + 1], 'i', WGET_SHORT_VALUE_FLAGS_OTHER_THAN_I) !== undefined) {
          return {
            reachesProduct: true,
            reason: `Command "wget" reads URLs dynamically via ${a}.`,
          };
        }
        for (let pos = 1; pos < a.length; pos += 1) {
          const ch = a[pos]!;
          if (ch === 'e') {
            const attached = a.slice(pos + 1);
            const dirVal = attached.length > 0 ? attached : args[i + 1];
            const dirBuilt = attached.length > 0 ? Boolean(argBuiltFlags?.[i]) : Boolean(argBuiltFlags?.[i + 1]);
            if (attached.length === 0 && i + 1 < args.length) i += 1;
            if (dirVal === undefined) {
              return { reachesProduct: true, reason: 'Command "wget" uses incomplete -e directive.' };
            }
            const ex = inspectWgetExecuteDirective(dirVal, dirBuilt);
            if (ex.failClosedReason) {
              return {
                reachesProduct: true,
                reason: `Command "wget" executes or loads dynamic config via -e (${ex.failClosedReason}).`,
              };
            }
            break;
          }
          if (WGET_SHORT_VALUE_FLAGS_OTHER_THAN_I.has(ch)) {
            if (pos === a.length - 1 && i + 1 < args.length) i += 1;
            break;
          }
          if (!WGET_SAFE_BOOL_SHORT_CHARS.has(ch)) {
            if (pos === a.length - 1) prevFlagCouldTakeValue = true;
            continue;
          }
        }
      }
    }
    return null;
  }

  if (name === 'cpio') {
    let prevFlagCouldTakeValue = false;
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      if (a === '--') {
        if (prevFlagCouldTakeValue) {
          prevFlagCouldTakeValue = false;
          continue;
        }
        break;
      }
      prevFlagCouldTakeValue = false;
      if (canDynamicWordBeFlag(a, Boolean(argBuiltFlags?.[i]), Boolean(argGlobFlags?.[i]))) {
        return { reachesProduct: true, reason: `Command "cpio" uses dynamic option "${a}".` };
      }
      if (!a.startsWith('-') || a === '-') continue;
      if (matchLongOpt(a, '--rsh-command', 4) !== null) {
        return {
          reachesProduct: true,
          reason: `Command "cpio" executes arbitrary remote shell command via ${a}.`,
        };
      }
      if (
        matchLongOpt(a, '--create', 3) !== null
        || matchLongOpt(a, '--pass-through', 4) !== null
        || matchLongOpt(a, '--pattern-file', 5) !== null
      ) {
        return {
          reachesProduct: true,
          reason: `Command "cpio" reads target file paths dynamically via ${a}.`,
        };
      }
      if (a.startsWith('--')) {
        if (!a.includes('=')) {
          if (CPIO_LONG_VALUE_FLAGS.has(a)) {
            if (i + 1 < args.length) i += 1;
          } else if (!CPIO_SAFE_BOOL_LONG_FLAGS.has(a)) {
            prevFlagCouldTakeValue = true;
          }
        }
        continue;
      }
      if (a.length >= 2) {
        for (let pos = 1; pos < a.length; pos += 1) {
          const ch = a[pos]!;
          if (ch === 'o' || ch === 'p' || ch === 'E') {
            return {
              reachesProduct: true,
              reason: `Command "cpio" reads target file paths dynamically via ${a}.`,
            };
          }
          if (CPIO_SHORT_VALUE_FLAGS_OTHER_THAN_OPE.has(ch)) {
            if (pos === a.length - 1 && i + 1 < args.length) i += 1;
            break;
          }
          if (!CPIO_SAFE_BOOL_SHORT_CHARS.has(ch)) {
            if (pos === a.length - 1) prevFlagCouldTakeValue = true;
            continue;
          }
        }
      }
    }
    return null;
  }

  if (name === 'zip') {
    let prevFlagCouldTakeValue = false;
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      if (a === '--') {
        if (prevFlagCouldTakeValue) {
          prevFlagCouldTakeValue = false;
          continue;
        }
        break;
      }
      prevFlagCouldTakeValue = false;
      if (canDynamicWordBeFlag(a, Boolean(argBuiltFlags?.[i]), Boolean(argGlobFlags?.[i]))) {
        return { reachesProduct: true, reason: `Command "zip" uses dynamic option "${a}".` };
      }
      if (!a.startsWith('-') || a === '-') continue;
      if (a === '-TT' || a.startsWith('-TT=') || matchLongOpt(a, '--unzip-command', 5) !== null) {
        return {
          reachesProduct: true,
          reason: `Command "zip" executes arbitrary test command via ${a}.`,
        };
      }
      if (a === '-lf' || a.startsWith('-lf=') || matchLongOpt(a, '--logfile-path', 6) !== null) {
        const eq = a.indexOf('=');
        const logTarget = eq > 0 ? a.slice(eq + 1) : args[i + 1];
        const logBuilt = eq > 0 ? Boolean(argBuiltFlags?.[i]) : Boolean(argBuiltFlags?.[i + 1]);
        if (eq < 0 && i + 1 < args.length) i += 1;
        if (
          logTarget === undefined
          || logBuilt
          || (cmdBase && gvHomes && homeDir !== undefined
            && shellPathCandidateReachesHomes(logTarget, cmdBase, gvHomes, homeDir, false, logBuilt, assignedValues, true))
        ) {
          return {
            reachesProduct: true,
            reason: `Command "zip" logfile "${logTarget ?? ''}" reaches GoodVibes state or is dynamic.`,
          };
        }
        continue;
      }
      if (a === '-@' || matchLongOpt(a, '--names-stdin', 4) !== null) {
        return {
          reachesProduct: true,
          reason: `Command "zip" reads target file paths dynamically from stdin via ${a}.`,
        };
      }
      if (a.startsWith('--')) {
        if (!a.includes('=') && !ZIP_SAFE_BOOL_LONG_FLAGS.has(a)) {
          prevFlagCouldTakeValue = true;
        }
        continue;
      }
      for (let pos = 1; pos < a.length; pos += 1) {
        const ch = a[pos]!;
        if (ch === '@') {
          return {
            reachesProduct: true,
            reason: `Command "zip" reads target file paths dynamically from stdin via ${a}.`,
          };
        }
        if (ch === 'T' && a[pos + 1] === 'T') {
          return {
            reachesProduct: true,
            reason: `Command "zip" executes arbitrary test command via ${a}.`,
          };
        }
        if (ZIP_SHORT_VALUE_CHARS.has(ch)) {
          if (pos === a.length - 1 && i + 1 < args.length) i += 1;
          break;
        }
        if (!ZIP_SAFE_BOOL_SHORT_CHARS.has(ch)) {
          if (pos === a.length - 1) prevFlagCouldTakeValue = true;
          continue;
        }
      }
    }
    return null;
  }

  if (name === '7z' || name === '7za' || name === '7zz' || name === 'jar') {
    let afterDoubleDash = false;
    for (let i = 0; i < args.length; i += 1) {
      const a = args[i]!;
      const built = Boolean(argBuiltFlags?.[i]);
      const glob = Boolean(argGlobFlags?.[i]);
      if (!afterDoubleDash && a === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (canDynamicWordBeAtList(a, built, glob)) {
        return {
          reachesProduct: true,
          reason: `Command "${name}" uses dynamic list-file operand "${a}".`,
        };
      }
      if (!afterDoubleDash && canDynamicWordBeFlag(a, built, glob)) {
        return {
          reachesProduct: true,
          reason: `Command "${name}" uses dynamic option "${a}".`,
        };
      }
      if (a.startsWith('@') && a.length > 1) {
        return {
          reachesProduct: true,
          reason: `Command "${name}" reads target file paths dynamically from list file "${a}".`,
        };
      }
    }
    return null;
  }

  return null;
}
