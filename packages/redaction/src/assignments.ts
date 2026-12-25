import { isSecretContent, NAME_CORE_SRC, nameStrength, SPACED_KEY_RE, type NameStrength } from './credential-names.ts';
import { headerReferenceEnd, isEmptyContent, isReference, MAX_REFERENCE_CHARS, type ValueSite } from './references.ts';
import { overlapsMergedIntervals, type Interval, type RedactionSpan } from './spans.ts';
import { HEADER_END_RE, TextScan } from './text-scan.ts';

/** Finds the values written behind a credential's name: `password: "..."`, `API_KEY=...`, `\"token\":\"...\"`. */

const NAME_RE = new RegExp(`(?:${NAME_CORE_SRC})([\\w-]{0,40})(\\\\?["'])?\\s*(?:!(?==)|\\?(?==))?([:=])(\\s*)`, 'gi');
/** A name at the end of a text. */
const LAST_NAME_RE = /([\w-]{1,100})(?:\\?["'])?$/;
const MIN_GAP_CHARS = 64;

const REDACTED_AT_RE = /\[REDACTED(?:_[A-Z0-9_]+)?\]/y;
const LINE_END_RE = /\n/g;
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

function isLetter(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z]/.test(ch);
}

/**
 * True when the quote at `quoteAt` ends the text the name stands in (`'Password: '`) and so starts no value:
 * an odd number of such quotes stands before it on its line, and code or the end of the line comes after it.
 */
function endsSurroundingText({ text, scan, nameStart }: ValueSite, quoteAt: number, quote: string): boolean {
  const after = text[quoteAt + quote.length];
  if (after !== undefined && !/[)\],;}\s+.:<>?|&"'`\\]/.test(after)) return false;
  const count = scan.quotesBefore(quote, nameStart, (i) =>
    !(quote.length === 1 && text[i - 1] === '\\') && !(quote === "'" && isLetter(text[i - 1]) && isLetter(text[i + 1])));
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
  /** Text still to come could change where it ends or whether it is hidden. */
  readonly mayGoOn?: boolean;
  /** Without quotes, and hidden. */
  readonly isUnquoted?: boolean;
}

/** `Server=...;Uid=sa;` */
const USER_BEFORE_RE = /(?:^|[;\s"'`])(?:uid|user(?: ?id|name)?|login|usr) ?=[^;\n]*;\s*$/i;

function strengthAt(text: string, name: string, nameStart: number): NameStrength | undefined {
  if (/^pwd$/i.test(name) && USER_BEFORE_RE.test(text.slice(Math.max(0, nameStart - 160), nameStart))) return 'always';
  if (/^key$/i.test(name)) return SPACED_KEY_RE.test(text.slice(Math.max(0, nameStart - 24), nameStart)) ? 'likely' : undefined;
  return nameStrength(name);
}

/** What stands in front of a value: its name and how the two are joined. A number tells where to look on instead. */
function readName(scan: TextScan, match: RegExpExecArray, lineBound: boolean): FoundName | number {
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
  if (lineBound) {
    const lineBreak = text.slice(nameEnd, valStart).indexOf('\n');
    if (lineBreak !== -1) return nameEnd + lineBreak + 1;
  }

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
  lineBound: boolean,
): void {
  const { text } = scan;
  NAME_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = NAME_RE.exec(text)) !== null) {
    const found = readName(scan, match, lineBound);
    if (typeof found === 'number') {
      NAME_RE.lastIndex = found;
      continue;
    }
    let { at } = found;
    if (at >= text.length) break;
    const before = text[match.index - 1];
    const keyStart = before === '_' || before === '-' ? Math.max(found.site.nameStart, match.index - 49) : match.index;
    if (overlapsMergedIntervals(keyStart, match.index + match[0].length, preKeyIntervals)) continue;

    let limit = text.length;
    if (lineBound) {
      limit = scan.next(LINE_END_RE, at);
      if (at >= limit) {
        NAME_RE.lastIndex = limit;
        continue;
      }
    }

    let resume = at;
    for (let pieces = 0; pieces < MAX_JOINED_VALUES; pieces += 1) {
      const read = readValue(found, at, limit, outSpans);
      resume = read.resume;
      if (read.isOpen) break;
      const next = joinedValueStart(found.site, at, read);
      if (next === -1 || next >= limit) break;
      at = next;
    }
    if (resume >= text.length) break;
    NAME_RE.lastIndex = Math.max(resume, match.index + 1);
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
function readUnclosed(found: FoundName, at: number, limit: number, quotePrefix: '"' | "'" | '\\"' | "\\'", outSpans: RedactionSpan[]): ReadValue {
  const start = at + quotePrefix.length;
  if (found.strength === 'likely') {
    const content = found.site.text.slice(start, limit);
    // Several words are no secret, whatever comes after them.
    if (/\s/.test(content.replace(/^Bearer\s+/i, ''))) return { end: start, resume: start };
    if (!isHidden(found, content)) return { end: limit, resume: start, isOpen: true };
  }
  outSpans.push({ start: at, end: limit, replacement: `${quotePrefix}[REDACTED]`, priority: 60, quotePrefix });
  return { end: limit, resume: limit, isOpen: true };
}

function readValue(found: FoundName, at: number, limit: number, outSpans: RedactionSpan[]): ReadValue {
  const { text } = found.site;
  const first = text[at]!;
  if (first === '\\' && (text[at + 1] === '"' || text[at + 1] === "'")) return readEscapedQuoted(found, at, limit, outSpans);
  if (first === '"' || first === "'") return readQuoted(found, at, limit, outSpans);
  if (first === '`') return readTemplate(found, at, limit, outSpans);
  return readUnquoted(found, at, limit, outSpans);
}

/** What stands in front of the value is text in quotes that ends here. At the very end of a text that is not certain yet. */
function readEndOfText({ site, isQuoted }: FoundName, at: number, quote: string): ReadValue | undefined {
  if (isQuoted || !endsSurroundingText(site, at, quote)) return undefined;
  const end = at + quote.length;
  return { end, resume: end, mayGoOn: end >= site.text.length };
}

/**
 * A value in escaped quotes (JSON inside a string: `\"password\":\"secret\"`). A quote behind `k` backslashes means:
 * - `k % 2 === 0`: the outer string ends here, the inner one was cut off; stop before it.
 * - `k % 4 === 1`: the inner string ends here.
 * - `k % 4 === 3`: a quote inside the inner string; go on.
 */
function readEscapedQuoted(found: FoundName, at: number, limit: number, outSpans: RedactionSpan[]): ReadValue {
  const { text } = found.site;
  const quote = text[at + 1] as '"' | "'";
  const quotePrefix: '\\"' | "\\'" = quote === '"' ? '\\"' : "\\'";
  const endOfText = readEndOfText(found, at, quotePrefix);
  if (endOfText) return endOfText;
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
  return readUnclosed(found, at, limit, quotePrefix, outSpans);
}

/** A value in quotes, of any length and over any number of lines. */
function readQuoted(found: FoundName, at: number, limit: number, outSpans: RedactionSpan[]): ReadValue {
  const { site } = found;
  const { text } = site;
  const quote = text[at] as '"' | "'";
  const endOfText = readEndOfText(found, at, quote);
  if (endOfText) return endOfText;
  const triple = quote.repeat(3);
  if (text.startsWith(triple, at)) {
    const close = text.indexOf(triple, at + 3);
    const end = close === -1 || close > limit ? limit : close;
    const hidden = isHidden(found, text.slice(at + 3, end));
    if (hidden) outSpans.push({ start: at + 3, end, replacement: '[REDACTED]', priority: 60 });
    return { ...pastQuotes(found, at + 2, Math.min(limit, end + 3), hidden), mayGoOn: close === -1 };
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
      const hidden = !isPlainOption && isHidden(found, content);
      if (hidden) outSpans.push({ start: at, end: i + 1, replacement: `${quote}[REDACTED]${quote}`, priority: 60, quotePrefix: quote });
      return pastQuotes(found, at, i + 1, hidden);
    }
    i += 1;
  }
  return readUnclosed(found, at, limit, quote, outSpans);
}

/** A value in backticks on one line: a template string, or a value set off in Markdown. */
function readTemplate(found: FoundName, at: number, limit: number, outSpans: RedactionSpan[]): ReadValue {
  const { text } = found.site;
  const endOfText = readEndOfText(found, at, '`');
  if (endOfText) return endOfText;
  let i = at + 1;
  while (i < limit && text[i] !== '\n') {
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
  return { ...readUnquoted(found, at, limit, outSpans), mayGoOn: i >= text.length };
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
const VALUE_BREAK_RE = new RegExp(VALUE_BREAK_SRC, 'y');
/** One that may still become such, once more of the text is known. */
const OPEN_VALUE_BREAK_RE = /[,;][\w.-]{0,64}(?: [\w.-]{0,32}){0,3}$/y;
const MAX_OPEN_BREAK_CHARS = 164;
/** What ends a value without quotes that stands in no brackets, as `unquotedStep` has it. */
const VALUE_END_RE = new RegExp(`\\s|[,;](?<=["'\`].)|${VALUE_BREAK_SRC}`, 'g');

export interface UnquotedState {
  readonly inBrackets: boolean;
  /** Brackets opened inside the value. */
  depth: number;
}

/** Whether a value without quotes ends before the character at `i`. `open` means that only text still to come can tell. */
export function unquotedStep(text: string, i: number, state: UnquotedState): 'on' | 'end' | 'open' {
  const ch = text[i]!;
  if (/\s/.test(ch)) return 'end';
  if (state.inBrackets) {
    if (ch === '{' || ch === '[') state.depth += 1;
    else if (ch === '}' || ch === ']' || ch === ',' || ch === ';') {
      if (state.depth === 0) return 'end';
      if (ch === '}' || ch === ']') state.depth -= 1;
    }
    return 'on';
  }
  if (ch !== ',' && ch !== ';') return 'on';
  if (/["'`]/.test(text[i - 1] ?? '') || matchEnd(VALUE_BREAK_RE, text, i) !== -1) return 'end';
  return matchEnd(OPEN_VALUE_BREAK_RE, text, i) === -1 ? 'on' : 'open';
}

/** Whether the brackets around a name, or those its value begins with, may end the value. */
function endsAtBrackets(site: ValueSite, at: number): boolean {
  return (site.delimiter === ':' && /[{[]/.test(site.text[at]!)) || isInBrackets(site.text, site.nameStart);
}

/** Up to the first sign that may end code, or longer than any that is taken for a reference. */
const CODE_PART_RE = new RegExp(`[^,;}\\]]{0,${MAX_REFERENCE_CHARS + 1}}`, 'y');

/** A plain word, which is only a name in code where nothing is attached to it. */
const PLAIN_WORD_RE = /^(?!(?:null|undefined|none|nil|true|false)$)[A-Za-z_][\w-]*$/i;

function readUnquoted(found: FoundName, at: number, limit: number, outSpans: RedactionSpan[]): ReadValue {
  const { site } = found;
  const { text } = site;
  if (/^(?:(?:set|proxy)[_-])?(?:cookie|authorization)$/i.test(site.name)) {
    const end = headerReferenceEnd(site, at, Math.min(limit, site.scan.next(HEADER_END_RE, at)));
    if (end !== -1) return { end, resume: at, isReference: true };
  }
  const marker = text[at] === '[' ? redactedMarkerEnd(text, at) : -1;
  // A marker on its own stays as it is, so that hiding twice changes nothing.
  if (marker !== -1 && matchEnd(AFTER_MARKER_RE, text, marker) !== -1) return { end: marker, resume: marker, mayGoOn: marker === text.length };

  const inBrackets = endsAtBrackets(site, at);
  const end = Math.min(limit, inBrackets ? site.scan.endInBrackets(startInBrackets(text, at, marker)) : site.scan.next(VALUE_END_RE, at));
  if (end === at) return { end: at, resume: at };
  const mayGoOn = (!inBrackets && hasOpenBreak(text, at, end)) || (end + 1 >= text.length && (end === text.length || /[,;]/.test(text[end]!)));

  if (marker === -1) {
    const stop = Math.min(end, matchEnd(CODE_PART_RE, text, at));
    const goesOn = !inBrackets && !/^[)}\]]*$/.test(text.slice(stop, end)) && PLAIN_WORD_RE.test(text.slice(at, stop));
    if (stop > at && !goesOn && isReference(site, at, stop)) return { end: stop, resume: at, isReference: true, mayGoOn };
  }
  if (!isSecretContent(found.strength, site.name, text.slice(at, end))) return { end, resume: at, isReference: true, mayGoOn };
  outSpans.push({ start: at, end, replacement: '[REDACTED]', priority: 60 });
  // `password: firstpassword: second`: what ends in a name again may have its own value behind it.
  return { end, resume: /[:=]/.test(text[end - 1]!) ? at : end, mayGoOn, isUnquoted: true };
}

/** A bracket the value begins with is ended by the first one that closes. */
function startInBrackets(text: string, at: number, marker: number): number {
  if (marker !== -1) return marker;
  return /[{[]/.test(text[at]!) ? at + 1 : at;
}

/** Whether a comma or semicolon in the value may still turn out to end it. */
function hasOpenBreak(text: string, at: number, end: number): boolean {
  for (let i = Math.max(at, text.length - MAX_OPEN_BREAK_CHARS); i < end; i += 1) {
    if ((text[i] === ',' || text[i] === ';') && matchEnd(OPEN_VALUE_BREAK_RE, text, i) !== -1) return true;
  }
  return false;
}

/** How a value without quotes goes on behind the end of the text. */
function stateAtEnd(site: ValueSite, at: number): UnquotedState {
  const { text } = site;
  const state: UnquotedState = { inBrackets: endsAtBrackets(site, at), depth: 0 };
  if (!state.inBrackets) return state;
  const marker = text[at] === '[' ? redactedMarkerEnd(text, at) : -1;
  for (let i = startInBrackets(text, at, marker); i < text.length; i += 1) {
    if (unquotedStep(text, i, state) === 'end') break;
  }
  return state;
}

/** A name whose value is not known yet or not complete at the end of a text, because more of the text is still to come. */
export interface OpenAssignment {
  readonly nameStart: number;
  readonly name: string;
  /** Where the value starts, or the space in front of it. */
  readonly valueStart: number;
  readonly kind: 'gap' | 'quoted' | 'triple' | 'escaped' | 'template' | 'unquoted';
  /** Whether what is known of the value is hidden. */
  readonly isHidden: boolean;
  readonly state?: UnquotedState | undefined;
}

function kindOfValue(text: string, at: number): OpenAssignment['kind'] {
  const first = text[at]!;
  if (first === '"' || first === "'") return text.startsWith(first.repeat(3), at) ? 'triple' : 'quoted';
  if (first === '\\' && /["']/.test(text[at + 1] ?? '')) return 'escaped';
  return first === '`' && !text.includes('\n', at) ? 'template' : 'unquoted';
}

export function findOpenAssignment(text: string): OpenAssignment | undefined {
  const scan = new TextScan(text);
  NAME_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = NAME_RE.exec(text)) !== null) {
    const found = readName(scan, match, false);
    if (typeof found === 'number') {
      NAME_RE.lastIndex = found;
      continue;
    }
    const { site } = found;
    let { at } = found;
    const quoteBefore = /\\?["']$/.exec(text.slice(Math.max(0, site.nameStart - 2), site.nameStart));
    const nameStart = site.nameStart - (quoteBefore?.[0].length ?? 0);
    if (at >= text.length) return { nameStart, name: site.name, valueStart: text.trimEnd().length, kind: 'gap', isHidden: false };
    let resume = at;
    for (let pieces = 0; pieces < MAX_JOINED_VALUES; pieces += 1) {
      const spans: RedactionSpan[] = [];
      const read = readValue(found, at, text.length, spans);
      if (read.isOpen || read.mayGoOn) {
        const state = read.isUnquoted ? stateAtEnd(site, at) : undefined;
        return { nameStart, name: site.name, valueStart: at, kind: kindOfValue(text, at), isHidden: spans.length > 0, state };
      }
      resume = read.resume;
      const next = joinedValueStart(site, at, read);
      if (next === -1) break;
      at = next;
    }
    NAME_RE.lastIndex = Math.max(resume, match.index + 1);
  }
  return undefined;
}

/** `password` and a wide gap at the end of a text: where the name starts and where the gap does. */
export function findNameBeforeGap(text: string): { readonly nameStart: number; readonly name: string; readonly gapStart: number } | undefined {
  const gapStart = text.trimEnd().length;
  if (text.length - gapStart < MIN_GAP_CHARS) return undefined;
  const match = LAST_NAME_RE.exec(text.slice(Math.max(0, gapStart - 104), gapStart));
  if (!match || nameStrength(match[1]!) === undefined) return undefined;
  return { nameStart: gapStart - match[0].length, name: match[1]!, gapStart };
}

/** Whether a place stands inside the quotes of a credential's value, which goes on over whatever is written there. */
export function isInsideQuotedValue(text: string, place: number): boolean {
  if (place <= 0) return false;
  const scan = new TextScan(text);
  NAME_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = NAME_RE.exec(text)) !== null) {
    const found = readName(scan, match, false);
    if (typeof found === 'number') {
      NAME_RE.lastIndex = found;
      continue;
    }
    let { at } = found;
    let resume = at;
    for (let pieces = 0; pieces < MAX_JOINED_VALUES; pieces += 1) {
      if (at >= place) return false;
      const spans: RedactionSpan[] = [];
      const read = readValue(found, at, text.length, spans);
      if (kindOfValue(text, at) !== 'unquoted' && spans.some((span) => span.start < place && span.end > place)) return true;
      resume = read.resume;
      if (read.isOpen) break;
      const next = joinedValueStart(found.site, at, read);
      if (next === -1) break;
      at = next;
    }
    NAME_RE.lastIndex = Math.max(resume, match.index + 1);
  }
  return false;
}
