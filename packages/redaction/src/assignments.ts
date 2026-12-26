import { isSecretContent, NAME_CORE_SRC, nameStrength, SPACED_KEY_RE, type NameStrength } from './credential-names.ts';
import { secretsInText, yamlBlockAt, yamlValueEnd } from './log-values.ts';
import { headerReferenceEnd, isEmptyContent, isReference, MAX_REFERENCE_CHARS, type ValueSite } from './references.ts';
import { readSentence } from './sentences.ts';
import { overlapsMergedIntervals, type Interval, type RedactionSpan } from './spans.ts';
import { HEADER_END_RE, TextScan } from './text-scan.ts';

/** Finds the values written behind a credential's name: `password: "..."`, `API_KEY=...`, `\"token\":\"...\"`. */

const NAME_RE = new RegExp(`(?:${NAME_CORE_SRC})([\\w-]{0,40})(\\\\?["'])?\\s*(?:!(?==)|\\?(?==))?([:=])(\\s*)`, 'gi');

const REDACTED_AT_RE = /\[REDACTED(?:_[A-Z0-9_]+)?\]/y;
const CLOSING_BRACE_RE = /\}/g;

/** What ends the text around a marker, as in `` `password: [REDACTED]`. ``, and does not go on with a value. */
const AFTER_MARKER_RE = /(?=[\s,;}\]]|$)|[)"'`.:!?<>|]{1,6}(?=[\s,;}\]]|$)|\\[nrt"']/y;

function redactedMarkerEnd(text: string, at: number): number {
  REDACTED_AT_RE.lastIndex = at;
  return REDACTED_AT_RE.test(text) ? REDACTED_AT_RE.lastIndex : -1;
}

function isNameChar(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 45;
}

/**
 * True when the quote at `quoteAt` ends the text the name stands in (`'Password: '`) and so starts no value:
 * an odd number of such quotes stands before it on its line, and code or the end of the line comes after it.
 */
function endsSurroundingText({ text, scan, nameStart }: ValueSite, quoteAt: number, quote: string): boolean {
  const after = text[quoteAt + quote.length];
  if (after !== undefined && !/[)\],;}\s+.:<>?|&"'`\\]/.test(after)) return false;
  return scan.isInQuotes(quote, nameStart);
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
const MAX_JOINED_VALUES = 16;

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

interface FoundName {
  readonly site: ValueSite;
  readonly strength: NameStrength;
  readonly isQuoted: boolean;
  /** Where the value starts, or the length of the text when there is none yet. */
  readonly at: number;
}

interface ReadValue {
  /** Where the value ends. */
  readonly end: number;
  /** Where to look for the next name. */
  readonly resume: number;
  /** Code or a placeholder, left as it is. */
  readonly isReference?: boolean;
  /** Its quote was never closed, so nothing can be told after it. */
  readonly isOpen?: boolean;
}

/** `Server=...;Uid=sa;` */
const USER_BEFORE_RE = /(?:^|[;\s"'`])(?:uid|user(?: ?id|name)?|login|usr) ?=[^;\n]*;\s*$/i;

function strengthAt(text: string, name: string, nameStart: number): NameStrength | undefined {
  if (/^pwd$/i.test(name) && USER_BEFORE_RE.test(text.slice(Math.max(0, nameStart - 160), nameStart))) return 'always';
  if (/^key$/i.test(name)) return SPACED_KEY_RE.test(text.slice(Math.max(0, nameStart - 24), nameStart)) ? 'likely' : undefined;
  return nameStrength(name);
}

/** What stands in front of a value: its name and how the two are joined. A number tells where to look on instead. */
function readName(scan: TextScan, match: RegExpExecArray): FoundName | number {
  const { text } = scan;
  const nameQuote = match[2];
  const delimiter = match[3] as ':' | '=';
  const spaceAfter = match[4]!;
  const valStart = match.index + match[0].length;
  let nameEnd = match.index;
  while (nameEnd < text.length && isNameChar(text.charCodeAt(nameEnd))) nameEnd += 1;
  let nameStart = match.index;
  while (nameStart > 0 && match.index - nameStart < 64 && isNameChar(text.charCodeAt(nameStart - 1))) nameStart -= 1;
  const name = text.slice(nameStart, nameEnd);
  const strength = strengthAt(text, name, nameStart);
  if (strength === undefined) return nameEnd;

  const tight = spaceAfter === '' && valStart - nameEnd - (nameQuote?.length ?? 0) === 1;
  let site: ValueSite = { text, scan, name, nameStart, delimiter, tight };
  let at = valStart;
  if (spaceAfter === '') {
    const next = text[at];
    if (delimiter === ':' && next === ':') return at + 1;
    if (delimiter === '=' && next === '>') {
      // `'password' => '...'` gives a value; `token => ...` is a function or a branch.
      if (nameQuote === undefined && text[nameStart - 1] !== ':') return at + 1;
      at += 1;
    } else if (next === '=' || (delimiter === '=' && next === '~')) {
      while (text[at] === '=' || text[at] === '~') at += 1;
      // `$password == word` in a shell compares with the word itself.
      if (delimiter === '=' && text[nameStart - 1] !== '$') site = { ...site, compared: true };
    } else if (delimiter === ':' && text.startsWith('${', nameStart - 2) && next !== undefined && '-=?+'.includes(next)) {
      // `${TOKEN:-default}`
      const close = scan.next(CLOSING_BRACE_RE, at);
      if (next === '?' || (close < text.length && isEmptyContent(text.slice(at + 1, close)))) return at + 1;
      at += 1;
    }
    if (at !== valStart) {
      const isDefault = delimiter === ':' && text[at - 1] !== ':';
      while (at < text.length && (text[at] === ' ' || text[at] === '\t')) at += 1;
      site = { ...site, tight: false, isDefault };
    }
  }
  return { site, strength, isQuoted: nameQuote !== undefined, at };
}

export function collectAssignmentSpans(
  scan: TextScan,
  preKeyIntervals: readonly Interval[],
  outSpans: RedactionSpan[],
): void {
  const { text } = scan;
  NAME_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = NAME_RE.exec(text)) !== null) {
    const found = readName(scan, match);
    if (typeof found === 'number') {
      NAME_RE.lastIndex = found;
      continue;
    }
    let { at } = found;
    if (at >= text.length) break;
    const before = text[match.index - 1];
    const keyStart = before === '_' || before === '-' ? Math.max(found.site.nameStart, match.index - 49) : match.index;
    if (overlapsMergedIntervals(keyStart, match.index + match[0].length, preKeyIntervals)) continue;

    let resume = at;
    for (let pieces = 0; pieces < MAX_JOINED_VALUES; pieces += 1) {
      const read = readValue(found, at, outSpans);
      resume = read.resume;
      if (read.isOpen) break;
      const next = joinedValueStart(found.site, at, read);
      if (next === -1) break;
      at = next;
    }
    if (resume >= text.length) break;
    NAME_RE.lastIndex = Math.max(resume, match.index + 1);
  }
}

/** The same for a value whose name stands in the field before it: `name: DB_PASSWORD`, `value: ...`. `nameStart` is where `value` starts. */
export function collectValueSpans(
  scan: TextScan,
  { name, strength, nameStart, at }: { readonly name: string; readonly strength: NameStrength; readonly nameStart: number; readonly at: number },
  outSpans: RedactionSpan[],
): void {
  if (at >= scan.text.length) return;
  const found: FoundName = { site: { text: scan.text, scan, name, nameStart, delimiter: ':', tight: false }, strength, isQuoted: true, at };
  const { end } = readValue(found, at, outSpans);
  const last = outSpans.at(-1);
  // Without quotes and brackets it goes to the end of its line.
  if (last?.start === at && last.end === end && !/["'`\\]/.test(scan.text[at]!) && !endsAtBrackets(found.site, at)) {
    outSpans[outSpans.length - 1] = { ...last, end: Math.max(end, yamlValueEnd(scan, nameStart, at)) };
  }
}

function isHidden({ site, strength }: FoundName, content: string, isTemplate = false): boolean {
  return !isEmptyContent(content, isTemplate) && isSecretContent(strength, site.name, content);
}

/** Behind quotes. Text in them that is not hidden may have further names in it, unless there is nothing but placeholders. */
function pastQuotes({ strength }: FoundName, at: number, end: number, hidden: boolean): ReadValue {
  return { end, resume: hidden || strength === 'always' ? end : at + 1 };
}

/** A value whose quote is never closed goes on to the end of the text. */
function readUnclosed(found: FoundName, at: number, quotePrefix: '"' | "'" | '\\"' | "\\'", outSpans: RedactionSpan[]): ReadValue {
  const start = at + quotePrefix.length;
  const end = found.site.text.length;
  if (found.strength === 'likely') {
    const content = found.site.text.slice(start);
    // Several words are no secret, whatever comes after them.
    if (/\s/.test(content.replace(/^Bearer\s+/i, ''))) return { end: start, resume: start };
    if (!isHidden(found, content)) return { end, resume: start, isOpen: true };
  }
  outSpans.push({ start: at, end, replacement: `${quotePrefix}[REDACTED]`, priority: 60, quotePrefix });
  return { end, resume: end, isOpen: true };
}

function readValue(found: FoundName, at: number, outSpans: RedactionSpan[]): ReadValue {
  const { text } = found.site;
  const first = text[at]!;
  if (first === '\\' && (text[at + 1] === '"' || text[at + 1] === "'")) return readEscapedQuoted(found, at, outSpans);
  if (first === '"' || first === "'") return readQuoted(found, at, outSpans);
  if (first === '`') return readTemplate(found, at, outSpans);
  return readUnquoted(found, at, outSpans);
}

/** What stands in front of the value is text in quotes that ends here. */
function readEndOfText({ site, isQuoted }: FoundName, at: number, quote: string): ReadValue | undefined {
  if (isQuoted || !endsSurroundingText(site, at, quote)) return undefined;
  const end = at + quote.length;
  return { end, resume: end };
}

/**
 * A value in escaped quotes (JSON inside a string: `\"password\":\"secret\"`). A quote behind `k` backslashes means:
 * - `k % 2 === 0`: the outer string ends here, the inner one was cut off; stop before it.
 * - `k % 4 === 1`: the inner string ends here.
 * - `k % 4 === 3`: a quote inside the inner string; go on.
 */
function readEscapedQuoted(found: FoundName, at: number, outSpans: RedactionSpan[]): ReadValue {
  const { text } = found.site;
  const quote = text[at + 1] as '"' | "'";
  const quotePrefix: '\\"' | "\\'" = quote === '"' ? '\\"' : "\\'";
  const endOfText = readEndOfText(found, at, quotePrefix);
  if (endOfText) return endOfText;
  let backslashes = 0;
  for (let i = at + 2; i < text.length; i += 1) {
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
      const hidden = isHidden(found, text.slice(at + 2, i));
      if (hidden) outSpans.push({ start: at, end: i, replacement: `${quotePrefix}[REDACTED]`, priority: 60, quotePrefix });
      return pastQuotes(found, at, i, hidden);
    }
    if ((k & 3) === 1) {
      const hidden = isHidden(found, text.slice(at + 2, i - 1));
      if (hidden) outSpans.push({ start: at, end: i + 1, replacement: `${quotePrefix}[REDACTED]${quotePrefix}`, priority: 60, quotePrefix });
      return pastQuotes(found, at, i + 1, hidden);
    }
  }
  return readUnclosed(found, at, quotePrefix, outSpans);
}

/** A value in quotes, of any length and over any number of lines. */
function readQuoted(found: FoundName, at: number, outSpans: RedactionSpan[]): ReadValue {
  const { site } = found;
  const { text } = site;
  const quote = text[at] as '"' | "'";
  const endOfText = readEndOfText(found, at, quote);
  if (endOfText) return endOfText;
  const triple = quote.repeat(3);
  if (text.startsWith(triple, at)) {
    const close = text.indexOf(triple, at + 3);
    const end = close === -1 ? text.length : close;
    const hidden = isHidden(found, text.slice(at + 3, end));
    if (hidden) outSpans.push({ start: at + 3, end, replacement: '[REDACTED]', priority: 60 });
    return pastQuotes(found, at + 2, Math.min(text.length, end + 3), hidden);
  }
  let i = at + 1;
  while (i < text.length) {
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
      const hidden = !isPlainOption && isHidden(found, content);
      if (hidden) outSpans.push({ start: at, end: i + 1, replacement: `${quote}[REDACTED]${quote}`, priority: 60, quotePrefix: quote });
      return pastQuotes(found, at, i + 1, hidden);
    }
    i += 1;
  }
  return readUnclosed(found, at, quote, outSpans);
}

/** A value in backticks on one line: a template string, or a value set off in Markdown. */
function readTemplate(found: FoundName, at: number, outSpans: RedactionSpan[]): ReadValue {
  const { text } = found.site;
  const endOfText = readEndOfText(found, at, '`');
  if (endOfText) return endOfText;
  let i = at + 1;
  while (i < text.length && text[i] !== '\n') {
    const ch = text[i]!;
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '`') {
      const hidden = isHidden(found, text.slice(at + 1, i), true);
      if (hidden) outSpans.push({ start: at, end: i + 1, replacement: '`[REDACTED]`', priority: 60, quotePrefix: '`' });
      return pastQuotes(found, at, i + 1, hidden);
    }
    i += 1;
  }
  return readUnquoted(found, at, outSpans);
}

/** How far back on its line a name is known to stand inside brackets. */
const BRACKET_LOOKBACK_CHARS = 240;

/** Whether a name stands inside brackets that are still open on its line, so that one of them may end its value. */
function isInBrackets(text: string, nameStart: number): boolean {
  let depth = 0;
  for (let i = nameStart - 1; i >= 0 && nameStart - i <= BRACKET_LOOKBACK_CHARS; i -= 1) {
    switch (text.charCodeAt(i)) {
      case 0x0a: // \n
        return false;
      case 0x7d: // }
      case 0x5d: // ]
      case 0x29: // )
        depth += 1;
        break;
      case 0x7b: // {
      case 0x5b: // [
      case 0x28: // (
        if (depth === 0) return true;
        depth -= 1;
        break;
    }
  }
  return false;
}

/** A comma or semicolon that ends a value: at the end of a word, or in front of the next name (`a=1,b=2`). */
const VALUE_BREAK_SRC = '[,;](?:$|[\\s"\'`{}[\\](),;<\\\\]|[\\w.-]{1,64}(?: [\\w.-]{1,32}){0,2}\\s?[=:])';
/** What ends a value without quotes that stands in no brackets. */
const VALUE_END_RE = new RegExp(`\\s|[,;](?<=["'\`].)|${VALUE_BREAK_SRC}`, 'g');

/** Whether the brackets around a name, or those its value begins with, may end the value. */
function endsAtBrackets(site: ValueSite, at: number): boolean {
  return (site.delimiter === ':' && /[{[]/.test(site.text[at]!)) || isInBrackets(site.text, site.nameStart);
}

/** Up to the first sign that may end code, or longer than any that is taken for a reference. */
const CODE_PART_RE = new RegExp(`[^,;}\\]]{0,${MAX_REFERENCE_CHARS + 1}}`, 'y');

function hideInLog({ site: { text, scan, name, nameStart }, strength }: FoundName, at: number, wordEnd: number, isCode: boolean, outSpans: RedactionSpan[]): void {
  for (const value of secretsInText({ scan, name, nameStart, at, wordEnd, isCode })) {
    if (isSecretContent(strength, name, text.slice(value.start, value.end))) outSpans.push({ ...value, replacement: '[REDACTED]', priority: 60 });
  }
}

/** A plain word, which is only a name in code where nothing is attached to it. */
const PLAIN_WORD_RE = /^(?!(?:null|undefined|none|nil|true|false)$)[A-Za-z_][\w-]*$/i;

function readUnquoted(found: FoundName, at: number, outSpans: RedactionSpan[]): ReadValue {
  const { site } = found;
  const { text } = site;
  if (/^(?:(?:set|proxy)[_-])?(?:cookie|authorization)$/i.test(site.name)) {
    const end = headerReferenceEnd(site, at, site.scan.next(HEADER_END_RE, at));
    if (end !== -1) return { end, resume: at, isReference: true };
  }
  const marker = text[at] === '[' ? redactedMarkerEnd(text, at) : -1;
  // A marker on its own stays as it is, so that hiding twice changes nothing.
  if (marker !== -1 && matchEnd(AFTER_MARKER_RE, text, marker) !== -1) return { end: marker, resume: marker };

  const isText = site.delimiter === ':' && !site.tight && !found.isQuoted;
  const isLogText = isText && site.scan.isLog;
  if (site.scan.isLog && site.delimiter === ':') {
    const block = yamlBlockAt(site.scan, site.nameStart, at);
    if (block && isHidden(found, text.slice(block.start, block.end))) {
      outSpans.push({ ...block, replacement: '[REDACTED]', priority: 60 });
      return { end: block.end, resume: block.end };
    }
  }

  const inBrackets = endsAtBrackets(site, at);
  const end = inBrackets ? site.scan.endInBrackets(startInBrackets(text, at, marker)) : site.scan.next(VALUE_END_RE, at);
  if (end === at) return { end: at, resume: at };

  if (marker === -1) {
    const stop = Math.min(end, matchEnd(CODE_PART_RE, text, at));
    const goesOn = !inBrackets && !/^[)}\]]*$/.test(text.slice(stop, end)) && PLAIN_WORD_RE.test(text.slice(at, stop));
    if (stop > at && !goesOn && isReference(site, at, stop)) {
      if (isLogText) hideInLog(found, at, end, true, outSpans);
      return { end: stop, resume: at, isReference: true };
    }
  }
  if (!isSecretContent(found.strength, site.name, text.slice(at, end))) {
    if (isLogText) hideInLog(found, at, end, true, outSpans);
    return { end, resume: at, isReference: true };
  }
  if (site.scan.isLog) {
    outSpans.push({ start: at, end: site.scan.endInQuotes(site.nameStart, at, end), replacement: '[REDACTED]', priority: 60 });
    if (isLogText) hideInLog(found, at, end, false, outSpans);
  } else {
    // `Missing token: check your settings`
    const sentence = isText ? readSentence(site.scan, site.name, site.nameStart, at) : undefined;
    if (sentence) {
      if (sentence.value) outSpans.push({ ...sentence.value, replacement: '[REDACTED]', priority: 60 });
      return { end: at, resume: at, isReference: true };
    }
    outSpans.push({ start: at, end, replacement: '[REDACTED]', priority: 60 });
  }
  // `password: firstpassword: second`: what ends in a name again may have its own value behind it.
  return { end, resume: /[:=]/.test(text[end - 1]!) ? at : end };
}

/** A bracket the value begins with is ended by the first one that closes. */
function startInBrackets(text: string, at: number, marker: number): number {
  if (marker !== -1) return marker;
  return /[{[]/.test(text[at]!) ? at + 1 : at;
}
