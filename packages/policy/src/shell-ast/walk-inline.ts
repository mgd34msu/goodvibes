import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { stripRedirectFdPrefix, type ShellWord } from './tokenizer.ts';
import {
  cloneChildProcessState,
  hasInputRedirect,
  mergeFilesystemWrites,
  type WalkContext,
  type WalkProgramCallContext,
} from './walk-types.ts';
import { BUN_VALUE_FLAGS } from './walk-wrappers.ts';

export function handleInlineInterpreter(
  ctx: WalkContext,
  call: WalkProgramCallContext,
): void {
  const {
    readScripts,
    visitor,
    noteUnread,
    inspectScriptFile,
    applyEnvAssignments,
    applyDirectoryChange,
  } = ctx;
  const { redirects, state, depth, optionsWalk, prog, rest } = call;

  const isPythonProg =
    prog === 'python'
    || prog === 'pypy'
    || /^python\d+(?:\.\d+)?t?$/.test(prog)
    || /^pypy\d*(?:\.\d+)?$/.test(prog);
  const isRubyProg = prog === 'ruby' || /^ruby\d+(?:\.\d+)?$/.test(prog);
  const isPerlProg = prog === 'perl' || /^perl\d+(?:\.\d+)?$/.test(prog);
  const isLuaProg = /^lua(?:jit)?\d*(?:\.\d+)?$/.test(prog);
  const isPhpProg = prog === 'php' || /^php\d+(?:\.\d+)?$/.test(prog);
  const isBunOrDenoProg = prog === 'bun' || prog === 'deno';
  const isNodeProg =
    prog === 'node'
    || prog === 'nodejs'
    || prog === 'tsx'
    || prog === 'ts-node'
    || /^node(?:js)?\d+(?:\.\d+)?$/.test(prog);
  const isPwshProg = prog === 'pwsh' || prog === 'powershell';
  const isOsascriptProg = prog === 'osascript';
  const isTclProg = prog === 'tclsh' || prog === 'wish';
  const isRscriptProg = prog === 'rscript';
  const isJuliaProg = prog === 'julia';
  const isGroovyProg = prog === 'groovy';
  const isElixirProg = prog === 'elixir';
  const isErlProg = prog === 'erl';
  const isGuileProg = prog === 'guile';
  const isRacketProg = prog === 'racket';
  const isSwiftProg = prog === 'swift';
  const inlineCodeSpec: {
    readonly lang: string;
    readonly shortChars: ReadonlySet<string>;
    readonly longFlags: ReadonlySet<string>;
    readonly otherValueShorts: ReadonlySet<string>;
    readonly otherValueLongs: ReadonlySet<string>;
    readonly preloadShorts?: ReadonlySet<string> | undefined;
    readonly preloadLongs?: ReadonlySet<string> | undefined;
    readonly knownBoolLongs?: ReadonlySet<string> | undefined;
    readonly attachedOptionalShorts?: ReadonlySet<string> | undefined;
  } | undefined =
    isPythonProg
      ? {
          lang: 'python',
          shortChars: new Set(['c']),
          longFlags: new Set<string>(),
          otherValueShorts: new Set(['W', 'X', 'm', 'Q']),
          otherValueLongs: new Set<string>(),
        }
      : isNodeProg
        ? {
            lang: 'javascript',
            shortChars: new Set(['e', 'p']),
            longFlags: new Set(['--eval', '--print']),
            otherValueShorts: new Set(['C']),
            otherValueLongs: new Set([
              '--conditions', '--inspect-port', '--env-file', '--env-file-if-exists',
              '--input-type', '--title', '--redirect-warnings', '--diagnostic-dir',
              '--max-old-space-size', '--v8-pool-size', '--unhandled-rejections',
              '--dns-result-order', '--cpu-prof-dir', '--cpu-prof-name', '--cpu-prof-interval',
              '--heap-prof-dir', '--heap-prof-name', '--heap-prof-interval',
              '--report-filename', '--report-directory', '--report-signal',
              '--heapsnapshot-signal', '--openssl-config', '--tls-cipher-list', '--icu-data-dir',
              '--watch-path', '--test-name-pattern', '--test-reporter', '--test-reporter-destination',
            ]),
            preloadShorts: new Set(['r']),
            preloadLongs: new Set(['--require', '--import', '--loader', '--experimental-loader']),
            knownBoolLongs: new Set([
              '--no-warnings', '--no-deprecation', '--throw-deprecation', '--trace-warnings',
              '--trace-deprecation', '--preserve-symlinks', '--preserve-symlinks-main',
              '--expose-gc', '--check', '--watch', '--test', '--experimental-strip-types',
              '--experimental-vm-modules', '--pending-deprecation', '--frozen-intrinsics',
              '--disallow-code-generation-from-strings', '--help', '--version',
            ]),
          }
        : isBunOrDenoProg
          ? {
              lang: 'javascript',
              shortChars: new Set(['e', 'p']),
              longFlags: new Set(['--eval', '--print']),
              otherValueShorts: new Set(['F', 'd', 'l']),
              otherValueLongs: new Set([...BUN_VALUE_FLAGS]),
              preloadShorts: new Set(['r']),
              preloadLongs: new Set(['--require', '--import', '--preload', '--loader', '--experimental-loader']),
              knownBoolLongs: new Set(['--watch', '--hot', '--smol', '--bun', '--silent', '--help', '--version']),
            }
          : isRubyProg
            ? {
                lang: 'ruby',
                shortChars: new Set(['e']),
                longFlags: new Set<string>(),
                otherValueShorts: new Set(['I', 'C', 'E', 'F', 'K']),
                otherValueLongs: new Set(['--encoding', '--external-encoding', '--internal-encoding']),
                preloadShorts: new Set(['r']),
                attachedOptionalShorts: new Set(['x', 'i']),
              }
            : isPerlProg
              ? {
                  lang: 'perl',
                  shortChars: new Set(['e', 'E']),
                  longFlags: new Set<string>(),
                  otherValueShorts: new Set(['I', 'F']),
                  otherValueLongs: new Set<string>(),
                  preloadShorts: new Set(['M', 'm']),
                  attachedOptionalShorts: new Set(['i', 'x']),
                }
              : isLuaProg
                ? {
                    lang: 'lua',
                    shortChars: new Set(['e']),
                    longFlags: new Set<string>(),
                    otherValueShorts: new Set<string>(),
                    otherValueLongs: new Set<string>(),
                    preloadShorts: new Set(['l']),
                  }
                : isPhpProg
                  ? {
                      lang: 'php',
                      shortChars: new Set(['r', 'B', 'E', 'R']),
                      longFlags: new Set(['--run', '--process-code', '--process-begin', '--process-end']),
                      otherValueShorts: new Set(['c', 'd', 'f', 'F', 'z']),
                      otherValueLongs: new Set(['--define', '--file', '--process-file', '--php-ini', '--zend-extension']),
                    }
                  : isOsascriptProg
                    ? {
                        lang: 'applescript',
                        shortChars: new Set(['e']),
                        longFlags: new Set<string>(),
                        otherValueShorts: new Set(['l', 's']),
                        otherValueLongs: new Set<string>(),
                      }
                    : isPwshProg
                      ? {
                          lang: 'powershell',
                          shortChars: new Set(['c', 'e']),
                          longFlags: new Set(['--command', '--encodedcommand']),
                          otherValueShorts: new Set(['f']),
                          otherValueLongs: new Set(['--file', '--executionpolicy', '--workingdirectory']),
                        }
                      : isTclProg
                        ? {
                            lang: 'tcl',
                            shortChars: new Set<string>(),
                            longFlags: new Set<string>(),
                            otherValueShorts: new Set<string>(),
                            otherValueLongs: new Set(['--encoding']),
                          }
                        : isRscriptProg
                          ? {
                              lang: 'r',
                              shortChars: new Set(['e']),
                              longFlags: new Set<string>(),
                              otherValueShorts: new Set<string>(),
                              otherValueLongs: new Set<string>(),
                            }
                          : isJuliaProg
                            ? {
                                lang: 'julia',
                                shortChars: new Set(['e', 'E']),
                                longFlags: new Set(['--eval', '--print']),
                                otherValueShorts: new Set(['p', 't', 'O']),
                                otherValueLongs: new Set(['--project', '--procs', '--threads']),
                                preloadShorts: new Set(['L']),
                                preloadLongs: new Set(['--load']),
                              }
                            : isGroovyProg
                              ? {
                                  lang: 'groovy',
                                  shortChars: new Set(['e']),
                                  longFlags: new Set<string>(),
                                  otherValueShorts: new Set(['c', 'd', 'l']),
                                  otherValueLongs: new Set(['--encoding', '--classpath']),
                                }
                              : isElixirProg
                                ? {
                                    lang: 'elixir',
                                    shortChars: new Set(['e']),
                                    longFlags: new Set(['--eval', '--rpc-eval']),
                                    otherValueShorts: new Set(['S']),
                                    otherValueLongs: new Set(['--name', '--sname', '--cookie']),
                                    preloadShorts: new Set(['r']),
                                  }
                                : isErlProg
                                  ? {
                                      lang: 'erlang',
                                      shortChars: new Set<string>(),
                                      longFlags: new Set(['--eval']),
                                      otherValueShorts: new Set<string>(),
                                      otherValueLongs: new Set<string>(),
                                    }
                                  : isGuileProg
                                    ? {
                                        lang: 'scheme',
                                        shortChars: new Set(['c']),
                                        longFlags: new Set<string>(),
                                        otherValueShorts: new Set(['e', 's', 'L']),
                                        otherValueLongs: new Set(['--use-srfi']),
                                        preloadShorts: new Set(['l']),
                                      }
                                    : isRacketProg
                                      ? {
                                          lang: 'racket',
                                          shortChars: new Set(['e']),
                                          longFlags: new Set(['--eval']),
                                          otherValueShorts: new Set(['l']),
                                          otherValueLongs: new Set<string>(),
                                          preloadShorts: new Set(['f', 't', 'r']),
                                          preloadLongs: new Set(['--load', '--require']),
                                        }
                                      : isSwiftProg
                                        ? {
                                            lang: 'swift',
                                            shortChars: new Set(['e']),
                                            longFlags: new Set<string>(),
                                            otherValueShorts: new Set(['I', 'L', 'F', 'O']),
                                            otherValueLongs: new Set(['--package-path']),
                                          }
                                        : undefined;
  if (inlineCodeSpec) {
    const interpState = cloneChildProcessState(state);
    if (optionsWalk?.prefixAssignments?.length) {
      applyEnvAssignments(optionsWalk.prefixAssignments, interpState, depth, true);
    }
    const interpPiped = optionsWalk?.pipedStdin === true || state.stdinRedirected || hasInputRedirect(redirects);
    let sawInlineCode = false;
    let sawModuleFlag = false;
    let sawInteractiveFlag = false;
    let firstPositionalIdx = -1;
    let fallbackPositionalIdx = -1;
    let lastWasUnlistedLongFlag = false;
    const phpFileWords: ShellWord[] = [];

    const inspectPreloadWord = (flagLabel: string, valWord: ShellWord): void => {
      if (valWord.built) {
        noteUnread(`${prog} ${flagLabel} loads dynamic module/code "${valWord.value}"`);
      }
      const val = valWord.value.trim();
      if (!val) return;
      if (isPerlProg) {
        // Perl `-M'strict;BEGIN{...}'` / `-m...` evaluates arbitrary Perl code inline!
        visitor?.onCode?.({ language: 'perl', code: val });
        return;
      }
      if (isNodeProg || isBunOrDenoProg) {
        if (/^data:/i.test(val)) {
          const comma = val.indexOf(',');
          let decoded = comma >= 0 ? val.slice(comma + 1) : val;
          const header = comma >= 0 ? val.slice(0, comma) : '';
          if (/;base64$/i.test(header)) {
            try {
              decoded = Buffer.from(decoded, 'base64').toString('utf8');
            } catch {
              // keep raw payload
            }
          } else {
            try {
              decoded = decodeURIComponent(decoded);
            } catch {
              // keep raw payload
            }
          }
          if (decoded.trim()) {
            visitor?.onCode?.({ language: 'javascript', code: decoded });
          }
          return;
        }
        if (/^file:\/\//i.test(val)) {
          let filePath = val.slice('file://'.length);
          try {
            filePath = decodeURIComponent(filePath);
          } catch {
            // keep raw path
          }
          inspectScriptFile(
            { raw: filePath, value: filePath, built: valWord.built, substitutions: valWord.substitutions },
            interpState,
            depth,
            false,
            interpPiped,
            false,
            'javascript',
          );
          return;
        }
        const looksLocal =
          val.startsWith('/')
          || val.startsWith('./')
          || val.startsWith('../')
          || val.startsWith('~')
          || /\.[cm]?[jt]sx?$/i.test(val)
          || (!interpState.cwdOpaque && existsSync(resolve(interpState.cwd, val)));
        if (looksLocal) {
          inspectScriptFile(valWord, interpState, depth, false, interpPiped, false, 'javascript');
        }
        return;
      }
      if (isJuliaProg || isElixirProg || isGuileProg || isRacketProg) {
        inspectScriptFile(valWord, interpState, depth, false, interpPiped, false, inlineCodeSpec.lang);
        return;
      }
      if (isRubyProg || isLuaProg) {
        const looksLocal =
          val.startsWith('/')
          || val.startsWith('./')
          || val.startsWith('../')
          || val.startsWith('~')
          || val.endsWith('.rb')
          || val.endsWith('.lua')
          || (!interpState.cwdOpaque && existsSync(resolve(interpState.cwd, val)));
        if (looksLocal) {
          inspectScriptFile(valWord, interpState, depth, false, interpPiped, false, inlineCodeSpec.lang);
        }
      }
    };

    try {
    for (let ci = 0; ci < rest.length; ci += 1) {
      const w = rest[ci]!;
      if (w.value === '--') {
        firstPositionalIdx = ci + 1;
        break;
      }
      if (!w.value.startsWith('-') || w.value === '-') {
        // If immediately preceded by an unlisted `--long-flag` (e.g. `node --report-filename /etc/hostname -e '...'`)
        // and more option flags follow, consume this token as that flag's value instead of stopping option scanning.
        if (lastWasUnlistedLongFlag && ci + 1 < rest.length && rest[ci + 1]!.value.startsWith('-')) {
          if (fallbackPositionalIdx < 0) fallbackPositionalIdx = ci;
          lastWasUnlistedLongFlag = false;
          continue;
        }
        firstPositionalIdx = ci;
        break;
      }
      lastWasUnlistedLongFlag = false;
      if (isBunOrDenoProg && w.value === '--cwd') {
        const dirWord = rest[ci + 1];
        if (dirWord) {
          applyDirectoryChange(interpState, dirWord);
          ci += 1;
        } else {
          interpState.cwdOpaque = true;
        }
        continue;
      }
      if (isBunOrDenoProg && w.value.startsWith('--cwd=')) {
        const rawEq = w.raw.indexOf('=');
        applyDirectoryChange(
          interpState,
          {
            raw: rawEq >= 0 ? w.raw.slice(rawEq + 1) : w.value.slice('--cwd='.length),
            value: w.value.slice('--cwd='.length),
            built: w.built,
            substitutions: w.substitutions,
          },
          true,
        );
        continue;
      }
      if (isPwshProg) {
        const pwshOpt = /^--?([A-Za-z]+)(?:[=:]|$)/.exec(w.value)?.[1]?.toLowerCase();
        const isPwshCodeFlag =
          pwshOpt !== undefined
          && (
            pwshOpt === 'ec'
            || 'command'.startsWith(pwshOpt)
            || 'encodedcommand'.startsWith(pwshOpt)
          );
        if (isPwshCodeFlag) {
          sawInlineCode = true;
          const sepIdx = w.value.search(/[=:]/);
          if (sepIdx > 0) {
            const code = w.value.slice(sepIdx + 1);
            if (w.built) noteUnread(`${prog} ${w.value.slice(0, sepIdx)} executes dynamic code`);
            if (code.trim()) visitor?.onCode?.({ language: 'powershell', code });
          } else if (ci + 1 < rest.length) {
            const codeWord = rest[ci + 1]!;
            if (codeWord.built) noteUnread(`${prog} ${w.value} executes dynamic code`);
            if (codeWord.value.trim()) visitor?.onCode?.({ language: 'powershell', code: codeWord.value });
            ci += 1;
          }
          continue;
        }
        if (pwshOpt !== undefined && 'file'.startsWith(pwshOpt)) {
          const sepIdx = w.value.search(/[=:]/);
          if (sepIdx > 0) {
            const rawSep = w.raw.search(/[=:]/);
            const fileVal = w.value.slice(sepIdx + 1);
            inspectScriptFile(
              {
                raw: rawSep >= 0 ? w.raw.slice(rawSep + 1) : fileVal,
                value: fileVal,
                built: w.built,
                substitutions: w.substitutions,
              },
              interpState,
              depth,
              false,
              interpPiped,
              false,
              'powershell',
            );
          } else if (ci + 1 < rest.length) {
            inspectScriptFile(rest[ci + 1]!, interpState, depth, false, interpPiped, false, 'powershell');
            ci += 1;
          }
          continue;
        }
      }
      if (isErlProg && (w.value === '-eval' || w.value === '-s' || w.value === '-run')) {
        sawInlineCode = true;
        if (ci + 1 < rest.length) {
          const codeWord = rest[ci + 1]!;
          if (codeWord.built) noteUnread(`erl ${w.value} executes dynamic code`);
          if (codeWord.value.trim()) visitor?.onCode?.({ language: 'erlang', code: codeWord.value });
          ci += 1;
        }
        continue;
      }
      if (w.value.startsWith('--')) {
        const eq = w.value.indexOf('=');
        const flagName = eq > 0 ? w.value.slice(0, eq) : w.value;
        if (inlineCodeSpec.longFlags.has(flagName)) {
          sawInlineCode = true;
          if (eq > 0) {
            const code = w.value.slice(eq + 1);
            if (w.built) noteUnread(`${prog} ${flagName} executes dynamic code`);
            if (code.trim()) visitor?.onCode?.({ language: inlineCodeSpec.lang, code });
          } else if (ci + 1 < rest.length) {
            const codeWord = rest[ci + 1]!;
            if (codeWord.built) noteUnread(`${prog} ${flagName} executes dynamic code`);
            if (codeWord.value.trim()) visitor?.onCode?.({ language: inlineCodeSpec.lang, code: codeWord.value });
            ci += 1;
          }
        } else if (inlineCodeSpec.preloadLongs?.has(flagName)) {
          if (eq > 0) {
            const rawEq = w.raw.indexOf('=');
            inspectPreloadWord(flagName, {
              raw: rawEq >= 0 ? w.raw.slice(rawEq + 1) : w.value.slice(eq + 1),
              value: w.value.slice(eq + 1),
              built: w.built,
              substitutions: w.substitutions,
            });
          } else if (ci + 1 < rest.length) {
            inspectPreloadWord(flagName, rest[ci + 1]!);
            ci += 1;
          }
        } else if (isPhpProg && (flagName === '--file' || flagName === '--process-file')) {
          if (flagName === '--process-file') sawInlineCode = true;
          if (eq > 0) {
            const rawEq = w.raw.indexOf('=');
            phpFileWords.push({
              raw: rawEq >= 0 ? w.raw.slice(rawEq + 1) : w.value.slice(eq + 1),
              value: w.value.slice(eq + 1),
              built: w.built,
              substitutions: w.substitutions,
            });
          } else if (ci + 1 < rest.length) {
            phpFileWords.push(rest[ci + 1]!);
            ci += 1;
          }
        } else if (prog === 'bun' && (flagName === '--config' || flagName === '--shell')) {
          noteUnread(`bun ${flagName} loads external config or shell override`);
          if (eq < 0 && ci + 1 < rest.length) ci += 1;
        } else if ((isNodeProg || isPhpProg) && flagName === '--interactive') {
          sawInteractiveFlag = true;
        } else if (eq < 0 && inlineCodeSpec.otherValueLongs.has(flagName)) {
          if (ci + 1 < rest.length) ci += 1;
        } else if (eq < 0 && !inlineCodeSpec.knownBoolLongs?.has(flagName)) {
          lastWasUnlistedLongFlag = true;
        }
        continue;
      }
      if (w.value.startsWith('-') && w.value.length > 1) {
        for (let k = 1; k < w.value.length; k += 1) {
          const ch = w.value[k]!;
          if (prog === 'bun' && ch === 'c') {
            noteUnread(`bun -c loads external config file`);
            if (k + 1 === w.value.length && ci + 1 < rest.length) ci += 1;
            break;
          }
          if (
            ((isPythonProg || isLuaProg || isNodeProg || isJuliaProg) && ch === 'i')
            || (isPhpProg && ch === 'a')
          ) {
            sawInteractiveFlag = true;
            continue;
          }
          if (inlineCodeSpec.shortChars.has(ch)) {
            sawInlineCode = true;
            const attached = w.value.slice(k + 1);
            if (attached.length > 0) {
              if (w.built) noteUnread(`${prog} -${ch} executes dynamic code`);
              if (attached.trim()) visitor?.onCode?.({ language: inlineCodeSpec.lang, code: attached });
            } else if (ci + 1 < rest.length) {
              const codeWord = rest[ci + 1]!;
              if (codeWord.built) noteUnread(`${prog} -${ch} executes dynamic code`);
              if (codeWord.value.trim()) visitor?.onCode?.({ language: inlineCodeSpec.lang, code: codeWord.value });
              ci += 1;
            }
            break;
          }
          if (isPythonProg && ch === 'm') {
            sawModuleFlag = true;
            if (k + 1 === w.value.length && ci + 1 < rest.length) ci += 1;
            break;
          }
          if (isRubyProg && ch === 'C') {
            const attached = w.value.slice(k + 1);
            if (attached.length > 0) {
              applyDirectoryChange(interpState, { raw: attached, value: attached, built: w.built, substitutions: w.substitutions }, true);
            } else if (ci + 1 < rest.length) {
              applyDirectoryChange(interpState, rest[ci + 1]!);
              ci += 1;
            }
            break;
          }
          if (isPhpProg && (ch === 'f' || ch === 'F')) {
            if (ch === 'F') sawInlineCode = true;
            const attached = w.value.slice(k + 1);
            if (attached.length > 0) {
              phpFileWords.push({ raw: attached, value: attached, built: w.built, substitutions: w.substitutions });
            } else if (ci + 1 < rest.length) {
              phpFileWords.push(rest[ci + 1]!);
              ci += 1;
            }
            break;
          }
          if (isPerlProg && (ch === '0' || ch === 'l')) {
            if (
              ch === '0'
              && k + 2 < w.value.length
              && (w.value[k + 1] === 'x' || w.value[k + 1] === 'X')
              && /[0-9a-fA-F]/.test(w.value[k + 2]!)
            ) {
              k += 2;
              while (k + 1 < w.value.length && /[0-9a-fA-F]/.test(w.value[k + 1]!)) {
                k += 1;
              }
            } else {
              while (k + 1 < w.value.length && /[0-7]/.test(w.value[k + 1]!)) {
                k += 1;
              }
            }
            continue;
          }
          if (inlineCodeSpec.attachedOptionalShorts?.has(ch)) {
            const attached = w.value.slice(k + 1);
            if (ch === 'x' && (isPerlProg || isRubyProg) && attached.length > 0) {
              applyDirectoryChange(
                interpState,
                { raw: attached, value: attached, built: w.built, substitutions: w.substitutions },
                true,
              );
            }
            break;
          }
          if (inlineCodeSpec.preloadShorts?.has(ch)) {
            const attached = w.value.slice(k + 1);
            if (attached.length > 0) {
              inspectPreloadWord(`-${ch}`, {
                raw: w.raw.slice(k + 1),
                value: attached,
                built: w.built,
                substitutions: w.substitutions,
              });
            } else if (ci + 1 < rest.length) {
              inspectPreloadWord(`-${ch}`, rest[ci + 1]!);
              ci += 1;
            }
            break;
          }
          if (inlineCodeSpec.otherValueShorts.has(ch)) {
            if (k + 1 === w.value.length && ci + 1 < rest.length) {
              ci += 1;
            }
            break;
          }
        }
      }
    }
    if (firstPositionalIdx < 0 && !sawInlineCode && fallbackPositionalIdx >= 0) {
      firstPositionalIdx = fallbackPositionalIdx;
    }

    for (const phpFile of phpFileWords) {
      inspectScriptFile(phpFile, interpState, depth, false, interpPiped, false, 'php');
    }

    const isPipedOrInheritedStdin = optionsWalk?.pipedStdin === true || state.stdinRedirected;
    const inputRedirects = redirects.filter((r) => {
      const op = stripRedirectFdPrefix(r.operator);
      return op === '<' || op === '<>' || op === '<&' || op.startsWith('<<');
    });
    const isBenignQuery =
      rest.length > 0
      && rest.every(
        (w) =>
          !w.built
          && (
            w.value === '-V'
            || w.value === '--version'
            || w.value === '-h'
            || w.value === '--help'
            || (!isPythonProg && w.value === '-v')
          ),
      );
    const inspectStdinCode = (label: string): void => {
      if (isPipedOrInheritedStdin) {
        noteUnread(`${label} reads code from standard input`);
        return;
      }
      if (inputRedirects.length > 0) {
        for (const redir of inputRedirects) {
          const op = stripRedirectFdPrefix(redir.operator);
          if (op === '<' || op === '<>') {
            if (!readScripts) {
              noteUnread(`${label} reads code from redirected file "${redir.target.value}"`);
            } else {
              inspectScriptFile(redir.target, interpState, depth, false, false, false, inlineCodeSpec.lang);
            }
          } else if (op === '<<<') {
            if (redir.target.value.trim()) {
              visitor?.onCode?.({ language: inlineCodeSpec.lang, code: redir.target.value });
            }
            noteUnread(`${label} reads code from here-string (${redir.operator})`);
          } else {
            noteUnread(`${label} reads code from here-document/fd redirect (${redir.operator})`);
          }
        }
        return;
      }
      noteUnread(`${label} reads code from standard input`);
    };

    if (firstPositionalIdx >= 0 && firstPositionalIdx < rest.length) {
      const firstPos = rest[firstPositionalIdx]!;
      if (prog === 'deno') {
        if (firstPos.value === 'eval') {
          for (let di = firstPositionalIdx + 1; di < rest.length; di += 1) {
            const dw = rest[di]!;
            if (dw.value === '--') {
              if (di + 1 < rest.length) {
                const codeWord = rest[di + 1]!;
                if (codeWord.built) noteUnread('deno eval executes dynamic code');
                if (codeWord.value.trim()) visitor?.onCode?.({ language: 'javascript', code: codeWord.value });
              }
              break;
            }
            if (dw.value.startsWith('-')) {
              if (!dw.value.includes('=') && inlineCodeSpec.otherValueLongs.has(dw.value) && di + 1 < rest.length) {
                di += 1;
              }
              continue;
            }
            if (dw.built) noteUnread('deno eval executes dynamic code');
            if (dw.value.trim()) visitor?.onCode?.({ language: 'javascript', code: dw.value });
            break;
          }
        } else if (firstPos.value === 'run') {
          let runTarget: ShellWord | undefined;
          for (let di = firstPositionalIdx + 1; di < rest.length; di += 1) {
            const dw = rest[di]!;
            if (dw.value === '--') {
              runTarget = rest[di + 1];
              break;
            }
            if (dw.value === '--cwd' && di + 1 < rest.length) {
              applyDirectoryChange(interpState, rest[di + 1]!);
              di += 1;
              continue;
            }
            if (dw.value.startsWith('--cwd=')) {
              const rawEq = dw.raw.indexOf('=');
              applyDirectoryChange(
                interpState,
                {
                  raw: rawEq >= 0 ? dw.raw.slice(rawEq + 1) : dw.value.slice('--cwd='.length),
                  value: dw.value.slice('--cwd='.length),
                  built: dw.built,
                  substitutions: dw.substitutions,
                },
                true,
              );
              continue;
            }
            if (dw.value.startsWith('-') && dw.value !== '-') {
              if (!dw.value.includes('=') && inlineCodeSpec.otherValueLongs.has(dw.value) && di + 1 < rest.length) {
                di += 1;
              }
              continue;
            }
            runTarget = dw;
            break;
          }
          if (runTarget && runTarget.value === '-') {
            if (!sawInlineCode) inspectStdinCode('deno run');
          } else if (runTarget && !runTarget.value.includes(':')) {
            inspectScriptFile(runTarget, interpState, depth, false, interpPiped, false, 'javascript');
          }
        } else if (!sawInlineCode && firstPos.value === '-') {
          inspectStdinCode(prog);
        } else if (
          !sawInlineCode
          && firstPos.value !== '-'
          && firstPos.value !== 'repl'
          && !firstPos.value.includes(':')
          && (firstPos.built || firstPos.value.includes('/') || /\.[cm]?[jt]sx?$/.test(firstPos.value))
        ) {
          inspectScriptFile(firstPos, interpState, depth, false, interpPiped, false, 'javascript');
        }
      } else if (prog === 'bun') {
        const BUN_SUBCOMMANDS = new Set([
          'test', 'build', 'bench', 'install', 'add', 'remove', 'update', 'pm',
          'link', 'unlink', 'outdated', 'audit', 'publish', 'create', 'init', 'upgrade',
        ]);
        if (BUN_SUBCOMMANDS.has(firstPos.value)) {
          // Scan flags AFTER `bun test` / `bun build` / etc. for `--preload`, `-r`, `--require`, `--import`, `--loader`, `--cwd`, `-e`/`--eval`
          for (let bi = firstPositionalIdx + 1; bi < rest.length; bi += 1) {
            const bw = rest[bi]!;
            if (bw.value === '--') break;
            if (!bw.value.startsWith('-') || bw.value === '-') continue;
            if (bw.value === '--cwd') {
              const dirWord = rest[bi + 1];
              if (dirWord) {
                applyDirectoryChange(interpState, dirWord);
                bi += 1;
              } else {
                interpState.cwdOpaque = true;
              }
              continue;
            }
            if (bw.value.startsWith('--cwd=')) {
              const rawEq = bw.raw.indexOf('=');
              applyDirectoryChange(
                interpState,
                {
                  raw: rawEq >= 0 ? bw.raw.slice(rawEq + 1) : bw.value.slice('--cwd='.length),
                  value: bw.value.slice('--cwd='.length),
                  built: bw.built,
                  substitutions: bw.substitutions,
                },
                true,
              );
              continue;
            }
            if (bw.value.startsWith('--')) {
              const eq = bw.value.indexOf('=');
              const flagName = eq > 0 ? bw.value.slice(0, eq) : bw.value;
              if (flagName === '--config' || flagName === '--shell') {
                noteUnread(`bun ${firstPos.value} ${flagName} loads external config or shell override`);
                if (eq < 0 && bi + 1 < rest.length) bi += 1;
                continue;
              }
              if (inlineCodeSpec.preloadLongs?.has(flagName)) {
                if (eq > 0) {
                  const rawEq = bw.raw.indexOf('=');
                  inspectPreloadWord(flagName, {
                    raw: rawEq >= 0 ? bw.raw.slice(rawEq + 1) : bw.value.slice(eq + 1),
                    value: bw.value.slice(eq + 1),
                    built: bw.built,
                    substitutions: bw.substitutions,
                  });
                } else if (bi + 1 < rest.length) {
                  inspectPreloadWord(flagName, rest[bi + 1]!);
                  bi += 1;
                }
                continue;
              }
              if (inlineCodeSpec.longFlags.has(flagName)) {
                sawInlineCode = true;
                if (eq > 0) {
                  const code = bw.value.slice(eq + 1);
                  if (bw.built) noteUnread(`bun ${firstPos.value} ${flagName} executes dynamic code`);
                  if (code.trim()) visitor?.onCode?.({ language: 'javascript', code });
                } else if (bi + 1 < rest.length) {
                  const codeWord = rest[bi + 1]!;
                  if (codeWord.built) noteUnread(`bun ${firstPos.value} ${flagName} executes dynamic code`);
                  if (codeWord.value.trim()) visitor?.onCode?.({ language: 'javascript', code: codeWord.value });
                  bi += 1;
                }
                continue;
              }
              if (eq < 0 && inlineCodeSpec.otherValueLongs.has(flagName) && bi + 1 < rest.length) {
                bi += 1;
              }
              continue;
            }
            if (bw.value.length > 1) {
              for (let bk = 1; bk < bw.value.length; bk += 1) {
                const ch = bw.value[bk]!;
                if (ch === 'c') {
                  noteUnread(`bun ${firstPos.value} -c loads external config file`);
                  if (bk + 1 === bw.value.length && bi + 1 < rest.length) bi += 1;
                  break;
                }
                if (inlineCodeSpec.preloadShorts?.has(ch)) {
                  const rem = bw.value.slice(bk + 1);
                  if (rem.length > 0) {
                    inspectPreloadWord(`-${ch}`, {
                      raw: bw.raw.slice(bk + 1),
                      value: rem,
                      built: bw.built,
                      substitutions: bw.substitutions,
                    });
                  } else if (bi + 1 < rest.length) {
                    inspectPreloadWord(`-${ch}`, rest[bi + 1]!);
                    bi += 1;
                  }
                  break;
                }
                if (inlineCodeSpec.shortChars.has(ch)) {
                  sawInlineCode = true;
                  const rem = bw.value.slice(bk + 1);
                  if (rem.length > 0) {
                    if (bw.built) noteUnread(`bun ${firstPos.value} -${ch} executes dynamic code`);
                    if (rem.trim()) visitor?.onCode?.({ language: 'javascript', code: rem });
                  } else if (bi + 1 < rest.length) {
                    const codeWord = rest[bi + 1]!;
                    if (codeWord.built) noteUnread(`bun ${firstPos.value} -${ch} executes dynamic code`);
                    if (codeWord.value.trim()) visitor?.onCode?.({ language: 'javascript', code: codeWord.value });
                    bi += 1;
                  }
                  break;
                }
              }
            }
          }
        } else if (!sawInlineCode && firstPos.value === '-') {
          inspectStdinCode(prog);
        } else if (
          !sawInlineCode
          && firstPos.value !== '-'
          && firstPos.value !== 'repl'
          && (firstPos.built || firstPos.value.includes('/') || /\.[cm]?[jt]sx?$/.test(firstPos.value))
        ) {
          inspectScriptFile(firstPos, interpState, depth, false, interpPiped, false, 'javascript');
        }
      } else if (prog === 'swift') {
        if (!sawInlineCode && firstPos.value === '-') {
          inspectStdinCode(prog);
        } else if (
          !sawInlineCode
          && firstPos.value !== '-'
          && firstPos.value !== 'repl'
          && (firstPos.built || firstPos.value.includes('/') || firstPos.value.endsWith('.swift'))
        ) {
          inspectScriptFile(firstPos, interpState, depth, false, interpPiped, false, 'swift');
        }
      } else if (!sawInlineCode && !sawModuleFlag && phpFileWords.length === 0) {
        if (firstPos.value === '-') {
          inspectStdinCode(prog);
        } else {
          inspectScriptFile(firstPos, interpState, depth, false, interpPiped, false, inlineCodeSpec.lang);
        }
      }
      // Interactive mode (`python3 -i <script>`, `lua -i <script>`, `node -i`, `julia -i`, `php -a`)
      // continues reading arbitrary code from stdin AFTER executing the script or inline code.
      if (sawInteractiveFlag && !isBenignQuery) {
        inspectStdinCode(prog);
      }
    } else if (
      (sawInteractiveFlag && !isBenignQuery)
      || (
        !sawInlineCode
        && !sawModuleFlag
        && phpFileWords.length === 0
        && !isBenignQuery
        && (interpPiped || inputRedirects.length > 0)
      )
    ) {
      inspectStdinCode(prog);
    }
    } finally {
      mergeFilesystemWrites(state, interpState);
    }
  }
}
