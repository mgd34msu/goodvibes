/**
 * Shell brace-expansion detection/expansion and POSIX glob matching.
 */

import { findAnsiCQuoteClose, findBacktickClose } from './quoting.ts';
import { findDollarParenClose, findParamExpansionClose } from './delimiters.ts';


export function hasUnquotedBraceExpansionAt(
  raw: string,
  openBraceIndex: number,
  remainingCloseBraces?: Int32Array,
  budget?: { steps: number; readonly limit: number; exceeded: boolean },
): boolean {
  if (remainingCloseBraces && remainingCloseBraces[openBraceIndex + 1]! < 1) return false;
  let depth = 1;
  let hasCommaOrRange = false;
  let i = openBraceIndex + 1;
  while (i < raw.length && depth > 0) {
    if (budget) {
      budget.steps += 1;
      if (budget.steps > budget.limit) {
        budget.exceeded = true;
        return true;
      }
    }
    if (remainingCloseBraces && depth > remainingCloseBraces[i]!) return false;
    const ch = raw[i]!;
    if (ch === '\\' && i + 1 < raw.length) { i += 2; continue; }
    if (ch === "'") {
      const c = raw.indexOf("'", i + 1);
      if (c < 0) return false;
      i = c + 1;
      continue;
    }
    if (ch === '"') {
      i += 1;
      while (i < raw.length && raw[i] !== '"') {
        if (raw[i] === '\\' && i + 1 < raw.length) { i += 2; continue; }
        if (raw[i] === '$' && raw[i + 1] === '(') {
          const c = findDollarParenClose(raw, i + 1);
          if (c < 0) return false;
          i = c + 1;
          continue;
        }
        if (raw[i] === '$' && raw[i + 1] === '{') {
          const c = findParamExpansionClose(raw, i + 1, true);
          if (c < 0) return false;
          i = c + 1;
          continue;
        }
        if (raw[i] === '`') {
          const c = findBacktickClose(raw, i + 1);
          if (c < 0) return false;
          i = c + 1;
          continue;
        }
        i += 1;
      }
      if (i >= raw.length) return false;
      i += 1;
      continue;
    }
    if (ch === '$') {
      const next = raw[i + 1];
      if (next === "'") {
        const c = findAnsiCQuoteClose(raw, i + 2);
        if (c < 0) return false;
        i = c + 1;
        continue;
      }
      if (next === '(') {
        const c = findDollarParenClose(raw, i + 1);
        if (c < 0) return false;
        i = c + 1;
        continue;
      }
      if (next === '{') {
        const c = findParamExpansionClose(raw, i + 1, false);
        if (c < 0) return false;
        i = c + 1;
        continue;
      }
    }
    if (ch === '`') {
      const c = findBacktickClose(raw, i + 1);
      if (c < 0) return false;
      i = c + 1;
      continue;
    }
    if (ch === '{') {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === '}') {
      depth -= 1;
      if (depth === 0) return hasCommaOrRange;
      i += 1;
      continue;
    }
    if (depth === 1) {
      if (ch === ',') hasCommaOrRange = true;
      else if (ch === '.' && raw[i + 1] === '.') hasCommaOrRange = true;
    }
    i += 1;
  }
  return false;
}

export interface BraceExpansionResult {
  readonly values: readonly string[];
  readonly truncated: boolean;
}

/** The numbers of `{1..300}`. */
export interface NumberRange {
  readonly count: number;
  readonly item: (place: number) => string;
  /** Whether it is one of them as it is written there. */
  readonly has: (text: string) => boolean;
}

/** With `leads`, only those items of a long sequence are looked for that begin with what it wants. `choose` can take some of the numbers for all. */
function expandBraceSequence(
  inner: string,
  maxResults: number,
  leads?: (item: string) => boolean,
  choose?: (range: NumberRange) => readonly string[] | undefined,
): { readonly items: readonly string[]; readonly truncated: boolean } | null {
  const m = /^(-?\d+)\.\.(-?\d+)(?:\.\.(-?\d+))?$/.exec(inner);
  if (m) {
    const startRaw = m[1]!;
    const endRaw = m[2]!;
    const start = Number.parseInt(startRaw, 10);
    const end = Number.parseInt(endRaw, 10);
    let step = m[3] !== undefined ? Math.abs(Number.parseInt(m[3], 10)) : 1;
    if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(step)) return null;
    if (step === 0) step = 1;
    const count = Math.floor(Math.abs(end - start) / step) + 1;
    const startDigits = startRaw.replace(/^-/, '');
    const endDigits = endRaw.replace(/^-/, '');
    const isPadded = (startDigits.length > 1 && startDigits.startsWith('0')) || (endDigits.length > 1 && endDigits.startsWith('0'));
    // Bash counts the dash as part of the width.
    const padWidth = isPadded ? Math.max(startRaw.length, endRaw.length) : 0;
    const dir = start <= end ? 1 : -1;
    const item = (k: number): string => {
      const val = start + k * dir * step;
      return val < 0 ? `-${String(-val).padStart(padWidth - 1, '0')}` : String(val).padStart(padWidth, '0');
    };
    const has = (text: string): boolean => {
      const k = (Number.parseInt(text, 10) - start) * dir / step;
      return Number.isInteger(k) && k >= 0 && k < count && item(k) === text;
    };
    const chosen = choose?.({ count, item, has });
    if (chosen) return { items: chosen, truncated: false };
    if (count > maxResults) {
      if (!leads) return { items: [], truncated: true };
      const items: string[] = [];
      let begun = [''];
      while (begun.length > 0) {
        begun = begun.flatMap((text) => [...text === '' ? '-0123456789' : '0123456789'].map((digit) => text + digit)).filter(leads);
        for (const text of begun) if (has(text)) items.push(text);
        if (begun.length > maxResults || items.length > maxResults) return { items: [], truncated: true };
      }
      return { items, truncated: false };
    }
    return { items: Array.from({ length: count }, (_, k) => item(k)), truncated: false };
  }
  const cm = /^([A-Za-z])\.\.([A-Za-z])(?:\.\.(-?\d+))?$/.exec(inner);
  if (cm) {
    const startCode = cm[1]!.charCodeAt(0);
    const endCode = cm[2]!.charCodeAt(0);
    let step = cm[3] !== undefined ? Math.abs(Number.parseInt(cm[3], 10)) : 1;
    if (!Number.isFinite(step) || step === 0) step = 1;
    const count = Math.floor(Math.abs(endCode - startCode) / step) + 1;
    if (count > maxResults) return { items: [], truncated: true };
    const dir = startCode <= endCode ? 1 : -1;
    const items: string[] = [];
    for (let k = 0; k < count; k += 1) {
      items.push(String.fromCharCode(startCode + k * dir * step));
    }
    return { items, truncated: false };
  }
  return null;
}

/**
 * Bounded bash brace expansion supporting comma lists (`{a,b}`, nested `{a,{b,c}}`)
 * AND sequence expressions (`{s..s}`, `{a..z}`, `{1..10}`, `{01..05..2}`).
 * Skips `${...}` parameter expansions by default (`options.skipDollarBraces !== false`;
 * pass `{ skipDollarBraces: false }` for tools like `curl` that expand `{...}` even after `$`).
 * Sets `truncated: true` when expansion exceeds `maxResults`.
 * With `leads` it gives only the values that are asked for, however many others there are: it is given the beginning of a value,
 * up to a brace or to the end, and says whether one that is wanted can begin like that.
 * `choose` is given each range of numbers, with what stands before it and behind it, and can take some of them for all.
 */
export function expandShellBraces(
  input: string,
  maxResults = 64,
  options?: {
    readonly skipDollarBraces?: boolean | undefined;
    readonly quoteAware?: boolean | undefined;
    readonly leads?: ((beginning: string) => boolean) | undefined;
    readonly choose?: ((range: NumberRange, front: string, back: string) => readonly string[] | undefined) | undefined;
  },
): BraceExpansionResult {
  if (!input.includes('{') || !input.includes('}')) {
    return { values: [input], truncated: false };
  }
  const skipDollarBraces = options?.skipDollarBraces ?? true;
  const quoteAware = options?.quoteAware ?? false;
  const leads = options?.leads;
  const choose = options?.choose;
  let truncated = false;
  let scanSteps = 0;
  const maxScanSteps = Math.max(16_384, input.length * 8, maxResults * 256);
  const skipQuotedOrExpansion = (text: string, idx: number): number => {
    const ch = text[idx]!;
    if (ch === '\\' && idx + 1 < text.length) return idx + 2;
    if (ch === "'") {
      const c = text.indexOf("'", idx + 1);
      return c >= 0 ? c + 1 : text.length;
    }
    if (ch === '"') {
      let k = idx + 1;
      while (k < text.length && text[k] !== '"') {
        if (text[k] === '\\' && k + 1 < text.length) { k += 2; continue; }
        if (text[k] === '$' && text[k + 1] === '(') {
          const c = findDollarParenClose(text, k + 1);
          k = c >= 0 ? c + 1 : text.length;
          continue;
        }
        if (text[k] === '$' && text[k + 1] === '{') {
          const c = findParamExpansionClose(text, k + 1, true);
          k = c >= 0 ? c + 1 : text.length;
          continue;
        }
        if (text[k] === '`') {
          const c = findBacktickClose(text, k + 1);
          k = c >= 0 ? c + 1 : text.length;
          continue;
        }
        k += 1;
      }
      return k < text.length ? k + 1 : text.length;
    }
    if (ch === '$') {
      const next = text[idx + 1];
      if (next === "'") {
        const c = findAnsiCQuoteClose(text, idx + 2);
        return c >= 0 ? c + 1 : text.length;
      }
      if (next === '(') {
        const c = findDollarParenClose(text, idx + 1);
        return c >= 0 ? c + 1 : text.length;
      }
      if (next === '{' && skipDollarBraces) {
        const c = findParamExpansionClose(text, idx + 1, false);
        return c >= 0 ? c + 1 : text.length;
      }
    }
    if (ch === '`') {
      const c = findBacktickClose(text, idx + 1);
      return c >= 0 ? c + 1 : text.length;
    }
    return idx;
  };
  const expandOne = (text: string, depth: number): string[] => {
    if (depth > 8 || truncated) {
      truncated = true;
      return [text];
    }
    const remainingCloseBraces = new Int32Array(text.length + 1);
    let closeCount = 0;
    for (let idx = text.length - 1; idx >= 0; idx -= 1) {
      if (text[idx] === '}') closeCount += 1;
      remainingCloseBraces[idx] = closeCount;
    }
    // Find the first expandable `{...}` (skipping `${...}` when `skipDollarBraces` is enabled).
    for (let i = 0; i < text.length; i += 1) {
      scanSteps += 1;
      if (scanSteps > maxScanSteps) {
        truncated = true;
        return [text];
      }
      if (quoteAware) {
        const skipped = skipQuotedOrExpansion(text, i);
        if (skipped > i) {
          i = skipped - 1;
          continue;
        }
      } else if (text[i] === '\\' && i + 1 < text.length) {
        i += 1;
        continue;
      }
      if (text[i] !== '{' || (skipDollarBraces && i > 0 && text[i - 1] === '$')) continue;
      if (remainingCloseBraces[i + 1]! < 1) break;
      let braceDepth = 1;
      let j = i + 1;
      const parts: string[] = [];
      let partStart = i + 1;
      while (j < text.length && braceDepth > 0) {
        scanSteps += 1;
        if (scanSteps > maxScanSteps) {
          truncated = true;
          return [text];
        }
        if (braceDepth > remainingCloseBraces[j]!) break;
        if (quoteAware) {
          const skipped = skipQuotedOrExpansion(text, j);
          if (skipped > j) {
            j = skipped;
            continue;
          }
        }
        const ch = text[j]!;
        if (ch === '\\' && j + 1 < text.length) {
          j += 2;
          continue;
        }
        if (ch === '{') braceDepth += 1;
        else if (ch === '}') {
          braceDepth -= 1;
          if (braceDepth === 0) {
            parts.push(text.slice(partStart, j));
            break;
          }
        } else if (ch === ',' && braceDepth === 1) {
          parts.push(text.slice(partStart, j));
          partStart = j + 1;
        }
        j += 1;
      }
      if (braceDepth !== 0) continue;
      const prefix = text.slice(0, i);
      if (leads && !leads(prefix)) return [];
      let alternatives: readonly string[] | null = null;
      if (parts.length > 1) {
        alternatives = leads ? parts.filter((part) => leads(prefix + part.split('{', 1)[0]!)) : parts;
      } else {
        const seq = expandBraceSequence(
          parts[0] ?? '',
          maxResults,
          leads && ((item) => leads(prefix + item)),
          choose && ((range) => choose(range, prefix, text.slice(j + 1))),
        );
        if (seq) {
          if (seq.truncated) {
            truncated = true;
            return [text];
          }
          alternatives = seq.items;
        }
      }
      if (!alternatives) continue;
      const suffix = text.slice(j + 1);
      const results: string[] = [];
      for (const alt of alternatives) {
        const combined = `${prefix}${alt}${suffix}`;
        for (const sub of expandOne(combined, depth + 1)) {
          results.push(sub);
          if (results.length > maxResults) {
            truncated = true;
            return results.slice(0, maxResults);
          }
        }
      }
      return results;
    }
    return !leads || leads(text) ? [text] : [];
  };
  const values = expandOne(input, 0);
  return { values, truncated };
}

const POSIX_CHAR_CLASSES: Readonly<Record<string, string>> = {
  alnum: '0-9A-Za-z',
  alpha: 'A-Za-z',
  ascii: '\\x00-\\x7f',
  blank: ' \\t',
  cntrl: '\\x00-\\x1f\\x7f',
  digit: '0-9',
  graph: '\\x21-\\x7e',
  lower: 'a-z',
  print: '\\x20-\\x7e',
  punct: '!"#$%&\'()*+,\\-./:;<=>?@\\[\\\\\\]^_`{|}~',
  space: ' \\t\\r\\n\\v\\f',
  upper: 'A-Z',
  word: '0-9A-Za-z_',
  xdigit: '0-9A-Fa-f',
};

function escapeRegexCharClassLiteral(ch: string): string {
  if (ch === '\\' || ch === ']' || ch === '-' || ch === '^') return `\\${ch}`;
  return ch;
}

/**
 * Parse a POSIX glob bracket expression starting at `openIdx` (`pattern[openIdx] === '['`).
 * Handles nested `[:class:]`, `[=c=]`, `[.c.]`, leading `]` / `!` / `^`, and inverted ranges
 * (`[z-av]`, `[a-Z]`). Returns `{ regex, nextIndex }` or `{ failClosed: true }` when an unknown
 * POSIX/collating class cannot be safely proven non-matching, or `null` if unclosed `[`.
 */
function compilePosixGlobBracket(
  pattern: string,
  openIdx: number,
): { readonly regex: string; readonly nextIndex: number } | { readonly failClosed: true } | null {
  let j = openIdx + 1;
  if (j >= pattern.length) return null;
  let negated = false;
  if (pattern[j] === '!' || pattern[j] === '^') {
    negated = true;
    j += 1;
  }
  const bodyStart = j;
  let closeIdx = -1;
  if (j < pattern.length && pattern[j] === ']') {
    j += 1;
  }
  while (j < pattern.length) {
    const ch = pattern[j]!;
    if (ch === '[' && j + 1 < pattern.length && (pattern[j + 1] === ':' || pattern[j + 1] === '=' || pattern[j + 1] === '.')) {
      const marker = pattern[j + 1]!;
      const endMarker = pattern.indexOf(`${marker}]`, j + 2);
      if (endMarker >= 0) {
        j = endMarker + 2;
        continue;
      }
    }
    if (ch === ']') {
      closeIdx = j;
      break;
    }
    j += 1;
  }
  if (closeIdx < 0) return null;

  let parts = '';
  let k = bodyStart;
  while (k < closeIdx) {
    const ch = pattern[k]!;
    // POSIX character class `[:name:]`, equivalence class `[=c=]`, collating symbol `[.c.]`
    if (ch === '[' && k + 1 < closeIdx && (pattern[k + 1] === ':' || pattern[k + 1] === '=' || pattern[k + 1] === '.')) {
      const marker = pattern[k + 1]!;
      const endMarker = pattern.indexOf(`${marker}]`, k + 2);
      if (endMarker >= 0 && endMarker + 1 < closeIdx) {
        const inner = pattern.slice(k + 2, endMarker);
        if (marker === ':') {
          const mapped = POSIX_CHAR_CLASSES[inner];
          if (mapped === undefined) return { failClosed: true };
          parts += mapped;
        } else {
          // Single-char equivalence/collating element (`[=v=]`, `[.v.]`); multi-char fails closed.
          if (inner.length !== 1) return { failClosed: true };
          parts += escapeRegexCharClassLiteral(inner);
        }
        k = endMarker + 2;
        continue;
      }
    }
    const startChar = ch;
    const isRange =
      k + 2 < closeIdx
      && pattern[k + 1] === '-'
      && !(
        pattern[k + 2] === '['
        && k + 3 < closeIdx
        && (pattern[k + 3] === ':' || pattern[k + 3] === '=' || pattern[k + 3] === '.')
      );
    if (isRange) {
      const endChar = pattern[k + 2]!;
      const startCode = startChar.charCodeAt(0);
      const endCode = endChar.charCodeAt(0);
      const isUpper = (c: string): boolean => c >= 'A' && c <= 'Z';
      const isLower = (c: string): boolean => c >= 'a' && c <= 'z';
      if (startCode <= endCode) {
        parts += `${escapeRegexCharClassLiteral(startChar)}-${escapeRegexCharClassLiteral(endChar)}`;
        if (!negated) {
          // Under locale collation (`LC_COLLATE` / Bash default `globasciiranges` off), ASCII letter
          // ranges interleave uppercase and lowercase (`a A b B ...`), so `[R-T]` matches `s` and
          // `[a-c]` matches `B`. Conservatively include the opposite-case span for non-negated letter ranges.
          if (isUpper(startChar) && isUpper(endChar)) {
            parts += `${startChar.toLowerCase()}-${endChar.toLowerCase()}`;
          } else if (isLower(startChar) && isLower(endChar)) {
            parts += `${startChar.toUpperCase()}-${endChar.toUpperCase()}`;
          }
        }
      } else if (!negated) {
        // Inverted range in positive class (e.g. `[z-av]` or UTF-8 collation `[a-Z]`):
        // In C locale `z-a` is empty (while following `v` still matches); in UTF-8 collation `a-Z`
        // spans `a-z` and `A-Z` when lowercase `startChar.toUpperCase() <= endChar`.
        const isLowerToUpperCollation =
          isLower(startChar)
          && isUpper(endChar)
          && startChar.toUpperCase() <= endChar;
        if (isLowerToUpperCollation) {
          parts += `${escapeRegexCharClassLiteral(startChar)}-zA-${escapeRegexCharClassLiteral(endChar)}`;
        }
      }
      // In negated class, inverted range is conservatively empty (matches more, failing closed).
      k += 3;
      continue;
    }
    parts += escapeRegexCharClassLiteral(startChar);
    k += 1;
  }

  let regex: string;
  if (negated) {
    regex = parts.length > 0 ? `[^/${parts}]` : '[^/]';
  } else {
    regex = parts.length > 0 ? `(?!/)[${parts}]` : '(?!)';
  }
  return { regex, nextIndex: closeIdx };
}

/** A name that is nothing but wildcards (`*`, `**`, `*.*`) stands for whatever is there and asks for no particular file. */
export function isOnlyWildcards(segment: string): boolean {
  return /^[*?][*?.]*$/.test(segment);
}

/** Whether a pattern without `[…]` stands for `target`. */
function starsMatch(pattern: string, target: string): boolean {
  let at = 0;
  let star = -1;
  let from = 0;
  for (let i = 0; i < target.length;) {
    const ch = pattern[at];
    if (ch === '*') {
      star = at;
      at += 1;
      from = i;
    } else if (ch === '?' ? target[i] !== '/' : ch === target[i]) {
      at += 1;
      i += 1;
    } else if (star >= 0 && target[from] !== '/') {
      // The star stands for one more character.
      from += 1;
      at = star + 1;
      i = from;
    } else return false;
  }
  while (pattern[at] === '*') at += 1;
  return at === pattern.length;
}

/** Whether what stands in front of all `[…]` and behind them is in `target`, one after the other. */
function areEndsIn(pattern: string, target: string): boolean {
  let i = 0;
  const isNext = (ch: string): boolean => {
    if (ch === '*' || ch === '?') return true;
    i = target.indexOf(ch, i) + 1;
    return i > 0;
  };
  const start = pattern.indexOf('[');
  for (let at = 0; at < start; at += 1) if (!isNext(pattern[at]!)) return false;
  for (let at = Math.max(start, pattern.lastIndexOf(']') + 1); at < pattern.length; at += 1) if (!isNext(pattern[at]!)) return false;
  return true;
}

/**
 * Test whether a POSIX shell glob pattern (`*`, `?`, `[...]`, `[!...]`, `[[:class:]]`) can match `target`.
 * `*`, `?`, and `[...]` do not match `/`. Caps the length of a pattern with `[...]` and fails CLOSED on unparseable/unknown classes.
 */
export function shellGlobMatches(pattern: string, target: string): boolean {
  if (pattern === target) return true;
  // Each piece of a long text can come here, and to make a regular expression takes long.
  if (!pattern.includes('[')) return starsMatch(pattern, target);
  if (!/\[[:=.]/.test(pattern) && !areEndsIn(pattern, target)) return false;
  if (pattern.length > 512) return true;
  let rx = '^';
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === '*') {
      while (i + 1 < pattern.length && pattern[i + 1] === '*') i += 1;
      rx += '[^/]*';
    } else if (ch === '?') {
      rx += '[^/]';
    } else if (ch === '[') {
      const compiled = compilePosixGlobBracket(pattern, i);
      if (compiled === null) {
        rx += '\\[';
      } else if ('failClosed' in compiled) {
        return true;
      } else {
        rx += compiled.regex;
        i = compiled.nextIndex;
      }
    } else if (/[.+^${}()|\\]/.test(ch)) {
      rx += `\\${ch}`;
    } else {
      rx += ch;
    }
    i += 1;
  }
  rx += '$';
  try {
    return new RegExp(rx).test(target);
  } catch {
    return true;
  }
}
