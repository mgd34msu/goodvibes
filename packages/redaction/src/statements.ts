import { standsOutAsSecret } from './credential-names.ts';
import { isEmptyContent, isReference } from './references.ts';
import type { Interval, RedactionSpan } from './spans.ts';
import type { TextScan } from './text-scan.ts';

/**
 * Finds passwords that stand behind a word with only a space between: in SQL (`IDENTIFIED BY 'secret'`,
 * `ALTER ROLE dan PASSWORD 'secret'`) and in a `.netrc` (`machine example.com login dan password secret`).
 */

/** The end of a line in quotes is written `\n`. */
const SPACE_SRC = '(?:\\s|\\\\[nrt])';
const WORD_SRC = '(?:(?!\\\\[nrt])[^\\s"\'])+';

/** Whether a word starts at `at`, which may be right behind a `\n` that is written out. */
function startsWord(text: string, at: number): boolean {
  return !/\w/.test(text[at - 1] ?? '') || /\\[nrt]$/.test(text.slice(Math.max(0, at - 2), at));
}

/** `IDENTIFIED BY`, `IDENTIFIED WITH sha256_password BY`, `IDENTIFIED VIA ed25519 USING PASSWORD(` */
const IDENTIFIED_RE = new RegExp(
  `identified${SPACE_SRC}+(?:(?:with|via)${SPACE_SRC}+\\\\?["'\`]?\\w{1,64}\\\\?["'\`]?${SPACE_SRC}+)?(?:by|as|using)${SPACE_SRC}+(?:(?:password|values)${SPACE_SRC}*\\(?${SPACE_SRC}*)?`,
  'gi',
);
const REPLACED_RE = new RegExp(`\\\\?["']?${SPACE_SRC}+replace${SPACE_SRC}+`, 'iy');
/** `SET PASSWORD FOR 'dan'@'%' = PASSWORD(` */
const SET_PASSWORD_RE = new RegExp(`set${SPACE_SRC}+password${SPACE_SRC}+for${SPACE_SRC}[^;=]{1,200}=${SPACE_SRC}*(?:password${SPACE_SRC}*\\(${SPACE_SRC}*)?`, 'gi');
const PASSWORD_RE = new RegExp(`password(?:${SPACE_SRC}+|${SPACE_SRC}*\\(${SPACE_SRC}*)`, 'gi');

/** A statement about an account goes on up to its semicolon. */
const ACCOUNT_STATEMENT_RE = new RegExp(`(?:\\b|(?<=\\\\[nrt]))(?:(?:create|alter)${SPACE_SRC}+(?:or${SPACE_SRC}+replace${SPACE_SRC}+)?(?:user|role|group|login|database${SPACE_SRC}+link)|grant|connect)\\b[^;]*$`, 'i');

/** What stands in front of the password of a `.netrc`, on one line or on several. */
const NETRC_RE = new RegExp(
  `(?:^|[\\s"'\`(]|\\\\[nrt])(?:machine${SPACE_SRC}+(?:(${WORD_SRC})|\\\\?["'][^"']*["'])|default)((?:${SPACE_SRC}+(?:login|account)${SPACE_SRC}+(?!(?:and|or|nor|with|without|then|as|for|is|the|a|your|page|name|form)${SPACE_SRC})\\\\?["']?${WORD_SRC}\\\\?["']?)*)${SPACE_SRC}+$`,
);
const NETRC_LOGIN_RE = new RegExp(`${SPACE_SRC}+login${SPACE_SRC}`, 'y');
const LOOKBACK_CHARS = 400;

/** How a text in quotes begins and ends: also in a shell's own quotes, and in quotes that are doubled because others stand around them. */
const QUOTES = ["'\\''", '\'"\'"\'', '\\"', "\\'", '"', "'"];

function quoteAt(text: string, at: number): string | undefined {
  if (/^(?:''|"")[^\s;,)'"]/.test(text.slice(at, at + 3))) return text.slice(at, at + 2);
  return QUOTES.find((quote) => text.startsWith(quote, at));
}

/** The text in quotes that begins at `at`. A quote inside is doubled or stands behind a backslash, which in JSON is written twice. */
function quotedContent(scan: TextScan, at: number, quote: string): Interval {
  const { text } = scan;
  const start = at + quote.length;
  const isInJson = quote.length === 1 && scan.isInQuotes('"', at);
  const isEscaped = (end: number): boolean => {
    let backslashes = 0;
    while (text[end - 1 - backslashes] === '\\') backslashes += 1;
    if (quote.startsWith('\\')) return backslashes % 4 === 2;
    return quote.length === 1 && backslashes % (isInJson ? 4 : 2) !== 0;
  };
  for (let end = text.indexOf(quote, start); end !== -1; end = text.indexOf(quote, end)) {
    if (isEscaped(end)) end += quote.length;
    else if (text.startsWith(quote, end + quote.length)) end += quote.length * 2;
    else return { start, end };
  }
  return { start, end: text.length };
}

const PLAIN_VALUE_RE = /[^\s;,'"\\)(]+/y;
/** How a statement goes on behind a password without quotes. */
const BEHIND_PLAIN_VALUE_RE = /^[ \t]*(?:$|[\r\n;'"`)\\]|(?:replace|default|temporary|profile|quota|account|password|with|using|container|connect)\b)/i;

/** The password that begins at `at`: in quotes, or a single word. */
function passwordAt(scan: TextScan, at: number): Interval | undefined {
  const { text } = scan;
  const quote = quoteAt(text, at);
  if (quote !== undefined) {
    const content = quotedContent(scan, at, quote);
    return isEmptyContent(text.slice(content.start, content.end)) ? undefined : content;
  }
  PLAIN_VALUE_RE.lastIndex = at;
  if (!PLAIN_VALUE_RE.test(text)) return undefined;
  const end = PLAIN_VALUE_RE.lastIndex;
  if (isPlaceholder(scan, at, end) || /^random$/i.test(text.slice(at, end))) return undefined;
  // `identified by the name of the user`
  return BEHIND_PLAIN_VALUE_RE.test(text.slice(end, end + 40)) ? { start: at, end } : undefined;
}

function isPlaceholder(scan: TextScan, start: number, end: number): boolean {
  const content = scan.text.slice(start, end);
  return isEmptyContent(content) || /^[<?$:@%]/.test(content) && isReference({ text: scan.text, scan, name: 'password', nameStart: start, delimiter: '=', tight: true }, start, end);
}

function hide(text: string, password: Interval, outSpans: RedactionSpan[]): void {
  if (!text.startsWith('[REDACTED', password.start)) outSpans.push({ ...password, replacement: '[REDACTED]', priority: 60 });
}

function collectAccountSpans(scan: TextScan, outSpans: RedactionSpan[]): void {
  const { text } = scan;
  for (const match of text.matchAll(IDENTIFIED_RE)) {
    if (!startsWord(text, match.index)) continue;
    const before = text.slice(Math.max(0, match.index - LOOKBACK_CHARS), match.index);
    // `A row is identified by 'id'`
    if (!/^IDENTIFIED\b.*\b(?:BY|AS|USING)\b/s.test(match[0]) && !ACCOUNT_STATEMENT_RE.test(before)) continue;
    const password = passwordAt(scan, match.index + match[0].length);
    if (password === undefined) continue;
    hide(text, password, outSpans);
    REPLACED_RE.lastIndex = password.end;
    const old = REPLACED_RE.test(text) ? passwordAt(scan, REPLACED_RE.lastIndex) : undefined;
    if (old) hide(text, old, outSpans);
  }
  for (const match of text.matchAll(SET_PASSWORD_RE)) {
    const at = match.index + match[0].length;
    const password = startsWord(text, match.index) && quoteAt(text, at) !== undefined ? passwordAt(scan, at) : undefined;
    if (password) hide(text, password, outSpans);
  }
}

/** The password of a `.netrc`, or `undefined` when the words are an ordinary sentence. */
function netrcPassword(scan: TextScan, nameStart: number, at: number): Interval | undefined {
  const { text } = scan;
  const quote = quoteAt(text, at);
  let password: Interval;
  if (quote === '"' || quote === '\\"') password = quotedContent(scan, at, quote);
  else {
    const isInQuotes = ['"', "'", '\\"'].some((around) => scan.isInQuotes(around, nameStart));
    const stop = isInQuotes ? /\s|\\[nrt]/g : /\s/g;
    stop.lastIndex = at;
    password = { start: at, end: scan.endInQuotes(nameStart, at, stop.exec(text)?.index ?? text.length) };
  }
  if (password.end <= password.start || isPlaceholder(scan, password.start, password.end)) return undefined;
  const machine = NETRC_RE.exec(text.slice(Math.max(0, nameStart - LOOKBACK_CHARS), nameStart));
  if (machine) {
    const [, host = '', login] = machine;
    NETRC_LOGIN_RE.lastIndex = password.end;
    // `machine learning password reset`
    if (login !== '' || /[.\d]|^localhost$/.test(host) || NETRC_LOGIN_RE.test(text)) return password;
  }
  // A line on its own, where an ordinary word is as likely a heading (`password reset`)
  const isLine = /(?:^|\n)[ \t]*$/.test(text.slice(Math.max(0, nameStart - 40), nameStart)) && /^[ \t]*(?:\r?\n|$)/.test(text.slice(password.end, password.end + 40));
  return isLine && standsOutAsSecret(text.slice(password.start, password.end)) ? password : undefined;
}

/** Most texts have neither, and are read no further. */
const WORTH_READING_RE = /identified|password/i;

export function collectStatementSpans(scan: TextScan, outSpans: RedactionSpan[]): void {
  const { text } = scan;
  if (!WORTH_READING_RE.test(text)) return;
  collectAccountSpans(scan, outSpans);
  for (const match of text.matchAll(PASSWORD_RE)) {
    const at = match.index + match[0].length;
    if (at >= text.length) return;
    if (!startsWord(text, match.index)) continue;
    const isCall = match[0].includes('(');
    if (quoteAt(text, at) !== undefined) {
      const isSql = isCall
        ? match[0].startsWith('PASSWORD')
        : ACCOUNT_STATEMENT_RE.test(text.slice(Math.max(0, match.index - LOOKBACK_CHARS), match.index));
      const password = isSql ? passwordAt(scan, at) : undefined;
      if (password) {
        hide(text, password, outSpans);
        continue;
      }
    }
    const password = isCall || !match[0].startsWith('password') ? undefined : netrcPassword(scan, match.index, at);
    if (password) hide(text, password, outSpans);
  }
}
