import { collectValueSpans } from './assignments.ts';
import { isSecretContent, nameStrength } from './credential-names.ts';
import { isEmptyContent } from './references.ts';
import type { RedactionSpan } from './spans.ts';
import type { TextScan } from './text-scan.ts';

/**
 * Finds what stands in a field whose name means a password or a key, where the name is not joined to the value:
 * `<password>...</password>`, `<add key="ApiKey" value="..."/>`, `{"name":"DB_PASSWORD","value":"..."}`, a form's `name="password"`.
 */

const FIELD_NAME_RE = /(?:key|pass|pwd|secret|token|cookie|credential)[\w-]{0,40}(?=\\?["']|[\s/]|>|&gt;)/gi;
const MAX_NAME_CHARS = 64;

const TAG_START_RE = /(?:<|&lt;)(?:[\w.-]{1,40}:)?$/i;
/** `\n` in JSON is written as two characters. */
const SPACE_SRC = '(?:\\s|\\\\[nrt])*';
/** The rest of the tag. */
const TAG_REST_RE = /(?:\s[^<>]{0,400}?)?(?<!\/)(?:>|&gt;)/y;
const CDATA_RE = /<!\[CDATA\[/y;

/** What stands in front of a value; in front of the name of a field in JSON it is a bracket or a comma. */
const JOINED_RE = /[:=]\s*\\?["']?$/;
const NAMED_FIELD_RE = /(?<![\w-])(name|key|id|field|variable|type)\\?["']?\s*[:=]\s*\\?["']?$/i;
/** From the end of the name to the value: in JSON and YAML, in another attribute of the same tag, and in what is sent for a form. */
const NEXT_FIELD_RE = new RegExp(`(\\\\?["']?${SPACE_SRC}(?:,${SPACE_SRC})?\\\\?["']?)value\\\\?["']?[ \\t]*:[ \\t]*`, 'iy');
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
  const raw = text.slice(from, end);
  const start = from + /^(?:\s|\\[nrt])*/.exec(raw)![0].length;
  const trimmed = start + text.slice(start, end).replace(/(?:\s|\\[nrt])+$/, '').length;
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

export function collectFieldSpans(scan: TextScan, outSpans: RedactionSpan[]): void {
  const { text } = scan;
  FIELD_NAME_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FIELD_NAME_RE.exec(text)) !== null) {
    const nameEnd = match.index + match[0].length;
    let nameStart = match.index;
    while (nameStart > 0 && match.index - nameStart < MAX_NAME_CHARS && /[\w-]/.test(text[nameStart - 1]!)) nameStart -= 1;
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
      NEXT_FIELD_RE.lastIndex = nameEnd;
      const next = NEXT_FIELD_RE.exec(text);
      if (next !== null) {
        collectValueSpans(scan, { name: name.toLowerCase(), strength, nameStart: nameEnd + next[1]!.length, at: NEXT_FIELD_RE.lastIndex }, outSpans);
        continue;
      }
      content = contentOfNamed(text, nameEnd, kind);
    }
    if (content === undefined || content.end <= content.start) continue;
    const value = text.slice(content.start, content.end);
    // `<Token>{value}</Token>` in code
    if (value.startsWith('[REDACTED') || isEmptyContent(value) || /^\{[\w.$]+\}$/.test(value)) continue;
    if (isSecretContent(strength, name, value)) outSpans.push({ ...content, replacement: '[REDACTED]', priority: 60 });
  }
}
