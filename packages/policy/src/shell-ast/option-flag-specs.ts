/**
 * Canonical option flag tables shared across policy AST analyzers (`fetch-write-flags.ts`,
 * `walk-paths.ts`, `product-reach-rules.ts`, `run-by-itself-mutation.ts`, `send-recipients.ts`,
 * `walk-inline.ts`, `product-reach-interpreters.ts`).
 *
 * Every option parser uses these sets with a `prevFlagCouldTakeValue` state machine so that
 * any unrecognized or GNU-abbreviated non-`=` option preceding `--` consumes `--` as its
 * value instead of prematurely terminating option parsing.
 */

import { decodeAnsiCBody, findAnsiCQuoteClose, lineContinuationLength } from './quoting.ts';

export type GlobHint = boolean | string;

export const CURL_SHORT_VALUE_FLAGS: ReadonlySet<string> = new Set([
  'A', 'b', 'c', 'C', 'd', 'D', 'e', 'E', 'F', 'H', 'K', 'm', 'o', 'P', 'Q', 'r', 't', 'T', 'u', 'U', 'w', 'x', 'X', 'y', 'Y', 'z',
]);

export const CURL_SAFE_BOOL_SHORT_CHARS: ReadonlySet<string> = new Set([
  'a', 'B', 'f', 'G', 'g', 'h', 'i', 'I', 'j', 'J', 'k', 'l', 'L', 'M', 'n', 'N', 'O', 'p', 'q', 'R', 's', 'S',
  'v', 'V', 'Z', '0', '1', '2', '3', '4', '6', '#', ':',
]);

export const CURL_SIDE_OUTPUT_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--dump-header', '--cookie-jar', '--etag-save', '--trace', '--trace-ascii', '--stderr', '--alt-svc', '--hsts', '--ssl-sessions', '--libcurl',
]);

export const CURL_LONG_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--output', '--output-dir', '--config', '--write-out',
  ...CURL_SIDE_OUTPUT_LONG_FLAGS,
  '--url', '--url-query', '--request', '--header', '--data', '--data-raw', '--data-binary', '--data-urlencode', '--data-ascii',
  '--json', '--form', '--form-string', '--user', '--user-agent', '--referer', '--proxy', '--proxy-user',
  '--cookie', '--max-time', '--connect-timeout', '--retry', '--retry-delay', '--retry-max-time', '--resolve', '--connect-to', '--interface',
  '--cacert', '--capath', '--cert', '--cert-type', '--key', '--key-type', '--unix-socket', '--abstract-unix-socket', '--upload-file', '--range',
  '--trace-config', '--variable', '--oauth2-bearer', '--time-cond', '--limit-rate', '--speed-limit', '--speed-time',
  '--max-filesize', '--dns-servers', '--continue-at', '--ftp-port', '--quote', '--telnet-option',
  '--doh-url', '--aws-sigv4', '--ciphers', '--create-file-mode', '--crlfile', '--curves', '--delegation',
  '--dns-interface', '--dns-ipv4-addr', '--dns-ipv6-addr', '--ech', '--egd-file', '--engine', '--etag-compare',
  '--expect100-timeout', '--ftp-account', '--ftp-alternative-to-user', '--ftp-method', '--ftp-ssl-ccc-mode',
  '--happy-eyeballs-timeout-ms', '--haproxy-clientip', '--hostpubmd5', '--hostpubsha256', '--ip-tos', '--ipfs-gateway',
  '--keepalive-cnt', '--keepalive-time', '--knownhosts', '--krb', '--local-port', '--login-options',
  '--mail-auth', '--mail-from', '--mail-rcpt', '--max-redirs', '--netrc-file', '--noproxy',
  '--parallel-max', '--parallel-max-host', '--pass', '--pinnedpubkey', '--preproxy', '--proto', '--proto-default', '--proto-redir',
  '--proxy-cacert', '--proxy-capath', '--proxy-cert', '--proxy-cert-type', '--proxy-ciphers', '--proxy-crlfile', '--proxy-header',
  '--proxy-key', '--proxy-key-type', '--proxy-pass', '--proxy-pinnedpubkey', '--proxy-service-name', '--proxy-tls13-ciphers',
  '--proxy-tlsauthtype', '--proxy-tlspassword', '--proxy-tlsuser', '--proxy1.0', '--pubkey', '--random-file', '--rate', '--request-target',
  '--sasl-authzid', '--service-name', '--sigalgs', '--socks4', '--socks4a', '--socks5', '--socks5-gssapi-service', '--socks5-hostname',
  '--tftp-blksize', '--tls-max', '--tls13-ciphers', '--tlsauthtype', '--tlspassword', '--tlsuser',
  '--upload-flags', '--vlan-priority',
]);

export const CURL_SAFE_BOOL_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--anyauth', '--append', '--basic', '--ca-native', '--cert-status', '--compressed', '--compressed-ssh', '--create-dirs', '--crlf',
  '--digest', '--disable', '--disable-eprt', '--disable-epsv', '--disallow-username-in-url', '--doh-cert-status', '--doh-insecure',
  '--fail', '--fail-early', '--fail-with-body', '--false-start', '--ftp-create-dirs', '--ftp-pasv', '--ftp-pret', '--ftp-skip-pasv-ip',
  '--ftp-ssl-ccc', '--ftp-ssl-control', '--get', '--globoff', '--haproxy-protocol', '--head', '--help', '--http0.9', '--http1.0',
  '--http1.1', '--http2', '--http2-prior-knowledge', '--http3', '--http3-only', '--ignore-content-length', '--include', '--insecure',
  '--ipv4', '--ipv6', '--junk-session-cookies', '--list-only', '--location', '--location-trusted', '--mail-rcpt-allowfails', '--manual',
  '--metalink', '--mptcp', '--negotiate', '--netrc', '--netrc-optional', '--next', '--ntlm', '--ntlm-wb', '--parallel', '--parallel-immediate',
  '--path-as-is', '--post301', '--post302', '--post303', '--progress-bar', '--proxy-anyauth', '--proxy-basic', '--proxy-digest',
  '--proxy-http2', '--proxy-insecure', '--proxy-negotiate', '--proxy-ntlm', '--proxy-ssl-allow-beast', '--proxy-ssl-auto-client-cert',
  '--proxy-tlsv1', '--proxytunnel', '--raw', '--remote-header-name', '--remote-name', '--remote-name-all', '--remote-time',
  '--remove-on-error', '--retry-all-errors', '--retry-connrefused', '--sasl-ir', '--show-error', '--show-headers', '--silent',
  '--socks5-basic', '--socks5-gssapi', '--socks5-gssapi-nec', '--ssl', '--ssl-allow-beast', '--ssl-auto-client-cert',
  '--ssl-no-revoke', '--ssl-reqd', '--ssl-revoke-best-effort', '--styled-output', '--suppress-connect-headers', '--tcp-fastopen',
  '--tcp-nodelay', '--tftp-no-options', '--tlsv1', '--tlsv1.0', '--tlsv1.1', '--tlsv1.2', '--tlsv1.3', '--tr-encoding',
  '--trace-ids', '--trace-time', '--use-ascii', '--verbose', '--version', '--xattr',
]);

export const WGET_SHORT_VALUE_FLAGS: ReadonlySet<string> = new Set([
  'o', 'a', 'i', 't', 'T', 'w', 'Q', 'l', 'A', 'R', 'D', 'I', 'X', 'U', 'e', 'B', 'O', 'P',
]);

export const WGET_SAFE_BOOL_SHORT_CHARS: ReadonlySet<string> = new Set([
  'V', 'h', 'b', 'd', 'q', 'v', 'F', 'c', 'S', 'N', '4', '6', 'E', 'k', 'K', 'm', 'n', 'r', 'H', 'L',
]);

export const WGET_SAFE_NO_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--no-verbose', '--no-clobber', '--no-directories', '--no-host-directories', '--no-parent',
  '--no-check-certificate', '--no-cookies', '--no-cache', '--no-dns-cache', '--no-http-keep-alive',
  '--no-if-modified-since', '--no-iri', '--no-netrc', '--no-passive-ftp', '--no-proxy',
  '--no-remove-listing', '--no-timestamping', '--no-use-server-timestamps', '--no-warc-compression',
  '--no-warc-digests', '--no-warc-keep-log', '--no-glob', '--no-config', '--no-hsts', '--no-xattr',
  '--no-show-progress', '--no-strict-comments', '--no-content-disposition', '--no-trust-server-names',
  '--no-adjust-extension', '--no-backup-converted', '--no-convert-links', '--no-delete-after',
  '--no-force-directories', '--no-page-requisites', '--no-recursive', '--no-relative',
  '--no-span-hosts', '--no-verbose', '--no-spider',
]);

export const WGET_SAFE_BOOL_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--version', '--help', '--background', '--debug', '--quiet', '--verbose', '--force-html', '--continue',
  '--server-response', '--spider', '--timestamping', '--retry-connrefused', '--inet4-only', '--inet6-only',
  '--force-directories', '--protocol-directories', '--keep-session-cookies', '--ignore-length', '--recursive',
  '--delete-after', '--convert-links', '--convert-file-only', '--backup-converted', '--mirror',
  '--strict-comments', '--span-hosts', '--relative', '--trust-server-names', '--content-disposition',
  '--content-on-error', '--auth-no-challenge', '--adjust-extension', '--save-headers', '--show-progress',
  '--unlink', '--xattr', '--ask-password', '--ignore-case', '--follow-ftp', '--preserve-permissions',
  '--retr-symlinks', '--warc-cdx', '--proxy',
  ...WGET_SAFE_NO_LONG_FLAGS,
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
  '--retry-on-http-error', '--report-speed', '--backups', '--https-proxy', '--http-proxy',
  '--ftp-proxy', '--max-redirect',
]);

export const SORT_SHORT_VALUE_CHARS: ReadonlySet<string> = new Set(['k', 't', 'S', 'T', 'o']);
export const SORT_SAFE_BOOL_SHORT_CHARS: ReadonlySet<string> = new Set([
  'b', 'c', 'C', 'd', 'f', 'g', 'h', 'i', 'm', 'M', 'n', 'r', 'R', 's', 'u', 'V', 'z',
]);
export const SORT_LONG_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--key', '--field-separator', '--buffer-size', '--temporary-directory', '--output',
  '--compress-program', '--random-source', '--batch-size', '--files0-from', '--sort', '--parallel',
]);
export const SORT_SAFE_BOOL_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--ignore-leading-blanks', '--dictionary-order', '--ignore-case', '--general-numeric-sort',
  '--ignore-nonprinting', '--month-sort', '--human-numeric-sort', '--numeric-sort', '--random-sort',
  '--reverse', '--version-sort', '--check', '--merge', '--stable', '--unique', '--zero-terminated',
  '--debug', '--help', '--version',
]);

export const DU_SHORT_VALUE_CHARS: ReadonlySet<string> = new Set(['B', 'd', 't', 'X']);
export const DU_SAFE_BOOL_SHORT_CHARS: ReadonlySet<string> = new Set([
  '0', 'a', 'b', 'c', 'D', 'h', 'H', 'k', 'l', 'L', 'm', 'P', 's', 'S', 'x',
]);
export const DU_LONG_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--block-size', '--max-depth', '--threshold', '--exclude', '--exclude-from', '--files0-from', '--time-style',
]);
export const DU_SAFE_BOOL_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--null', '--all', '--apparent-size', '--bytes', '--total', '--dereference-args', '--human-readable',
  '--inodes', '--count-links', '--dereference', '--no-dereference', '--separate-dirs', '--si', '--summarize',
  '--one-file-system', '--help', '--version',
]);

export const WC_SHORT_VALUE_CHARS: ReadonlySet<string> = new Set([]);
export const WC_SAFE_BOOL_SHORT_CHARS: ReadonlySet<string> = new Set(['c', 'm', 'l', 'L', 'w']);
export const WC_LONG_VALUE_FLAGS: ReadonlySet<string> = new Set(['--files0-from', '--total']);
export const WC_SAFE_BOOL_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--bytes', '--chars', '--lines', '--max-line-length', '--words', '--help', '--version',
]);

export const CPIO_SHORT_VALUE_CHARS: ReadonlySet<string> = new Set([
  'C', 'D', 'E', 'F', 'H', 'I', 'M', 'O', 'R',
]);
export const CPIO_SAFE_BOOL_SHORT_CHARS: ReadonlySet<string> = new Set([
  '0', 'a', 'A', 'b', 'B', 'c', 'd', 'f', 'i', 'k', 'l', 'L', 'm', 'n', 'r', 's', 'S', 't', 'u', 'v', 'V',
]);
export const CPIO_LONG_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--block-size', '--io-size', '--directory', '--pattern-file', '--file', '--format',
  '--message', '--owner', '--rsh-command',
]);
export const CPIO_SAFE_BOOL_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--extract', '--list', '--null', '--reset-access-time', '--append', '--swap', '--make-directories',
  '--nonmatching', '--link', '--dereference', '--preserve-modification-time', '--numeric-uid-gid',
  '--rename', '--swap-bytes', '--swap-halfwords', '--unconditional', '--verbose', '--dot',
  '--no-absolute-filenames', '--no-preserve-owner', '--only-verify-crc', '--quiet', '--sparse',
  '--to-stdout', '--force-local', '--help', '--version',
]);

export const ZIP_SHORT_VALUE_CHARS: ReadonlySet<string> = new Set(['b', 'n', 'O', 'P', 't', 'x', 'i']);
export const ZIP_SAFE_BOOL_SHORT_CHARS: ReadonlySet<string> = new Set([
  '0', '1', '2', '3', '4', '5', '6', '7', '8', '9',
  'A', 'c', 'd', 'D', 'e', 'f', 'F', 'g', 'h', 'j', 'J', 'k', 'l', 'L', 'm', 'o', 'q', 'r', 'R', 'S', 'T', 'u', 'v', 'X', 'y', 'z',
]);
export const ZIP_SAFE_BOOL_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--quiet', '--verbose', '--recurse-paths', '--junk-paths', '--move', '--update', '--freshen',
  '--delete', '--test', '--symlinks', '--no-dir-entries', '--help', '--version',
]);

export const PATCH_SHORT_VALUE_FLAGS: ReadonlySet<string> = new Set([
  'B', 'D', 'F', 'g', 'i', 'p', 'V', 'Y', 'z',
]);
export const PATCH_ALL_SHORT_VALUE_CHARS: ReadonlySet<string> = new Set([
  ...PATCH_SHORT_VALUE_FLAGS, 'd', 'o', 'r',
]);
export const PATCH_SAFE_BOOL_SHORT_CHARS: ReadonlySet<string> = new Set([
  'b', 'c', 'C', 'e', 'E', 'f', 'l', 'n', 'N', 'R', 's', 't', 'T', 'u', 'v', 'Z',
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
export const PATCH_SAFE_BOOL_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--backup', '--backup-if-mismatch', '--no-backup-if-mismatch', '--binary', '--context', '--dry-run',
  '--ed', '--remove-empty-files', '--force', '--ignore-whitespace', '--merge', '--normal', '--forward',
  '--posix', '--reverse', '--quiet', '--silent', '--batch', '--set-time', '--unified', '--verbose',
  '--version', '--set-utc', '--help',
]);

export const BUN_DENO_BENIGN_SUB_BOOL_FLAGS: ReadonlySet<string> = new Set([
  '--watch', '--only', '--todo', '--coverage', '--silent', '--quiet', '--all', '--no-check',
  '--check', '--doc', '--allow-all', '-A', '--allow-read', '--allow-write', '--allow-net',
  '--allow-env', '--allow-run', '--help', '-h', '--version', '-V', '--dots', '--smol',
  '--minify', '--splitting', '--compile', '--production', '--frozen-lockfile', '--dry-run',
  '--yarn', '--no-save', '--force', '--global', '-g', '-D', '--dev', '--optional', '--peer',
  '--exact', '-E', '--bail', '--verbose',
]);

export const BUN_DENO_BENIGN_SUB_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-t', '--test-name-pattern', '--timeout', '--filter', '--reporter', '--reporter-outfile',
  '--import-map', '--lock', '--seed', '--max-concurrency', '--concurrency', '--rerun-each',
  '--coverage-reporter', '--coverage-dir', '--outdir', '--outfile', '--target', '--format',
  '--sourcemap', '--external', '--root', '--public-path', '--naming', '--entry-naming',
  '--chunk-naming', '--asset-naming', '--define', '--drop', '--env', '--conditions',
  '--tsconfig-override', '--registry', '--backend', '--cache-dir',
]);

/**
 * Strict allowlist of read-only boolean `git` flags that NEVER consume a following
 * separate-word argument. Any `--flag` (without `=`) or short flag outside these sets
 * may consume a following `--` as its option value rather than ending option parsing.
 */
export const GIT_READONLY_SAFE_BOOL_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--oneline', '--stat', '--graph', '--decorate', '--no-decorate', '--all', '--patch',
  '--name-only', '--name-status', '--cached', '--staged', '--short', '--porcelain',
  '--no-pager', '--paginate', '--no-color', '--color', '--reverse', '--first-parent',
  '--merges', '--no-merges', '--abbrev-commit', '--no-abbrev-commit', '--follow',
  '--numstat', '--shortstat', '--summary', '--raw', '--no-patch', '--quiet', '--verbose',
  '--tags', '--branches', '--remotes', '--notes', '--no-notes', '--full-history',
  '--simplify-by-decoration', '--left-right', '--cherry-pick', '--cherry-mark', '--boundary',
  '--parents', '--children', '--dense', '--sparse', '--topo-order', '--date-order',
  '--author-date-order', '--ignore-all-space', '--ignore-space-change',
  '--ignore-space-at-eol', '--ignore-blank-lines', '--word-diff', '--check', '--exit-code',
  '--no-index', '--no-renames', '--find-renames', '--find-copies', '--break-rewrites',
  '--irreversible-delete', '--cc', '--show-current', '--list', '--branch',
  '--no-ext-diff', '--no-textconv', '--full-diff', '--pickaxe-all', '--pickaxe-regex',
  '--patch-with-stat', '--patch-with-raw', '--show-toplevel', '--is-inside-work-tree',
  '--is-bare-repository', '--abbrev-ref', '--verify', '--symbolic', '--symbolic-full-name',
]);

export const GIT_READONLY_SAFE_BOOL_SHORT_CHARS: ReadonlySet<string> = new Set([
  'p', 's', 'q', 'v', 'w', 'b', 'M', 'B', 'D', 'a', 'r',
]);

export const RSYNC_VALUE_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--exclude', '--include', '--filter', '--exclude-from', '--include-from',
  '--compare-dest', '--copy-dest', '--link-dest', '--temp-dir', '--backup-dir', '--suffix',
  '--bwlimit', '--timeout', '--contimeout', '--address', '--port', '--sockopts', '--outbuf',
  '--iconv', '--chmod', '--chown', '--usermap', '--groupmap', '--out-format', '--log-file',
  '--log-file-format', '--password-file', '--early-input', '--write-batch', '--only-write-batch',
  '--read-batch', '--protocol', '--checksum-choice', '--compress-choice', '--compress-level',
  '--skip-compress', '--max-size', '--min-size', '--max-delete', '--max-alloc', '--partial-dir',
  '--info', '--debug', '--config', '--dparam', '--modify-window', '--block-size',
  '--remote-option', '--copy-as', '--stop-after', '--stop-at', '--stderr',
]);
export const RSYNC_BOOL_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--archive', '--verbose', '--quiet', '--checksum', '--recursive', '--relative', '--no-relative',
  '--no-implied-dirs', '--backup', '--update', '--inplace', '--append', '--append-verify',
  '--dirs', '--links', '--copy-links', '--copy-unsafe-links', '--safe-links', '--munge-links',
  '--copy-dirlinks', '--keep-dirlinks', '--hard-links', '--perms', '--executability', '--acls',
  '--xattrs', '--owner', '--group', '--devices', '--specials', '--times', '--atimes', '--crtimes',
  '--omit-dir-times', '--omit-link-times', '--super', '--fake-super', '--sparse', '--preallocate',
  '--dry-run', '--whole-file', '--no-whole-file', '--one-file-system', '--existing',
  '--ignore-existing', '--remove-source-files', '--del', '--delete', '--delete-before',
  '--delete-during', '--delete-delay', '--delete-after', '--delete-excluded', '--ignore-missing-args',
  '--delete-missing-args', '--ignore-errors', '--force', '--partial', '--delay-updates',
  '--prune-empty-dirs', '--numeric-ids', '--ignore-times', '--size-only', '--compress',
  '--cvs-exclude', '--from0', '--protect-args', '--secluded-args', '--no-secluded-args',
  '--blocking-io', '--no-blocking-io', '--stats', '--8-bit-output', '--human-readable',
  '--progress', '--itemize-changes', '--list-only', '--ipv4', '--ipv6', '--version', '--help',
  '--fsync', '--open-noatime', '--fuzzy', '--mkpath', '--old-args',
]);
export const RSYNC_BOOL_SHORT_CHARS: ReadonlySet<string> = new Set([
  'a', 'v', 'q', 'c', 'r', 'R', 'b', 'u', 'd', 'l', 'L', 'k', 'K', 'H', 'p', 'E', 'A', 'X',
  'o', 'g', 't', 'O', 'J', 'D', 'S', 'n', 'W', 'x', 'z', 'C', 'F', 'i', 's', '0', '4', '6',
  '8', 'h', 'P', 'I', 'm', 'U', 'y', 'V',
]);

const POSIX_CLASS_MATCHES_PUNCT: ReadonlySet<string> = new Set([
  'punct', 'graph', 'print', 'ascii',
]);
const POSIX_CLASS_NO_PUNCT: ReadonlySet<string> = new Set([
  'alnum', 'alpha', 'blank', 'cntrl', 'digit', 'lower', 'space', 'upper', 'xdigit', 'word',
]);

type GlobBracketElement =
  | { readonly kind: 'char'; readonly ch: string; readonly quoted: boolean }
  | { readonly kind: 'class'; readonly marker: ':' | '.' | '='; readonly inner: string };

/**
 * Return true when an unquoted POSIX shell glob pattern `raw` could expand to a pathname
 * beginning with `targetChar` (`'-'` for CLI flags, `'@'` for `@listfile` operands, or `'+'`
 * for `vim`/`nvim` Ex commands).
 *
 * Inspects the first effective element of `raw` with full POSIX/Bash quote & backslash awareness:
 * - Skips leading line continuations and empty quotes (`''`, `""`, `$''`).
 * - Unquoted `*`, `?`, or Bash extglob `@(` / `+(` / `!(` / `*(` / `?(` -> conservatively returns `true`.
 * - Unquoted bracket expression `[...]` (with `!`/`^` negation, leading `]`, POSIX classes like
 *   `[:punct:]`, collating symbols `[.name.]`, equivalence classes `[=name=]`, ASCII ranges `a-z`,
 *   and quoted/escaped characters such as `\]`, `"]"`, `']'`, `\-`, `"-"`, `'-'`, `$'...'`) ->
 *   returns `true` iff `targetChar` could be matched, failing closed (`true`) on unclosed/ambiguous
 *   brackets, named collating/equivalence classes, or quote-removed unmatched trailing `]` tokens
 *   such as `[a]-]rf`.
 * - Fixed literal character `c` -> returns `c === targetChar` (so `src/*.ts`, `./*.json`, `foo?.txt`,
 *   `[a-z]*.ts`, `[0-9]*`, `[a-z][0-9].ts` return `false`, eliminating false positives on benign path globs).
 */
export function globCanMatchLeadingChar(raw: string, targetChar: '-' | '@' | '+'): boolean {
  if (!raw) return false;

  // Skip leading line continuations and empty quotes (`''`, `""`, `$''`) to find the first effective element.
  let pos = 0;
  let firstChar: string | undefined;
  let firstIsUnquoted = false;
  while (pos < raw.length) {
    const cont = lineContinuationLength(raw, pos);
    if (cont > 0) {
      pos += cont;
      continue;
    }
    const ch = raw[pos]!;
    if (ch === '\\' && pos + 1 < raw.length) {
      firstChar = raw[pos + 1]!;
      firstIsUnquoted = false;
      break;
    }
    if (ch === "'") {
      const close = raw.indexOf("'", pos + 1);
      if (close < 0) return true;
      if (close === pos + 1) {
        pos = close + 1;
        continue;
      }
      firstChar = raw[pos + 1]!;
      firstIsUnquoted = false;
      break;
    }
    if (ch === '"') {
      let di = pos + 1;
      let foundChar: string | undefined;
      while (di < raw.length && raw[di] !== '"') {
        const dcont = lineContinuationLength(raw, di);
        if (dcont > 0) {
          di += dcont;
          continue;
        }
        const dch = raw[di]!;
        if (dch === '$' || dch === '`') return true;
        if (dch === '\\' && di + 1 < raw.length) {
          const next = raw[di + 1]!;
          foundChar = next === '$' || next === '`' || next === '"' || next === '\\' ? next : '\\';
          break;
        }
        foundChar = dch;
        break;
      }
      if (foundChar !== undefined) {
        firstChar = foundChar;
        firstIsUnquoted = false;
        break;
      }
      if (di >= raw.length) return true;
      pos = di + 1;
      continue;
    }
    if (ch === '$' && raw[pos + 1] === "'") {
      const close = findAnsiCQuoteClose(raw, pos + 2);
      if (close < 0) return true;
      const decoded = decodeAnsiCBody(raw.slice(pos + 2, close));
      if (decoded.length === 0) {
        pos = close + 1;
        continue;
      }
      firstChar = decoded[0]!;
      firstIsUnquoted = false;
      break;
    }
    if (ch === '$' && raw[pos + 1] === '"') {
      pos += 1;
      continue;
    }
    firstChar = ch;
    firstIsUnquoted = true;
    break;
  }

  if (firstChar === undefined) return false;
  if (!firstIsUnquoted) return firstChar === targetChar;
  if (firstChar === targetChar) return true;
  if (firstChar === '*' || firstChar === '?') return true;
  if ((firstChar === '@' || firstChar === '+' || firstChar === '!') && raw[pos + 1] === '(') return true;
  if (firstChar !== '[') return false;

  let i = pos + 1;
  while (i < raw.length) {
    const cont = lineContinuationLength(raw, i);
    if (cont > 0) {
      i += cont;
      continue;
    }
    break;
  }
  let negated = false;
  if (raw[i] === '!' || raw[i] === '^') {
    negated = true;
    i += 1;
  }

  const elements: GlobBracketElement[] = [];
  let closeIdx = -1;
  while (i < raw.length) {
    const cont = lineContinuationLength(raw, i);
    if (cont > 0) {
      i += cont;
      continue;
    }
    const ch = raw[i]!;
    if (ch === ']' && elements.length > 0) {
      closeIdx = i;
      break;
    }
    if (ch === '\\' && i + 1 < raw.length) {
      elements.push({ kind: 'char', ch: raw[i + 1]!, quoted: true });
      i += 2;
      continue;
    }
    if (ch === "'") {
      const close = raw.indexOf("'", i + 1);
      if (close < 0) return true;
      for (let q = i + 1; q < close; q += 1) {
        elements.push({ kind: 'char', ch: raw[q]!, quoted: true });
      }
      i = close + 1;
      continue;
    }
    if (ch === '"') {
      let di = i + 1;
      while (di < raw.length && raw[di] !== '"') {
        const dcont = lineContinuationLength(raw, di);
        if (dcont > 0) {
          di += dcont;
          continue;
        }
        const dch = raw[di]!;
        if (dch === '$' || dch === '`') return true;
        if (dch === '\\' && di + 1 < raw.length) {
          const next = raw[di + 1]!;
          if (next === '$' || next === '`' || next === '"' || next === '\\') {
            elements.push({ kind: 'char', ch: next, quoted: true });
          } else {
            elements.push({ kind: 'char', ch: '\\', quoted: true });
            elements.push({ kind: 'char', ch: next, quoted: true });
          }
          di += 2;
          continue;
        }
        elements.push({ kind: 'char', ch: dch, quoted: true });
        di += 1;
      }
      if (di >= raw.length) return true;
      i = di + 1;
      continue;
    }
    if (ch === '$' && raw[i + 1] === "'") {
      const close = findAnsiCQuoteClose(raw, i + 2);
      if (close < 0) return true;
      const decoded = decodeAnsiCBody(raw.slice(i + 2, close));
      for (let q = 0; q < decoded.length; q += 1) {
        elements.push({ kind: 'char', ch: decoded[q]!, quoted: true });
      }
      i = close + 1;
      continue;
    }
    if (ch === '$' && raw[i + 1] === '"') {
      i += 1;
      continue;
    }
    if (ch === '$' || ch === '`') {
      return true;
    }
    if (ch === '[' && (raw[i + 1] === ':' || raw[i + 1] === '.' || raw[i + 1] === '=')) {
      const marker = raw[i + 1] as ':' | '.' | '=';
      const endPos = raw.indexOf(`${marker}]`, i + 2);
      if (endPos >= 0) {
        const inner = raw.slice(i + 2, endPos);
        const hasLaterClose = raw.indexOf(']', endPos + 2) >= 0;
        if (hasLaterClose) {
          if (marker === ':') {
            const lower = inner.toLowerCase();
            if (!POSIX_CLASS_MATCHES_PUNCT.has(lower) && !POSIX_CLASS_NO_PUNCT.has(lower)) {
              // Unknown POSIX character class: fail closed regardless of negation.
              return true;
            }
          }
          elements.push({ kind: 'class', marker, inner });
          i = endPos + 2;
          continue;
        }
      }
    }
    elements.push({ kind: 'char', ch, quoted: false });
    i += 1;
  }
  // Fail closed on unclosed/ambiguous bracket expressions when `hasUnquotedGlob` is true.
  if (closeIdx < 0) return true;

  // Defense-in-depth for callers passing quote-removed strings (e.g. `[a]-]rf` from `[a\]-]rf`):
  // if an unmatched `]` appears after `closeIdx` before any subsequent `[`, the first `]` may have
  // been escaped/quoted in the original shell token, so fail closed when the intervening span could
  // match `targetChar` (contains `targetChar`, `-` range, POSIX class marker, or bracket is negated).
  const tail = raw.slice(closeIdx + 1);
  const nextClose = tail.indexOf(']');
  if (nextClose >= 0) {
    const nextOpen = tail.indexOf('[');
    if (nextOpen < 0 || nextClose < nextOpen) {
      const between = tail.slice(0, nextClose);
      if (
        between.includes(targetChar)
        || between.includes('-')
        || between.includes('[:')
        || between.includes('[.')
        || between.includes('[=')
        || (negated && between.length > 0)
      ) {
        return true;
      }
    }
  }

  const targetCode = targetChar.charCodeAt(0);
  let matched = false;
  let k = 0;
  while (k < elements.length) {
    const el = elements[k]!;
    if (el.kind === 'class') {
      if (el.marker === ':') {
        const lower = el.inner.toLowerCase();
        if (POSIX_CLASS_MATCHES_PUNCT.has(lower)) {
          matched = true;
        } else if (!POSIX_CLASS_NO_PUNCT.has(lower)) {
          return true;
        }
      } else {
        // Collating symbols `[.name.]` and equivalence classes `[=name=]`:
        // Named symbols like `[.hyphen.]`, `[.commercial-at.]`, `[.plus-sign.]`, `[=hyphen=]`
        // can expand to `targetChar` in glibc/POSIX fnmatch. Fail closed unless single literal non-target char.
        const nextEl = elements[k + 1];
        const startsRange =
          k + 2 < elements.length && nextEl?.kind === 'char' && nextEl.ch === '-' && !nextEl.quoted;
        if (negated || startsRange || el.inner.length !== 1 || el.inner === targetChar) {
          return true;
        }
      }
      k += 1;
      continue;
    }
    const nextEl = elements[k + 1];
    if (k + 2 < elements.length && nextEl?.kind === 'char' && nextEl.ch === '-' && !nextEl.quoted) {
      const hiEl = elements[k + 2]!;
      if (hiEl.kind !== 'char') {
        return true;
      }
      const lo = el.ch.charCodeAt(0);
      const hi = hiEl.ch.charCodeAt(0);
      if (lo <= hi && targetCode >= lo && targetCode <= hi) {
        matched = true;
      }
      k += 3;
      continue;
    }
    if (el.ch === targetChar) {
      matched = true;
    }
    k += 1;
  }
  return negated ? !matched : matched;
}

function dynamicWordStaticPrefix(value: string): string | undefined {
  const unquoted = value.replace(/^["']+/, '');
  if (!unquoted) return '';
  for (let i = 0; i < unquoted.length; i += 1) {
    const ch = unquoted[i]!;
    if (ch === '$' || ch === '`' || ch === '\\') {
      return unquoted.slice(0, i);
    }
  }
  // Synthetic `built: true` tokens with no shell expansion markers (e.g. `xargs -I{}`,
  // `find -exec {}`, `<xargs-stdin>`) can expand to arbitrary option or list-file strings.
  return undefined;
}

/**
 * Return true when a dynamically built shell word (`built === true`) OR an unquoted POSIX glob
 * (`hasUnquotedGlob` truthy — either `true` or the raw shell token string `word.raw`) could
 * expand to a CLI flag starting with `-` (e.g. `"$F"`, `"-$F"`, `$(echo -K)`, `<xargs-stdin>`,
 * `{}`, `[-][K]`, `[-]-hard`, `[!a]K`, `[[:punct:]]K`, `[a\]-]rf`, `[[.hyphen.]]rf`, `?K`, `*`),
 * while returning false for fixed non-flag prefixes (e.g. `"https://api.example.com/$ID"`,
 * `"./data/$FILE"`, `"/tmp/$FILE"`, `src/*.ts`, `./*.json`, `[a-z]*.ts`, `[0-9]*`).
 */
export function canDynamicWordBeFlag(value: string, built: boolean, hasUnquotedGlob: GlobHint = false): boolean {
  if (built) {
    const prefix = dynamicWordStaticPrefix(value);
    if (prefix === undefined || prefix === '' || prefix.startsWith('-')) return true;
  }
  if (hasUnquotedGlob && globCanMatchLeadingChar(typeof hasUnquotedGlob === 'string' ? hasUnquotedGlob : value, '-')) {
    return true;
  }
  return false;
}

/**
 * Return true when a dynamically built shell word (`built === true`) OR an unquoted POSIX glob
 * (`hasUnquotedGlob` truthy) could expand to an `@listfile` operand (e.g. `"$F"`, `"@$F"`,
 * `$(echo @list)`, `<xargs-stdin>`, `{}`, `[@]list.txt`, `[a\]@]list`, `[[.commercial-at.]]list`, `?list.txt`),
 * while returning false for fixed non-`@` prefixes (e.g. `"./data/$FILE"`, `"out-$ID.7z"`, `src/*.txt`, `[a-z]*.txt`).
 */
export function canDynamicWordBeAtList(value: string, built: boolean, hasUnquotedGlob: GlobHint = false): boolean {
  if (built) {
    const prefix = dynamicWordStaticPrefix(value);
    if (prefix === undefined || prefix === '' || prefix.startsWith('@')) return true;
  }
  if (hasUnquotedGlob && globCanMatchLeadingChar(typeof hasUnquotedGlob === 'string' ? hasUnquotedGlob : value, '@')) {
    return true;
  }
  return false;
}

/**
 * Return true when a dynamically built shell word (`built === true`) OR an unquoted POSIX glob
 * (`hasUnquotedGlob` truthy) could expand to a `vim`/`nvim`/`ex` leading `+` Ex command
 * (e.g. `"[+]!sh"`, `"[a\]+]!id"`, `"[[.plus-sign.]]!id"`, `"?+!sh"`, `"*!sh"`, `"$CMD"`, `"+$CMD"`),
 * while returning false for benign path globs (`src/*.ts`, `[a-z]*.ts`, `[0-9]*.log`).
 */
export function canDynamicWordBePlusCmd(value: string, built: boolean, hasUnquotedGlob: GlobHint = false): boolean {
  if (built) {
    const prefix = dynamicWordStaticPrefix(value);
    if (prefix === undefined || prefix === '' || prefix.startsWith('+')) return true;
  }
  if (hasUnquotedGlob && globCanMatchLeadingChar(typeof hasUnquotedGlob === 'string' ? hasUnquotedGlob : value, '+')) {
    return true;
  }
  return false;
}
