import { basename, isAbsolute, join } from 'node:path';
import { matchLongOpt, SSH_VALUE_FLAGS } from './product-reach-paths.ts';

export const CURL_SHORT_VALUE_FLAGS: ReadonlySet<string> = new Set([
  'A', 'b', 'c', 'C', 'd', 'D', 'e', 'E', 'F', 'H', 'K', 'm', 'P', 'Q', 'r', 't', 'T', 'u', 'U', 'w', 'x', 'X', 'y', 'Y', 'z',
]);

export const CURL_SIDE_OUTPUT_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--dump-header', '--cookie-jar', '--etag-save', '--trace', '--trace-ascii', '--stderr', '--alt-svc', '--hsts', '--ssl-sessions', '--libcurl',
]);

export const WGET_SHORT_VALUE_FLAGS: ReadonlySet<string> = new Set([
  'o', 'a', 'i', 't', 'T', 'w', 'Q', 'l', 'A', 'R', 'D', 'I', 'X', 'U', 'e', 'B',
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
  '--output-file', '--append-output', '--input-file', '--base', '--config', '--execute',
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
  '--ftp-proxy', '--use-askpass',
]);

export const PATCH_SHORT_VALUE_FLAGS: ReadonlySet<string> = new Set([
  'B', 'D', 'F', 'g', 'i', 'p', 'V', 'Y', 'z',
]);

export const PATCH_LONG_VALUE_SPECS: ReadonlyArray<readonly [string, number]> = [
  ['--input', 4],
  ['--strip', 4],
  ['--fuzz', 4],
  ['--get', 3],
  ['--ifdef', 4],
  ['--prefix', 4],
  ['--suffix', 4],
  ['--version-control', 10],
  ['--basename-prefix', 5],
  ['--read-only', 5],
  ['--quoting-style', 4],
  ['--reject-format', 11],
];

export function matchCurlSideOutputLongOpt(arg: string): { readonly hasEq: boolean; readonly eqValue?: string | undefined } | null {
  const eqIdx = arg.indexOf('=');
  const name = eqIdx > 0 ? arg.slice(0, eqIdx) : arg;
  if (!CURL_SIDE_OUTPUT_LONG_FLAGS.has(name)) return null;
  return eqIdx > 0 ? { hasEq: true, eqValue: arg.slice(eqIdx + 1) } : { hasEq: false };
}

export function matchWgetSideOutputLongOpt(arg: string): { readonly hasEq: boolean; readonly eqValue?: string | undefined } | null {
  for (const [name, minLen] of WGET_SIDE_OUTPUT_LONG_SPECS) {
    const m = matchLongOpt(arg, name, minLen);
    if (m !== null) return m;
  }
  return null;
}

export interface FetchWriteDirectiveResult {
  readonly targets: ReadonlyArray<{ readonly value: string; readonly built: boolean }>;
  readonly outputDirs?: ReadonlyArray<{ readonly value: string; readonly built: boolean }>;
  readonly outputToStdout?: boolean;
  readonly hasExplicitOutput?: boolean;
  readonly failClosedReason?: string;
}

const CURL_WRITE_OUT_OUTPUT_RE = /%output\{(?:>>)?([^}]+)\}/gi;
const WGET_EXECUTE_FILE_KEYS: ReadonlySet<string> = new Set([
  'outputdocument', 'logfile', 'appendoutput', 'savecookies', 'hstsfile', 'rejectedlog', 'warcfile',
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

/**
 * Inspect a `wget -e` / `--execute` directive (`key = value`), normalizing the key
 * (stripping `-`/`_` and lowercasing like GNU Wget's `init.c`) and extracting file
 * write targets and directory prefixes. Fails closed on dynamic expansions (`built`).
 */
export function inspectWgetExecuteDirective(directive: string, built: boolean): FetchWriteDirectiveResult {
  if (built) {
    return { targets: [], failClosedReason: `dynamic wget --execute "${directive}"` };
  }
  const eqIdx = directive.indexOf('=');
  if (eqIdx <= 0) {
    return { targets: [] };
  }
  const normKey = directive.slice(0, eqIdx).trim().toLowerCase().replace(/[-_]/g, '');
  const rawVal = directive.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '').trim();
  if (!rawVal) {
    return { targets: [] };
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
      if (SSH_VALUE_FLAGS.has(ch) || (program === 'autossh' && ch === 'M')) {
        if (j === a.length - 1 && args[i + 1] !== undefined) {
          i += 1;
        }
        break;
      }
    }
  }
  return targets;
}
