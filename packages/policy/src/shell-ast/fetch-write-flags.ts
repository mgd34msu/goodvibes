import { basename, isAbsolute, join } from 'node:path';
import { SSH_VALUE_FLAG_CHARS } from './ssh-recipients.ts';

/**
 * Matches a GNU `getopt_long` or Git `parse-options` long option token (`--opt`, `--opt=val`,
 * or any unambiguous prefix `--op` / `--op=val` of at least `minPrefixLen` characters including `--`).
 */
export function matchLongOpt(
  tok: string,
  fullOpt: string,
  minPrefixLen = 3,
): { readonly matched: true; readonly hasEq: boolean; readonly eqValue: string | undefined } | null {
  if (!tok.startsWith('--') || tok === '--') return null;
  const eq = tok.indexOf('=');
  const name = eq > 0 ? tok.slice(0, eq) : tok;
  if (name.length < minPrefixLen || name.length > fullOpt.length) return null;
  if (!fullOpt.startsWith(name)) return null;
  return {
    matched: true,
    hasEq: eq > 0,
    eqValue: eq > 0 ? tok.slice(eq + 1) : undefined,
  };
}

export function matchesLongOpt(tok: string, fullOpt: string, minPrefixLen = 3): boolean {
  return matchLongOpt(tok, fullOpt, minPrefixLen) !== null;
}

export function matchesBoolLongOpt(tok: string, fullOpt: string, minPrefixLen = 3): boolean {
  const m = matchLongOpt(tok, fullOpt, minPrefixLen);
  return m !== null && !m.hasEq;
}

export const CURL_SHORT_VALUE_FLAGS: ReadonlySet<string> = new Set([
  'A', 'b', 'c', 'C', 'd', 'D', 'e', 'E', 'F', 'H', 'K', 'm', 'o', 'P', 'Q', 'r', 't', 'T', 'u', 'U', 'w', 'x', 'X', 'y', 'Y', 'z',
]);

export const CURL_SIDE_OUTPUT_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--dump-header', '--cookie-jar', '--etag-save', '--trace', '--trace-ascii', '--stderr', '--alt-svc', '--hsts', '--ssl-sessions', '--libcurl',
]);

export const CURL_LONG_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--output', '--output-dir', '--config', '--write-out',
  ...CURL_SIDE_OUTPUT_LONG_FLAGS,
  '--url', '--url-query', '--request', '--header', '--data', '--data-raw', '--data-binary', '--data-urlencode', '--data-ascii',
  '--json', '--form', '--form-string', '--user', '--user-agent', '--referer', '--proxy', '--proxy-user',
  '--cookie', '--max-time', '--connect-timeout', '--retry', '--resolve', '--connect-to', '--interface',
  '--cacert', '--capath', '--cert', '--key', '--unix-socket', '--abstract-unix-socket', '--upload-file', '--range',
  '--trace-config', '--variable',
]);

export const WGET_SHORT_VALUE_FLAGS: ReadonlySet<string> = new Set([
  'o', 'a', 'i', 't', 'T', 'w', 'Q', 'l', 'A', 'R', 'D', 'I', 'X', 'U', 'e', 'B', 'O', 'P',
]);

export const WGET_SIDE_OUTPUT_LONG_SPECS: ReadonlyArray<readonly [string, number]> = [
  ['--output-file', 10],
  ['--append-output', 4],
  ['--save-cookies', 8],
  ['--rejected-log', 9],
  ['--hsts-file', 4],
  ['--warc-file', 8],
];

export const WGET_LONG_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--output-document', '--directory-prefix', '--output-file', '--append-output', '--input-file', '--base', '--config', '--execute',
  '--tries', '--timeout', '--dns-timeout', '--connect-timeout', '--read-timeout', '--wait',
  '--waitretry', '--limit-rate', '--quota', '--user', '--password', '--http-user', '--http-password',
  '--proxy-user', '--proxy-password', '--header', '--user-agent', '--referer', '--post-data',
  '--post-file', '--method', '--body-data', '--body-file', '--accept', '--reject', '--domains',
  '--exclude-domains', '--include-directories', '--exclude-directories', '--level', '--bind-address',
  '--ca-certificate', '--ca-directory', '--certificate', '--private-key', '--load-cookies', '--save-cookies',
  '--warc-file', '--warc-header', '--warc-max-size', '--warc-tempdir', '--warc-dedup',
  '--hsts-file', '--rejected-log', '--default-page', '--progress', '--start-pos',
  '--bind-dns-address', '--dns-servers', '--prefer-family', '--ftp-user', '--ftp-password',
  '--secure-protocol', '--certificate-type', '--private-key-type', '--crl-file', '--pinnedpubkey',
  '--ciphers', '--random-file', '--egd-file', '--compression', '--accept-regex', '--reject-regex',
  '--regex-type', '--cut-dirs', '--restrict-file-names', '--local-encoding', '--remote-encoding',
  '--retry-on-http-error', '--report-speed', '--backups', '--proxy', '--https-proxy', '--http-proxy',
  '--ftp-proxy',
]);

const SCP_SHORT_VALUE_FLAGS: ReadonlySet<string> = new Set([
  'c', 'D', 'F', 'i', 'J', 'l', 'o', 'P', 'S', 'X',
]);

export function matchCurlSideOutputLongOpt(arg: string): { readonly hasEq: boolean; readonly eqValue?: string | undefined } | null {
  const eqIdx = arg.indexOf('=');
  const name = eqIdx > 0 ? arg.slice(0, eqIdx) : arg;
  if (!CURL_SIDE_OUTPUT_LONG_FLAGS.has(name)) return null;
  return eqIdx > 0 ? { hasEq: true, eqValue: arg.slice(eqIdx + 1) } : { hasEq: false };
}

export function matchWgetSideOutputLongOpt(
  arg: string,
): { readonly flagName: string; readonly hasEq: boolean; readonly eqValue?: string | undefined } | null {
  for (const [name, minLen] of WGET_SIDE_OUTPUT_LONG_SPECS) {
    const m = matchLongOpt(arg, name, minLen);
    if (m !== null) return { flagName: name, hasEq: m.hasEq, eqValue: m.eqValue };
  }
  return null;
}

/** Fail closed on `curl --expand-*` and `--config` (separate or `=`). */
export function matchCurlFailClosedFlag(arg: string): string | undefined {
  if (arg.startsWith('--expand-')) return `curl ${arg} (variable-expanded option)`;
  if (arg === '--config' || arg.startsWith('--config=')) return `curl ${arg} (config file)`;
  return undefined;
}

/** Fail closed on GNU-abbreviated `wget --config`, `--use-askpass`, and `--input-file`. */
export function matchWgetFailClosedFlag(arg: string): string | undefined {
  if (matchLongOpt(arg, '--config', 4) !== null) return `wget ${arg} (config file)`;
  if (matchLongOpt(arg, '--use-askpass', 5) !== null) return `wget ${arg} (external askpass helper)`;
  if (matchLongOpt(arg, '--input-file', 4) !== null) return `wget ${arg} (input file)`;
  return undefined;
}

export interface FetchWriteDirectiveResult {
  readonly targets: ReadonlyArray<{ readonly value: string; readonly built: boolean }>;
  readonly outputDirs?: ReadonlyArray<{ readonly value: string; readonly built: boolean }>;
  readonly outputToStdout?: boolean;
  readonly hasExplicitOutput?: boolean;
  readonly dynamicWrite?: boolean;
  readonly spiderOverride?: boolean;
  readonly failClosedReason?: string;
}

const CURL_WRITE_OUT_OUTPUT_RE = /%output\{(?:>>)?([^}]+)\}/gi;
const WGET_EXECUTE_FILE_KEYS: ReadonlySet<string> = new Set([
  'outputdocument', 'outputfile', 'logfile', 'appendoutput', 'savecookies', 'hstsfile', 'rejectedlog', 'warcfile',
]);

export function extractUrlBasename(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let candidate = trimmed;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) {
    if (!candidate.includes('/')) return undefined;
    candidate = `https://${candidate}`;
  }
  try {
    const parsed = new URL(candidate);
    const trimmedPath = parsed.pathname.replace(/\/+$/, '');
    if (!trimmedPath || trimmedPath === '/') return undefined;
    const base = basename(trimmedPath);
    return base && base !== '.' && base !== '..' ? base : undefined;
  } catch {
    return undefined;
  }
}

export function expandCurlBlockTargets(
  blockOutputs: ReadonlyArray<{ readonly value: string; readonly built: boolean }>,
  blockUrls: readonly string[],
  blockRemoteName: boolean,
  blockDir: { readonly value: string; readonly built: boolean } | undefined,
  cwd: string,
  pushTarget: (value: string, built?: boolean) => void,
): void {
  for (const target of blockOutputs) {
    pushTarget(target.value, target.built);
    if (
      blockDir !== undefined
      && !isAbsolute(target.value)
      && !target.value.startsWith('~')
      && !target.value.startsWith('$HOME')
      && !target.value.startsWith('${HOME}')
    ) {
      pushTarget(join(blockDir.value, target.value), blockDir.built || target.built);
    }
  }
  if (blockRemoteName) {
    const targetDir = blockDir?.value ?? cwd;
    const dirBuilt = blockDir?.built ?? false;
    pushTarget(targetDir, dirBuilt);
    for (const u of blockUrls) {
      const base = extractUrlBasename(u);
      if (base) pushTarget(join(targetDir, base), dirBuilt);
    }
  }
}

/**
 * Inspect a `curl -w` / `--write-out` format argument for `%output{...}` / `%output{>>...}`
 * write targets, failing closed on `@<file>` format files or dynamic expansions (`built`).
 */
export function inspectCurlWriteOutValue(value: string, built: boolean): FetchWriteDirectiveResult {
  if (built) {
    return { targets: [], failClosedReason: `dynamic curl --write-out "${value}"` };
  }
  const trimmed = value.trim();
  if (trimmed.startsWith('@')) {
    return { targets: [], failClosedReason: `curl --write-out "${trimmed}"` };
  }
  const targets: Array<{ readonly value: string; readonly built: boolean }> = [];
  for (const m of value.matchAll(CURL_WRITE_OUT_OUTPUT_RE)) {
    const target = m[1]?.trim();
    if (target && target !== '-') {
      targets.push({ value: target, built: false });
    }
  }
  return { targets };
}

function isWgetFalseValue(rawVal: string): boolean {
  const lower = rawVal.toLowerCase();
  return lower === 'off' || lower === '0' || lower === 'no' || lower === 'false';
}

/**
 * Inspect a `wget -e` / `--execute` directive (`key = value`), normalizing the key
 * (stripping `-`/`_` and lowercasing like GNU Wget's `init.c`) and extracting file
 * write targets, directory prefixes, and dangerous execution/input directives.
 * Fails closed on dynamic expansions (`built`), `use_askpass`, `input`, and `config`.
 */
export function inspectWgetExecuteDirective(directive: string, built: boolean): FetchWriteDirectiveResult {
  if (built) {
    return { targets: [], failClosedReason: `dynamic wget --execute "${directive}"` };
  }
  const eqIdx = directive.indexOf('=');
  if (eqIdx <= 0) {
    const bareKey = directive.trim().toLowerCase().replace(/[-_]/g, '');
    if (bareKey === 'useaskpass' || bareKey === 'input' || bareKey === 'inputfile' || bareKey === 'config') {
      return { targets: [], failClosedReason: `wget --execute "${directive}"` };
    }
    return { targets: [] };
  }
  const normKey = directive.slice(0, eqIdx).trim().toLowerCase().replace(/[-_]/g, '');
  const rawVal = directive.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '').trim();
  if (normKey === 'useaskpass') {
    return { targets: [], failClosedReason: `wget --execute use_askpass "${rawVal}"` };
  }
  if (normKey === 'input' || normKey === 'inputfile' || normKey === 'config') {
    return { targets: [], failClosedReason: `wget --execute ${normKey} "${rawVal}"` };
  }
  if (!rawVal) {
    return { targets: [] };
  }
  if (normKey === 'spider') {
    return { targets: [], spiderOverride: !isWgetFalseValue(rawVal) };
  }
  if (normKey === 'recursive' || normKey === 'mirror' || normKey === 'contentdisposition' || normKey === 'pagerequisites') {
    return isWgetFalseValue(rawVal) ? { targets: [] } : { targets: [], dynamicWrite: true };
  }
  if (normKey === 'outputdocument') {
    if (rawVal === '-') {
      return { targets: [], outputToStdout: true };
    }
    return { targets: [{ value: rawVal, built: false }], hasExplicitOutput: true };
  }
  if (normKey === 'dirprefix' || normKey === 'directoryprefix') {
    return {
      targets: [{ value: rawVal, built: false }],
      outputDirs: [{ value: rawVal, built: false }],
    };
  }
  if (WGET_EXECUTE_FILE_KEYS.has(normKey)) {
    if (rawVal === '-') {
      return { targets: [] };
    }
    if (normKey === 'warcfile') {
      return {
        targets: [
          { value: rawVal, built: false },
          { value: `${rawVal}.warc`, built: false },
          { value: `${rawVal}.warc.gz`, built: false },
        ],
      };
    }
    return { targets: [{ value: rawVal, built: false }] };
  }
  return { targets: [] };
}

/**
 * Extract file paths written by `ssh` / `slogin` / `autossh` `-E <log_file>` (both
 * separate `-E <file>` and attached/clustered `-E<file>`, `-4E<file>`), stopping at
 * `--` or the first positional destination host so remote command arguments are ignored.
 */
export function extractSshLogWriteTargets(
  program: string,
  args: readonly string[],
  words: ReadonlyArray<{ readonly built?: boolean | undefined }>,
): Array<{ readonly value: string; readonly built: boolean }> {
  const targets: Array<{ readonly value: string; readonly built: boolean }> = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === '--' || !a.startsWith('-') || a === '-') {
      break;
    }
    if (a.startsWith('--')) {
      continue;
    }
    const built = Boolean(words[i + 1]?.built);
    for (let j = 1; j < a.length; j += 1) {
      const ch = a[j]!;
      if (ch === 'E') {
        const attached = a.slice(j + 1);
        if (attached.length > 0) {
          targets.push({ value: attached, built });
        } else if (args[i + 1] !== undefined) {
          const nextIdx = ++i;
          const target = args[nextIdx]!;
          if (target) {
            targets.push({ value: target, built: Boolean(words[nextIdx + 1]?.built) });
          }
        }
        break;
      }
      if (SSH_VALUE_FLAG_CHARS.has(ch) || (program === 'autossh' && ch === 'M')) {
        if (j === a.length - 1 && args[i + 1] !== undefined) {
          i += 1;
        }
        break;
      }
    }
  }
  return targets;
}

export interface FetchArgWordLike {
  readonly raw: string;
  readonly value: string;
  readonly built?: boolean | undefined;
  readonly hasUnquotedGlob?: boolean | undefined;
  readonly hasUnquotedBrace?: boolean | undefined;
}

export interface FetchWriteSink<TWord extends FetchArgWordLike> {
  readonly recordWord: (word: TWord | undefined) => void;
  readonly recordPath: (rawPath: string, built?: boolean) => void;
  readonly markOpaque: () => void;
  readonly resolveDirWord: (dirWord: TWord | undefined) => string | undefined;
  readonly resolveDirPath: (rawDir: string) => string | undefined;
  readonly isExistingDir?: (rawPath: string) => boolean;
}

function makeSliceWord<TWord extends FetchArgWordLike>(base: TWord, value: string, raw: string): TWord {
  return { ...base, raw, value };
}

/**
 * Unified same-command file-write tracker for `curl`, `wget`, `ssh`/`slogin`/`autossh`, and `scp`.
 * Shared between `walk-paths.ts` (`recordFileWritingProgram`) and `product-reach-paths.ts`
 * (`recordProgramWritesForScriptCheck`) so neither same-command script-modification tracker can drift.
 */
export function collectFetchSameCommandWrites<TWord extends FetchArgWordLike>(
  prog: string,
  rest: readonly TWord[],
  sink: FetchWriteSink<TWord>,
): boolean {
  if (prog === 'curl') {
    let afterDash = false;
    let outputDirWord: TWord | undefined;
    let sawRemoteName = false;
    let sawRemoteHeaderName = false;
    const outputTargets: TWord[] = [];
    const urlWords: TWord[] = [];

    const flushTransfer = (): void => {
      for (const tw of outputTargets) {
        if (outputDirWord && !tw.built && !isAbsolute(tw.value) && !tw.value.startsWith('~')) {
          const outDir = sink.resolveDirWord(outputDirWord);
          if (!outDir) sink.markOpaque();
          else sink.recordPath(join(outDir, tw.value), false);
        } else {
          sink.recordWord(tw);
        }
      }
      if (sawRemoteName) {
        const outDir = sink.resolveDirWord(outputDirWord);
        if (sawRemoteHeaderName || !outDir || urlWords.length === 0) {
          sink.markOpaque();
        } else {
          for (const uw of urlWords) {
            if (uw.built || uw.hasUnquotedGlob || uw.hasUnquotedBrace || /[*?[{]/.test(uw.value)) {
              sink.markOpaque();
              continue;
            }
            let fileName = '';
            try {
              const parsed = new URL(uw.value.includes('://') ? uw.value : `https://${uw.value}`);
              fileName = basename(parsed.pathname);
            } catch {
              fileName = '';
            }
            if (!fileName || fileName === '/' || fileName === '.' || fileName === '..') {
              sink.markOpaque();
            } else {
              sink.recordPath(join(outDir, fileName), false);
            }
          }
        }
      }
      afterDash = false;
      outputDirWord = undefined;
      sawRemoteName = false;
      sawRemoteHeaderName = false;
      outputTargets.length = 0;
      urlWords.length = 0;
    };

    const handleWriteOut = (valWord: TWord | undefined): void => {
      if (!valWord) {
        sink.markOpaque();
        return;
      }
      const wo = inspectCurlWriteOutValue(valWord.value, Boolean(valWord.built));
      if (wo.failClosedReason) {
        sink.markOpaque();
        return;
      }
      for (const t of wo.targets) {
        sink.recordPath(t.value, t.built);
      }
    };

    for (let idx = 0; idx < rest.length; idx += 1) {
      const w = rest[idx]!;
      if (!afterDash && (w.value === '--next' || w.value === '-:')) {
        flushTransfer();
        continue;
      }
      if (!afterDash && w.value === '--') { afterDash = true; continue; }
      if (!afterDash && w.value.startsWith('-') && w.value.length > 1) {
        if (w.built) {
          sink.markOpaque();
          continue;
        }
        if (w.value.startsWith('--')) {
          const eq = w.value.indexOf('=');
          const flagName = eq > 0 ? w.value.slice(0, eq) : w.value;
          const valWord: TWord | undefined = eq > 0
            ? makeSliceWord(
                w,
                w.value.slice(eq + 1),
                w.raw.indexOf('=') >= 0 ? w.raw.slice(w.raw.indexOf('=') + 1) : w.value.slice(eq + 1),
              )
            : (CURL_LONG_VALUE_FLAGS.has(flagName) || flagName.startsWith('--expand-') ? rest[idx + 1] : undefined);
          if (eq < 0 && (CURL_LONG_VALUE_FLAGS.has(flagName) || flagName.startsWith('--expand-')) && valWord) {
            idx += 1;
          }
          if (matchCurlFailClosedFlag(w.value) !== undefined) {
            sink.markOpaque();
          } else if (flagName === '--remote-name' || flagName === '--remote-name-all') {
            sawRemoteName = true;
          } else if (flagName === '--remote-header-name') {
            sawRemoteHeaderName = true;
          } else if (flagName === '--output-dir') {
            outputDirWord = valWord;
            if (!valWord) sink.markOpaque();
          } else if (flagName === '--url' && valWord) {
            urlWords.push(valWord);
          } else if (flagName === '--output') {
            if (!valWord) sink.markOpaque();
            else if (valWord.value !== '-') outputTargets.push(valWord);
          } else if (matchCurlSideOutputLongOpt(w.value) !== null) {
            if (!valWord) sink.markOpaque();
            else if (valWord.value !== '-') sink.recordWord(valWord);
          } else if (flagName === '--write-out') {
            handleWriteOut(valWord);
          }
          continue;
        }
        for (let cIdx = 1; cIdx < w.value.length; cIdx += 1) {
          const ch = w.value[cIdx]!;
          if (ch === ':') {
            flushTransfer();
            continue;
          }
          if (ch === 'O') {
            sawRemoteName = true;
            continue;
          }
          if (ch === 'J') {
            sawRemoteHeaderName = true;
            continue;
          }
          if (ch === 'K') {
            sink.markOpaque();
            if (cIdx === w.value.length - 1 && idx + 1 < rest.length) idx += 1;
            break;
          }
          if (ch === 'o' || ch === 'D' || ch === 'c' || ch === 'w') {
            const rem = w.value.slice(cIdx + 1);
            const valWord: TWord | undefined = rem.length > 0
              ? makeSliceWord(w, rem, w.raw.slice(cIdx + 1))
              : rest[idx + 1];
            if (rem.length === 0 && valWord) idx += 1;
            if (ch === 'w') {
              handleWriteOut(valWord);
            } else if (!valWord) {
              sink.markOpaque();
            } else if (valWord.value !== '-') {
              if (ch === 'o') outputTargets.push(valWord);
              else sink.recordWord(valWord);
            }
            break;
          }
          if (CURL_SHORT_VALUE_FLAGS.has(ch)) {
            if (cIdx === w.value.length - 1 && idx + 1 < rest.length) idx += 1;
            break;
          }
        }
        continue;
      }
      urlWords.push(w);
    }
    flushTransfer();
    return true;
  }

  if (prog === 'wget') {
    let afterDash = false;
    let sawOutputDoc = false;
    let sawSpider = false;
    let sawRecursiveOrDynamicDest = false;
    let dirPrefixWord: TWord | undefined;
    let dirPrefixPath: string | undefined;
    const urlWords: TWord[] = [];

    const recordWgetSideWord = (flagName: string, valWord: TWord | undefined): void => {
      if (!valWord) {
        sink.markOpaque();
        return;
      }
      if (valWord.value === '-') return;
      sink.recordWord(valWord);
      if (flagName === '--warc-file' && !valWord.built) {
        sink.recordPath(`${valWord.value}.warc`, false);
        sink.recordPath(`${valWord.value}.warc.gz`, false);
      }
    };

    const applyWgetExecuteWord = (valWord: TWord | undefined): void => {
      if (!valWord) {
        sink.markOpaque();
        return;
      }
      const ex = inspectWgetExecuteDirective(valWord.value, Boolean(valWord.built));
      if (ex.failClosedReason) {
        sink.markOpaque();
        return;
      }
      if (ex.spiderOverride !== undefined) {
        sawSpider = ex.spiderOverride;
      }
      if (ex.dynamicWrite) {
        sawRecursiveOrDynamicDest = true;
      }
      if (ex.outputToStdout || ex.hasExplicitOutput) {
        sawOutputDoc = true;
      }
      for (const t of ex.targets) {
        sink.recordPath(t.value, t.built);
      }
      for (const d of ex.outputDirs ?? []) {
        dirPrefixPath = d.value;
        dirPrefixWord = undefined;
      }
    };

    for (let idx = 0; idx < rest.length; idx += 1) {
      const w = rest[idx]!;
      if (!afterDash && w.value === '--') { afterDash = true; continue; }
      if (!afterDash && w.value.startsWith('-') && w.value.length > 1) {
        if (w.built) {
          sink.markOpaque();
          continue;
        }
        if (w.value.startsWith('--')) {
          const eq = w.value.indexOf('=');
          const flagName = eq > 0 ? w.value.slice(0, eq) : w.value;
          const makeEqWord = (): TWord =>
            makeSliceWord(
              w,
              w.value.slice(eq + 1),
              w.raw.indexOf('=') >= 0 ? w.raw.slice(w.raw.indexOf('=') + 1) : w.value.slice(eq + 1),
            );
          const takeVal = (): TWord | undefined => {
            if (eq > 0) return makeEqWord();
            const next = rest[idx + 1];
            if (next) idx += 1;
            return next;
          };

          const configOpt = matchLongOpt(w.value, '--config', 4);
          if (configOpt !== null) {
            if (!configOpt.hasEq && idx + 1 < rest.length) idx += 1;
            sink.markOpaque();
            continue;
          }
          if (matchLongOpt(w.value, '--use-askpass', 5) !== null) {
            // `--use-askpass` takes an optional `=program` value and executes an arbitrary external helper.
            sink.markOpaque();
            continue;
          }
          const execOpt = matchLongOpt(w.value, '--execute', 4);
          if (execOpt !== null) {
            applyWgetExecuteWord(takeVal());
            continue;
          }
          const outDocOpt = matchLongOpt(w.value, '--output-document', 10);
          if (outDocOpt !== null) {
            sawOutputDoc = true;
            const valWord = takeVal();
            if (!valWord) sink.markOpaque();
            else if (valWord.value !== '-') sink.recordWord(valWord);
            continue;
          }
          const dirPrefOpt = matchLongOpt(w.value, '--directory-prefix', 5);
          if (dirPrefOpt !== null) {
            const valWord = takeVal();
            dirPrefixWord = valWord;
            dirPrefixPath = undefined;
            if (!valWord) sink.markOpaque();
            continue;
          }
          const sideOpt = matchWgetSideOutputLongOpt(w.value);
          if (sideOpt !== null) {
            recordWgetSideWord(sideOpt.flagName, takeVal());
            continue;
          }
          if (matchesBoolLongOpt(w.value, '--spider', 4)) {
            sawSpider = true;
            continue;
          }
          if (matchesBoolLongOpt(w.value, '--no-spider', 7)) {
            sawSpider = false;
            continue;
          }
          const inputOpt = matchLongOpt(w.value, '--input-file', 4);
          if (inputOpt !== null) {
            if (!inputOpt.hasEq && idx + 1 < rest.length) idx += 1;
            sawRecursiveOrDynamicDest = true;
            continue;
          }
          if (
            matchesBoolLongOpt(w.value, '--recursive', 5)
            || matchesBoolLongOpt(w.value, '--mirror', 4)
            || matchesBoolLongOpt(w.value, '--content-disposition', 10)
          ) {
            sawRecursiveOrDynamicDest = true;
            continue;
          }
          if (eq < 0 && WGET_LONG_VALUE_FLAGS.has(flagName) && idx + 1 < rest.length) {
            idx += 1;
          }
          continue;
        }
        for (let cIdx = 1; cIdx < w.value.length; cIdx += 1) {
          const ch = w.value[cIdx]!;
          const takeShortVal = (): TWord | undefined => {
            const rem = w.value.slice(cIdx + 1);
            if (rem.length > 0) return makeSliceWord(w, rem, w.raw.slice(cIdx + 1));
            const next = rest[idx + 1];
            if (next) idx += 1;
            return next;
          };
          if (ch === 'O') {
            sawOutputDoc = true;
            const valWord = takeShortVal();
            if (!valWord) sink.markOpaque();
            else if (valWord.value !== '-') sink.recordWord(valWord);
            break;
          }
          if (ch === 'P') {
            dirPrefixWord = takeShortVal();
            dirPrefixPath = undefined;
            if (!dirPrefixWord) sink.markOpaque();
            break;
          }
          if (ch === 'o' || ch === 'a') {
            const valWord = takeShortVal();
            if (!valWord) sink.markOpaque();
            else if (valWord.value !== '-') sink.recordWord(valWord);
            break;
          }
          if (ch === 'e') {
            applyWgetExecuteWord(takeShortVal());
            break;
          }
          if (ch === 'i') {
            sawRecursiveOrDynamicDest = true;
            if (cIdx === w.value.length - 1 && idx + 1 < rest.length) idx += 1;
            break;
          }
          if (ch === 'r' || ch === 'm') {
            sawRecursiveOrDynamicDest = true;
            continue;
          }
          if (WGET_SHORT_VALUE_FLAGS.has(ch)) {
            if (cIdx === w.value.length - 1 && idx + 1 < rest.length) idx += 1;
            break;
          }
        }
        continue;
      }
      urlWords.push(w);
    }

    if (!sawOutputDoc && !sawSpider) {
      if (sawRecursiveOrDynamicDest) {
        sink.markOpaque();
      } else if (urlWords.length > 0) {
        const baseDir = dirPrefixPath !== undefined
          ? sink.resolveDirPath(dirPrefixPath)
          : sink.resolveDirWord(dirPrefixWord);
        if (!baseDir) {
          sink.markOpaque();
        } else {
          for (const uw of urlWords) {
            if (uw.built || uw.hasUnquotedGlob || uw.hasUnquotedBrace || /[*?[{]/.test(uw.value)) {
              sink.markOpaque();
              continue;
            }
            let fileName = '';
            try {
              const parsed = new URL(uw.value.includes('://') ? uw.value : `https://${uw.value}`);
              fileName = parsed.pathname.endsWith('/') ? 'index.html' : basename(parsed.pathname);
            } catch {
              fileName = '';
            }
            if (!fileName || fileName === '/' || fileName === '.' || fileName === '..') {
              sink.markOpaque();
            } else {
              sink.recordPath(join(baseDir, fileName), false);
            }
          }
        }
      }
    }
    return true;
  }

  if (prog === 'ssh' || prog === 'slogin' || prog === 'autossh') {
    for (let i = 0; i < rest.length; i += 1) {
      const w = rest[i]!;
      const a = w.value;
      if (a === '--' || !a.startsWith('-') || a === '-') break;
      if (w.built) {
        sink.markOpaque();
        continue;
      }
      if (a.startsWith('--')) continue;
      for (let j = 1; j < a.length; j += 1) {
        const ch = a[j]!;
        if (ch === 'E') {
          const attached = a.slice(j + 1);
          if (attached.length > 0) {
            sink.recordWord(makeSliceWord(w, attached, w.raw.slice(j + 1)));
          } else {
            const next = rest[i + 1];
            if (next) {
              sink.recordWord(next);
              i += 1;
            } else {
              sink.markOpaque();
            }
          }
          break;
        }
        if (SSH_VALUE_FLAG_CHARS.has(ch) || (prog === 'autossh' && ch === 'M')) {
          if (j === a.length - 1 && i + 1 < rest.length) i += 1;
          break;
        }
      }
    }
    return true;
  }

  if (prog === 'scp') {
    let afterDash = false;
    let isRecursive = false;
    const positionals: TWord[] = [];
    for (let i = 0; i < rest.length; i += 1) {
      const w = rest[i]!;
      const a = w.value;
      if (!afterDash && a === '--') { afterDash = true; continue; }
      if (!afterDash && a.startsWith('-') && a !== '-') {
        if (w.built) {
          sink.markOpaque();
          continue;
        }
        if (a.startsWith('--')) continue;
        for (let j = 1; j < a.length; j += 1) {
          const ch = a[j]!;
          if (ch === 'r') {
            isRecursive = true;
            continue;
          }
          if (ch === 'S' || ch === 'D') {
            sink.markOpaque();
          }
          if (SCP_SHORT_VALUE_FLAGS.has(ch)) {
            if (j === a.length - 1 && i + 1 < rest.length) i += 1;
            break;
          }
        }
        continue;
      }
      positionals.push(w);
    }
    if (positionals.length >= 2) {
      const dest = positionals[positionals.length - 1]!;
      const isRemoteDest = !dest.built && /^(?:(?:scp|sftp|ssh):\/\/|(?:[^/\s]+@)?\[[^\]]+\]:|[^/\s]+:)/i.test(dest.value);
      if (!isRemoteDest) {
        sink.recordWord(dest);
        if (isRecursive) {
          sink.markOpaque();
        } else if (!dest.built && !dest.hasUnquotedGlob) {
          const resolvedDest = sink.resolveDirWord(dest);
          const destIsDir = dest.value.endsWith('/') || dest.value === '.' || dest.value === '..' || positionals.length > 2
            || (resolvedDest !== undefined && sink.isExistingDir?.(resolvedDest) === true);
          if (destIsDir) {
            if (!resolvedDest) {
              sink.markOpaque();
            } else {
              for (const src of positionals.slice(0, -1)) {
                if (src.built || src.hasUnquotedGlob || /[*?[{]/.test(src.value)) {
                  sink.markOpaque();
                } else {
                  const cleanSrc = src.value.replace(/\/+$/, '');
                  const colonAt = cleanSrc.lastIndexOf(':');
                  const srcPath = colonAt >= 0 && !cleanSrc.slice(0, colonAt).includes('/') ? cleanSrc.slice(colonAt + 1) : cleanSrc;
                  const base = basename(srcPath);
                  if (base && base !== '.' && base !== '..') {
                    sink.recordPath(join(resolvedDest, base), false);
                  } else {
                    sink.markOpaque();
                  }
                }
              }
            }
          }
        }
      }
    }
    return true;
  }

  return false;
}
