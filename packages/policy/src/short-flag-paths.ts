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

const CURL_FORM_SUFFIX_RE = /;\s*(?:type|filename|headers|encoder)=/i;
const NAMED_AT_FILE_RE = /^[%A-Za-z0-9_.\[\]-]+@(.+)$/;

/**
 * Shared token-to-path candidate extractor used across product-reach rules,
 * command path expansion, and remembered-rule workspace scoping.
 *
 * Extracts candidates across bare operands, `=` RHS values (including leading `=@`/`=<`
 * and clustered short flags such as `-sFfile=@ssh_link`), attached short-flag tails,
 * leading `@`/`<` file-read prefixes, named `name@file` / `%name@file` / `name[a-b]@file`
 * forms, curl `-F` form suffixes (`; type=...`, `; filename=...`, `; headers=...`,
 * `; encoder=...`), comma-separated multi-file `@a,b` / `@a,@b` lists, and
 * comma-separated `key=val` fragments (e.g. `--mount=type=bind,source=/repo-b,target=/mnt`).
 */
export function extractTokenPathCandidates(rawTok: string): string[] {
  const tok = rawTok.replace(/^["']|["']$/g, '');
  if (!tok) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const pushCandidate = (raw: string): void => {
    const clean = raw.replace(/^["']|["']$/g, '');
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    out.push(clean);
    // Strip curl `-F` / `--form` parameter suffixes (`;type=...`, `; type=...`, `;filename=...`,
    // `;headers=...`, `;encoder=...`) and inspect `;headers=@file` values reading header files.
    const formSuffixIdx = clean.search(CURL_FORM_SUFFIX_RE);
    if (formSuffixIdx > 0) {
      pushCandidate(clean.slice(0, formSuffixIdx));
      for (const seg of clean.slice(formSuffixIdx + 1).split(';')) {
        const hdrMatch = /^headers=(.+)$/i.exec(seg.trim());
        if (hdrMatch?.[1]) {
          pushCandidate(hdrMatch[1]);
        }
      }
    }
    // Handle curl empty-name form/data-urlencode leading `=@file` / `=<file`.
    if ((clean.startsWith('=@') || clean.startsWith('=<')) && clean.length > 2) {
      pushCandidate(clean.slice(1));
    }
    // Strip curl/HTTPie/gcc/rsp leading `@` or `<` file-read prefixes (`curl -d @/tmp/link`,
    // `curl --data=@ssh_link`, `curl -F file=@ssh_link`, `curl -F file=<ssh_link`, `gcc @secret_link`).
    const hasFileReadPrefix = clean.startsWith('@') || clean.startsWith('<');
    if (hasFileReadPrefix && clean.length > 1) {
      pushCandidate(clean.slice(1));
    }
    // Inspect comma-separated fragments:
    // - For `@`/`<` multi-file lists (`file=@ok,gv_link`, `file=@ok,@gv_link`), inspect every segment.
    // - For `key=val` lists (`--mount=type=bind,source=/repo-b,target=/mnt`), inspect each `key=val` RHS.
    if (clean.includes(',')) {
      for (const part of clean.split(',')) {
        const trimmedPart = part.trim();
        if (!trimmedPart) continue;
        if (hasFileReadPrefix) {
          pushCandidate(trimmedPart);
        }
        const pEq = trimmedPart.indexOf('=');
        if (pEq > 0 && pEq < trimmedPart.length - 1) {
          pushCandidate(trimmedPart.slice(pEq + 1));
        }
      }
    }
    // Also split nested `key=val` and named `name@file` / `%name@file` / `name[a-b]@file`
    // inside non-flag fragments (e.g. `curl --data-urlencode name@gv_link`, attached tail `file=@ssh_link`).
    if (!clean.startsWith('-')) {
      const innerEq = clean.indexOf('=');
      if (innerEq > 0 && innerEq < clean.length - 1) {
        pushCandidate(clean.slice(innerEq + 1));
      }
      const namedAt = NAMED_AT_FILE_RE.exec(clean);
      if (namedAt?.[1]) {
        pushCandidate(namedAt[1]);
      }
    }
  };
  if (!tok.startsWith('-')) {
    // Always include the token itself (even when it contains `=`, e.g. `cat ./a=b` symlink).
    pushCandidate(tok);
  }
  const eqIdx = tok.indexOf('=');
  if ((eqIdx > 0 && eqIdx < tok.length - 1) || (eqIdx === 0 && tok.length > 1)) {
    pushCandidate(tok.slice(eqIdx + 1));
  }
  if (tok.startsWith('-') && !tok.startsWith('--') && tok.length > 2) {
    for (const attached of extractAttachedShortFlagPaths(tok)) {
      pushCandidate(attached);
    }
  }
  return out;
}
