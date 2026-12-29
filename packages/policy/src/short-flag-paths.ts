export function matchShortValueFlag(
  token: string,
  nextToken: string | undefined,
  targetChar: string,
  otherValueFlags: ReadonlySet<string>,
): { readonly value: string | undefined; readonly step: number } | undefined {
  if (!token.startsWith('-') || token.startsWith('--') || token.length < 2) return undefined;
  for (let pos = 1; pos < token.length; pos += 1) {
    const ch = token[pos]!;
    if (ch === targetChar) {
      if (pos === token.length - 1) {
        return { value: nextToken, step: nextToken !== undefined ? 2 : 1 };
      }
      return { value: token.slice(pos + 1), step: 1 };
    }
    if (!/[A-Za-z0-9]/.test(ch) || otherValueFlags.has(ch) || otherValueFlags.has(`-${ch}`)) {
      return undefined;
    }
  }
  return undefined;
}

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
    // Strip curl/HTTPie/form leading `@` or `<` file-read prefixes (`curl -d@/tmp/link`, `-F file=@/tmp/link`, `-F file=@ "link"`).
    if ((clean.startsWith('@') || clean.startsWith('<')) && clean.length > 1) {
      const stripped = clean.slice(1).trim().replace(/^["']|["']$/g, '').trim();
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

const CURL_WRITE_OUT_OUTPUT_RE = /%output\{(?:>>)?([^}]+)\}/gi;

/** A program that opens it gets an error. */
const LONGER_THAN_A_PATH = 4_096;
/** Where a path leads to is known long before that. */
const BEGINNING_CHARS = 1_024;

/** As in `=@a,b` and `=<a`. */
const BEGINS_WITH_FILES = /\s*["']?[@<]/y;

const withoutQuotes = (text: string): string => text.replace(/^["']|["']$/g, '');

/** Where the sign stands next in the text, asked for places that lie further and further on. */
function nextOf(text: string, sign: string): (from: number) => number {
  let at = -1;
  return (from) => {
    if (at < from) {
      const found = text.indexOf(sign, from);
      at = found < 0 ? Infinity : found;
    }
    return at;
  };
}

/**
 * Shared token-to-path candidate extractor used across product-reach rules,
 * command path expansion, and remembered-rule workspace scoping.
 *
 * Extracts candidates across bare operands, `=` RHS values (including leading `=@`/`=<`
 * and clustered short flags such as `-sFfile=@ssh_link`), attached short-flag tails,
 * leading `@`/`<` file-read prefixes, general `name@file` forms (including special chars
 * and `--`-prefixed values like `--a@gv_link` and `--data-urlencode='--a@gv_link'`),
 * curl `-F` `;`-delimited form suffixes (including `;headers=@file`), curl `-w` / `--write-out`
 * `%output{...}` / `%output{>>...}` targets, comma-separated multi-file `@a,b` / `@a,@b` lists,
 * and comma-separated `key=val` fragments (e.g. `--mount=type=bind,source=/repo-b,target=/mnt`).
 */
export function extractTokenPathCandidates(rawTok: string): string[] {
  const tok = rawTok.replace(/^["']|["']$/g, '');
  if (!tok) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const pushAtSplitTarget = (value: string): void => {
    const atIdx = value.indexOf('@');
    if (atIdx > 0 && atIdx < value.length - 1) {
      const beforeAt = value.slice(0, atIdx);
      if (!beforeAt.includes('=')) {
        const afterAt = value.slice(atIdx + 1).trim();
        if (afterAt) pushCandidate(afterAt);
      }
    }
  };
  const pushWriteOutTargets = (value: string): void => {
    if (!value.includes('{')) return;
    for (const m of value.matchAll(CURL_WRITE_OUT_OUTPUT_RE)) {
      const target = m[1]?.trim();
      if (target) pushCandidate(target);
    }
  };
  /**
   * What is read out of a text that is too long for a path, such as the rows of a table or a list of addresses: behind each `@` and `=`
   * only the next piece, and not the whole rest of the text again.
   */
  const pushPiecesOf = (text: string): void => {
    const semicolon = text.indexOf(';');
    if (semicolon > 0 && semicolon <= LONGER_THAN_A_PATH) pushCandidate(text.slice(0, semicolon).trim());
    /** Where a list of files begins, as in `file=@a,b`. */
    let filesFrom = /^=?[@<]/.test(text) ? 0 : undefined;
    /** Whether what stands since the last comma has a name with `=` in front: then it ends at the next comma. */
    let isNamed: boolean | undefined;
    let partFrom = 0;
    const [commaFrom, semicolonFrom, lineEndFrom] = [nextOf(text, ','), nextOf(text, ';'), nextOf(text, '\n')];
    for (const { 0: sign, index } of text.matchAll(/^<|[@,]|(?<=[^=])=/g)) {
      const from = index + 1;
      if (sign === ',') {
        isNamed = undefined;
        partFrom = from;
        continue;
      }
      if (sign === '=') isNamed ??= text.slice(partFrom, index).trim() !== '';
      const isLast = text.length - from <= LONGER_THAN_A_PATH;
      if (isLast) pushCandidate(text.slice(from).trim());
      BEGINS_WITH_FILES.lastIndex = from;
      if (BEGINS_WITH_FILES.test(text)) filesFrom ??= from;
      const until = from + BEGINNING_CHARS;
      const comma = commaFrom(from);
      const ends = [isNamed ? comma : Infinity, semicolonFrom(from)].filter((end) => end < until);
      if (ends.length === 0) {
        // Without an end it goes on: one sign more tells that from a name that is complete.
        const goesOn = Math.min(comma, lineEndFrom(from), until);
        ends.push(goesOn + 1 + Math.max(0, text.slice(goesOn, until).search(/\S/)));
      }
      for (const end of ends) {
        const piece = withoutQuotes(text.slice(from, end).trim().replace(/^(["']?)<\s*/, '$1').trim());
        // What stands behind a sign in it comes by itself.
        if (piece && !seen.has(piece)) out.push(piece);
        seen.add(piece);
      }
      if (isLast) break;
    }
    if (filesFrom !== undefined) for (const part of text.slice(filesFrom).split(',')) pushCandidate(part.trim());
  };
  const pushCandidate = (raw: string): void => {
    const clean = raw.replace(/^["']|["']$/g, '');
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    out.push(clean);
    // Extract curl `-w` / `--write-out` `%output{...}` / `%output{>>...}` write targets.
    pushWriteOutTargets(clean);
    if (clean.length > LONGER_THAN_A_PATH) {
      pushPiecesOf(clean);
      return;
    }
    // Split any `;`-delimited suffix (e.g. curl `-F` `;type=...`, `;foo=bar`, `;`, `;foo`, ` ;type=...`)
    // and inspect all `;`-delimited segments for `headers=<val>` file reads.
    const semiIdx = clean.indexOf(';');
    if (semiIdx >= 0) {
      const beforeSemi = clean.slice(0, semiIdx).trim();
      if (beforeSemi) pushCandidate(beforeSemi);
      for (const seg of clean.slice(semiIdx + 1).split(';')) {
        const hdrMatch = /^headers\s*=\s*(.+)$/i.exec(seg.trim());
        if (hdrMatch?.[1]) {
          const hdrVal = hdrMatch[1].trim();
          if (hdrVal) pushCandidate(hdrVal);
        }
      }
    }
    // Handle curl empty-name form/data-urlencode leading `=@file` / `=<file` (with optional space/quotes).
    if ((clean.startsWith('=@') || clean.startsWith('=<')) && clean.length > 2) {
      const afterEq = clean.slice(1).trim();
      if (afterEq) pushCandidate(afterEq);
    }
    // Strip curl/HTTPie/gcc/rsp leading `@` or `<` file-read prefixes (`curl -d @/tmp/link`,
    // `curl --data=@ssh_link`, `curl -F file=@ssh_link`, `curl -F file=<ssh_link`, `gcc @secret_link`),
    // trimming whitespace before stripping quotes so `@ "gv_link"` and `@ gv_link` both resolve cleanly.
    const hasFileReadPrefix = clean.startsWith('@') || clean.startsWith('<');
    if (hasFileReadPrefix && clean.length > 1) {
      const afterPrefix = clean.slice(1).trim();
      if (afterPrefix) {
        pushCandidate(afterPrefix);
        const unquoted = afterPrefix.replace(/^["']|["']$/g, '').trim();
        if (unquoted && unquoted !== afterPrefix) {
          pushCandidate(unquoted);
        }
      }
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
          pushCandidate(trimmedPart.slice(pEq + 1).trim());
        }
      }
    }
    // General `@`-split for any `prefix@file` form (no `=` before `@`, including `://@file` and `https://x@file`),
    // special characters (`+`, `:`, spaces, `/`, `()`), and `--`-prefixed values (`--a@gv_link`).
    pushAtSplitTarget(clean);
    // Split nested `key=val` inside non-flag fragments (e.g. attached tail `file=@ssh_link`).
    if (!clean.startsWith('-')) {
      const innerEq = clean.indexOf('=');
      if (innerEq > 0 && innerEq < clean.length - 1) {
        pushCandidate(clean.slice(innerEq + 1).trim());
      }
    }
  };
  if (!tok.startsWith('-')) {
    // Always include the token itself (even when it contains `=`, e.g. `cat ./a=b` symlink).
    pushCandidate(tok);
  } else {
    // Catch `--`-prefixed `name@file` values (e.g. `--a@gv_link`) and `%output{...}` fragments.
    pushAtSplitTarget(tok);
    pushWriteOutTargets(tok);
  }
  const eqIdx = tok.indexOf('=');
  if ((eqIdx > 0 && eqIdx < tok.length - 1) || (eqIdx === 0 && tok.length > 1)) {
    pushCandidate(tok.slice(eqIdx + 1).trim());
  }
  if (tok.startsWith('-') && !tok.startsWith('--') && tok.length > 2) {
    for (const attached of extractAttachedShortFlagPaths(tok)) {
      pushCandidate(attached);
    }
  }
  return out;
}
