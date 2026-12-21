const SHORT_FLAG_PATH_LETTERS = new Set([
  'C', 'f', 'K', 'F', 'o', 'i', 'T', 'd', 'I', 'R', 'r', 'D', 'w', 't', 'O', 'P', 'b', 'c', 'E',
]);

/**
 * Extract candidate attached path/file values from a single POSIX short-flag token
 * (including clustered getopt flags such as `grep -if/repo-b/secret.txt`, `tar -xfsub/link`,
 * `curl -fo/tmp/link`, `curl -d@/tmp/link`, `cp -ft/tmp/dir`, `wget -qO~/x`,
 * `grep -fsecret_link`, `grep -ifsecret_link`, and Windows drive/UNC tails such as
 * `-fC:\secret` or `-f\\server\share`).
 */
export function extractAttachedShortFlagPaths(tok: string): string[] {
  if (!tok.startsWith('-') || tok.startsWith('--') || tok.length <= 2) {
    return [];
  }
  const out: string[] = [];
  const push = (raw: string): void => {
    const clean = raw.replace(/^["']|["']$/g, '');
    if (!clean) return;
    if (!out.includes(clean)) out.push(clean);
    // Strip curl/HTTPie/form leading `@` or `<` file-read prefixes (`curl -d@/tmp/link`, `-F file=@/tmp/link`).
    if ((clean.startsWith('@') || clean.startsWith('<')) && clean.length > 1) {
      const stripped = clean.slice(1).replace(/^["']|["']$/g, '');
      if (stripped && !out.includes(stripped)) {
        out.push(stripped);
      }
    }
  };
  // Walk every leading ASCII flag letter before the first non-letter delimiter so clustered
  // option chains (e.g. `grep -ifsecret_link`, `tar -xzfsecret_link`, `curl -sfo/tmp/out`)
  // extract the tail after EVERY file-taking flag letter, not only the first or last one.
  const scanLimit = Math.min(tok.length - 1, 16);
  for (let idx = 1; idx < scanLimit; idx += 1) {
    const ch = tok[idx]!;
    if (!/[a-zA-Z0-9]/.test(ch)) break;
    if (SHORT_FLAG_PATH_LETTERS.has(ch)) {
      push(tok.slice(idx + 1));
    }
  }
  const trailingPathMatch = /^-[a-zA-Z0-9]+([/~$@<].*|\.\.?[\\/].*)$/.exec(tok);
  if (trailingPathMatch?.[1]) {
    push(trailingPathMatch[1]);
  }
  const winTrailingMatch = /^-[a-zA-Z0-9]+([A-Za-z]:[\\/].*|\\\\.*|\/\/.*)$/.exec(tok);
  if (winTrailingMatch?.[1]) {
    push(winTrailingMatch[1]);
  }
  const directAttached = tok.slice(2).replace(/^["']|["']$/g, '');
  if (directAttached && /^-[CfKFoiTdIRrDwtOPabceE]/.test(tok)) {
    push(directAttached);
  }
  return out;
}
