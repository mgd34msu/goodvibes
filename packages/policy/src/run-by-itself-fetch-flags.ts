export {
  CURL_LONG_VALUE_FLAGS,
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
  WGET_SHORT_VALUE_FLAGS,
  WGET_SIDE_OUTPUT_LONG_SPECS,
  type FetchWriteDirectiveResult,
} from './shell-ast/fetch-write-flags.ts';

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
