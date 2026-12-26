import { collectValueSpans } from './assignments.ts';
import { isSecretContent, nameStrength, type NameStrength } from './credential-names.ts';
import { isEmptyContent } from './references.ts';
import type { RedactionSpan } from './spans.ts';
import { HEADER_END_RE, type TextScan } from './text-scan.ts';

/**
 * Finds what stands in a field whose name means a password or a key, where the name is not joined to the value:
 * `<password>...</password>`, `<add key="ApiKey" value="..."/>`, `{"name":"DB_PASSWORD","value":"..."}`, a form's `name="password"`.
 */

const FIELD_NAME_RE = /(?:key|pass|pwd|secret|token|cookie|credential)[\w-]{0,40}(?=\\?["']|[\s/]|>|&gt;)/gi;
const MAX_NAME_CHARS = 64;

const TAG_START_RE = /(?:<|&lt;)(?:[\w.-]{1,40}:)?$/i;
/** `\n` in JSON is written as two characters. */
const SPACE_SRC = '(?:\\s|\\\\[nrt])*';
const LEADING_SPACE_RE = new RegExp(SPACE_SRC, 'y');
/** The rest of the tag. */
const TAG_REST_RE = /(?:\s[^<>]{0,400}?)?(?<!\/)(?:>|&gt;)/y;
const CDATA_RE = /<!\[CDATA\[/y;

/** What stands in front of a value; in front of the name of a field in JSON it is a bracket or a comma. */
const JOINED_RE = /[:=]\s*\\?["']?$/;
const NAMED_FIELD_RE = /(?<![\w-])(name|key|id|field|variable|type)\\?["']?\s*[:=]\s*\\?["']?$/i;
/** From the end of a field to the value of the one behind it, in JSON and YAML and among the attributes of a tag. */
const NEXT_FIELD_RE = new RegExp(`(?=[\\s,"'\\\\])(\\\\?["']?${SPACE_SRC}(?:,${SPACE_SRC})?\\\\?["']?)([\\w.-]{1,40})\\\\?["']?[ \\t]*:[ \\t]*`, 'y');
const NEXT_PLAIN_ATTRIBUTE_RE = /(\\?["']\s+)([\w:.-]{1,40})\s*=\s*(?=\\?["'])/y;
/** A value that only stands between the name and the value that belong together. */
const PLAIN_VALUE_RE = /"[^"\\]{0,200}(?=")|'[^'\\]{0,200}(?=')|\\"[^"\\]{0,200}(?=\\")|[^\s"'\\,{}[\]][^"'\\,{}[\]\r\n]{0,200}/y;
const MAX_FIELDS = 8;
/** What a field may be called that names another one. */
const NAMING_KEYS: ReadonlySet<string> = new Set(['name', 'key', 'field', 'variable']);
/** A field called `value` that may stand in front of its name. */
const VALUE_FIELD_RE = /value\\?["']?[ \t]*(?::[ \t]*|=[ \t]*(?=\\?["']))/gi;
const NAME_RE = /\\?["']?([\w.-]{1,64})(?=\\?["']|[\s,}\]]|\\[nr]|$)/y;
/** From the end of the name to the value: in another attribute of the same tag, and in what is sent for a form. */
const NEXT_ATTRIBUTE_RE = /\\?["'](?:\s+(?!value\b)[\w:.-]{1,40}\s*=\s*\\?(?:"[^"<]{0,200}"|'[^'<]{0,200}')){0,6}\s+value\s*=\s*(?=\\?["'])/iy;
const FORM_VALUE_RE = /\\?"(?:\r?\n|\\r\\n)(?:Content-[^\r\n\\]{1,120}(?:\r?\n|\\r\\n))?(?:\r?\n|\\r\\n)/iy;
/** `<string name="password">...</string>` */
const NAMED_TAG_REST_RE = /\\?["'][^<>]{0,200}?(?<!\/)>/y;

function matchEnd(re: RegExp, text: string, at: number): number {
  re.lastIndex = at;
  return re.test(text) ? re.lastIndex : -1;
}

interface Content {
  readonly start: number;
  readonly end: number;
}

/** The text of a tag, up to the next tag. It is a value only when that one closes it, or the text breaks off there. */
function tagContent(text: string, from: number): Content | undefined {
  const cdata = matchEnd(CDATA_RE, text, from);
  if (cdata !== -1) {
    const close = text.indexOf(']]>', cdata);
    return { start: cdata, end: close === -1 ? text.length : close };
  }
  const close = /<|&lt;/g;
  close.lastIndex = from;
  const end = close.exec(text)?.index ?? text.length;
  if (end < text.length && !/^(?:<|&lt;)\\?\//.test(text.slice(end, end + 6))) return undefined;
  const start = Math.min(end, matchEnd(LEADING_SPACE_RE, text, from));
  let trimmed = end;
  for (;;) {
    if (trimmed > start && /\s/.test(text[trimmed - 1]!)) trimmed -= 1;
    else if (trimmed > start + 1 && /^\\[nrt]$/.test(text.slice(trimmed - 2, trimmed))) trimmed -= 2;
    else break;
  }
  // `Usage: login <user> <password> [options]`, `(<id>:<secret>)`
  return end === text.length && !/^[A-Za-z0-9]\S*$/.test(text.slice(from, trimmed)) ? undefined : { start, end: trimmed };
}

/** A value in quotes or up to the end of its line. */
function fieldContent(text: string, from: number): Content {
  const quote = /^\\?["']/.exec(text.slice(from, from + 2))?.[0];
  if (quote === undefined) {
    const line = /[\r\n]|\\[rn]/g;
    line.lastIndex = from;
    return { start: from, end: line.exec(text)?.index ?? text.length };
  }
  const start = from + quote.length;
  for (let at = text.indexOf(quote, start); at !== -1; at = text.indexOf(quote, at + 1)) {
    let backslashes = 0;
    while (text[at - 1 - backslashes] === '\\') backslashes += 1;
    if (backslashes % 2 === 0) return { start, end: at };
  }
  return { start, end: text.length };
}

function contentBehindTag(text: string, at: number, rest: RegExp): Content | undefined {
  const from = matchEnd(rest, text, at);
  return from === -1 ? undefined : tagContent(text, from);
}

/** What belongs to the name in `name="password" value="..."`, `<string name="password">...</string>` or a form. */
function contentOfNamed(text: string, nameEnd: number, kind: string): Content | undefined {
  for (const re of [NEXT_ATTRIBUTE_RE, FORM_VALUE_RE]) {
    const from = matchEnd(re, text, nameEnd);
    if (from !== -1) return fieldContent(text, from);
  }
  return kind === 'name' || kind === 'key' ? contentBehindTag(text, nameEnd, NAMED_TAG_REST_RE) : undefined;
}

interface Field {
  readonly key: string;
  readonly start: number;
  /** Where its value starts. */
  readonly at: number;
}

/** The fields of the same object behind the one that ends at `from`, as far as only plain values stand between them. */
function* fieldsBehind(text: string, from: number, re: RegExp): Generator<Field> {
  for (let end = from, count = 0; end !== -1 && count < MAX_FIELDS; count += 1) {
    re.lastIndex = end;
    const match = re.exec(text);
    if (match === null) return;
    const at = re.lastIndex;
    yield { key: match[2]!.toLowerCase(), start: end + match[1]!.length, at };
    end = matchEnd(PLAIN_VALUE_RE, text, at);
  }
}

/** The value that belongs to the name that ends at `nameEnd`: `{"name":"DB_PASSWORD","type":"secret","value":"..."}`. */
function valueOfNamed(text: string, nameEnd: number): Field | undefined {
  for (const field of fieldsBehind(text, nameEnd, NEXT_FIELD_RE)) {
    if (field.key === 'value') return field;
    if (NAMING_KEYS.has(field.key)) return undefined;
  }
  return undefined;
}

/** The name behind the value that ends at `from`, when it is that of a password or a key: `{"value":"...","name":"DB_PASSWORD"}`. */
function nameOfValue(text: string, from: number, re: RegExp): { readonly name: string; readonly strength: NameStrength } | undefined {
  for (const { key, at } of fieldsBehind(text, from, re)) {
    if (!NAMING_KEYS.has(key) && key !== 'id' && key !== 'type') continue;
    NAME_RE.lastIndex = at;
    const name = NAME_RE.exec(text)?.[1] ?? '';
    const strength = key === 'type' && !/^password$/i.test(name) ? undefined : nameStrength(name);
    if (strength !== undefined) return { name: name.toLowerCase(), strength };
    if (NAMING_KEYS.has(key)) return undefined;
  }
  return undefined;
}

/** Values that stand in front of their names. */
function collectLeadingValueSpans(scan: TextScan, outSpans: RedactionSpan[]): void {
  const { text } = scan;
  VALUE_FIELD_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = VALUE_FIELD_RE.exec(text)) !== null) {
    // `keyvalue: `, but not the end of a line that is written `\n`
    if (/[\w-]/.test(text[match.index - 1] ?? '') && !/\\[nrt]$/.test(text.slice(Math.max(0, match.index - 2), match.index))) continue;
    const at = match.index + match[0].length;
    const isAttribute = match[0].includes('=');
    const next = isAttribute ? NEXT_PLAIN_ATTRIBUTE_RE : NEXT_FIELD_RE;
    const isQuoted = /^\\?["']/.test(text.slice(at, at + 2));
    const content = isQuoted ? fieldContent(text, at) : { start: at, end: matchEnd(PLAIN_VALUE_RE, text, at) };
    let named = content.end > content.start ? nameOfValue(text, content.end, next) : undefined;
    // `value: a{b"c` in YAML
    if (named === undefined && !isQuoted) named = nameOfValue(text, scan.next(HEADER_END_RE, at), next);
    if (named === undefined) continue;
    if (!isAttribute) collectValueSpans(scan, { ...named, nameStart: match.index, at }, outSpans);
    else hideContent(text, content, named, outSpans);
  }
}

function hideContent(text: string, content: Content, { name, strength }: { readonly name: string; readonly strength: NameStrength }, outSpans: RedactionSpan[]): void {
  const value = text.slice(content.start, content.end);
  // `<Token>{value}</Token>` in code
  if (value.startsWith('[REDACTED') || isEmptyContent(value) || /^\{[\w.$]+\}$/.test(value)) return;
  if (isSecretContent(strength, name, value)) outSpans.push({ ...content, replacement: '[REDACTED]', priority: 60 });
}

export function collectFieldSpans(scan: TextScan, outSpans: RedactionSpan[]): void {
  const { text } = scan;
  collectLeadingValueSpans(scan, outSpans);
  FIELD_NAME_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FIELD_NAME_RE.exec(text)) !== null) {
    const nameEnd = match.index + match[0].length;
    let nameStart = match.index;
    while (nameStart > 0 && match.index - nameStart < MAX_NAME_CHARS && /[\w-]/.test(text[nameStart - 1]!)) nameStart -= 1;
    // `"name":"spring.datasource.password"`
    if (text[nameStart - 1] === '.') nameStart -= /["'][\w.-]+$/.exec(text.slice(Math.max(0, nameStart - MAX_NAME_CHARS), nameStart))?.[0].slice(1).length ?? 0;
    const before = text[nameStart - 1];
    const isTag = (before === '<' || before === ':' || before === ';') && TAG_START_RE.test(text.slice(Math.max(0, nameStart - 45), nameStart));
    const isNamed = (before === '"' || before === '\'' || before === ' ') && JOINED_RE.test(text.slice(Math.max(0, nameStart - 6), nameStart));
    if (!isTag && !isNamed) continue;
    const name = text.slice(nameStart, nameEnd);
    const strength = nameStrength(name);
    if (strength === undefined) continue;
    let content: Content | undefined;
    if (isTag) content = contentBehindTag(text, nameEnd, TAG_REST_RE);
    else {
      const kind = NAMED_FIELD_RE.exec(text.slice(Math.max(0, nameStart - 24), nameStart))?.[1]!.toLowerCase();
      if (kind === undefined || (kind === 'type' && !/^password$/i.test(name))) continue;
      const value = valueOfNamed(text, nameEnd);
      if (value !== undefined) {
        collectValueSpans(scan, { name: name.toLowerCase(), strength, nameStart: value.start, at: value.at }, outSpans);
        continue;
      }
      content = contentOfNamed(text, nameEnd, kind);
    }
    if (content !== undefined && content.end > content.start) hideContent(text, content, { name, strength }, outSpans);
  }
}
