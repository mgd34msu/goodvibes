import { resolve } from 'node:path';
import {
  cantTell,
  hasNothing,
  onlyWhenRun,
  runsFromElsewhere,
  runsUncheckedCode,
  scriptOnlyWhenRun,
  usesMore,
  valueOnlyWhenRun,
} from '../command-reasons.ts';
import { isThere } from './disk-lookups.ts';
import { hereText, readsAsWritten } from './stdin-text.ts';
import { stripRedirectFdPrefix, type ShellWord } from './tokenizer.ts';
import {
  cloneChildProcessState,
  hasInputRedirect,
  mergeFilesystemWrites,
  type WalkContext,
  type WalkProgramCallContext,
} from './walk-types.ts';
import { BUN_DENO_BENIGN_SUB_BOOL_FLAGS, BUN_DENO_BENIGN_SUB_VALUE_FLAGS, NODE_BOOL_LONG_FLAGS } from './option-flag-specs.ts';
import { isFolder } from './walk-paths.ts';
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
              '--max-old-space-size', '--max-semi-space-size', '--max-http-header-size',
              '--v8-pool-size', '--unhandled-rejections',
              '--dns-result-order', '--cpu-prof-dir', '--cpu-prof-name', '--cpu-prof-interval',
              '--heap-prof-dir', '--heap-prof-name', '--heap-prof-interval',
              '--report-filename', '--report-directory', '--report-signal',
              '--heapsnapshot-signal', '--heapsnapshot-near-heap-limit',
              '--openssl-config', '--tls-cipher-list', '--icu-data-dir',
              '--watch-path', '--test-name-pattern', '--test-reporter', '--test-reporter-destination',
              '--test-concurrency', '--test-shard', '--test-timeout',
              '--trace-event-file-pattern', '--trace-event-categories',
              '--secure-heap', '--secure-heap-min', '--allow-fs-read', '--allow-fs-write',
              // of tsx
              '--tsconfig', '--include', '--exclude', '--ignore',
            ]),
            preloadShorts: new Set(['r']),
            preloadLongs: new Set(['--require', '--import', '--loader', '--experimental-loader']),
            knownBoolLongs: NODE_BOOL_LONG_FLAGS,
          }
        : isBunOrDenoProg
          ? {
              lang: 'javascript',
              shortChars: new Set(['e', 'p']),
              longFlags: new Set(['--eval', '--print']),
              otherValueShorts: new Set(['F', 'd', 'l', 'L']),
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
                                otherValueShorts: new Set(['p', 't', 'O', 'H', 'J', 'C', 'g']),
                                otherValueLongs: new Set(['--project', '--procs', '--threads', '--home', '--sysimage', '--cpu-target']),
                                preloadShorts: new Set(['L']),
                                preloadLongs: new Set(['--load']),
                              }
                            : isGroovyProg
                              ? {
                                  lang: 'groovy',
                                  shortChars: new Set(['e']),
                                  longFlags: new Set<string>(),
                                  otherValueShorts: new Set(['c', 'd', 'l', 'D']),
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
                                        otherValueShorts: new Set(['e', 'L', 'C', 'x']),
                                        otherValueLongs: new Set(['--use-srfi']),
                                        preloadShorts: new Set(['l', 's']),
                                      }
                                    : isRacketProg
                                      ? {
                                          lang: 'racket',
                                          shortChars: new Set(['e']),
                                          longFlags: new Set(['--eval']),
                                          otherValueShorts: new Set(['l', 'S', 'X', 'G', 'A', 'C', 'I', 'p', 'u']),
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
    let sawPwshStdinCommand = false;
    let sawInPlaceEditFlag = false;
    let firstPositionalIdx = -1;
    let fallbackPositionalIdx = -1;
    let extraScriptCandidateIdx = -1;
    let likelyScriptIdx = -1;
    let lastWasUnlistedLongFlag = false;
    let lastUnlistedLongFlagName: string | undefined;
    const phpFileWords: ShellWord[] = [];

    const inspectPreloadWord = (flagLabel: string, valWord: ShellWord): void => {
      if (valWord.built) {
        noteUnread(onlyWhenRun(valWord.value, `${prog} ${flagLabel}`));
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
          || (!interpState.cwdOpaque && isThere(resolve(interpState.cwd, val)));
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
          || (!interpState.cwdOpaque && isThere(resolve(interpState.cwd, val)));
        if (looksLocal) {
          inspectScriptFile(valWord, interpState, depth, false, interpPiped, false, inlineCodeSpec.lang);
        }
      }
    };

    const inspectPhpDefineWord = (valWord: ShellWord): void => {
      if (valWord.built) {
        noteUnread(onlyWhenRun(valWord.value, 'php -d'));
      }
      const eq = valWord.value.indexOf('=');
      if (eq <= 0) return;
      const key = valWord.value.slice(0, eq).trim().toLowerCase();
      const rawVal = valWord.value.slice(eq + 1).trim();
      const unquoted =
        (rawVal.startsWith('"') && rawVal.endsWith('"')) || (rawVal.startsWith("'") && rawVal.endsWith("'"))
          ? rawVal.slice(1, -1)
          : rawVal;
      if (key === 'auto_prepend_file' || key === 'auto_append_file') {
        if (unquoted.length > 0 && unquoted.toLowerCase() !== 'none') {
          inspectScriptFile(
            { raw: unquoted, value: unquoted, built: valWord.built, substitutions: valWord.substitutions },
            interpState,
            depth,
            false,
            interpPiped,
            false,
            'php',
          );
        }
      } else if (key === 'extension' || key === 'zend_extension') {
        noteUnread(runsUncheckedCode(`${key}=${unquoted}`, 'php'));
      }
    };

    /** Node takes the word behind `-p` for code only when it isn't an option. So `-p -e <code>` prints what the code of `-e` gives. */
    const onlyPrints = (at: number): boolean => isNodeProg && rest[at + 1]?.value.startsWith('-') === true;

    const isFileOnDisk = ({ value, built }: ShellWord): boolean => {
      if (built || interpState.cwdOpaque) return false;
      const path = resolve(interpState.cwd, value);
      return isThere(path) && !isFolder(path);
    };
    const isScriptOnDisk = (word: ShellWord): boolean =>
      (isNodeProg || isBunOrDenoProg) && /\.[cm]?[jt]sx?$/i.test(word.value) && isFileOnDisk(word);

    try {
    let stopOptionScan = false;
    for (let ci = 0; ci < rest.length && !stopOptionScan; ci += 1) {
      const w = rest[ci]!;
      if (prog === 'tsx' && ci === 0 && w.value === 'watch') continue;
      if (w.value === '--') {
        firstPositionalIdx = ci + 1;
        break;
      }
      if (!w.value.startsWith('-') || w.value === '-') {
        // If immediately preceded by an unlisted `--long-flag` (e.g. `node --report-filename /etc/hostname -e '...'`
        // or `node --unlisted-flag ./package.json ./evil.js`), consume as value when another flag follows,
        // or also inspect the following candidate token so unlisted value flags can never hide the real script.
        // A script that is there is most likely the one that runs, and what follows are words for it: another one is read only if it is there too.
        if (lastWasUnlistedLongFlag && likelyScriptIdx < 0 && isScriptOnDisk(w)) likelyScriptIdx = ci;
        if (lastWasUnlistedLongFlag && ci + 1 < rest.length && rest[ci + 1]!.value.startsWith('-')) {
          if (fallbackPositionalIdx < 0) fallbackPositionalIdx = ci;
          lastWasUnlistedLongFlag = false;
          continue;
        }
        if (lastWasUnlistedLongFlag && ci + 1 < rest.length) {
          extraScriptCandidateIdx = ci + 1;
          if (likelyScriptIdx < 0 && lastUnlistedLongFlagName && !lastUnlistedLongFlagName.startsWith('--no-')) {
            noteUnread(cantTell(lastUnlistedLongFlagName, prog));
          }
        }
        firstPositionalIdx = ci;
        break;
      }
      lastWasUnlistedLongFlag = false;
      lastUnlistedLongFlagName = undefined;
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
        const pwshOpt = /^--?([A-Za-z?]+)(?:[=:]|$)/.exec(w.value)?.[1]?.toLowerCase();
        const sepIdx = w.value.search(/[=:]/);
        const isPwshCommand =
          pwshOpt !== undefined && (pwshOpt === 'c' || (pwshOpt.length >= 2 && 'command'.startsWith(pwshOpt)));
        const isPwshEncoded =
          pwshOpt !== undefined
          && (pwshOpt === 'e' || pwshOpt === 'ec' || (pwshOpt.length >= 2 && 'encodedcommand'.startsWith(pwshOpt)));
        if (isPwshCommand) {
          sawInlineCode = true;
          const cmdParts: string[] = [];
          if (sepIdx > 0) {
            if (w.built) noteUnread(valueOnlyWhenRun(w.value.slice(0, sepIdx), prog));
            cmdParts.push(w.value.slice(sepIdx + 1));
          }
          for (let pj = ci + 1; pj < rest.length; pj += 1) {
            const pw = rest[pj]!;
            if (pw.built) noteUnread(valueOnlyWhenRun(w.value, prog));
            cmdParts.push(pw.value);
          }
          const joined = cmdParts.join(' ').trim();
          if (joined === '-') {
            sawPwshStdinCommand = true;
          } else if (joined) {
            visitor?.onCode?.({ language: 'powershell', code: joined });
          }
          break;
        }
        if (isPwshEncoded) {
          sawInlineCode = true;
          let encVal = '';
          if (sepIdx > 0) {
            if (w.built) noteUnread(valueOnlyWhenRun(w.value.slice(0, sepIdx), prog));
            encVal = w.value.slice(sepIdx + 1);
          } else if (ci + 1 < rest.length) {
            const codeWord = rest[ci + 1]!;
            if (codeWord.built) noteUnread(valueOnlyWhenRun(w.value, prog));
            encVal = codeWord.value;
            ci += 1;
          }
          if (encVal.trim()) {
            visitor?.onCode?.({ language: 'powershell', code: encVal });
            if (/^[A-Za-z0-9+/=]+$/.test(encVal.trim()) && encVal.trim().length >= 4) {
              try {
                const decoded = Buffer.from(encVal.trim(), 'base64').toString('utf16le').replace(/\0/g, '').trim();
                if (decoded && decoded !== encVal.trim()) {
                  visitor?.onCode?.({ language: 'powershell', code: decoded });
                }
              } catch {
                // keep raw encoded command
              }
            }
          }
          continue;
        }
        if (pwshOpt !== undefined && (pwshOpt === 'f' || (pwshOpt.length >= 2 && 'file'.startsWith(pwshOpt)))) {
          if (sepIdx > 0) {
            const rawSep = w.raw.search(/[=:]/);
            const fileVal = w.value.slice(sepIdx + 1);
            if (fileVal === '-') {
              sawPwshStdinCommand = true;
            } else {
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
            }
          } else if (ci + 1 < rest.length) {
            if (rest[ci + 1]!.value === '-') {
              sawPwshStdinCommand = true;
            } else {
              inspectScriptFile(rest[ci + 1]!, interpState, depth, false, interpPiped, false, 'powershell');
            }
          }
          sawInlineCode = true;
          break;
        }
        const isPwshWorkingDir =
          pwshOpt !== undefined
          && (pwshOpt === 'wd' || (pwshOpt.length >= 2 && 'workingdirectory'.startsWith(pwshOpt)));
        if (isPwshWorkingDir) {
          if (sepIdx > 0) {
            const rawSep = w.raw.search(/[=:]/);
            applyDirectoryChange(
              interpState,
              {
                raw: rawSep >= 0 ? w.raw.slice(rawSep + 1) : w.value.slice(sepIdx + 1),
                value: w.value.slice(sepIdx + 1),
                built: w.built,
                substitutions: w.substitutions,
              },
              true,
            );
          } else if (ci + 1 < rest.length) {
            applyDirectoryChange(interpState, rest[ci + 1]!);
            ci += 1;
          } else {
            interpState.cwdOpaque = true;
          }
          continue;
        }
        const isPwshValueOpt =
          pwshOpt !== undefined
          && (
            pwshOpt === 'ep'
            || (pwshOpt.length >= 2 && 'executionpolicy'.startsWith(pwshOpt))
            || (pwshOpt.length >= 2 && 'configurationname'.startsWith(pwshOpt))
            || (pwshOpt.length >= 2 && 'custompipename'.startsWith(pwshOpt))
            || (pwshOpt.length >= 2 && 'inputformat'.startsWith(pwshOpt))
            || (pwshOpt.length >= 2 && 'outputformat'.startsWith(pwshOpt))
            || (pwshOpt.length >= 2 && 'settingsfile'.startsWith(pwshOpt))
            || (pwshOpt.length >= 2 && 'windowstyle'.startsWith(pwshOpt))
          );
        if (isPwshValueOpt) {
          if (sepIdx < 0 && ci + 1 < rest.length) ci += 1;
          continue;
        }
        const isPwshBoolOpt =
          pwshOpt !== undefined
          && (
            pwshOpt === 'nop' || pwshOpt === 'noni' || pwshOpt === 'nol' || pwshOpt === 'noe'
            || pwshOpt === 'sta' || pwshOpt === 'mta' || pwshOpt === 'l' || pwshOpt === 'v'
            || pwshOpt === 'h' || pwshOpt === '?' || pwshOpt === 'i'
            || 'noprofile'.startsWith(pwshOpt)
            || 'noninteractive'.startsWith(pwshOpt)
            || 'nologo'.startsWith(pwshOpt)
            || 'noexit'.startsWith(pwshOpt)
            || 'login'.startsWith(pwshOpt)
            || 'version'.startsWith(pwshOpt)
            || 'help'.startsWith(pwshOpt)
            || 'interactive'.startsWith(pwshOpt)
          );
        if (!isPwshBoolOpt && sepIdx < 0) {
          lastWasUnlistedLongFlag = true;
        }
        continue;
      }
      if (isErlProg) {
        if (w.value === '-eval') {
          sawInlineCode = true;
          if (ci + 1 < rest.length) {
            const codeWord = rest[ci + 1]!;
            if (codeWord.built) noteUnread(valueOnlyWhenRun(w.value, 'erl'));
            if (codeWord.value.trim()) visitor?.onCode?.({ language: 'erlang', code: codeWord.value });
            ci += 1;
          }
          continue;
        }
        if (w.value === '-s' || w.value === '-run') {
          sawInlineCode = true;
          const parts: string[] = [];
          while (ci + 1 < rest.length) {
            const nextW = rest[ci + 1]!;
            if (!nextW.built && nextW.value.startsWith('-')) break;
            if (nextW.built) noteUnread(valueOnlyWhenRun(w.value, 'erl'));
            parts.push(nextW.value);
            ci += 1;
          }
          const joined = parts.join(' ').trim();
          if (joined) visitor?.onCode?.({ language: 'erlang', code: joined });
          continue;
        }
        if (w.value === '-pa' || w.value === '-pz') {
          while (ci + 1 < rest.length && !rest[ci + 1]!.value.startsWith('-')) {
            ci += 1;
          }
          continue;
        }
        if (w.value === '-env') {
          ci += Math.min(2, rest.length - 1 - ci);
          continue;
        }
        const ERL_SINGLE_VALUE_FLAGS = new Set([
          '-config', '-configfd', '-args_file', '-boot', '-boot_var', '-name', '-sname',
          '-setcookie', '-home', '-id', '-remsh', '-proto_dist', '-epmd_port', '-mode',
        ]);
        if (ERL_SINGLE_VALUE_FLAGS.has(w.value)) {
          if (ci + 1 < rest.length) ci += 1;
          continue;
        }
        if (!w.value.startsWith('--')) {
          lastWasUnlistedLongFlag = true;
          continue;
        }
      }
      if (isGroovyProg && (w.value === '-cp' || w.value === '-classpath')) {
        if (ci + 1 < rest.length) ci += 1;
        continue;
      }
      if (w.value.startsWith('--')) {
        const eq = w.value.indexOf('=');
        const rawFlagName = eq > 0 ? w.value.slice(0, eq) : w.value;
        const flagName = isNodeProg ? rawFlagName.replace(/_/g, '-') : rawFlagName;
        if (flagName === '--print' && eq < 0 && onlyPrints(ci)) continue;
        if (inlineCodeSpec.longFlags.has(flagName)) {
          sawInlineCode = true;
          if (isElixirProg && flagName === '--rpc-eval') {
            // `elixir --rpc-eval <node> <code>` or `--rpc-eval=<node> <code>`: <code> is the 2nd arg after `--rpc-eval`!
            const codeWord = eq > 0 ? rest[ci + 1] : rest[ci + 2];
            if (codeWord) {
              if (codeWord.built) noteUnread(valueOnlyWhenRun(flagName, 'elixir'));
              if (codeWord.value.trim()) visitor?.onCode?.({ language: inlineCodeSpec.lang, code: codeWord.value });
              ci += eq > 0 ? 1 : 2;
            } else {
              noteUnread(hasNothing(flagName, 'elixir'));
              if (eq < 0 && ci + 1 < rest.length) ci += 1;
            }
          } else if (eq > 0) {
            const code = w.value.slice(eq + 1);
            if (w.built) noteUnread(valueOnlyWhenRun(flagName, prog));
            if (code.trim()) visitor?.onCode?.({ language: inlineCodeSpec.lang, code });
          } else if (ci + 1 < rest.length) {
            const codeWord = rest[ci + 1]!;
            if (codeWord.built) noteUnread(valueOnlyWhenRun(flagName, prog));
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
        } else if (isPhpProg && (flagName === '--define' || flagName === '--php-ini' || flagName === '--zend-extension')) {
          const valWord: ShellWord | undefined = eq > 0
            ? {
                raw: w.raw.indexOf('=') >= 0 ? w.raw.slice(w.raw.indexOf('=') + 1) : w.value.slice(eq + 1),
                value: w.value.slice(eq + 1),
                built: w.built,
                substitutions: w.substitutions,
              }
            : rest[ci + 1];
          if (eq < 0 && valWord) ci += 1;
          if (flagName === '--define') {
            if (valWord) inspectPhpDefineWord(valWord);
          } else {
            noteUnread(usesMore(`${flagName} ${valWord?.value ?? ''}`.trimEnd(), 'php'));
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
          noteUnread(usesMore(flagName, 'bun'));
          if (eq < 0 && ci + 1 < rest.length) ci += 1;
        } else if ((isNodeProg || isPhpProg) && flagName === '--interactive') {
          sawInteractiveFlag = true;
        } else if (eq < 0 && inlineCodeSpec.otherValueLongs.has(flagName)) {
          if (ci + 1 < rest.length) ci += 1;
        } else if (eq < 0 && !inlineCodeSpec.knownBoolLongs?.has(flagName) && !flagName.startsWith('--no-')) {
          lastWasUnlistedLongFlag = true;
          lastUnlistedLongFlagName = w.value;
        }
        continue;
      }
      if (w.value.startsWith('-') && w.value.length > 1) {
        if ((isPerlProg || isRubyProg) && w.built) {
          sawInPlaceEditFlag = true;
        }
        for (let k = 1; k < w.value.length; k += 1) {
          const ch = w.value[k]!;
          if (prog === 'bun' && ch === 'c') {
            noteUnread(usesMore('-c', 'bun'));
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
          const isLastChar = k + 1 === w.value.length;
          if (ch === 'p' && (isLastChar ? onlyPrints(ci) : isNodeProg && w.value[k + 1] === 'e')) continue;
          if (inlineCodeSpec.shortChars.has(ch)) {
            sawInlineCode = true;
            const attached = w.value.slice(k + 1);
            if (attached.length > 0) {
              if (w.built) noteUnread(valueOnlyWhenRun(`-${ch}`, prog));
              if (attached.trim()) visitor?.onCode?.({ language: inlineCodeSpec.lang, code: attached });
            } else if (ci + 1 < rest.length) {
              const codeWord = rest[ci + 1]!;
              if (codeWord.built) noteUnread(valueOnlyWhenRun(`-${ch}`, prog));
              if (codeWord.value.trim()) visitor?.onCode?.({ language: inlineCodeSpec.lang, code: codeWord.value });
              ci += 1;
            }
            break;
          }
          if (isPythonProg && ch === 'm') {
            sawModuleFlag = true;
            const attached = w.value.slice(k + 1);
            const modWord: ShellWord | undefined = attached.length > 0
              ? { raw: w.raw.slice(k + 1), value: attached, built: w.built, substitutions: w.substitutions }
              : rest[ci + 1];
            if (attached.length === 0 && modWord) ci += 1;
            if (modWord) {
              if (modWord.built) {
                noteUnread(onlyWhenRun(modWord.value, `${prog} -m`));
              } else if (/^[A-Za-z_][A-Za-z0-9_.]*$/.test(modWord.value) && !interpState.cwdOpaque) {
                const modRel = modWord.value.replace(/\./g, '/');
                const pyFile = resolve(interpState.cwd, `${modRel}.py`);
                const pkgMain = resolve(interpState.cwd, modRel, '__main__.py');
                if (isThere(pyFile) || interpState.writtenPaths.has(pyFile)) {
                  inspectScriptFile(
                    { raw: `${modRel}.py`, value: `${modRel}.py`, built: false, substitutions: [] },
                    interpState,
                    depth,
                    false,
                    interpPiped,
                    false,
                    'python',
                  );
                } else if (isThere(pkgMain) || interpState.writtenPaths.has(pkgMain)) {
                  inspectScriptFile(
                    { raw: `${modRel}/__main__.py`, value: `${modRel}/__main__.py`, built: false, substitutions: [] },
                    interpState,
                    depth,
                    false,
                    interpPiped,
                    false,
                    'python',
                  );
                }
              }
            }
            stopOptionScan = true;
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
          if (isPhpProg && (ch === 'd' || ch === 'z' || ch === 'c')) {
            const attached = w.value.slice(k + 1);
            const valWord: ShellWord | undefined = attached.length > 0
              ? { raw: w.raw.slice(k + 1), value: attached, built: w.built, substitutions: w.substitutions }
              : rest[ci + 1];
            if (attached.length === 0 && valWord) ci += 1;
            if (ch === 'd') {
              if (valWord) inspectPhpDefineWord(valWord);
            } else {
              noteUnread(usesMore(`-${ch} ${valWord?.value ?? ''}`.trimEnd(), 'php'));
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
            if (ch === 'i' && (isPerlProg || isRubyProg)) {
              sawInPlaceEditFlag = true;
            }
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
            if (isGuileProg && ch === 's') {
              sawInlineCode = true;
              stopOptionScan = true;
            }
            break;
          }
          if (inlineCodeSpec.otherValueShorts.has(ch)) {
            if (k + 1 === w.value.length && ci + 1 < rest.length) {
              ci += 1;
            }
            break;
          }
          if (
            k + 1 === w.value.length
            && (isGroovyProg || isJuliaProg || isGuileProg || isRacketProg)
          ) {
            lastWasUnlistedLongFlag = true;
          }
        }
      }
    }
    if (firstPositionalIdx < 0 && !sawInlineCode && fallbackPositionalIdx >= 0) {
      firstPositionalIdx = fallbackPositionalIdx;
    }
    let otherScripts = [extraScriptCandidateIdx].flatMap((at) => rest[at] ?? []);
    if (likelyScriptIdx >= 0) {
      otherScripts = [firstPositionalIdx, extraScriptCandidateIdx].flatMap((at) => (
        at !== likelyScriptIdx && rest[at] && isFileOnDisk(rest[at]) ? rest[at] : []));
      if (sawInlineCode) inspectScriptFile(rest[likelyScriptIdx]!, interpState, depth, false, interpPiped, false, inlineCodeSpec.lang);
      else firstPositionalIdx = likelyScriptIdx;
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
            || (!isPythonProg && !isErlProg && w.value === '-v')
          ),
      );
    const inspectStdinCode = (label: string): void => {
      const givenCode = hereText(redirects) ?? state.stdinText?.text;
      if (givenCode) visitor?.onStdinCode?.({ language: inlineCodeSpec.lang, code: givenCode });
      const isGiven = Boolean(givenCode) && readsAsWritten(redirects, state.stdinRedirected ? undefined : state.stdinText);
      if (isPipedOrInheritedStdin) {
        noteUnread(runsFromElsewhere(label), isGiven);
        return;
      }
      if (inputRedirects.length > 0) {
        for (const redir of inputRedirects) {
          const op = stripRedirectFdPrefix(redir.operator);
          if (op === '<' || op === '<>') {
            ctx.isAboutScripts = true;
            if (!readScripts) {
              noteUnread(runsFromElsewhere(label, redir.target.value));
            } else {
              inspectScriptFile(redir.target, interpState, depth, false, false, false, inlineCodeSpec.lang);
            }
          } else if (op === '<<<') {
            if (redir.target.value.trim()) {
              visitor?.onCode?.({ language: inlineCodeSpec.lang, code: redir.target.value });
            }
            noteUnread(runsFromElsewhere(label, redir.operator), isGiven);
          } else {
            noteUnread(runsFromElsewhere(label, redir.operator), isGiven);
          }
        }
        return;
      }
      noteUnread(runsFromElsewhere(label));
    };

    if (sawPwshStdinCommand) {
      inspectStdinCode(`${prog} -Command -`);
    }

    if (firstPositionalIdx >= 0 && firstPositionalIdx < rest.length) {
      const firstPos = rest[firstPositionalIdx]!;
      if (prog === 'deno') {
        const inspectDenoTargetWord = (target: ShellWord, label: string): void => {
          if (target.value === '-') {
            if (!sawInlineCode) inspectStdinCode(label);
            return;
          }
          if (/^data:/i.test(target.value) || /^file:\/\//i.test(target.value)) {
            inspectPreloadWord(`${label} target`, target);
            return;
          }
          if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target.value)) {
            noteUnread(runsUncheckedCode(target.value, label));
            return;
          }
          inspectScriptFile(target, interpState, depth, false, interpPiped, false, 'javascript');
        };
        const handleDenoFlag = (dw: ShellWord, di: number): number | null => {
          if (dw.value === '--preload') {
            if (di + 1 < rest.length) {
              inspectPreloadWord('--preload', rest[di + 1]!);
              return di + 1;
            }
            return di;
          }
          if (dw.value.startsWith('--preload=')) {
            const rawEq = dw.raw.indexOf('=');
            inspectPreloadWord('--preload', {
              raw: rawEq >= 0 ? dw.raw.slice(rawEq + 1) : dw.value.slice('--preload='.length),
              value: dw.value.slice('--preload='.length),
              built: dw.built,
              substitutions: dw.substitutions,
            });
            return di;
          }
          if (
            dw.value === '-c'
            || dw.value === '--config'
            || dw.value === '--import-map'
            || dw.value.startsWith('--config=')
            || dw.value.startsWith('--import-map=')
          ) {
            const flagLabel = dw.value.includes('=') ? dw.value.slice(0, dw.value.indexOf('=')) : dw.value;
            noteUnread(usesMore(flagLabel, 'deno'));
            return !dw.value.includes('=') && di + 1 < rest.length ? di + 1 : di;
          }
          return null;
        };
        const DENO_SHORT_VALUE_FLAGS = new Set(['-L', '-c', '-P']);
        const DENO_KNOWN_BOOL_LONGS = new Set([
          '--quiet', '--reload', '--cached-only', '--check', '--watch', '--help', '--version',
          '--print', '--sloppy-imports', '--vendor', '--frozen', '--lock-write',
          '--inspect', '--inspect-brk', '--inspect-wait', '--allow-all', '--deny-all',
          '--allow-env', '--allow-sys', '--allow-hrtime', '--allow-net', '--allow-ffi',
          '--allow-read', '--allow-run', '--allow-write', '--allow-import',
        ]);
        const isDenoKnownBoolFlag = (flag: string): boolean =>
          DENO_KNOWN_BOOL_LONGS.has(flag)
          || flag.startsWith('--no-')
          || flag.startsWith('--unstable')
          || flag.startsWith('--allow-')
          || flag.startsWith('--deny-');
        if (firstPos.value === 'eval') {
          let denoPrevUnknownBareFlag = false;
          for (let di = firstPositionalIdx + 1; di < rest.length; di += 1) {
            const dw = rest[di]!;
            if (dw.value === '--') {
              if (di + 1 < rest.length) {
                const codeWord = rest[di + 1]!;
                if (codeWord.built) noteUnread(scriptOnlyWhenRun('deno eval'));
                if (codeWord.value.trim()) visitor?.onCode?.({ language: 'javascript', code: codeWord.value });
              }
              break;
            }
            const handledDi = handleDenoFlag(dw, di);
            if (handledDi !== null) {
              denoPrevUnknownBareFlag = false;
              di = handledDi;
              continue;
            }
            if (dw.value.startsWith('-')) {
              denoPrevUnknownBareFlag = false;
              if (DENO_SHORT_VALUE_FLAGS.has(dw.value)) {
                if (di + 1 < rest.length) di += 1;
                continue;
              }
              if (!dw.value.startsWith('--') && dw.value.length > 2 && DENO_SHORT_VALUE_FLAGS.has(dw.value.slice(0, 2))) {
                continue;
              }
              if (dw.value.startsWith('--') && !dw.value.includes('=')) {
                if (inlineCodeSpec.otherValueLongs.has(dw.value)) {
                  if (di + 1 < rest.length) di += 1;
                } else if (!isDenoKnownBoolFlag(dw.value)) {
                  noteUnread(cantTell(dw.value, 'deno eval'));
                  denoPrevUnknownBareFlag = true;
                }
              }
              continue;
            }
            if (dw.built) noteUnread(scriptOnlyWhenRun('deno eval'));
            if (dw.value.trim()) visitor?.onCode?.({ language: 'javascript', code: dw.value });
            if (denoPrevUnknownBareFlag && di + 1 < rest.length) {
              const nextCodeWord = rest[di + 1]!;
              if (!nextCodeWord.value.startsWith('-')) {
                if (nextCodeWord.built) noteUnread(scriptOnlyWhenRun('deno eval'));
                if (nextCodeWord.value.trim()) visitor?.onCode?.({ language: 'javascript', code: nextCodeWord.value });
              }
            }
            break;
          }
        } else if (firstPos.value === 'run') {
          let runTarget: ShellWord | undefined;
          let extraRunTarget: ShellWord | undefined;
          let denoPrevUnknownBareFlag = false;
          for (let di = firstPositionalIdx + 1; di < rest.length; di += 1) {
            const dw = rest[di]!;
            if (dw.value === '--') {
              runTarget = rest[di + 1];
              break;
            }
            const handledDi = handleDenoFlag(dw, di);
            if (handledDi !== null) {
              denoPrevUnknownBareFlag = false;
              di = handledDi;
              continue;
            }
            if (dw.value === '--cwd' && di + 1 < rest.length) {
              denoPrevUnknownBareFlag = false;
              applyDirectoryChange(interpState, rest[di + 1]!);
              di += 1;
              continue;
            }
            if (dw.value.startsWith('--cwd=')) {
              denoPrevUnknownBareFlag = false;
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
              denoPrevUnknownBareFlag = false;
              if (DENO_SHORT_VALUE_FLAGS.has(dw.value)) {
                if (di + 1 < rest.length) di += 1;
                continue;
              }
              if (!dw.value.startsWith('--') && dw.value.length > 2 && DENO_SHORT_VALUE_FLAGS.has(dw.value.slice(0, 2))) {
                continue;
              }
              if (dw.value.startsWith('--') && !dw.value.includes('=')) {
                if (inlineCodeSpec.otherValueLongs.has(dw.value)) {
                  if (di + 1 < rest.length) di += 1;
                } else if (!isDenoKnownBoolFlag(dw.value)) {
                  noteUnread(cantTell(dw.value, 'deno run'));
                  denoPrevUnknownBareFlag = true;
                }
              }
              continue;
            }
            runTarget = dw;
            if (denoPrevUnknownBareFlag && di + 1 < rest.length && !rest[di + 1]!.value.startsWith('-')) {
              extraRunTarget = rest[di + 1];
            }
            break;
          }
          if (runTarget) {
            inspectDenoTargetWord(runTarget, 'deno run');
          }
          if (extraRunTarget) {
            inspectDenoTargetWord(extraRunTarget, 'deno run');
          }
        } else if (!sawInlineCode && firstPos.value === '-') {
          inspectStdinCode(prog);
        } else if (
          !sawInlineCode
          && firstPos.value !== 'repl'
          && (
            firstPos.built
            || /^data:/i.test(firstPos.value)
            || /^file:\/\//i.test(firstPos.value)
            || /^(?:https?|npm|jsr):/i.test(firstPos.value)
            || firstPos.value.includes('/')
            || /\.[cm]?[jt]sx?$/.test(firstPos.value)
          )
        ) {
          inspectDenoTargetWord(firstPos, 'deno');
        }
      } else if (prog === 'bun') {
        const BUN_SUBCOMMANDS = new Set([
          'test', 'build', 'bench', 'install', 'add', 'remove', 'update', 'pm',
          'link', 'unlink', 'outdated', 'audit', 'publish', 'create', 'init', 'upgrade',
        ]);
        if (BUN_SUBCOMMANDS.has(firstPos.value)) {
          // Scan flags AFTER `bun test` / `bun build` / etc. for `--preload`, `-r`, `--require`, `--import`, `--loader`, `--cwd`, `-e`/`--eval`
          let prevSubFlagCouldTakeValue = false;
          for (let bi = firstPositionalIdx + 1; bi < rest.length; bi += 1) {
            const bw = rest[bi]!;
            if (bw.value === '--') {
              if (prevSubFlagCouldTakeValue) {
                prevSubFlagCouldTakeValue = false;
                continue;
              }
              break;
            }
            prevSubFlagCouldTakeValue = false;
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
                noteUnread(usesMore(flagName, `bun ${firstPos.value}`));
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
                  if (bw.built) noteUnread(valueOnlyWhenRun(flagName, `bun ${firstPos.value}`));
                  if (code.trim()) visitor?.onCode?.({ language: 'javascript', code });
                } else if (bi + 1 < rest.length) {
                  const codeWord = rest[bi + 1]!;
                  if (codeWord.built) noteUnread(valueOnlyWhenRun(flagName, `bun ${firstPos.value}`));
                  if (codeWord.value.trim()) visitor?.onCode?.({ language: 'javascript', code: codeWord.value });
                  bi += 1;
                }
                continue;
              }
              if (eq < 0) {
                if (
                  (inlineCodeSpec.otherValueLongs.has(flagName) || BUN_DENO_BENIGN_SUB_VALUE_FLAGS.has(flagName))
                  && bi + 1 < rest.length
                ) {
                  bi += 1;
                } else if (!BUN_DENO_BENIGN_SUB_BOOL_FLAGS.has(flagName)) {
                  prevSubFlagCouldTakeValue = true;
                }
              }
              continue;
            }
            if (bw.value.length > 1) {
              for (let bk = 1; bk < bw.value.length; bk += 1) {
                const ch = bw.value[bk]!;
                if (ch === 'c') {
                  noteUnread(usesMore('-c', `bun ${firstPos.value}`));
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
                    if (bw.built) noteUnread(valueOnlyWhenRun(`-${ch}`, `bun ${firstPos.value}`));
                    if (rem.trim()) visitor?.onCode?.({ language: 'javascript', code: rem });
                  } else if (bi + 1 < rest.length) {
                    const codeWord = rest[bi + 1]!;
                    if (codeWord.built) noteUnread(valueOnlyWhenRun(`-${ch}`, `bun ${firstPos.value}`));
                    if (codeWord.value.trim()) visitor?.onCode?.({ language: 'javascript', code: codeWord.value });
                    bi += 1;
                  }
                  break;
                }
                if (BUN_DENO_BENIGN_SUB_VALUE_FLAGS.has(`-${ch}`)) {
                  if (bk + 1 === bw.value.length && bi + 1 < rest.length) bi += 1;
                  break;
                }
                if (!BUN_DENO_BENIGN_SUB_BOOL_FLAGS.has(`-${ch}`)) {
                  if (bk + 1 === bw.value.length) prevSubFlagCouldTakeValue = true;
                  continue;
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
        for (const other of sawInlineCode ? [] : otherScripts) {
          if (other.value === '-') {
            inspectStdinCode(prog);
          } else if (other.built || other.value.includes('/') || /\.[cm]?[jt]sx?$/.test(other.value)) {
            inspectScriptFile(other, interpState, depth, false, interpPiped, false, 'javascript');
          }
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
        for (const other of otherScripts) {
          if (other.value === '-') {
            inspectStdinCode(prog);
          } else {
            inspectScriptFile(other, interpState, depth, false, interpPiped, false, inlineCodeSpec.lang);
          }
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
      if (sawInPlaceEditFlag) {
        interpState.opaqueWrite = true;
      }
      mergeFilesystemWrites(state, interpState);
    }
  }
}
