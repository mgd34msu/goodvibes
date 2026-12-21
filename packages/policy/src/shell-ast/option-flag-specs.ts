/**
 * Canonical option flag tables shared across policy AST analyzers (`fetch-write-flags.ts`,
 * `walk-paths.ts`, `product-reach-rules.ts`, `run-by-itself-mutation.ts`, `send-recipients.ts`,
 * `walk-inline.ts`, `product-reach-interpreters.ts`).
 *
 * Every option parser uses these sets with a `prevFlagCouldTakeValue` state machine so that
 * any unrecognized or GNU-abbreviated non-`=` option preceding `--` consumes `--` as its
 * value instead of prematurely terminating option parsing.
 */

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
 * Return true when a dynamically built shell word (`built === true`) could expand to a CLI flag
 * starting with `-` (e.g. `"$F"`, `"-$F"`, `$(echo -K)`, `<xargs-stdin>`, `{}`), while returning
 * false for dynamic words with a fixed non-flag literal prefix (e.g. `"https://api.example.com/$ID"`,
 * `"./data/$FILE"`, `"/tmp/$FILE"`).
 */
export function canDynamicWordBeFlag(value: string, built: boolean): boolean {
  if (!built) return false;
  const prefix = dynamicWordStaticPrefix(value);
  return prefix === undefined || prefix === '' || prefix.startsWith('-');
}

/**
 * Return true when a dynamically built shell word (`built === true`) could expand to an `@listfile`
 * operand (e.g. `"$F"`, `"@$F"`, `$(echo @list)`, `<xargs-stdin>`, `{}`), while returning false for
 * dynamic words with a fixed non-`@` literal prefix (e.g. `"./data/$FILE"`, `"out-$ID.7z"`).
 */
export function canDynamicWordBeAtList(value: string, built: boolean): boolean {
  if (!built) return false;
  const prefix = dynamicWordStaticPrefix(value);
  return prefix === undefined || prefix === '' || prefix.startsWith('@');
}
