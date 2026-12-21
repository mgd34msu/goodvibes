export {
  CURL_LONG_VALUE_FLAGS,
  CURL_SAFE_BOOL_LONG_FLAGS,
  CURL_SAFE_BOOL_SHORT_CHARS,
  CURL_SHORT_VALUE_FLAGS,
  CURL_SIDE_OUTPUT_LONG_FLAGS,
  expandCurlBlockTargets,
  extractSshLogWriteTargets,
  extractUrlBasename,
  inspectCurlWriteOutValue,
  inspectWgetExecuteDirective,
  matchCurlFailClosedFlag,
  matchCurlSideOutputLongOpt,
  matchWgetFailClosedFlag,
  matchWgetSideOutputLongOpt,
  WGET_LONG_VALUE_FLAGS,
  WGET_SAFE_BOOL_LONG_FLAGS,
  WGET_SAFE_BOOL_SHORT_CHARS,
  WGET_SHORT_VALUE_FLAGS,
  WGET_SIDE_OUTPUT_LONG_SPECS,
  type FetchWriteDirectiveResult,
} from './shell-ast/fetch-write-flags.ts';

export {
  PATCH_LONG_VALUE_SPECS,
  PATCH_SAFE_BOOL_LONG_FLAGS,
  PATCH_SAFE_BOOL_SHORT_CHARS,
  PATCH_SHORT_VALUE_FLAGS,
} from './shell-ast/option-flag-specs.ts';

export const TAR_MUTATION_SHORT_VALUE_CHARS: ReadonlySet<string> = new Set([
  'f', 'T', 'X', 'b', 'V', 'L', 'F', 'K', 'N', 'H', 'g', 'I',
]);
export const TAR_MUTATION_BOOL_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--gzip', '--gunzip', '--ungzip', '--bzip2', '--xz', '--lzip', '--lzma', '--lzop', '--zstd',
  '--auto-compress', '--no-auto-compress', '--compress', '--uncompress', '--verbose',
  '--preserve-permissions', '--same-permissions', '--same-owner', '--no-same-owner',
  '--no-same-permissions', '--numeric-owner', '--keep-old-files', '--skip-old-files',
  '--overwrite', '--unlink-first', '--recursive-unlink', '--remove-files', '--dereference',
  '--hard-dereference', '--one-file-system', '--sparse', '--to-stdout', '--force-local',
  '--help', '--version',
]);
export const TAR_MUTATION_VAL_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--exclude', '--exclude-from', '--files-from', '--strip-components', '--strip',
  '--transform', '--xform', '--format', '--blocking-factor', '--record-size',
  '--tape-length', '--label', '--newer', '--after-date', '--newer-mtime', '--mtime',
  '--owner', '--group', '--mode', '--sort', '--quoting-style', '--add-file',
  '--starting-file', '--listed-incremental', '--level', '--suffix', '--warning',
]);

export const GIT_CONFIG_READONLY_LONG_SPECS: ReadonlyArray<readonly [string, number]> = [
  ['--list', 4],
  ['--get', 4],
  ['--get-all', 4],
  ['--get-regexp', 4],
  ['--get-urlmatch', 4],
  ['--get-color', 4],
  ['--get-colorbool', 4],
  ['--help', 3],
];
export const GIT_CONFIG_MUTATING_LONG_SPECS: ReadonlyArray<readonly [string, number]> = [
  ['--add', 4],
  ['--replace-all', 5],
  ['--unset', 4],
  ['--unset-all', 8],
  ['--rename-section', 5],
  ['--remove-section', 5],
  ['--edit', 3],
];
export const GIT_CONFIG_VALUE_LONG_SPECS: ReadonlyArray<readonly [string, number]> = [
  ['--file', 4],
  ['--blob', 4],
  ['--type', 3],
  ['--default', 3],
  ['--comment', 3],
  ['--value', 3],
  ['--url', 4],
  ['--get-color', 10],
  ['--get-colorbool', 10],
  ['--get-urlmatch', 10],
];
export const GIT_CONFIG_BOOL_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--global', '--system', '--local', '--worktree', '--list', '--get', '--get-all',
  '--get-regexp', '--null', '--includes', '--no-includes', '--show-origin',
  '--show-scope', '--name-only', '--fixed-value', '--bool', '--int',
  '--bool-or-int', '--path', '--expiry-date', '--help',
]);
