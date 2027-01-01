import { isSecretContent, nameStrength, splitNameWords, standsOutAsSecret } from './credential-names.ts';
import { standsForValue } from './password-options.ts';
import { isEmptyContent } from './references.ts';
import type { RedactionSpan } from './spans.ts';

/**
 * Finds passwords in the text of a program, where a quoted name stands in front of them with only a comma between the two:
 * `[["Authorization", "..."]]`, `headers.set("X-Api-Key", "...")`.
 */

/** The end of a text in quotes, a comma, and the beginning of the next one. The quotes may stand in others: `\"`, `'\''`. */
const BETWEEN_RE = /('\\''|(?<!\\)\\*["'`])\s{0,200},\s{0,200}('\\''|\\*["'`])/g;
const NAME_RE = /^([\w.-]{1,64}):?$/;
const MAX_NAME_CHARS = 70;
const HEADER_NAME_RE = /^(?:(?:proxy-)?authorization|(?:set-)?cookie)$/i;
const SPACE_CHARS = 200;
/** Also a line end that is written as `\n`, in a text within a text. */
const SPACE_END_RE = /(?:\s|\\+[nrt])+$/;

/** `headers.append(`, `setItem(`, `define(`: it gives the name its value. */
const GIVES_VALUE_RE = /(?:^|[^A-Za-z])(?:set|append|add|put|insert|header|define|with|assign|store|save|setex|setx|hset)$|(?:set|add|append|put|with|insert|replace)(?:_?(?:request|response|default|raw|custom|http))?_?(?:header|item|env|property|cookie|secret|variable|password|credential|value|field|param|parameter)s?$|(?:^|[^A-Za-z])putenv$/i;

/** Where the quotes `quote` close that were opened in front of `from`, or -1. */
function closingQuote(text: string, from: number, quote: string): number {
  if (quote === "'\\''") return text.indexOf(quote, from);
  const sign = quote.at(-1)!;
  const inFront = quote.length - 1;
  for (let at = text.indexOf(sign, from); at !== -1; at = text.indexOf(sign, at + 1)) {
    let backslashes = 0;
    while (at - 1 - backslashes >= from && text[at - 1 - backslashes] === '\\') backslashes += 1;
    if (inFront === 0 && backslashes % 2 === 0) return at;
    // With fewer of them, the text ends in which all of this stands.
    if (inFront > 0 && backslashes <= inFront) return at - backslashes;
  }
  return -1;
}

/** `["access-control-allow-credentials", "true"]`, `Bearer ` in front of `${token}` */
const NO_VALUE_RE = /^(?:true|false|null|undefined|(?:basic|bearer|digest|token)\s*)$/i;

/** `["password", "Your password"]`, `["secret", "secrets.list"]`: what a field is called, and not what is in it. */
function isLabel(name: string, value: string): boolean {
  if (standsForValue(value) || (/^[a-z]+(?:\.[a-zA-Z]+)+$/.test(value) && value.startsWith(name))) return true;
  if (standsOutAsSecret(value) || !/^[A-Za-z][A-Za-z ]*[?:.]?$/.test(value)) return false;
  const words = value.toLowerCase().split(' ');
  return splitNameWords(name).some((word) => words.includes(word.toLowerCase()));
}

/** Whether a pair is one of several, or is given to something that keeps it. Any other two texts may be anything. */
function isGiven(text: string, nameStart: number, end: number): boolean {
  const before = text.slice(Math.max(0, nameStart - SPACE_CHARS), nameStart).replace(SPACE_END_RE, '');
  const open = before.at(-1);
  if (open === undefined || !'[({'.includes(open)) return false;
  const inFront = before.slice(0, -1).replace(SPACE_END_RE, '');
  if (/[[{]$|[\])}](?:\s|\\+[nrt])*,$/.test(inFront) || (open === '(' && inFront.endsWith('('))) return /^(?:\s|\\+[nrt])*,?(?:\s|\\+[nrt])*[\])}]/.test(text.slice(end, end + SPACE_CHARS));
  return open === '(' && GIVES_VALUE_RE.test(inFront.slice(-80));
}

const SEND_RE = /send(?:line)?(?:\s{1,20}(?:--\s{1,20})?|\(\s{0,20})('\\''|\\*["'])/g;
/**
 * A text with the question for a password, closed, and nothing but signs up to the answer. After `"(assword:|\\$ )"` a
 * shell may be what is answered.
 */
const QUESTION_END_RE = /(?:assword|assphrase|asscode)[^"'\n|$#>]{0,60}["'](?:[\s;{}()]|\\[nrt]?){0,60}(?:\w{1,40}\.)?$/i;
const QUESTION_CHARS = 200;

/** An answer without the line ends and spaces behind it, also those written as `\r`. It is read from its end, for which a long row of signs in it is no work. */
function withoutLineEnds(answer: string): string {
  let end = answer.length;
  for (let before = -1; before !== end;) {
    before = end;
    while (/\s/.test(answer[end - 1] ?? '')) end -= 1;
    if (!/[rn]/.test(answer[end - 1] ?? '') || answer[end - 2] !== '\\') continue;
    end -= 2;
    while (answer[end - 1] === '\\') end -= 1;
  }
  return answer.slice(0, end);
}

/** Finds passwords that a program types in when it is asked for them: `expect "password:"; send "...\r"`. */
export function collectAnswerSpans(text: string, outSpans: RedactionSpan[]): void {
  for (const match of text.matchAll(SEND_RE)) {
    const { index } = match;
    if (!QUESTION_END_RE.test(text.slice(Math.max(0, index - QUESTION_CHARS), index))) continue;
    const start = index + match[0].length;
    const close = closingQuote(text, start, match[1]!);
    if (close === -1) continue;
    const value = withoutLineEnds(text.slice(start, close));
    // `send "$password\r"`, `send "[exec cat password.txt]\r"`
    if (value !== '' && !/\n|^\\*[$[]/.test(value)) outSpans.push({ start, end: start + value.length, replacement: '[REDACTED]', priority: 60 });
  }
}

export function collectPairSpans(text: string, outSpans: RedactionSpan[]): void {
  BETWEEN_RE.lastIndex = 0;
  for (let match = BETWEEN_RE.exec(text); match !== null; match = BETWEEN_RE.exec(text)) {
    const [between, closing = '', opening = ''] = match;
    const { index } = match;
    const start = index + between.length;
    // The quotes behind the comma may also end the next name.
    BETWEEN_RE.lastIndex = start - opening.length;
    const inFront = text.slice(Math.max(0, index - MAX_NAME_CHARS), index);
    const nameAt = inFront.lastIndexOf(closing);
    const name = nameAt === -1 ? undefined : NAME_RE.exec(inFront.slice(nameAt + closing.length))?.[1];
    const strength = name === undefined ? undefined : nameStrength(name);
    if (name === undefined || strength === undefined) continue;
    const close = closingQuote(text, start, opening);
    if (close === -1) continue;
    let value = text.slice(start, close);
    // `Basic ${encode(`...`)}`: what runs in it stays.
    if (opening.endsWith('`')) value = value.replace(/\\*\$\{[^]*$/, '');
    if (value.includes('\n') || value.startsWith('[REDACTED') || isEmptyContent(value) || NO_VALUE_RE.test(value) || !isSecretContent(strength, name, value)) continue;
    const isHeader = HEADER_NAME_RE.test(name) && /\S[\s=]+\S/.test(value);
    if (!isHeader) {
      const nameStart = index - (inFront.length - nameAt);
      const isOneOfNames = nameStrength(value) !== undefined || /^(?:proxy-?)?authorization$/i.test(value);
      if (!(standsOutAsSecret(value) && !isOneOfNames) && (isLabel(name, value) || !isGiven(text, nameStart, close + opening.length))) continue;
    }
    outSpans.push({ start, end: start + value.length, replacement: '[REDACTED]', priority: 60 });
  }
}
