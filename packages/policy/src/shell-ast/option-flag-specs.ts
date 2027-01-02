/**
 * Canonical option flag tables shared across policy AST analyzers (`fetch-write-flags.ts`,
 * `walk-paths.ts`, `product-reach-rules.ts`, `autorun-mutation.ts`, `walk-inline.ts`,
 * `product-reach-interpreters.ts`).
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

/** Options of Node that take no value, or only one behind `=`. */
export const NODE_BOOL_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--abort-on-uncaught-exception', '--allow-addons', '--allow-child-process', '--allow-inspector', '--allow-natives-syntax',
  '--allow-net', '--allow-wasi', '--allow-worker', '--build-snapshot', '--check', '--cpu-prof',
  '--disallow-code-generation-from-strings', '--enable-fips', '--enable-network-family-autoselection', '--enable-source-maps',
  '--entry-url', '--experimental-addon-modules', '--experimental-async-context-frame', '--experimental-default-config-file',
  '--experimental-detect-module', '--experimental-eventsource', '--experimental-global-navigator', '--experimental-import-meta-resolve',
  '--experimental-inspector-network-resource', '--experimental-json-modules', '--experimental-network-inspection',
  '--experimental-permission', '--experimental-print-required-tla', '--experimental-quic', '--experimental-repl-await',
  '--experimental-require-module', '--experimental-shadow-realm', '--experimental-sqlite', '--experimental-storage-inspection',
  '--experimental-strip-types', '--experimental-test-coverage', '--experimental-test-module-mocks', '--experimental-test-snapshots',
  '--experimental-transform-types', '--experimental-vm-modules', '--experimental-wasi-unstable-preview1',
  '--experimental-wasm-modules', '--experimental-webstorage', '--experimental-websocket', '--experimental-worker-inspection',
  '--expose-gc', '--force-context-aware', '--force-fips', '--force-node-api-uncaught-exceptions-policy', '--frozen-intrinsics',
  '--heap-prof', '--help', '--insecure-http-parser', '--inspect', '--inspect-brk', '--inspect-wait', '--jitless', '--node-memory-debug',
  '--node-snapshot', '--openssl-legacy-provider', '--openssl-shared-config', '--pending-deprecation', '--perf-basic-prof',
  '--perf-prof', '--permission', '--permission-audit', '--preserve-symlinks', '--preserve-symlinks-main', '--prof', '--prof-process',
  '--report-compact', '--report-exclude-env', '--report-exclude-network', '--report-on-fatalerror', '--report-on-signal',
  '--report-uncaught-exception', '--strip-types', '--test', '--test-force-exit', '--test-only', '--test-update-snapshots',
  '--throw-deprecation', '--tls-max-v1.2', '--tls-max-v1.3', '--tls-min-v1.0', '--tls-min-v1.1', '--tls-min-v1.2', '--tls-min-v1.3',
  '--trace-deprecation', '--trace-env', '--trace-env-js-stack', '--trace-env-native-stack', '--trace-events-enabled', '--trace-exit',
  '--trace-gc', '--trace-require-module', '--trace-sigint', '--trace-sync-io', '--trace-tls', '--trace-uncaught', '--trace-warnings',
  '--track-heap-objects', '--use-bundled-ca', '--use-env-proxy', '--use-openssl-ca', '--use-system-ca', '--verify-base-objects',
  '--version', '--watch', '--watch-preserve-output', '--zero-fill-buffers',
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
  '--import-map', '--seed', '--max-concurrency', '--concurrency', '--rerun-each',
  '--coverage-reporter', '--coverage-dir', '--outdir', '--outfile', '--target', '--format',
  '--external', '--root', '--public-path', '--naming', '--entry-naming',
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

export const CONTAINER_GLOBAL_SHORT_VALUE_CHARS: ReadonlySet<string> = new Set(['c', 'H', 'l', 'n', 'a']);
export const CONTAINER_GLOBAL_SAFE_BOOL_SHORT_CHARS: ReadonlySet<string> = new Set(['D', 'v', 'h']);
export const CONTAINER_GLOBAL_SAFE_BOOL_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--debug', '--debug-full', '--tls', '--tlsverify', '--version', '--help',
  '--rootless-cni', '--remote', '--insecure-registry', '--experimental',
  '--transient-store', '--noout',
]);
export const CONTAINER_GLOBAL_VALUE_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--config', '--context', '--host', '--log-level', '--tlscacert', '--tlscert', '--tlskey',
  '--cni-config-dir', '--conmon', '--connection', '--events-backend', '--hooks-dir',
  '--identity', '--module', '--network-cmd-path', '--network-config-dir', '--out',
  '--root', '--runroot', '--runtime', '--runtime-flag', '--secret', '--storage-driver',
  '--storage-opt', '--tmpdir', '--url', '--volumepath',
  '--namespace', '--address',
]);

/**
 * Canonical global-flag walker shared by container product-reach and unrecoverable-loss
 * analyzers (`docker`, `podman`, `nerdctl`, `ctr`). Parses single-dash short clusters
 * char-by-char (matching `spf13/pflag`: `-Dl info` consumes `info`, `-Dlinfo` attaches it)
 * and tracks `prevFlagCouldTakeValue` across unknown non-`=` flags before `--`.
 */
export function skipContainerGlobalFlags(
  args: readonly string[],
  argBuiltFlags?: readonly boolean[],
  argGlobFlags?: readonly GlobHint[],
  normalizeToken?: (raw: string) => string,
): { readonly subIdx: number; readonly dynamicToken?: string } {
  let ci = 0;
  let prevFlagCouldTakeValue = false;
  while (ci < args.length) {
    const rawTok = args[ci]!;
    const opt = normalizeToken ? normalizeToken(rawTok) : rawTok;
    if (opt === '--') {
      if (prevFlagCouldTakeValue) {
        prevFlagCouldTakeValue = false;
        ci += 1;
        continue;
      }
      ci += 1;
      break;
    }
    if (argBuiltFlags?.[ci] || canDynamicWordBeFlag(opt, false, argGlobFlags?.[ci])) {
      return { subIdx: ci, dynamicToken: opt };
    }
    if (!opt.startsWith('-') || opt === '-') {
      if (prevFlagCouldTakeValue) {
        prevFlagCouldTakeValue = false;
        ci += 1;
        continue;
      }
      break;
    }
    prevFlagCouldTakeValue = false;
    if (opt.startsWith('--')) {
      if (!opt.includes('=')) {
        if (CONTAINER_GLOBAL_VALUE_LONG_FLAGS.has(opt)) {
          ci += 2;
          continue;
        }
        if (!CONTAINER_GLOBAL_SAFE_BOOL_LONG_FLAGS.has(opt)) {
          prevFlagCouldTakeValue = true;
        }
      }
      ci += 1;
      continue;
    }
    let consumedNext = false;
    for (let j = 1; j < opt.length; j += 1) {
      const ch = opt[j]!;
      if (CONTAINER_GLOBAL_SHORT_VALUE_CHARS.has(ch)) {
        if (j === opt.length - 1) consumedNext = true;
        break;
      }
      if (!CONTAINER_GLOBAL_SAFE_BOOL_SHORT_CHARS.has(ch)) {
        if (j === opt.length - 1) prevFlagCouldTakeValue = true;
      }
    }
    ci += consumedNext ? 2 : 1;
  }
  return { subIdx: ci };
}

export const NCAT_VALUE_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--proxy', '--proxy-type', '--proxy-auth', '--proxy-dns', '--source-port', '--source',
  '--output', '--hex-dump', '--ssl-cert', '--ssl-key', '--ssl-trustfile', '--ssl-ciphers',
  '--ssl-servername', '--ssl-alpn', '--max-conns', '--allow', '--allowfile', '--deny',
  '--denyfile', '--delay', '--idle-timeout', '--wait',
]);
export const NCAT_BOOL_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--listen', '--keep-open', '--broker', '--chat', '--ssl', '--ssl-verify', '--udp',
  '--sctp', '--unixsock', '--vsock', '--verbose', '--nodns', '--send-only', '--recv-only',
  '--no-shutdown', '--append-output', '--crlf', '--telnet', '--zero', '--ipv4', '--ipv6',
  '--version', '--help',
]);
export const NCAT_SHORT_VALUE_CHARS: ReadonlySet<string> = new Set([
  'p', 's', 'w', 'i', 'o', 'x', 'm', 'G', 'g', 'I', 'O', 'q', 'T', 'V', 'P',
]);
export const NCAT_BOOL_SHORT_CHARS: ReadonlySet<string> = new Set([
  '4', '6', 'C', 'k', 'l', 'n', 't', 'u', 'v', 'z', 'U', 'N', 'F', 'h', 'd', 'r', 'M', 'S', 'D',
]);

function skipEmptyQuotesAndContinuations(
  raw: string,
  start: number,
): { readonly pos: number; readonly unclosed: boolean } {
  let pos = start;
  while (pos < raw.length) {
    const cont = lineContinuationLength(raw, pos);
    if (cont > 0) {
      pos += cont;
      continue;
    }
    const ch = raw[pos]!;
    if (ch === "'" && raw[pos + 1] === "'") {
      pos += 2;
      continue;
    }
    if (ch === '"') {
      let di = pos + 1;
      while (di < raw.length) {
        const dcont = lineContinuationLength(raw, di);
        if (dcont > 0) {
          di += dcont;
          continue;
        }
        break;
      }
      if (di >= raw.length) return { pos, unclosed: true };
      if (raw[di] === '"') {
        pos = di + 1;
        continue;
      }
      break;
    }
    if (ch === '$' && raw[pos + 1] === "'") {
      const close = findAnsiCQuoteClose(raw, pos + 2);
      if (close < 0) return { pos, unclosed: true };
      if (decodeAnsiCBody(raw.slice(pos + 2, close)).length === 0) {
        pos = close + 1;
        continue;
      }
      break;
    }
    if (ch === '$' && raw[pos + 1] === '"') {
      let di = pos + 2;
      while (di < raw.length) {
        const dcont = lineContinuationLength(raw, di);
        if (dcont > 0) {
          di += dcont;
          continue;
        }
        break;
      }
      if (di >= raw.length) return { pos, unclosed: true };
      if (raw[di] === '"') {
        pos = di + 1;
        continue;
      }
      break;
    }
    break;
  }
  return { pos, unclosed: false };
}

/**
 * Return true when an unquoted POSIX shell glob pattern `raw` could expand to a pathname
 * beginning with `targetChar` (`'-'` for CLI flags, `'@'` for `@listfile` operands, or `'+'`
 * for `vim`/`nvim` Ex commands).
 *
 * Designed as a strict simple-allowlist (fail-closed on everything else):
 * - Strips only leading empty quotes (`''`, `""`, `$''`, `$""`) and `\\\n` line continuations.
 * - Fixed non-glob leading literal char (plain or quoted literal prefix like `'src/'*.ts`) ->
 *   returns `firstChar === targetChar`.
 * - Leading `*`, `?`, `$`, `` ` ``, or Bash extglob `@`/`+`/`!` followed (after optional
 *   line continuations / empty quotes) by `(` -> returns `true`.
 * - Leading unquoted bracket expression `[...]` -> returns `false` ONLY when the bracket
 *   closes cleanly, has no unmatched trailing `]` spanning non-`]` chars (or trailing `-`),
 *   and its body consists strictly of simple unquoted, unescaped, non-negated, non-nested
 *   printable ASCII characters and well-ordered ASCII ranges (`a-z`, `0-9`, `A-Za-z0-9_`)
 *   proven disjoint from `targetChar`. Any quote, backslash, newline, `!`/`^`, nested `[`,
 *   `$`, `` ` ``, inverted range, or unclosed bracket immediately fails closed (`true`).
 */
export function globCanMatchLeadingChar(raw: string, targetChar: '-' | '@' | '+'): boolean {
  if (!raw) return false;

  const skipped = skipEmptyQuotesAndContinuations(raw, 0);
  if (skipped.unclosed) return true;
  const pos = skipped.pos;
  if (pos >= raw.length) return false;

  const ch = raw[pos]!;
  if (ch === '\\') {
    if (pos + 1 >= raw.length) return true;
    return raw[pos + 1]! === targetChar;
  }
  if (ch === "'") {
    const close = raw.indexOf("'", pos + 1);
    if (close < 0) return true;
    return raw[pos + 1]! === targetChar;
  }
  if (ch === '"') {
    let di = pos + 1;
    while (di < raw.length && raw[di] !== '"') {
      const dcont = lineContinuationLength(raw, di);
      if (dcont > 0) {
        di += dcont;
        continue;
      }
      const dch = raw[di]!;
      if (dch === '$' || dch === '`') return true;
      if (dch === '\\') {
        if (di + 1 >= raw.length) return true;
        // Inside double quotes, `\x` decodes to one of `$`, `` ` ``, `"`, `\` (none is `-`, `@`, `+`).
        return false;
      }
      return dch === targetChar;
    }
    return true;
  }
  if (ch === '$' && raw[pos + 1] === "'") {
    const close = findAnsiCQuoteClose(raw, pos + 2);
    if (close < 0) return true;
    const decoded = decodeAnsiCBody(raw.slice(pos + 2, close));
    return decoded.length > 0 && decoded[0]! === targetChar;
  }
  if (ch === '$' && raw[pos + 1] === '"') {
    // Non-empty `$"..."` locale translation string: fail closed.
    return true;
  }

  if (ch === targetChar) return true;
  if (ch === '*' || ch === '?' || ch === '$' || ch === '`') return true;
  if (ch === '@' || ch === '+' || ch === '!') {
    const afterExt = skipEmptyQuotesAndContinuations(raw, pos + 1);
    if (afterExt.unclosed) return true;
    if (raw[afterExt.pos] === '(') return true;
    return false;
  }
  if (ch !== '[') return false;

  const closeIdx = raw.indexOf(']', pos + 1);
  // Missing `]` or leading `[]...]` -> fail closed.
  if (closeIdx <= pos + 1) return true;

  const body = raw.slice(pos + 1, closeIdx);
  // Fail closed on ANY quote, backslash, newline, negation, nested `[`, expansion, or non-ASCII char.
  for (let i = 0; i < body.length; i += 1) {
    const bc = body[i]!;
    const code = bc.charCodeAt(0);
    if (
      code < 0x20
      || code > 0x7e
      || bc === "'"
      || bc === '"'
      || bc === '\\'
      || bc === '!'
      || bc === '^'
      || bc === '['
      || bc === '$'
      || bc === '`'
    ) {
      return true;
    }
  }

  // Defense-in-depth for quote-stripped callers: if an unmatched `]` appears in the tail before
  // any subsequent `[`, fail closed whenever anything other than empty/immediate `]` sits before
  // it (e.g. `[a]-]rf`, `[a]]-]rf`) or the bracket body ends with `-` (which could form a range).
  const tail = raw.slice(closeIdx + 1);
  const nextOpen = tail.indexOf('[');
  const tailSegment = nextOpen >= 0 ? tail.slice(0, nextOpen) : tail;
  const lastClose = tailSegment.lastIndexOf(']');
  if (lastClose >= 0) {
    if (body.endsWith('-') || /[^\]]/.test(tailSegment.slice(0, lastClose))) {
      return true;
    }
  }

  const isLower = (c: number): boolean => c >= 0x61 && c <= 0x7a;
  const isUpper = (c: number): boolean => c >= 0x41 && c <= 0x5a;
  const isDigit = (c: number): boolean => c >= 0x30 && c <= 0x39;
  const isSameClassAlnumRange = (lo: number, hi: number): boolean =>
    lo <= hi && (
      (isLower(lo) && isLower(hi))
      || (isUpper(lo) && isUpper(hi))
      || (isDigit(lo) && isDigit(hi))
    );

  let k = 0;
  while (k < body.length) {
    const cur = body[k]!;
    const lo = cur.charCodeAt(0);
    if (k + 2 < body.length && body[k + 1] === '-') {
      const hi = body.charCodeAt(k + 2);
      // Restrict bracket ranges strictly to same-class ASCII alphanumeric ranges (`a-z`, `A-Z`, `0-9`)
      // because locale collation (`LC_COLLATE` / `shopt -u globasciiranges`) interleaves punctuation
      // such as `@`, `-`, `+` inside punctuation/cross-class ranges like `[.-0]` or `[A-z]`.
      if (!isSameClassAlnumRange(lo, hi)) return true;
      k += 3;
      continue;
    }
    if (cur === targetChar) return true;
    k += 1;
  }
  return false;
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
