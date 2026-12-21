import { matchLongOpt, SSH_VALUE_FLAGS } from './product-reach-paths.ts';

export const CURL_SHORT_VALUE_FLAGS: ReadonlySet<string> = new Set([
  'A', 'b', 'c', 'C', 'd', 'D', 'e', 'E', 'F', 'H', 'K', 'm', 'P', 'Q', 'r', 't', 'T', 'u', 'U', 'w', 'x', 'X', 'y', 'Y', 'z',
]);

export const CURL_SIDE_OUTPUT_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--dump-header', '--cookie-jar', '--etag-save', '--trace', '--trace-ascii', '--stderr', '--alt-svc', '--hsts', '--ssl-sessions',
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

const SSH_EXTRA_VALUE_FLAGS: ReadonlySet<string> = new Set(['F', 'J', 'o', 'P']);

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
      if (SSH_VALUE_FLAGS.has(ch) || SSH_EXTRA_VALUE_FLAGS.has(ch) || (program === 'autossh' && ch === 'M')) {
        if (j === a.length - 1 && args[i + 1] !== undefined) {
          i += 1;
        }
        break;
      }
    }
  }
  return targets;
}
