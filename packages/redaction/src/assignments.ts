import { headerReferenceEnd, isEmptyContent, isReference, type ValueSite } from './references.ts';
import { overlapsMergedIntervals, type Interval, type RedactionSpan } from './spans.ts';

/** Finds the values written behind a credential's name: `password: "..."`, `API_KEY=...`, `\"token\":\"...\"`. */

const NAME_RE =
  /(api[_-]?key|passw(?:or)?d|passphrase|client[_-]?secret|access[_-]?token|refresh[_-]?token|auth[_-]?token|private[_-]?key|secret[_-]?key|signing[_-]?key|(?:set[_-])?cookie|(?:proxy[_-])?authorization|credentials?|secret|token)\b(\\?["'])?\s*(?:!(?==)|\?(?==))?([:=])(\s*)/gi;

const REDACTED_AT_RE = /\[REDACTED(?:_[A-Z0-9_]+)*\]/y;

/** What ends the text around a marker, as in `` `password: [REDACTED]`. ``, and does not go on with a value. */
const AFTER_MARKER_RE = /(?=[\s,;}\]]|$)|[)"'`.:!?<>|]{1,6}(?=[\s,;}\]]|$)|\\[nrt"']/y;

function redactedMarkerEnd(text: string, at: number): number {
  REDACTED_AT_RE.lastIndex = at;
  return REDACTED_AT_RE.test(text) ? REDACTED_AT_RE.lastIndex : -1;
}

function isNameChar(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 45;
}

function isLetter(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z]/.test(ch);
}

/**
 * True when the quote at `quoteAt` ends the text the name stands in (`'Password: '`) and so starts no value:
 * an odd number of such quotes stands before it on its line, and code or the end of the line comes after it.
 */
export function endsSurroundingText(text: string, nameStart: number, quoteAt: number, quote: string): boolean {
  const after = text[quoteAt + quote.length];
  if (after !== undefined && !/[)\],;}\s+.:<>?|&"'`\\]/.test(after)) return false;
  let count = 0;
  for (let i = nameStart - 1; i >= 0 && text[i] !== '\n'; i -= 1) {
    if (!text.startsWith(quote, i)) continue;
    if (quote.length === 1 && text[i - 1] === '\\') continue;
    if (quote === "'" && isLetter(text[i - 1]) && isLetter(text[i + 1])) continue;
    count += 1;
  }
  return count % 2 === 1;
}

/** What may join a value to a further one in quotes: `process.env.KEY ?? "..."`, `"Bearer " + "..."`. */
const JOINED_RE = /[)\]}]*[^\S\n]*(?:\?\?|\|\||\+|\.(?=[^\S\n]))[^\S\n]*(?=\\?["'`])/y;
/** `os.environ.get("KEY") or "..."` */
const ALTERNATIVE_RE = /[)\]}]*[^\S\n]+or[^\S\n]+(?=["'])/y;
/** `key: str = "..."` */
const DECLARED_RE = /[\w<>[\]|. ]{0,60}?[^\S\n]=[^\S\n]*(?=["'`])/y;
/** `getenv("KEY", "...")`, `env.get("KEY", default="...")` */
const LOOKUP_RE = /(?:getenv|getProperty|env|\.(?:get|pop|fetch|getOrDefault|value_or))\(\s*["'`][^"'`]*["'`]$/i;
const LOOKUP_DEFAULT_RE = /,[^\S\n]*(?:\w+[^\S\n]*=[^\S\n]*)?(?=["'`])/y;

function matchEnd(re: RegExp, text: string, at: number): number {
  re.lastIndex = at;
  return re.test(text) ? re.lastIndex : -1;
}

/** Where a further value in quotes starts that belongs to the one read, or -1. */
function joinedValueStart(site: ValueSite, start: number, read: ReadValue): number {
  const { text } = site;
  const joined = matchEnd(JOINED_RE, text, read.end);
  if (joined !== -1 || !read.isReference) return joined;
  const alternative = matchEnd(ALTERNATIVE_RE, text, read.end);
  if (alternative !== -1) return alternative;
  if (text[read.end] === ',') return LOOKUP_RE.test(text.slice(start, read.end)) ? matchEnd(LOOKUP_DEFAULT_RE, text, read.end) : -1;
  return site.delimiter === ':' ? matchEnd(DECLARED_RE, text, read.end) : -1;
}

interface ReadValue {
  /** Where the value ends. */
  readonly end: number;
  /** Where to look for the next name. */
  readonly resume: number;
  /** Code or a placeholder, left as it is. */
  readonly isReference?: boolean;
  /** Nothing can be told after this, because a quote was never closed. */
  readonly open?: boolean;
}

export function collectAssignmentSpans(
  text: string,
  preKeyIntervals: readonly Interval[],
  outSpans: RedactionSpan[],
  lineBound: boolean,
): void {
  NAME_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = NAME_RE.exec(text)) !== null) {
    const coreStart = match.index;
    const valStart = coreStart + match[0].length;
    if (lineBound) {
      const lineBreak = match[0].indexOf('\n');
      if (lineBreak !== -1) {
        NAME_RE.lastIndex = coreStart + lineBreak + 1;
        continue;
      }
    }
    if (valStart >= text.length) break;

    let keyStart = coreStart;
    let nameStart = coreStart;
    while (nameStart > 0 && coreStart - nameStart < 64 && isNameChar(text.charCodeAt(nameStart - 1))) nameStart -= 1;
    if (coreStart > 0 && (text[coreStart - 1] === '_' || text[coreStart - 1] === '-')) keyStart = Math.max(nameStart, coreStart - 49);
    if (overlapsMergedIntervals(keyStart, valStart, preKeyIntervals)) continue;

    const nameQuote = match[2];
    const nameEnd = coreStart + match[1]!.length;
    const delimiter = match[3] as ':' | '=';
    const spaceAfter = match[4]!;
    const tight = spaceAfter === '' && valStart - nameEnd - (nameQuote?.length ?? 0) === 1;
    let site: ValueSite = { text, name: text.slice(nameStart, nameEnd), nameStart, delimiter, tight };

    let at = valStart;
    if (spaceAfter === '') {
      const next = text[at];
      if (delimiter === ':' && next === ':') {
        NAME_RE.lastIndex = at + 1;
        continue;
      }
      if (delimiter === '=' && next === '>') {
        // `'password' => '...'` gives a value; `token => ...` is a function or a branch.
        const paired = nameQuote !== undefined || text[nameStart - 1] === ':';
        if (!paired) {
          NAME_RE.lastIndex = at + 1;
          continue;
        }
        at += 1;
      } else if (next === '=' || (delimiter === '=' && next === '~')) {
        while (text[at] === '=' || text[at] === '~') at += 1;
        // `$password == word` in a shell compares with the word itself.
        if (delimiter === '=' && text[nameStart - 1] !== '$') site = { ...site, compared: true };
      } else if (delimiter === ':' && text.startsWith('${', nameStart - 2) && next !== undefined && '-=?+'.includes(next)) {
        // `${TOKEN:-default}`
        const close = text.indexOf('}', at);
        if (next === '?' || (close !== -1 && isEmptyContent(text.slice(at + 1, close)))) {
          NAME_RE.lastIndex = at + 1;
          continue;
        }
        at += 1;
      }
      if (at !== valStart) {
        const isDefault = delimiter === ':' && text[at - 1] !== ':';
        while (at < text.length && (text[at] === ' ' || text[at] === '\t')) at += 1;
        site = { ...site, tight: false, isDefault };
      }
    }
    if (at >= text.length) break;

    let limit = text.length;
    if (lineBound) {
      const lineBreak = text.indexOf('\n', at);
      if (lineBreak !== -1) limit = lineBreak;
      if (at >= limit) {
        NAME_RE.lastIndex = limit;
        continue;
      }
    }

    let resume = at;
    for (let pieces = 0; pieces < 16; pieces += 1) {
      const read = readValue(site, at, limit, nameQuote !== undefined, outSpans);
      resume = read.resume;
      if (read.open) {
        resume = limit;
        break;
      }
      const next = joinedValueStart(site, at, read);
      if (next === -1 || next >= limit) break;
      at = next;
    }
    if (resume >= text.length) break;
    NAME_RE.lastIndex = Math.max(resume, coreStart + 1);
  }
}

function readValue(
  site: ValueSite,
  at: number,
  limit: number,
  nameIsQuoted: boolean,
  outSpans: RedactionSpan[],
): ReadValue {
  const { text } = site;
  const first = text[at]!;
  if (first === '\\' && (text[at + 1] === '"' || text[at + 1] === "'")) return readEscapedQuoted(site, at, limit, nameIsQuoted, outSpans);
  if (first === '"' || first === "'") return readQuoted(site, at, limit, nameIsQuoted, outSpans);
  if (first === '`') return readTemplate(site, at, limit, nameIsQuoted, outSpans);
  return readUnquoted(site, at, limit, outSpans);
}

/**
 * A value in escaped quotes (JSON inside a string: `\"password\":\"secret\"`). A quote behind `k` backslashes means:
 * - `k % 2 === 0`: the outer string ends here, the inner one was cut off; stop before it.
 * - `k % 4 === 1`: the inner string ends here.
 * - `k % 4 === 3`: a quote inside the inner string; go on.
 */
function readEscapedQuoted(site: ValueSite, at: number, limit: number, nameIsQuoted: boolean, outSpans: RedactionSpan[]): ReadValue {
  const { text } = site;
  const quote = text[at + 1] as '"' | "'";
  const quotePrefix: '\\"' | "\\'" = quote === '"' ? '\\"' : "\\'";
  if (!nameIsQuoted && endsSurroundingText(text, site.nameStart, at, quotePrefix)) return { end: at + 2, resume: at + 2 };
  let backslashes = 0;
  for (let i = at + 2; i < limit; i += 1) {
    const ch = text[i]!;
    if (ch === '\\') {
      backslashes += 1;
      continue;
    }
    if (ch !== quote) {
      backslashes = 0;
      continue;
    }
    const k = backslashes;
    backslashes = 0;
    if ((k & 1) === 0) {
      if (!isEmptyContent(text.slice(at + 2, i))) {
        outSpans.push({ start: at, end: i, replacement: `${quotePrefix}[REDACTED]`, priority: 60, quotePrefix });
      }
      return { end: i, resume: i };
    }
    if ((k & 3) === 1) {
      if (!isEmptyContent(text.slice(at + 2, i - 1))) {
        outSpans.push({ start: at, end: i + 1, replacement: `${quotePrefix}[REDACTED]${quotePrefix}`, priority: 60, quotePrefix });
      }
      return { end: i + 1, resume: i + 1 };
    }
  }
  outSpans.push({ start: at, end: limit, replacement: `${quotePrefix}[REDACTED]`, priority: 60, quotePrefix });
  return { end: limit, resume: limit, open: true };
}

/** A value in quotes, of any length and over any number of lines. One that is never closed is hidden to the end. */
function readQuoted(site: ValueSite, at: number, limit: number, nameIsQuoted: boolean, outSpans: RedactionSpan[]): ReadValue {
  const { text } = site;
  const quote = text[at] as '"' | "'";
  if (!nameIsQuoted && endsSurroundingText(text, site.nameStart, at, quote)) return { end: at + 1, resume: at + 1 };
  const triple = quote.repeat(3);
  if (text.startsWith(triple, at)) {
    const close = text.indexOf(triple, at + 3);
    const end = close === -1 || close > limit ? limit : close;
    if (!isEmptyContent(text.slice(at + 3, end))) {
      outSpans.push({ start: at + 3, end, replacement: '[REDACTED]', priority: 60 });
    }
    return { end: Math.min(limit, end + 3), resume: Math.min(limit, end + 3) };
  }
  let i = at + 1;
  while (i < limit) {
    const ch = text[i]!;
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === quote) {
      const content = text.slice(at + 1, i);
      // `typeof token === 'string'`, `credentials === 'include'`, `[ "$password" == "$again" ]`
      const isPlainOption = text[at - 1] === ' ' && (site.compared
        ? /^[a-z][a-z-]{1,15}$/.test(content)
        : text[at - 2] === '=' && text[site.nameStart - 1] === '$' && /^\$\{?[a-z_]+\}?$/.test(content));
      if (!isPlainOption && !isEmptyContent(content)) {
        outSpans.push({ start: at, end: i + 1, replacement: `${quote}[REDACTED]${quote}`, priority: 60, quotePrefix: quote });
      }
      return { end: i + 1, resume: i + 1 };
    }
    i += 1;
  }
  outSpans.push({ start: at, end: limit, replacement: `${quote}[REDACTED]`, priority: 60, quotePrefix: quote });
  return { end: limit, resume: limit, open: true };
}

/** A value in backticks on one line: a template string, or a value set off in Markdown. */
function readTemplate(site: ValueSite, at: number, limit: number, nameIsQuoted: boolean, outSpans: RedactionSpan[]): ReadValue {
  const { text } = site;
  if (!nameIsQuoted && endsSurroundingText(text, site.nameStart, at, '`')) return { end: at + 1, resume: at + 1 };
  let i = at + 1;
  while (i < limit && text[i] !== '\n') {
    const ch = text[i]!;
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '`') {
      if (!isEmptyContent(text.slice(at + 1, i), true)) {
        outSpans.push({ start: at, end: i + 1, replacement: '`[REDACTED]`', priority: 60, quotePrefix: '`' });
      }
      return { end: i + 1, resume: i + 1 };
    }
    i += 1;
  }
  return readUnquoted(site, at, limit, outSpans);
}

function readUnquoted(site: ValueSite, at: number, limit: number, outSpans: RedactionSpan[]): ReadValue {
  const { text } = site;
  if (/^(?:(?:set|proxy)[_-])?(?:cookie|authorization)$/i.test(site.name)) {
    const lineBreak = text.slice(at, limit).search(/[\r\n]/);
    const end = headerReferenceEnd(site, at, lineBreak === -1 ? limit : at + lineBreak);
    if (end !== -1) return { end, resume: at, isReference: true };
  }
  let i = at;
  const marker = text[at] === '[' ? redactedMarkerEnd(text, at) : -1;
  if (marker !== -1) {
    // A marker on its own stays as it is, so that hiding twice changes nothing.
    if (matchEnd(AFTER_MARKER_RE, text, marker) !== -1) return { end: marker, resume: marker };
    i = marker;
  }
  while (i < limit) {
    const ch = text[i]!;
    if (ch === '[') {
      const nested = redactedMarkerEnd(text, i);
      if (nested !== -1) {
        i = nested;
        continue;
      }
    }
    if (/[\s,;}\]]/.test(ch)) break;
    i += 1;
  }
  if (i === at) return { end: at, resume: at };
  if (marker === -1 && isReference(site, at, i)) return { end: i, resume: at, isReference: true };
  outSpans.push({ start: at, end: i, replacement: '[REDACTED]', priority: 60 });
  return { end: i, resume: i };
}
