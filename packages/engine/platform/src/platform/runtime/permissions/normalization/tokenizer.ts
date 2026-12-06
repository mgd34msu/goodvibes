/**
 * Tokenizer, converts a raw shell command string into an ordered list
 * of CommandToken objects.
 *
 * Handles:
 *  - Single- and double-quoted strings (preserves inner whitespace)
 *  - Shell operators: &&, ||, ;, |, >, >>, <, 2>, and an unquoted newline (read as `;`)
 *  - Variable expansions: $VAR, ${VAR}
 *  - Subshell expressions: $(...) and `...`
 *  - Flags (tokens starting with -)
 *  - Path-like tokens (contain / or ~)
 *
 * Safety contracts:
 *  - Inputs exceeding MAX_INPUT_LENGTH are truncated before processing
 *  - Tokenization halts once MAX_TOKEN_COUNT tokens are produced (tokenizeBounded reports it)
 *  - Both guards ensure bounded runtime regardless of pathological input
 */

import type { CommandToken } from './types.js';

/**
 * Maximum number of characters accepted from a raw command string.
 * Inputs longer than this are hard-truncated before tokenization begins.
 * Emergency truncation ensures the tokenizer can never hang
 * on extremely long inputs even if other guards are bypassed.
 */
export const MAX_INPUT_LENGTH = 65_536;

/**
 * Maximum number of tokens the tokenizer will produce from a single input.
 * Once this limit is reached tokenization halts and the partial token list
 * is returned. Prevents pathological inputs with O(N) whitespace-separated
 * tokens from consuming unbounded memory or time.
 */
export const MAX_TOKEN_COUNT = 1_024;

/** Shell operator strings recognized by the tokenizer. */
const OPERATOR_TOKENS = new Set(['&&', '||', ';', '|', '>', '>>', '<', '2>', '<<', '<<-']);

/** Standalone POSIX/Bash redirection operator (optional fd number, `{varname}`, or `&`, followed by operator). */
export const STANDALONE_REDIRECT_OPERATOR = /^(?:(?:\d+|\{[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]+\])?\})?(?:<<-|<<<|<<|>>|<>|>\||<&|>&|[<>])|&>>?)$/;

/**
 * Returns the byte length of a POSIX line continuation at `at`
 * (`2` for `\\\n`, `3` for `\\\r\n`), or `0` otherwise.
 */
export function lineContinuationLength(input: string, at: number): number {
  if (input[at] !== '\\') return 0;
  if (input[at + 1] === '\n') return 2;
  if (input[at + 1] === '\r' && input[at + 2] === '\n') return 3;
  return 0;
}

/**
 * Advances `at` past any consecutive POSIX line continuations (`\\\n` or `\\\r\n`).
 */
export function skipLineContinuations(input: string, at: number): number {
  let k = at;
  while (k < input.length) {
    const cont = lineContinuationLength(input, k);
    if (cont === 0) break;
    k += cont;
  }
  return k;
}

/**
 * Returns true when `input` starting at `from` (just after `(`) contains only
 * horizontal blanks and/or line continuations before an unquoted `)`.
 */
export function isEmptyParenAhead(input: string, from: number): boolean {
  let k = from;
  while (k < input.length) {
    const cont = lineContinuationLength(input, k);
    if (cont > 0) {
      k += cont;
      continue;
    }
    if (input[k] === ' ' || input[k] === '\t') {
      k++;
      continue;
    }
    return input[k] === ')';
  }
  return false;
}

/**
 * Returns the index of the closing unescaped `'` for an ANSI-C quoted string
 * `$'...'` starting at `from` (`input[from] === '$'` and next logical char is `'`),
 * or `-1` when it is never closed. Inside `$'...'`, any backslash consumes the
 * following character so `\'` and `\\` do not invert quote state.
 */
export function findAnsiCQuoteClose(input: string, from: number): number {
  const len = input.length;
  if (input[from] !== '$') return -1;
  const openQuote = skipLineContinuations(input, from + 1);
  if (input[openQuote] !== "'") return -1;
  let j = openQuote + 1;
  while (j < len) {
    const c = input[j]!;
    if (c === '\\') {
      j += j + 1 < len ? 2 : 1;
      continue;
    }
    if (c === "'") return j;
    j++;
  }
  return -1;
}

/**
 * Returns the offset just past the closing unescaped `'` of an ANSI-C quoted
 * string `$'...'` starting at `from`, or `input.length` when unclosed.
 */
export function skipAnsiCQuote(input: string, from: number): number {
  const close = findAnsiCQuoteClose(input, from);
  return close >= 0 ? close + 1 : input.length;
}

/**
 * Decodes the inner text of a POSIX/Bash ANSI-C quoted string (`$'...'`).
 * Handles `\a`, `\b`, `\e`, `\E`, `\f`, `\n`, `\r`, `\t`, `\v`, `\\`, `\'`, `\"`,
 * `\?`, octal `\nnn` (1-3 digits), hex `\xHH` (1-2 digits), Unicode `\uHHHH` /
 * `\UHHHHHHHH`, and control `\cX`. Truncates at NUL (`\x00`), matching Bash.
 */
export function decodeAnsiCBody(body: string): string {
  let out = '';
  const len = body.length;
  for (let i = 0; i < len; i++) {
    const c = body[i]!;
    if (c !== '\\' || i + 1 >= len) {
      if (c === '\x00') return out;
      out += c;
      continue;
    }
    const next = body[i + 1]!;
    switch (next) {
      case 'a': out += '\x07'; i++; continue;
      case 'b': out += '\b'; i++; continue;
      case 'e':
      case 'E': out += '\x1b'; i++; continue;
      case 'f': out += '\f'; i++; continue;
      case 'n': out += '\n'; i++; continue;
      case 'r': out += '\r'; i++; continue;
      case 't': out += '\t'; i++; continue;
      case 'v': out += '\v'; i++; continue;
      case '\\': out += '\\'; i++; continue;
      case '\'': out += '\''; i++; continue;
      case '"': out += '"'; i++; continue;
      case '?': out += '?'; i++; continue;
      case 'x': {
        const hex = /^[0-9a-fA-F]{1,2}/.exec(body.slice(i + 2))?.[0];
        if (hex !== undefined) {
          const code = parseInt(hex, 16);
          if (code === 0) return out;
          out += String.fromCharCode(code);
          i += 1 + hex.length;
          continue;
        }
        out += '\\x';
        i++;
        continue;
      }
      case 'u': {
        const hex = /^[0-9a-fA-F]{1,4}/.exec(body.slice(i + 2))?.[0];
        if (hex !== undefined) {
          const cp = parseInt(hex, 16);
          if (cp === 0) return out;
          if (cp <= 0x10ffff) {
            out += String.fromCodePoint(cp);
            i += 1 + hex.length;
            continue;
          }
        }
        out += '\\u';
        i++;
        continue;
      }
      case 'U': {
        const hex = /^[0-9a-fA-F]{1,8}/.exec(body.slice(i + 2))?.[0];
        if (hex !== undefined) {
          const cp = parseInt(hex, 16);
          if (cp === 0) return out;
          if (cp <= 0x10ffff) {
            out += String.fromCodePoint(cp);
            i += 1 + hex.length;
            continue;
          }
        }
        out += '\\U';
        i++;
        continue;
      }
      case 'c': {
        if (i + 2 < len) {
          const ctrl = body.charCodeAt(i + 2);
          const code = ctrl === 0x3f ? 0x7f : ctrl & 0x1f;
          if (code === 0) return out;
          out += String.fromCharCode(code);
          i += 2;
          continue;
        }
        out += '\\c';
        i++;
        continue;
      }
      default: {
        if (next >= '0' && next <= '7') {
          const oct = /^[0-7]{1,3}/.exec(body.slice(i + 1))![0];
          const code = parseInt(oct, 8) & 0xff;
          if (code === 0) return out;
          out += String.fromCharCode(code);
          i += oct.length;
          continue;
        }
        out += `\\${next}`;
        i++;
      }
    }
  }
  return out;
}

/** Characters that terminate an unquoted heredoc delimiter word. */
const HEREDOC_DELIMITER_END = /[\s;|&<>()]/;

/**
 * Parses a POSIX heredoc delimiter word starting at `from`, removing single quotes,
 * double quotes, and escaping backslashes, and reporting whether any quoting occurred
 * (`wasQuoted` is true iff any `'`, `"`, or `\` appeared in the delimiter word).
 */
export function parseHeredocDelimiter(
  input: string,
  from: number,
): { readonly delimiter: string; readonly wasQuoted: boolean; readonly end: number } {
  const len = input.length;
  let j = from;
  let delimiter = '';
  let wasQuoted = false;
  let quote: '' | '"' | "'" = '';

  while (j < len) {
    const c = input[j]!;
    if (quote === "'") {
      if (c === "'") {
        quote = '';
        j++;
        continue;
      }
      delimiter += c;
      j++;
      continue;
    }
    if (quote === '"') {
      const cont = lineContinuationLength(input, j);
      if (cont > 0) {
        j += cont;
        continue;
      }
      if (c === '\\' && j + 1 < len) {
        const next = input[j + 1]!;
        if ('$`"\\'.includes(next)) {
          delimiter += next;
          j += 2;
          continue;
        }
      }
      if (c === '"') {
        quote = '';
        j++;
        continue;
      }
      delimiter += c;
      j++;
      continue;
    }
    const cont = lineContinuationLength(input, j);
    if (cont > 0) {
      j += cont;
      continue;
    }
    if (HEREDOC_DELIMITER_END.test(c)) break;
    if (c === '$') {
      const afterDollar = skipLineContinuations(input, j + 1);
      if (input[afterDollar] === "'") {
        wasQuoted = true;
        const close = findAnsiCQuoteClose(input, j);
        const body = input.slice(afterDollar + 1, close >= 0 ? close : len);
        delimiter += decodeAnsiCBody(body);
        j = close >= 0 ? close + 1 : len;
        continue;
      }
      if (input[afterDollar] === '"') {
        wasQuoted = true;
        quote = '"';
        j = afterDollar + 1;
        continue;
      }
    }
    if (c === '"' || c === "'") {
      wasQuoted = true;
      quote = c;
      j++;
      continue;
    }
    if (c === '\\') {
      wasQuoted = true;
      if (j + 1 < len) {
        delimiter += input[j + 1]!;
        j += 2;
      } else {
        j++;
      }
      continue;
    }
    delimiter += c;
    j++;
  }

  return { delimiter, wasQuoted, end: j };
}

/**
 * Locates a heredoc body starting after the first newline at or after `from`:
 * returns the body byte range (`bodyStart..bodyEnd`) and the offset just past the
 * terminator line (`afterTerminator`, or `input.length` if never terminated).
 *
 * For `<<` (`stripTabs = false`), the terminator line must match `delimiter`
 * verbatim with no leading or trailing whitespace. For `<<-` (`stripTabs = true`),
 * only leading tab characters (`\t`) are stripped before comparing, per POSIX.
 *
 * @param input     - Full command string.
 * @param from      - Offset at or before the newline that starts the heredoc body.
 * @param delimiter - Terminator word, already unquoted.
 * @param stripTabs - Whether leading `\t` characters are stripped (`<<-`).
 */
export function skipHeredocBody(
  input: string,
  from: number,
  delimiter: string,
  stripTabs = false,
): { readonly bodyStart: number; readonly bodyEnd: number; readonly afterTerminator: number } {
  const len = input.length;
  const nl = input.indexOf('\n', from);
  if (nl < 0) return { bodyStart: len, bodyEnd: len, afterTerminator: len };

  const bodyStart = nl + 1;
  let cursor = bodyStart;
  while (cursor < len) {
    const lineEnd = input.indexOf('\n', cursor);
    const line = input.slice(cursor, lineEnd < 0 ? len : lineEnd);
    const candidate = stripTabs ? line.replace(/^\t+/, '') : line;
    if (candidate === delimiter) {
      return {
        bodyStart,
        bodyEnd: cursor,
        afterTerminator: lineEnd < 0 ? len : lineEnd + 1,
      };
    }
    if (lineEnd < 0) return { bodyStart, bodyEnd: len, afterTerminator: len };
    cursor = lineEnd + 1;
  }
  return { bodyStart, bodyEnd: len, afterTerminator: len };
}

/**
 * Returns the index of the closing unescaped backtick matching the `` ` `` at `from`,
 * or `-1` when it is never closed. Backslash escapes (`\x`) are honoured so nested
 * `` \`...\` `` does not close the outer backtick early.
 */
export function findBacktickClose(input: string, from: number): number {
  const len = input.length;
  let j = from + 1;
  while (j < len) {
    const c = input[j]!;
    if (c === '\\' && j + 1 < len) {
      j += 2;
      continue;
    }
    if (c === '`') return j;
    j++;
  }
  return -1;
}

/**
 * Returns the offset just past the closing unescaped backtick matching the `` ` ``
 * at `from`, or the end of input when it is never closed.
 */
export function skipBacktick(input: string, from: number): number {
  const close = findBacktickClose(input, from);
  return close >= 0 ? close + 1 : input.length;
}

const COMMAND_INTRO_KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'do', 'while', 'until', '{', '!']);

/** Shell reserved words that open a compound construct and therefore are NOT a `coproc` custom variable name. */
const COPROC_RESERVED_FOLLOWERS = new Set([
  'if', 'for', 'select', 'while', 'until', 'case', 'time', 'function', 'coproc', '{', '!', '[[',
]);

/** Shell closing keywords that can end a compound command and be followed directly by a continuation keyword without `;`. */
export const COMPOUND_CLOSING_KEYWORDS: ReadonlySet<string> = new Set(['fi', 'done', 'esac', '}']);

/** Shell continuation/closing keywords that can immediately follow a compound-command closer without `;`. */
export const COMPOUND_CONTINUATION_KEYWORDS: ReadonlySet<string> = new Set([
  'then', 'do', 'else', 'elif', 'fi', 'done', 'esac', '}',
]);

function isShellDelimiterChar(ch: string | undefined): boolean {
  return (
    ch === undefined
    || ch === ' '
    || ch === '\t'
    || ch === '\n'
    || ch === '\r'
    || ch === ';'
    || ch === '&'
    || ch === '|'
    || ch === '('
    || ch === ')'
    || ch === '<'
    || ch === '>'
  );
}

/**
 * Peeks past horizontal blanks and POSIX line continuations starting at `from`
 * and returns the next unquoted word if it is a shell continuation/closing
 * keyword (`then`, `do`, `else`, `elif`, `fi`, `done`, `esac`, `}`), otherwise
 * `undefined`.
 */
export function peekCompoundContinuationKeyword(
  input: string,
  from: number,
  allowOpenBrace = false,
): string | undefined {
  const len = input.length;
  let k = from;
  while (k < len) {
    const cont = lineContinuationLength(input, k);
    if (cont > 0) {
      k += cont;
      continue;
    }
    if (input[k] === ' ' || input[k] === '\t') {
      k++;
      continue;
    }
    break;
  }
  if (k >= len) return undefined;
  let word = '';
  while (k < len) {
    const cont = lineContinuationLength(input, k);
    if (cont > 0) {
      k += cont;
      continue;
    }
    const ch = input[k]!;
    if (
      isShellDelimiterChar(ch)
      || ch === '"'
      || ch === "'"
      || ch === '\\'
      || ch === '`'
      || ch === '$'
    ) {
      break;
    }
    word += ch;
    k++;
  }
  if (word.length === 0 || !isShellDelimiterChar(input[k])) return undefined;
  return (COMPOUND_CONTINUATION_KEYWORDS.has(word) || (allowOpenBrace && word === '{')) ? word : undefined;
}

/**
 * Returns the index of the `}` that closes a POSIX/Bash `${...}` parameter expansion
 * starting at `from` (`input[from] === '$'` and next logical char is `{`), or `-1`
 * when it is never closed or when `mode === 'strict'` and Bash and POSIX `/bin/sh`
 * disagree on quoting inside double-quoted `"${...}"` (an active Bash single-quoted
 * span encountering `}`, `"`, `\`, or `$"`). Honours nested `${...}`, inner `"..."`
 * (even when opened inside outer double quotes), `'...'`, ANSI-C `$'...'` (outside
 * outer double quotes), locale `$"..."`, backslash escapes, line continuations,
 * `$(...)`, `$((...))`, and `` `...` ``.
 */
export function findParamExpansionClose(
  input: string,
  from: number,
  inDoubleQuote = false,
  mode: 'strict' | 'bash' | 'posix' = 'strict',
): number {
  const len = input.length;
  if (input[from] !== '$') return -1;
  const openBrace = skipLineContinuations(input, from + 1);
  if (input[openBrace] !== '{') return -1;
  let j = openBrace + 1;
  let quote: '' | '"' | "'" = '';
  let bashSingleQuote = false;

  while (j < len) {
    const c = input[j]!;
    if (quote === "'") {
      if (c === "'") quote = '';
      j++;
      continue;
    }
    if (quote === '"') {
      const cont = lineContinuationLength(input, j);
      if (cont > 0) {
        j += cont;
        continue;
      }
      if (c === '\\' && j + 1 < len) {
        j += 2;
        continue;
      }
      if (c === '$') {
        const afterDollar = skipLineContinuations(input, j + 1);
        if (input[afterDollar] === '{') {
          const close = findParamExpansionClose(input, j, true, mode);
          if (close < 0) return -1;
          j = close + 1;
          continue;
        }
        if (input[afterDollar] === '(') {
          const close = findBalancedParenClose(input, j);
          if (close < 0) return -1;
          j = close + 1;
          continue;
        }
      }
      if (c === '`') {
        const close = findBacktickClose(input, j);
        if (close < 0) return -1;
        j = close + 1;
        continue;
      }
      if (c === '"') {
        quote = '';
        j++;
        continue;
      }
      j++;
      continue;
    }
    const cont = lineContinuationLength(input, j);
    if (cont > 0) {
      j += cont;
      continue;
    }
    if (mode === 'strict' && inDoubleQuote && bashSingleQuote) {
      const afterDollar = c === '$' ? skipLineContinuations(input, j + 1) : -1;
      if (c === '}' || c === '"' || c === '\\' || (afterDollar >= 0 && input[afterDollar] === '"')) {
        return -1;
      }
    }
    if (c === '\\' && j + 1 < len) {
      j += 2;
      continue;
    }
    if (c === '}') return j;
    if (c === '$') {
      const afterDollar = skipLineContinuations(input, j + 1);
      if (input[afterDollar] === '{') {
        const close = findParamExpansionClose(input, j, inDoubleQuote, mode);
        if (close < 0) return -1;
        j = close + 1;
        continue;
      }
      if (input[afterDollar] === '(') {
        const close = findBalancedParenClose(input, j);
        if (close < 0) return -1;
        j = close + 1;
        continue;
      }
      if (!inDoubleQuote && input[afterDollar] === "'") {
        const close = findAnsiCQuoteClose(input, j);
        if (close < 0) return -1;
        j = close + 1;
        continue;
      }
      if (input[afterDollar] === '"') {
        quote = '"';
        j = afterDollar + 1;
        continue;
      }
    }
    if (c === '`') {
      const close = findBacktickClose(input, j);
      if (close < 0) return -1;
      j = close + 1;
      continue;
    }
    if (c === "'") {
      if (inDoubleQuote) {
        if (mode === 'bash') {
          quote = "'";
        } else if (mode === 'strict') {
          bashSingleQuote = !bashSingleQuote;
        }
        j++;
        continue;
      }
      quote = "'";
      j++;
      continue;
    }
    if (c === '"') {
      quote = '"';
      j++;
      continue;
    }
    j++;
  }
  return -1;
}

/**
 * Returns the offset just past the `}` that closes a POSIX/Bash `${...}` parameter
 * expansion starting at `from`, or `input.length` when unclosed.
 */
export function skipParamExpansion(input: string, from: number, inDoubleQuote = false): number {
  const close = findParamExpansionClose(input, from, inDoubleQuote);
  return close >= 0 ? close + 1 : input.length;
}

/**
 * Returns whether the `${...}` parameter expansion spanning `from..close` contains
 * any command/arithmetic substitution (`$(...)`, `$((...))`, `` `...` ``), unclosed
 * nested expansion, or locale-translated string (`$"..."`). When `inDoubleQuote` is
 * true, single quotes inside the expansion do not suppress `$(...)` or `` `...` ``,
 * matching Bash.
 */
export function paramExpansionHasCommandSub(
  input: string,
  from: number,
  close: number,
  inDoubleQuote = false,
): boolean {
  const openBrace = skipLineContinuations(input, from + 1);
  let j = openBrace + 1;
  let quote: '' | '"' | "'" = '';
  while (j < close) {
    const c = input[j]!;
    if (quote === "'") {
      if (c === "'") {
        quote = '';
        j++;
        continue;
      }
      if (inDoubleQuote) {
        const cont = lineContinuationLength(input, j);
        if (cont > 0 && j + cont <= close) {
          j += cont;
          continue;
        }
        if (c === '\\' && j + 1 < close) {
          j += 2;
          continue;
        }
        if (c === '`') return true;
        if (c === '$') {
          const afterDollar = skipLineContinuations(input, j + 1);
          if (afterDollar < close && input[afterDollar] === '(') return true;
          if (afterDollar < close && input[afterDollar] === '{') {
            const innerClose = findParamExpansionClose(input, j, true);
            if (innerClose < 0 || innerClose >= close || paramExpansionHasCommandSub(input, j, innerClose, true)) {
              return true;
            }
            j = innerClose + 1;
            continue;
          }
        }
      }
      j++;
      continue;
    }
    if (quote === '"') {
      const cont = lineContinuationLength(input, j);
      if (cont > 0 && j + cont <= close) {
        j += cont;
        continue;
      }
      if (c === '\\' && j + 1 < close) {
        j += 2;
        continue;
      }
      if (c === '"') {
        quote = '';
        j++;
        continue;
      }
      if (c === '`') return true;
      if (c === '$') {
        const afterDollar = skipLineContinuations(input, j + 1);
        if (afterDollar < close && input[afterDollar] === '(') return true;
        if (afterDollar < close && input[afterDollar] === '{') {
          const innerClose = findParamExpansionClose(input, j, true);
          if (innerClose < 0 || innerClose >= close || paramExpansionHasCommandSub(input, j, innerClose, true)) {
            return true;
          }
          j = innerClose + 1;
          continue;
        }
      }
      j++;
      continue;
    }
    const cont = lineContinuationLength(input, j);
    if (cont > 0 && j + cont <= close) {
      j += cont;
      continue;
    }
    if (c === '\\' && j + 1 < close) {
      j += 2;
      continue;
    }
    if (c === '`') return true;
    if (c === '$') {
      const afterDollar = skipLineContinuations(input, j + 1);
      if (!inDoubleQuote && afterDollar < close && input[afterDollar] === "'") {
        const aqClose = findAnsiCQuoteClose(input, j);
        if (aqClose < 0 || aqClose >= close) return true;
        j = aqClose + 1;
        continue;
      }
      if (afterDollar < close && (input[afterDollar] === '"' || input[afterDollar] === '(')) return true;
      if (afterDollar < close && input[afterDollar] === '{') {
        const innerClose = findParamExpansionClose(input, j, inDoubleQuote);
        if (innerClose < 0 || innerClose >= close || paramExpansionHasCommandSub(input, j, innerClose, inDoubleQuote)) {
          return true;
        }
        j = innerClose + 1;
        continue;
      }
    }
    if (c === '"' || c === "'") {
      quote = c;
      j++;
      continue;
    }
    j++;
  }
  return false;
}

/**
 * Returns the index of the second `)` that closes a Bash arithmetic expression
 * `(( ... ))` starting at `from` (`input[from] === '('` and next logical char is `(`),
 * or `-1` when it is not a closed arithmetic expression (including when the first
 * matching `)` is not immediately followed by `)`, such as `$((cmd); other)`).
 * Does not treat `<<` as a heredoc or `#` as a comment, while honouring nested
 * parentheses, quotes, line continuations, `${...}`, `$(...)`, `$((...))`, and `` `...` ``.
 */
export function findArithmeticParenClose(input: string, from: number): number {
  const len = input.length;
  if (input[from] !== '(') return -1;
  const secondOpen = skipLineContinuations(input, from + 1);
  if (input[secondOpen] !== '(') return -1;
  let j = secondOpen + 1;
  let depth = 1;
  let quote: '' | '"' | "'" = '';

  while (j < len) {
    const c = input[j]!;
    if (quote === "'") {
      const cont = lineContinuationLength(input, j);
      if (cont > 0) {
        j += cont;
        continue;
      }
      if (c === '\\' && j + 1 < len && (input[j + 1] === '$' || input[j + 1] === '`' || input[j + 1] === '\\')) {
        j += 2;
        continue;
      }
      if (c === '$') {
        const afterDollar = skipLineContinuations(input, j + 1);
        if (input[afterDollar] === '{') {
          const close = findParamExpansionClose(input, j, true);
          if (close < 0) return -1;
          j = close + 1;
          continue;
        }
        if (input[afterDollar] === '(') {
          const close = findBalancedParenClose(input, j);
          if (close < 0) return -1;
          j = close + 1;
          continue;
        }
      }
      if (c === '`') {
        const close = findBacktickClose(input, j);
        if (close < 0) return -1;
        j = close + 1;
        continue;
      }
      if (c === "'") quote = '';
      j++;
      continue;
    }
    if (quote === '"') {
      const cont = lineContinuationLength(input, j);
      if (cont > 0) {
        j += cont;
        continue;
      }
      if (c === '\\' && j + 1 < len) {
        j += 2;
        continue;
      }
      if (c === '$') {
        const afterDollar = skipLineContinuations(input, j + 1);
        if (input[afterDollar] === '{') {
          const close = findParamExpansionClose(input, j, true);
          if (close < 0) return -1;
          j = close + 1;
          continue;
        }
        if (input[afterDollar] === '(') {
          const close = findBalancedParenClose(input, j);
          if (close < 0) return -1;
          j = close + 1;
          continue;
        }
      }
      if (c === '`') {
        const close = findBacktickClose(input, j);
        if (close < 0) return -1;
        j = close + 1;
        continue;
      }
      if (c === '"') quote = '';
      j++;
      continue;
    }
    const cont = lineContinuationLength(input, j);
    if (cont > 0) {
      j += cont;
      continue;
    }
    if (c === '\\' && j + 1 < len) {
      j += 2;
      continue;
    }
    if (c === '$') {
      const afterDollar = skipLineContinuations(input, j + 1);
      if (input[afterDollar] === '{') {
        const close = findParamExpansionClose(input, j, true);
        if (close < 0) return -1;
        j = close + 1;
        continue;
      }
      if (input[afterDollar] === '(') {
        const close = findBalancedParenClose(input, j);
        if (close < 0) return -1;
        j = close + 1;
        continue;
      }
      if (input[afterDollar] === "'") {
        const close = findAnsiCQuoteClose(input, j);
        if (close < 0) return -1;
        j = close + 1;
        continue;
      }
      if (input[afterDollar] === '"') {
        quote = '"';
        j = afterDollar + 1;
        continue;
      }
    }
    if (c === '`') {
      const close = findBacktickClose(input, j);
      if (close < 0) return -1;
      j = close + 1;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      j++;
      continue;
    }
    if (c === '(') {
      depth++;
      j++;
      continue;
    }
    if (c === ')') {
      depth--;
      if (depth === 0) {
        const secondClose = skipLineContinuations(input, j + 1);
        return input[secondClose] === ')' ? secondClose : -1;
      }
      j++;
      continue;
    }
    j++;
  }
  return -1;
}

/**
 * Returns the index of the `)` that closes a Bash extglob `[@+*?!](...)` starting at
 * `openParen` (`input[openParen] === '('`), or `-1` when unclosed. Honours single/double
 * quotes, ANSI-C `$'...'`, locale `$"..."`, `${...}`, `$(...)`, backticks, backslash
 * escapes, line continuations, and nested parentheses.
 */
export function findExtglobClose(input: string, openParen: number): number {
  const len = input.length;
  if (input[openParen] !== '(') return -1;
  let depth = 1;
  let i = openParen + 1;
  let quote: '' | '"' | '\'' = '';
  while (i < len) {
    const ch = input[i]!;
    if (quote === '\'') {
      if (ch === '\'') quote = '';
      i++;
      continue;
    }
    const cont = lineContinuationLength(input, i);
    if (cont > 0) {
      i += cont;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < len) {
        i += 2;
        continue;
      }
      if (ch === '$') {
        const afterDollar = skipLineContinuations(input, i + 1);
        if (input[afterDollar] === '{') {
          const close = findParamExpansionClose(input, i, true);
          if (close < 0) return -1;
          i = close + 1;
          continue;
        }
        if (input[afterDollar] === '(') {
          const close = findBalancedParenClose(input, i);
          if (close < 0) return -1;
          i = close + 1;
          continue;
        }
      }
      if (ch === '`') {
        const close = findBacktickClose(input, i);
        if (close < 0) return -1;
        i = close + 1;
        continue;
      }
      if (ch === '"') quote = '';
      i++;
      continue;
    }
    if (ch === '\\' && i + 1 < len) {
      i += 2;
      continue;
    }
    if (ch === '$') {
      const afterDollar = skipLineContinuations(input, i + 1);
      if (input[afterDollar] === '{') {
        const close = findParamExpansionClose(input, i, false);
        if (close < 0) return -1;
        i = close + 1;
        continue;
      }
      if (input[afterDollar] === '\'') {
        const close = findAnsiCQuoteClose(input, i);
        if (close < 0) return -1;
        i = close + 1;
        continue;
      }
      if (input[afterDollar] === '"') {
        quote = '"';
        i = afterDollar + 1;
        continue;
      }
      if (input[afterDollar] === '(') {
        const close = findBalancedParenClose(input, i);
        if (close < 0) return -1;
        i = close + 1;
        continue;
      }
    }
    if ((ch === '<' || ch === '>') && input[skipLineContinuations(input, i + 1)] === '(') {
      const close = findBalancedParenClose(input, i);
      if (close < 0) return -1;
      i = close + 1;
      continue;
    }
    if (ch === '`') {
      const close = findBacktickClose(input, i);
      if (close < 0) return -1;
      i = close + 1;
      continue;
    }
    if (ch === '\'' || ch === '"') {
      quote = ch;
      i++;
      continue;
    }
    if (ch === '(') {
      depth++;
      i++;
      continue;
    }
    if (ch === ')') {
      depth--;
      if (depth === 0) return i;
      i++;
      continue;
    }
    i++;
  }
  return -1;
}

/**
 * Returns the index of the first unquoted, non-substitution, non-extglob `)` in a raw
 * shell word (e.g. a `case` pattern terminator in `x)`, `x)rm`, `(x)rm`, `$X)rm`,
 * `@(a|b)x)rm`, or `$(echo x))rm`), or `-1` when none is present.
 */
export function findUnquotedCaseCloseParen(raw: string): number {
  const len = raw.length;
  let quote: '' | '"' | '\'' = '';
  let extglobDepth = 0;
  let prevUnquoted = '';
  let i = 0;
  while (i < len) {
    const ch = raw[i]!;
    if (quote === '\'') {
      if (ch === '\'') quote = '';
      i++;
      continue;
    }
    if (quote === '"') {
      const cont = lineContinuationLength(raw, i);
      if (cont > 0) {
        i += cont;
        continue;
      }
      if (ch === '\\' && i + 1 < len) {
        i += 2;
        continue;
      }
      if (ch === '$') {
        const afterDollar = skipLineContinuations(raw, i + 1);
        if (raw[afterDollar] === '{') {
          i = skipParamExpansion(raw, i, true);
          continue;
        }
        if (raw[afterDollar] === '(') {
          i = skipBalancedParen(raw, i);
          continue;
        }
      }
      if (ch === '`') {
        i = skipBacktick(raw, i);
        continue;
      }
      if (ch === '"') quote = '';
      i++;
      continue;
    }
    const cont = lineContinuationLength(raw, i);
    if (cont > 0) {
      i += cont;
      continue;
    }
    if (ch === '\\' && i + 1 < len) {
      prevUnquoted = '';
      i += 2;
      continue;
    }
    if (ch === '$') {
      const afterDollar = skipLineContinuations(raw, i + 1);
      if (raw[afterDollar] === '{') {
        prevUnquoted = '';
        i = skipParamExpansion(raw, i);
        continue;
      }
      if (raw[afterDollar] === '\'') {
        prevUnquoted = '';
        i = skipAnsiCQuote(raw, i);
        continue;
      }
      if (raw[afterDollar] === '"') {
        prevUnquoted = '';
        quote = '"';
        i = afterDollar + 1;
        continue;
      }
      if (raw[afterDollar] === '(') {
        prevUnquoted = '';
        i = skipBalancedParen(raw, i);
        continue;
      }
    }
    if ((ch === '<' || ch === '>') && raw[skipLineContinuations(raw, i + 1)] === '(') {
      prevUnquoted = '';
      i = skipBalancedParen(raw, i);
      continue;
    }
    if (ch === '`') {
      prevUnquoted = '';
      i = skipBacktick(raw, i);
      continue;
    }
    if (ch === '\'' || ch === '"') {
      prevUnquoted = '';
      quote = ch;
      i++;
      continue;
    }
    if (ch === '(') {
      if (
        extglobDepth > 0
        || prevUnquoted === '@'
        || prevUnquoted === '+'
        || prevUnquoted === '*'
        || prevUnquoted === '?'
        || prevUnquoted === '!'
      ) {
        extglobDepth++;
      }
      prevUnquoted = '';
      i++;
      continue;
    }
    if (ch === ')') {
      if (extglobDepth > 0) {
        extglobDepth--;
        prevUnquoted = '';
        i++;
        continue;
      }
      return i;
    }
    prevUnquoted = ch;
    i++;
  }
  return -1;
}

/**
 * Returns the index of the `)` that closes the `$(` / `<(` / `>(` at `from`, or `-1`
 * when it is never closed. Honours quotes, ANSI-C `$'...'` and locale `$"..."` quotes,
 * `${...}` parameter expansions, `$((...))` / `((...))` arithmetic expressions,
 * backslash escapes, backticks, nested `(` / `)`, unquoted `#...\n` comments at
 * word-start positions, heredoc bodies (`<<-?DELIM`), and POSIX `case ... in ... esac`
 * pattern-terminating `)` tokens.
 */
export function findBalancedParenClose(input: string, from: number): number {
  const len = input.length;
  const openParen = skipLineContinuations(input, from + 1);
  if (input[openParen] !== '(') return -1;
  if (input[from] === '$') {
    const secondOpen = skipLineContinuations(input, openParen + 1);
    if (input[secondOpen] === '(') {
      const arithClose = findArithmeticParenClose(input, openParen);
      if (arithClose >= 0) return arithClose;
    }
  }
  let depth = 1;
  let j = openParen + 1;
  let quote: '' | '"' | "'" = '';
  let atWordStart = true;
  let atCommandPos = true;
  let afterFor = false;
  let forState: '' | 'need-var' | 'after-var' = '';
  let afterTime = false;
  let afterCoproc = false;
  let functionState: '' | 'need-name' | 'maybe-parens' = '';
  let afterFuncCandidate = false;
  let inEmptyFuncParens = false;
  let inDoubleBracket = false;
  const pendingHeredocs: Array<{ readonly delimiter: string; readonly stripTabs: boolean }> = [];
  const caseStack: Array<{ readonly depth: number; state: 'header' | 'pattern' | 'body'; seenSubject: boolean; patternStart: boolean; patternParenDepth: number }> = [];

  const markCasePatternStarted = (): void => {
    const top = caseStack[caseStack.length - 1];
    if (!top || top.depth !== depth) return;
    if (top.state === 'header') {
      top.seenSubject = true;
    } else if (top.state === 'pattern') {
      top.patternStart = false;
    }
  };

  const clearPrefixStates = (): void => {
    afterFor = false;
    forState = '';
    afterTime = false;
    afterCoproc = false;
    functionState = '';
    afterFuncCandidate = false;
  };

  while (j < len) {
    const c = input[j]!;
    if (quote === "'") {
      if (c === "'") quote = '';
      j++;
      continue;
    }
    if (quote === '"') {
      const cont = lineContinuationLength(input, j);
      if (cont > 0) {
        j += cont;
        continue;
      }
      if (c === '\\' && j + 1 < len) {
        j += 2;
        continue;
      }
      if (c === '$') {
        const afterDollar = skipLineContinuations(input, j + 1);
        if (input[afterDollar] === '{') {
          const close = findParamExpansionClose(input, j, true);
          if (close < 0) return -1;
          j = close + 1;
          continue;
        }
        if (input[afterDollar] === '(') {
          const close = findBalancedParenClose(input, j);
          if (close < 0) return -1;
          j = close + 1;
          continue;
        }
      }
      if (c === '`') {
        const close = findBacktickClose(input, j);
        if (close < 0) return -1;
        j = close + 1;
        continue;
      }
      if (c === '"') {
        quote = '';
        j++;
        continue;
      }
      j++;
      continue;
    }

    const cont = lineContinuationLength(input, j);
    if (cont > 0) {
      j += cont;
      continue;
    }

    // Unquoted `#` at word start is a comment to end of line (leave `\n` for pending heredocs).
    if (atWordStart && c === '#') {
      while (j < len && input[j] !== '\n') j++;
      continue;
    }
    if (c === '\n') {
      if (pendingHeredocs.length > 0) {
        let pos = j;
        for (const heredoc of pendingHeredocs.splice(0)) {
          const skipped = skipHeredocBody(input, pos, heredoc.delimiter, heredoc.stripTabs);
          pos = skipped.afterTerminator;
          if (pos < len && input[pos - 1] === '\n') pos -= 1;
        }
        j = pos < len && input[pos] === '\n' ? pos + 1 : Math.max(pos, j + 1);
      } else {
        j++;
      }
      atWordStart = true;
      clearPrefixStates();
      inEmptyFuncParens = false;
      inDoubleBracket = false;
      const top = caseStack[caseStack.length - 1];
      if (!top || top.depth !== depth || top.state === 'body') {
        atCommandPos = true;
      }
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') {
      atWordStart = true;
      j++;
      continue;
    }
    if (c === '\\') {
      markCasePatternStarted();
      atWordStart = false;
      atCommandPos = false;
      clearPrefixStates();
      j += j + 1 < len ? 2 : 1;
      continue;
    }
    if (c === '$') {
      const afterDollar = skipLineContinuations(input, j + 1);
      if (input[afterDollar] === '{') {
        const close = findParamExpansionClose(input, j);
        if (close < 0) return -1;
        markCasePatternStarted();
        atWordStart = false;
        atCommandPos = false;
        clearPrefixStates();
        j = close + 1;
        continue;
      }
      if (input[afterDollar] === "'") {
        const close = findAnsiCQuoteClose(input, j);
        if (close < 0) return -1;
        markCasePatternStarted();
        atWordStart = false;
        atCommandPos = false;
        clearPrefixStates();
        j = close + 1;
        continue;
      }
      if (input[afterDollar] === '"') {
        quote = '"';
        markCasePatternStarted();
        atWordStart = false;
        atCommandPos = false;
        clearPrefixStates();
        j = afterDollar + 1;
        continue;
      }
      if (input[afterDollar] === '(') {
        const close = findBalancedParenClose(input, j);
        if (close < 0) return -1;
        markCasePatternStarted();
        atWordStart = false;
        atCommandPos = false;
        clearPrefixStates();
        j = close + 1;
        continue;
      }
    }
    if (c === '"' || c === "'") {
      quote = c;
      markCasePatternStarted();
      atWordStart = false;
      atCommandPos = false;
      clearPrefixStates();
      j++;
      continue;
    }
    if ((c === '<' || c === '>') && input[skipLineContinuations(input, j + 1)] === '(') {
      const close = findBalancedParenClose(input, j);
      if (close < 0) return -1;
      markCasePatternStarted();
      atWordStart = false;
      atCommandPos = false;
      clearPrefixStates();
      j = close + 1;
      continue;
    }
    if (c === '`') {
      const close = findBacktickClose(input, j);
      if (close < 0) return -1;
      markCasePatternStarted();
      atWordStart = false;
      atCommandPos = false;
      clearPrefixStates();
      j = close + 1;
      continue;
    }
    if (!inDoubleBracket && c === '<') {
      const secondLt = skipLineContinuations(input, j + 1);
      if (input[secondLt] === '<') {
        const afterSecond = skipLineContinuations(input, secondLt + 1);
        if (input[afterSecond] !== '<') {
          let k = afterSecond;
          const stripTabs = input[k] === '-';
          if (stripTabs) k = skipLineContinuations(input, k + 1);
          while (k < len) {
            const c2 = lineContinuationLength(input, k);
            if (c2 > 0) { k += c2; continue; }
            if (input[k] === ' ' || input[k] === '\t') { k++; continue; }
            break;
          }
          const parsed = parseHeredocDelimiter(input, k);
          if (parsed.end > k) {
            pendingHeredocs.push({ delimiter: parsed.delimiter, stripTabs });
          }
          j = parsed.end;
          atWordStart = true;
          clearPrefixStates();
          continue;
        }
      }
    }
    if (c === ';') {
      const second = skipLineContinuations(input, j + 1);
      if (input[second] === ';' || input[second] === '&') {
        let nextPos = second + 1;
        if (input[second] === ';') {
          const third = skipLineContinuations(input, nextPos);
          if (input[third] === '&') nextPos = third + 1;
        }
        const top = caseStack[caseStack.length - 1];
        if (top && top.depth === depth && top.state === 'body') {
          top.state = 'pattern';
          top.patternStart = true;
          top.patternParenDepth = 0;
          atCommandPos = false;
        } else {
          atCommandPos = true;
        }
        atWordStart = true;
        clearPrefixStates();
        inDoubleBracket = false;
        j = nextPos;
        continue;
      }
    }
    if (c === ';' || c === '&' || c === '|') {
      const second = skipLineContinuations(input, j + 1);
      const isDouble = (c === '&' && input[second] === '&') || (c === '|' && input[second] === '|');
      const isPipeAmp = c === '|' && input[second] === '&';
      const top = caseStack[caseStack.length - 1];
      const inCasePattern = top !== undefined && top.depth === depth && top.state === 'pattern';
      if (c === '|' && !isDouble && !isPipeAmp && inCasePattern) {
        top.patternStart = false;
        atWordStart = true;
        j++;
        continue;
      }
      atWordStart = true;
      clearPrefixStates();
      if (!isDouble) inDoubleBracket = false;
      if (!inCasePattern && !inDoubleBracket) atCommandPos = true;
      j = isDouble || isPipeAmp ? second + 1 : j + 1;
      continue;
    }
    if (c === '<' || c === '>') {
      atWordStart = true;
      clearPrefixStates();
      j++;
      continue;
    }
    if (c === '(') {
      const top = caseStack[caseStack.length - 1];
      if (top && top.depth === depth && top.state === 'pattern') {
        if (top.patternStart && top.patternParenDepth === 0) {
          top.patternStart = false;
        } else {
          top.patternParenDepth++;
          top.patternStart = false;
        }
        atWordStart = true;
        clearPrefixStates();
        j++;
        continue;
      }
      if (!inDoubleBracket && (afterFuncCandidate || functionState === 'maybe-parens') && isEmptyParenAhead(input, j + 1)) {
        depth++;
        inEmptyFuncParens = true;
        atWordStart = true;
        atCommandPos = false;
        clearPrefixStates();
        j++;
        continue;
      }
      if (!inDoubleBracket && (atCommandPos || afterFor) && input[skipLineContinuations(input, j + 1)] === '(') {
        const arithClose = findArithmeticParenClose(input, j);
        if (arithClose >= 0) {
          const wasAfterFor = afterFor;
          atCommandPos = peekCompoundContinuationKeyword(input, arithClose + 1, wasAfterFor) !== undefined;
          atWordStart = atCommandPos;
          clearPrefixStates();
          j = arithClose + 1;
          continue;
        }
      }
      depth++;
      atWordStart = true;
      if (!inDoubleBracket) atCommandPos = true;
      clearPrefixStates();
      j++;
      continue;
    }
    if (c === ')') {
      const top = caseStack[caseStack.length - 1];
      if (top && top.depth === depth && top.state === 'pattern') {
        if (top.patternParenDepth > 0) {
          top.patternParenDepth--;
          atWordStart = false;
          clearPrefixStates();
          j++;
          continue;
        }
        top.state = 'body';
        top.patternStart = true;
        top.patternParenDepth = 0;
        atWordStart = true;
        atCommandPos = true;
        clearPrefixStates();
        j++;
        continue;
      }
      depth--;
      if (depth === 0) return j;
      atWordStart = true;
      if (inEmptyFuncParens) {
        inEmptyFuncParens = false;
        atCommandPos = true;
      } else {
        atCommandPos = !inDoubleBracket && peekCompoundContinuationKeyword(input, j + 1) !== undefined;
      }
      clearPrefixStates();
      j++;
      continue;
    }
    const topCase = caseStack[caseStack.length - 1];
    const inCaseHeaderOrPattern = topCase !== undefined && topCase.depth === depth && (topCase.state === 'header' || topCase.state === 'pattern');
    if (atWordStart && (atCommandPos || inDoubleBracket || afterCoproc || functionState !== '' || forState !== '' || inCaseHeaderOrPattern)) {
      let end = j;
      let word = '';
      while (end < len) {
        const c2 = lineContinuationLength(input, end);
        if (c2 > 0) {
          end += c2;
          continue;
        }
        const ch = input[end]!;
        if (
          isShellDelimiterChar(ch)
          || ch === '"'
          || ch === "'"
          || ch === '\\'
          || ch === '`'
          || ch === '$'
        ) {
          break;
        }
        word += ch;
        end++;
      }
      if (word.length > 0 && isShellDelimiterChar(input[end])) {
        const top = caseStack[caseStack.length - 1];
        if (inDoubleBracket) {
          if (word === ']]') {
            inDoubleBracket = false;
            atCommandPos = peekCompoundContinuationKeyword(input, end) !== undefined;
          } else {
            atCommandPos = false;
          }
          atWordStart = false;
          clearPrefixStates();
          j = end;
          continue;
        }
        if (functionState === 'need-name') {
          functionState = 'maybe-parens';
          atCommandPos = true;
          atWordStart = false;
          afterFor = false;
          forState = '';
          afterTime = false;
          afterCoproc = false;
          afterFuncCandidate = false;
          j = end;
          continue;
        }
        if (forState === 'need-var') {
          forState = 'after-var';
          afterFor = false;
          atCommandPos = false;
          atWordStart = false;
          afterTime = false;
          afterCoproc = false;
          functionState = '';
          afterFuncCandidate = false;
          j = end;
          continue;
        }
        if (forState === 'after-var') {
          forState = '';
          afterFor = false;
          atCommandPos = word === 'do';
          atWordStart = false;
          afterTime = false;
          afterCoproc = false;
          functionState = '';
          afterFuncCandidate = false;
          j = end;
          continue;
        }
        if (afterTime && (word === '-p' || word === '--')) {
          atCommandPos = true;
          atWordStart = false;
          afterTime = word === '-p';
          afterFor = false;
          forState = '';
          afterCoproc = false;
          functionState = '';
          afterFuncCandidate = false;
          j = end;
          continue;
        }
        if (top && top.depth === depth && top.state === 'header') {
          if (top.seenSubject && word === 'in') {
            top.state = 'pattern';
            top.patternStart = true;
            top.patternParenDepth = 0;
          } else {
            top.seenSubject = true;
          }
          atCommandPos = false;
          atWordStart = false;
          clearPrefixStates();
          j = end;
          continue;
        }
        if (
          word === 'esac'
          && top
          && top.depth === depth
          && ((top.state === 'pattern' && top.patternStart && top.patternParenDepth === 0) || (top.state === 'body' && atCommandPos))
        ) {
          caseStack.pop();
          atCommandPos = peekCompoundContinuationKeyword(input, end) !== undefined;
          atWordStart = false;
          clearPrefixStates();
          j = end;
          continue;
        }
        if (top && top.depth === depth && top.state === 'pattern') {
          top.patternStart = false;
          atCommandPos = false;
          atWordStart = false;
          clearPrefixStates();
          j = end;
          continue;
        }
        if (atCommandPos && word === '[[') {
          inDoubleBracket = true;
          atCommandPos = false;
          atWordStart = false;
          clearPrefixStates();
          j = end;
          continue;
        }
        if (atCommandPos && COMPOUND_CLOSING_KEYWORDS.has(word)) {
          atCommandPos = peekCompoundContinuationKeyword(input, end) !== undefined;
          atWordStart = false;
          clearPrefixStates();
          j = end;
          continue;
        }
        if (atCommandPos && word === 'case') {
          caseStack.push({ depth, state: 'header', seenSubject: false, patternStart: true, patternParenDepth: 0 });
          atCommandPos = false;
          atWordStart = false;
          clearPrefixStates();
          j = end;
          continue;
        }
        if (atCommandPos && (word === 'for' || word === 'select')) {
          atCommandPos = false;
          atWordStart = false;
          clearPrefixStates();
          afterFor = word === 'for';
          forState = 'need-var';
          j = end;
          continue;
        }
        if (atCommandPos && word === 'time') {
          atCommandPos = true;
          atWordStart = false;
          clearPrefixStates();
          afterTime = true;
          j = end;
          continue;
        }
        if (atCommandPos && word === 'function') {
          atCommandPos = false;
          atWordStart = false;
          clearPrefixStates();
          functionState = 'need-name';
          j = end;
          continue;
        }
        if (atCommandPos && word === 'coproc') {
          atCommandPos = true;
          atWordStart = false;
          clearPrefixStates();
          afterCoproc = true;
          j = end;
          continue;
        }
        if (atCommandPos && COMMAND_INTRO_KEYWORDS.has(word)) {
          atCommandPos = true;
          atWordStart = false;
          clearPrefixStates();
          j = end;
          continue;
        }
        if (afterCoproc && /^[A-Za-z_][A-Za-z0-9_]*$/.test(word) && !COPROC_RESERVED_FOLLOWERS.has(word)) {
          atCommandPos = true;
          atWordStart = false;
          clearPrefixStates();
          j = end;
          continue;
        }
        const wasCommandPos = atCommandPos && !afterTime && !afterCoproc && functionState === '';
        markCasePatternStarted();
        atWordStart = false;
        atCommandPos = false;
        clearPrefixStates();
        afterFuncCandidate = wasCommandPos && !isEnvAssignmentToken(word);
        j = end;
        continue;
      }
      if (end > j) {
        markCasePatternStarted();
        atWordStart = false;
        atCommandPos = false;
        clearPrefixStates();
        j = end;
        continue;
      }
    }
    markCasePatternStarted();
    atWordStart = false;
    atCommandPos = false;
    clearPrefixStates();
    j++;
  }
  return -1;
}

/**
 * Returns the offset just past the `)` that closes the `$(` / `<(` / `>(` at `from`, or the end of
 * input when it is never closed.
 */
export function skipBalancedParen(input: string, from: number): number {
  const close = findBalancedParenClose(input, from);
  return close >= 0 ? close + 1 : input.length;
}

/**
 * Scans an unquoted heredoc body in POSIX expansion mode (`\` escapes `$`, `` ` ``, `\`, `\n`;
 * single and double quotes are literal) and returns every top-level `$(...)` and `` `...` ``
 * substitution span with its byte offset in the original command string.
 */
export function extractUnquotedHeredocSubstitutions(
  input: string,
  bodyStart: number,
  bodyEnd: number,
  includeParamExpansions = false,
): Array<{ readonly value: string; readonly position: number }> {
  const found: Array<{ readonly value: string; readonly position: number }> = [];
  let k = bodyStart;
  while (k < bodyEnd) {
    const c = input[k]!;
    const cont = lineContinuationLength(input, k);
    if (cont > 0 && k + cont <= bodyEnd) {
      k += cont;
      continue;
    }
    if (c === '\\' && k + 1 < bodyEnd) {
      const next = input[k + 1]!;
      if (next === '$' || next === '`' || next === '\\') {
        k += 2;
        continue;
      }
      k++;
      continue;
    }
    if (c === '$') {
      const afterDollar = skipLineContinuations(input, k + 1);
      if (afterDollar < bodyEnd && input[afterDollar] === '(') {
        const end = Math.min(skipBalancedParen(input, k), bodyEnd);
        const value = afterDollar === k + 1 ? input.slice(k, end) : `$${input.slice(afterDollar, end)}`;
        found.push({ value, position: k });
        k = end;
        continue;
      }
      if (includeParamExpansions && afterDollar < bodyEnd && input[afterDollar] === '{') {
        const close = findParamExpansionClose(input, k, false);
        const end = close >= 0 ? Math.min(close + 1, bodyEnd) : bodyEnd;
        const value = afterDollar === k + 1 ? input.slice(k, end) : `$${input.slice(afterDollar, end)}`;
        found.push({ value, position: k });
        k = end;
        continue;
      }
    }
    if (c === '`') {
      const end = Math.min(skipBacktick(input, k), bodyEnd);
      found.push({ value: input.slice(k, end), position: k });
      k = end;
      continue;
    }
    k++;
  }
  return found;
}

/** True when the character at `at` is preceded by an odd number of literal backslashes. */
function isPrecededByOddBackslashes(input: string, at: number): boolean {
  let count = 0;
  let k = at - 1;
  while (k >= 0 && input[k] === '\\') {
    count++;
    k--;
  }
  return count % 2 === 1;
}

/**
 * Whether the `&` at `at` runs the command before it in the background (so a new command follows),
 * rather than being part of `&&`, `>&`, `<&`, `&>` or `2>&1`.
 */
function isBackgroundAmpersand(input: string, at: number): boolean {
  if (input[at] !== '&') return false;
  const afterAmp = skipLineContinuations(input, at + 1);
  if (input[afterAmp] === '&' || input[afterAmp] === '>') return false;
  const before = input[at - 1];
  if (before !== '&' && before !== '>' && before !== '<') return true;
  // An escaped `\&`, `\>` or `\<` belongs to the preceding word, so an unquoted `&`
  // immediately following it is a real background command separator.
  return isPrecededByOddBackslashes(input, at - 1);
}

/**
 * Scans a Bash named-FD redirection prefix (`{varname}` or `{arr[idx]}` with
 * nested balanced `[...]` brackets and optional `\<newline>` line continuations)
 * starting at `from` (`input[from] === '{'`).
 */
/**
 * Scans a balanced Bash array subscript `[...]` starting at `from` (`input[from] === '['`).
 * Honours single/double quotes, ANSI-C `$'...'`, locale `$"..."`, `${...}`, `$(...)`,
 * backticks, backslash escapes, line continuations, and nested `[...]`. Returns the
 * normalized subscript text, index immediately after the closing `]`, and inner body
 * length, or `undefined` when unclosed.
 */
export function scanShellSubscript(
  input: string,
  from: number,
): { readonly text: string; readonly end: number; readonly bodyLength: number } | undefined {
  const len = input.length;
  if (input[from] !== '[') return undefined;
  let k = from + 1;
  let depth = 1;
  let quote: '' | '"' | '\'' = '';
  let text = '[';
  let bodyLength = 0;

  while (k < len && depth > 0) {
    const ch = input[k]!;
    if (quote === '\'') {
      if (ch === '\'') quote = '';
      text += ch;
      bodyLength += 1;
      k += 1;
      continue;
    }
    const cont = lineContinuationLength(input, k);
    if (cont > 0) {
      k += cont;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\' && k + 1 < len) {
        text += ch + input[k + 1]!;
        bodyLength += 2;
        k += 2;
        continue;
      }
      if (ch === '$') {
        const afterDollar = skipLineContinuations(input, k + 1);
        if (input[afterDollar] === '{') {
          const close = findParamExpansionClose(input, k, true);
          if (close < 0) return undefined;
          const chunk = input.slice(k, close + 1);
          text += chunk;
          bodyLength += chunk.length;
          k = close + 1;
          continue;
        }
        if (input[afterDollar] === '(') {
          const close = findBalancedParenClose(input, k);
          if (close < 0) return undefined;
          const chunk = input.slice(k, close + 1);
          text += chunk;
          bodyLength += chunk.length;
          k = close + 1;
          continue;
        }
      }
      if (ch === '`') {
        const close = findBacktickClose(input, k);
        if (close < 0) return undefined;
        const chunk = input.slice(k, close + 1);
        text += chunk;
        bodyLength += chunk.length;
        k = close + 1;
        continue;
      }
      if (ch === '"') quote = '';
      text += ch;
      bodyLength += 1;
      k += 1;
      continue;
    }
    if (ch === '\\' && k + 1 < len) {
      text += ch + input[k + 1]!;
      bodyLength += 2;
      k += 2;
      continue;
    }
    if (ch === '$') {
      const afterDollar = skipLineContinuations(input, k + 1);
      if (input[afterDollar] === '\'') {
        const close = findAnsiCQuoteClose(input, k);
        if (close < 0) return undefined;
        const chunk = input.slice(k, close + 1);
        text += chunk;
        bodyLength += chunk.length;
        k = close + 1;
        continue;
      }
      if (input[afterDollar] === '"') {
        quote = '"';
        text += '$"';
        bodyLength += 2;
        k = afterDollar + 1;
        continue;
      }
      if (input[afterDollar] === '{') {
        const close = findParamExpansionClose(input, k, false);
        if (close < 0) return undefined;
        const chunk = input.slice(k, close + 1);
        text += chunk;
        bodyLength += chunk.length;
        k = close + 1;
        continue;
      }
      if (input[afterDollar] === '(') {
        const close = findBalancedParenClose(input, k);
        if (close < 0) return undefined;
        const chunk = input.slice(k, close + 1);
        text += chunk;
        bodyLength += chunk.length;
        k = close + 1;
        continue;
      }
    }
    if (ch === '`') {
      const close = findBacktickClose(input, k);
      if (close < 0) return undefined;
      const chunk = input.slice(k, close + 1);
      text += chunk;
      bodyLength += chunk.length;
      k = close + 1;
      continue;
    }
    if (ch === '\'' || ch === '"') {
      quote = ch;
      text += ch;
      bodyLength += 1;
      k += 1;
      continue;
    }
    if (ch === '[') {
      depth += 1;
      text += ch;
      bodyLength += 1;
      k += 1;
      continue;
    }
    if (ch === ']') {
      depth -= 1;
      text += ch;
      if (depth > 0) bodyLength += 1;
      k += 1;
      continue;
    }
    text += ch;
    bodyLength += 1;
    k += 1;
  }
  if (depth !== 0) return undefined;
  return { text, end: k, bodyLength };
}

/** Pattern for a POSIX/Bash environment or array-element assignment prefix (`KEY=`, `KEY+=`, `KEY[idx]=`, `KEY[idx]+=`). */
export const ENV_VAR_PREFIX = /^([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?\+?=/;

/**
 * Matches a POSIX/Bash environment or array-element assignment prefix at the
 * start of `input` (`KEY=`, `KEY+=`, `KEY[idx]=`, `KEY[a[0]]+=`), scanning
 * nested/quoted/expanded `[...]` subscripts in a balanced pass. Returns the variable
 * name and the index immediately after `=`, or `undefined` when `input` does
 * not begin with an assignment prefix.
 */
export function matchEnvAssignmentPrefix(input: string): { readonly name: string; readonly end: number } | undefined {
  const identMatch = /^[A-Za-z_][A-Za-z0-9_]*/.exec(input);
  if (identMatch === null) return undefined;
  const name = identMatch[0];
  let i = name.length;
  if (input[i] === '[') {
    const subscript = scanShellSubscript(input, i);
    if (subscript === undefined) return undefined;
    i = subscript.end;
  }
  if (input[i] === '+' && input[i + 1] === '=') {
    return { name, end: i + 2 };
  }
  if (input[i] === '=') {
    return { name, end: i + 1 };
  }
  return undefined;
}

/**
 * True for a POSIX/Bash environment or array-element assignment token
 * (`KEY=value`, `KEY+=value`, `KEY[idx]=value`, `KEY[a[0]]+=value`). A command
 * line's first word is not the command while it is one of these: the command
 * is the next word that is not.
 */
export function isEnvAssignmentToken(token: string): boolean {
  return matchEnvAssignmentPrefix(token) !== undefined;
}

/**
 * Extracts the assigned variable name from a POSIX/Bash assignment token
 * (`KEY=value`, `KEY+=value`, `KEY[idx]=value`, `KEY[a[0]]+=value`), or
 * `undefined` when the token is not an assignment.
 */
export function extractEnvAssignmentName(token: string): string | undefined {
  return matchEnvAssignmentPrefix(token)?.name;
}

function scanNamedFdPrefix(
  input: string,
  from: number,
): { readonly prefix: string; readonly end: number } | undefined {
  const len = input.length;
  if (input[from] !== '{') return undefined;
  let k = skipLineContinuations(input, from + 1);
  if (k >= len) return undefined;
  const firstCh = input[k]!;
  if (!((firstCh >= 'A' && firstCh <= 'Z') || (firstCh >= 'a' && firstCh <= 'z') || firstCh === '_')) {
    return undefined;
  }
  let prefix = `{${firstCh}`;
  k++;
  while (k < len) {
    const c2 = lineContinuationLength(input, k);
    if (c2 > 0) {
      k += c2;
      continue;
    }
    const ch = input[k]!;
    if (
      (ch >= 'A' && ch <= 'Z')
      || (ch >= 'a' && ch <= 'z')
      || (ch >= '0' && ch <= '9')
      || ch === '_'
    ) {
      prefix += ch;
      k++;
      continue;
    }
    break;
  }
  if (input[k] === '[') {
    const subscript = scanShellSubscript(input, k);
    if (subscript === undefined || subscript.bodyLength === 0) return undefined;
    prefix += subscript.text;
    k = skipLineContinuations(input, subscript.end);
  }
  if (input[k] !== '}') return undefined;
  prefix += '}';
  return { prefix, end: skipLineContinuations(input, k + 1) };
}

/**
 * Matches a POSIX/Bash redirection operator starting at `from` (optional fd digits, Bash
 * `{varname}` / `{arr[idx]}`, or `&` followed by `<<-`, `<<<`, `<<`, `>>`, `<&`, `>&`,
 * `<>`, `>|`, `<`, `>`, or `&>` / `&>>`), excluding `<(` / `>(` process substitutions.
 */
export function matchRedirectAt(
  input: string,
  from: number,
): { readonly operator: string; readonly end: number; readonly isHeredoc: boolean; readonly stripTabs: boolean } | undefined {
  const len = input.length;
  let k = from;
  const first = input[k];
  if (first === '&') {
    const second = skipLineContinuations(input, k + 1);
    if (input[second] === '>') {
      const third = skipLineContinuations(input, second + 1);
      if (input[third] === '>') {
        return { operator: '&>>', end: third + 1, isHeredoc: false, stripTabs: false };
      }
      return { operator: '&>', end: second + 1, isHeredoc: false, stripTabs: false };
    }
    return undefined;
  }
  let hasFd = false;
  let prefix = '';
  if (first === '{') {
    const named = scanNamedFdPrefix(input, k);
    if (named === undefined) return undefined;
    prefix = named.prefix;
    k = named.end;
    hasFd = true;
  } else {
    while (k < len) {
      const c2 = lineContinuationLength(input, k);
      if (c2 > 0 && hasFd) {
        k += c2;
        continue;
      }
      if (input[k]! >= '0' && input[k]! <= '9') {
        prefix += input[k]!;
        hasFd = true;
        k++;
        continue;
      }
      break;
    }
  }
  const op = input[k];
  if (op !== '<' && op !== '>') return undefined;
  const nextIdx = skipLineContinuations(input, k + 1);
  const next = input[nextIdx];
  if (op === '<') {
    if (next === '<') {
      const thirdIdx = skipLineContinuations(input, nextIdx + 1);
      const third = input[thirdIdx];
      if (third === '<') {
        return { operator: `${prefix}<<<`, end: thirdIdx + 1, isHeredoc: false, stripTabs: false };
      }
      if (third === '-') {
        return { operator: `${prefix}<<-`, end: thirdIdx + 1, isHeredoc: true, stripTabs: true };
      }
      return { operator: `${prefix}<<`, end: nextIdx + 1, isHeredoc: true, stripTabs: false };
    }
    if (next === '&' || next === '>') {
      return { operator: `${prefix}<${next}`, end: nextIdx + 1, isHeredoc: false, stripTabs: false };
    }
    if (!hasFd && next === '(') return undefined;
    return { operator: `${prefix}<`, end: k + 1, isHeredoc: false, stripTabs: false };
  }
  if (next === '>' || next === '&' || next === '|') {
    return { operator: `${prefix}>${next}`, end: nextIdx + 1, isHeredoc: false, stripTabs: false };
  }
  if (!hasFd && next === '(') return undefined;
  return { operator: `${prefix}>`, end: k + 1, isHeredoc: false, stripTabs: false };
}

/** True when `token` is a standalone POSIX/Bash redirection operator (including nested `{a[b[0]]}>`). */
export function isStandaloneRedirectOperator(token: string): boolean {
  const match = matchRedirectAt(token, 0);
  return match !== undefined && match.end === token.length;
}

/**
 * Determines the semantic type for a raw token string.
 *
 * @param raw - The raw token value.
 * @param isFirst - True when this is the first non-operator token in its segment.
 * @returns The appropriate CommandToken type.
 */
function classifyTokenType(
  raw: string,
  isFirst: boolean,
): CommandToken['type'] {
  if (OPERATOR_TOKENS.has(raw) || isStandaloneRedirectOperator(raw)) {
    if (raw === '|' || raw === '&&' || raw === '||' || raw === ';') {
      return raw === '|' ? 'pipe' : 'operator';
    }
    return 'redirect';
  }
  if (raw.startsWith('$(') || raw.startsWith('`') || raw.startsWith('<(') || raw.startsWith('>(')) return 'subshell';
  if (raw.startsWith('-')) return 'flag';
  // `A=1 git fetch` and `( git fetch )`: neither an assignment nor a grouping paren is the command.
  if (isFirst && (isEnvAssignmentToken(raw) || raw === '(' || raw === ')')) return 'argument';
  if (raw.includes('/') || raw.startsWith('~')) return 'path';
  if (isFirst) return 'command';
  return 'argument';
}

/**
 * Splits a command string into raw token strings, respecting quoting.
 *
 * @param input - The raw command string.
 * @returns Array of [rawValue, position] pairs.
 */
function splitRaw(input: string, maxTokens: number): Array<{ value: string; position: number }> {
  const results: Array<{ value: string; position: number }> = [];
  let i = 0;
  const len = input.length;
  let atCommandPos = true;
  let afterFor = false;
  let forState: '' | 'need-var' | 'after-var' = '';
  let afterTime = false;
  let afterCoproc = false;
  let functionState: '' | 'need-name' | 'maybe-parens' = '';
  let afterFuncCandidate = false;
  let inEmptyFuncParens = false;
  let inDoubleBracket = false;
  let expectRedirectTarget = false;
  let parenDepth = 0;
  const caseStack: Array<{ readonly depth: number; state: 'header' | 'pattern' | 'body'; seenSubject: boolean; patternStart: boolean }> = [];
  const topCaseAtDepth = (): { readonly depth: number; state: 'header' | 'pattern' | 'body'; seenSubject: boolean; patternStart: boolean } | undefined => {
    const top = caseStack[caseStack.length - 1];
    return top !== undefined && top.depth === parenDepth ? top : undefined;
  };
  // Heredoc delimiters read on the current line; their bodies start at the next newline.
  const pendingHeredocs: Array<{ readonly delimiter: string; readonly stripTabs: boolean; readonly wasQuoted: boolean }> = [];

  const clearPrefixStates = (): void => {
    afterFor = false;
    forState = '';
    afterTime = false;
    afterCoproc = false;
    functionState = '';
    afterFuncCandidate = false;
  };

  while (i < len) {
    // POSIX §2.2.1: unquoted `\<newline>` (and `\\\r\n`) is a line continuation elided before token recognition.
    const topCont = lineContinuationLength(input, i);
    if (topCont > 0) {
      i += topCont;
      continue;
    }

    // The body of a heredoc starts after the line that names it: the rest of that line is ordinary
    // shell (`<<EOF | curl x`), and the body is data up to its terminator line. Unquoted heredocs
    // expand `$(...)` and `` `...` `` inside the body, so those substitutions are emitted as tokens.
    if (input[i] === '\n' && pendingHeredocs.length > 0) {
      let pos = i;
      const bodySubstitutions: Array<{ readonly value: string; readonly position: number }> = [];
      for (const heredoc of pendingHeredocs.splice(0)) {
        const skipped = skipHeredocBody(input, pos, heredoc.delimiter, heredoc.stripTabs);
        if (!heredoc.wasQuoted) {
          bodySubstitutions.push(...extractUnquotedHeredocSubstitutions(input, skipped.bodyStart, skipped.bodyEnd));
        }
        pos = skipped.afterTerminator;
        if (pos < len && input[pos - 1] === '\n') pos -= 1; // leave the terminator's newline for the next body or the separator
      }
      if (bodySubstitutions.length > 0) {
        // Keep a trailing continuation operator (`&&`, `||`, `|`) at the end so inserted
        // substitutions attach to the command that opened the heredoc rather than command-name position.
        const lastVal = results[results.length - 1]?.value;
        const trailingOp = lastVal === '&&' || lastVal === '||' || lastVal === '|' ? results.pop() : undefined;
        for (const sub of bodySubstitutions) {
          results.push(sub);
          if (results.length >= maxTokens) return results;
        }
        if (trailingOp !== undefined) {
          results.push(trailingOp);
          if (results.length >= maxTokens) return results;
        }
      }
      if (pos < len) {
        const last = results[results.length - 1]?.value;
        if (last !== undefined && last !== '&&' && last !== '||' && last !== '|' && last !== ';') {
          results.push({ value: ';', position: i });
          if (results.length >= maxTokens) return results;
        }
      }
      i = Math.max(pos, i + 1);
      const heredocCase = topCaseAtDepth();
      atCommandPos = heredocCase === undefined || heredocCase.state === 'body';
      clearPrefixStates();
      inEmptyFuncParens = false;
      inDoubleBracket = false;
      expectRedirectTarget = false;
      continue;
    }
    // An unquoted newline ends a command like `;` does, unless the command
    // is still open (after `&&`, `||`, `|` or `;` the shell reads on) or there
    // is nothing before it. A trailing separator is dropped by the parser.
    if (input[i] === '\n') {
      const last = results[results.length - 1]?.value;
      if (last !== undefined && last !== '&&' && last !== '||' && last !== '|' && last !== ';') {
        results.push({ value: ';', position: i });
        if (results.length >= maxTokens) return results;
      }
      i++;
      const newlineCase = topCaseAtDepth();
      atCommandPos = newlineCase === undefined || newlineCase.state === 'body';
      clearPrefixStates();
      inEmptyFuncParens = false;
      inDoubleBracket = false;
      expectRedirectTarget = false;
      continue;
    }
    // Skip whitespace
    if (input[i] === ' ' || input[i] === '\t' || input[i] === '\r') {
      i++;
      continue;
    }

    const start = i;
    const ch = input[i]!;
    const afterCh = skipLineContinuations(input, i + 1);

    // Check for two-character control operators first (including across `\<newline>`)
    if (afterCh < len) {
      const nextCh = input[afterCh]!;
      if ((ch === '&' && nextCh === '&') || (ch === '|' && (nextCh === '|' || nextCh === '&'))) {
        const op = ch === '|' && nextCh === '&' ? '|' : `${ch}${nextCh}`;
        results.push({ value: op, position: start });
        i = afterCh + 1;
        clearPrefixStates();
        inEmptyFuncParens = false;
        if (ch === '|' && nextCh === '&') inDoubleBracket = false;
        if (!inDoubleBracket) atCommandPos = true;
        expectRedirectTarget = false;
        if (results.length >= maxTokens) return results;
        continue;
      }
    }

    // Unquoted `#` at word start begins a comment to end of line; leave `\n` for pending heredocs/separators.
    if (ch === '#') {
      while (i < len && input[i] !== '\n') i++;
      continue;
    }

    // Bash arithmetic command `(( ... ))` at command position or after `for`:
    // scan balanced arithmetic parens without treating `<<` as a heredoc.
    if (!inDoubleBracket && (atCommandPos || afterFor) && ch === '(' && input[afterCh] === '(') {
      const arithClose = findArithmeticParenClose(input, i);
      if (arithClose >= 0) {
        let innerEnd = arithClose;
        while (innerEnd > afterCh + 1 && input[innerEnd - 1] === '\n') {
          if (innerEnd - 2 > afterCh && input[innerEnd - 2] === '\\') innerEnd -= 2;
          else if (innerEnd - 3 > afterCh && input[innerEnd - 2] === '\r' && input[innerEnd - 3] === '\\') innerEnd -= 3;
          else break;
        }
        const arithValue = afterCh === i + 1 && innerEnd === arithClose
          ? input.slice(i, arithClose + 1)
          : `((${input.slice(afterCh + 1, Math.max(afterCh + 1, innerEnd - 1))}))`;
        const wasAfterFor = afterFor;
        results.push({ value: arithValue, position: start });
        i = arithClose + 1;
        clearPrefixStates();
        inEmptyFuncParens = false;
        expectRedirectTarget = false;
        if (results.length >= maxTokens) return results;
        if (peekCompoundContinuationKeyword(input, i, wasAfterFor) !== undefined) {
          results.push({ value: ';', position: i });
          atCommandPos = true;
          if (results.length >= maxTokens) return results;
        } else {
          atCommandPos = false;
        }
        continue;
      }
    }

    // Full POSIX/Bash redirection operators (`[fd]<<-`, `[fd]<<<`, `[fd]<<`, `[fd]>>`, `[fd]<&`,
    // `[fd]>&`, `[fd]<>`, `[fd]>|`, `[fd]<`, `[fd]>`, `{varname}<...`, `{varname}>...`, `&>`, `&>>`),
    // keeping command position intact so leading redirections never mask the real command word.
    if (!inDoubleBracket && !expectRedirectTarget && (ch === '<' || ch === '>' || ch === '&' || ch === '{' || (ch >= '0' && ch <= '9'))) {
      const redir = matchRedirectAt(input, i);
      if (redir !== undefined) {
        results.push({ value: redir.operator, position: start });
        if (results.length >= maxTokens) return results;
        let j = redir.end;
        if (redir.isHeredoc) {
          while (j < len) {
            const c2 = lineContinuationLength(input, j);
            if (c2 > 0) { j += c2; continue; }
            if (input[j] === ' ' || input[j] === '\t') { j += 1; continue; }
            break;
          }
          // Delimiter word with full POSIX quote/backslash removal (`<<'EOF'`, `<<\EOF`, `<<E'O'F`, `<<$'EOF'`, `<<$"EOF"`).
          const delimiterStart = j;
          const parsed = parseHeredocDelimiter(input, delimiterStart);
          j = parsed.end;
          if (j > delimiterStart) {
            results.push({ value: input.slice(delimiterStart, j), position: delimiterStart });
            if (results.length >= maxTokens) return results;
            pendingHeredocs.push({ delimiter: parsed.delimiter, stripTabs: redir.stripTabs, wasQuoted: parsed.wasQuoted });
          }
        } else {
          expectRedirectTarget = true;
        }
        i = j;
        afterFor = false;
        continue;
      }
    }

    // `cmd & other` starts another command, like `;`.
    if (isBackgroundAmpersand(input, i)) {
      results.push({ value: ';', position: start });
      i++;
      atCommandPos = true;
      clearPrefixStates();
      inEmptyFuncParens = false;
      inDoubleBracket = false;
      expectRedirectTarget = false;
      if (results.length >= maxTokens) return results;
      continue;
    }

    // Single-character control operators and POSIX grouping delimiters (`(` / `)`)
    if (ch === ';' || ch === '|') {
      results.push({ value: ch, position: start });
      const topCase = topCaseAtDepth();
      if (ch === ';' && topCase !== undefined && topCase.state === 'body' && (input[afterCh] === ';' || input[afterCh] === '&')) {
        topCase.state = 'pattern';
        topCase.patternStart = true;
      } else if (ch === '|' && topCase !== undefined && topCase.state === 'pattern') {
        topCase.patternStart = false;
      }
      i++;
      atCommandPos = topCase === undefined || topCase.state === 'body';
      clearPrefixStates();
      inEmptyFuncParens = false;
      inDoubleBracket = false;
      expectRedirectTarget = false;
      if (results.length >= maxTokens) return results;
      continue;
    }
    if (ch === '(' || ch === ')') {
      results.push({ value: ch, position: start });
      i++;
      const topCase = topCaseAtDepth();
      if (ch === '(') {
        if (!inDoubleBracket && topCase !== undefined && topCase.state === 'pattern') {
          topCase.patternStart = false;
          atCommandPos = false;
        } else if (!inDoubleBracket && (afterFuncCandidate || functionState === 'maybe-parens') && isEmptyParenAhead(input, i)) {
          parenDepth++;
          inEmptyFuncParens = true;
          atCommandPos = false;
        } else if (!inDoubleBracket) {
          parenDepth++;
          atCommandPos = true;
        }
      } else {
        if (!inDoubleBracket && topCase !== undefined && topCase.state === 'pattern') {
          topCase.state = 'body';
          topCase.patternStart = true;
          atCommandPos = true;
        } else if (inEmptyFuncParens) {
          if (parenDepth > 0) parenDepth--;
          inEmptyFuncParens = false;
          atCommandPos = true;
        } else {
          if (!inDoubleBracket && parenDepth > 0) parenDepth--;
          atCommandPos = !inDoubleBracket;
        }
      }
      clearPrefixStates();
      expectRedirectTarget = false;
      if (results.length >= maxTokens) return results;
      if (ch === ')' && !inDoubleBracket && !inEmptyFuncParens && peekCompoundContinuationKeyword(input, i) !== undefined) {
        results.push({ value: ';', position: i });
        atCommandPos = true;
        if (results.length >= maxTokens) return results;
      }
      continue;
    }
    if ((ch === '<' || ch === '>') && input[afterCh] !== '(') {
      results.push({ value: ch, position: start });
      i++;
      if (!inDoubleBracket) expectRedirectTarget = true;
      afterFor = false;
      if (results.length >= maxTokens) return results;
      continue;
    }

    // Shell word: keep adjacent unquoted, quoted, `${...}`, `$(...)`, `<(...)`/`>(...)`,
    // and backtick segments together as one intact token until unquoted
    // whitespace or an unquoted operator, eliding POSIX line continuations (`\\\n`, `\\\r\n`).
    let j = i;
    let quote: '' | '"' | "'" = '';
    let builtWord = '';
    let hadLineContinuation = false;
    let chunkStart = i;
    const flushChunk = (upTo: number): void => {
      if (upTo > chunkStart) builtWord += input.slice(chunkStart, upTo);
    };
    while (j < len) {
      const c = input[j]!;
      if (quote === "'") {
        if (c === "'") quote = '';
        j++;
        continue;
      }
      if (quote === '"') {
        const cont = lineContinuationLength(input, j);
        if (cont > 0) {
          flushChunk(j);
          hadLineContinuation = true;
          j += cont;
          chunkStart = j;
          continue;
        }
        if (c === '\\' && j + 1 < len) {
          j += 2;
          continue;
        }
        if (c === '"') {
          quote = '';
          j++;
          continue;
        }
        if (c === '$') {
          const afterDollar = skipLineContinuations(input, j + 1);
          if (input[afterDollar] === '{') {
            if (afterDollar > j + 1) { flushChunk(j + 1); hadLineContinuation = true; chunkStart = afterDollar; }
            j = skipParamExpansion(input, j, true);
            continue;
          }
          if (input[afterDollar] === '(') {
            if (afterDollar > j + 1) { flushChunk(j + 1); hadLineContinuation = true; chunkStart = afterDollar; }
            j = skipBalancedParen(input, j);
            continue;
          }
        }
        if (c === '`') {
          j = skipBacktick(input, j);
          continue;
        }
        j++;
        continue;
      }
      const cont = lineContinuationLength(input, j);
      if (cont > 0) {
        flushChunk(j);
        hadLineContinuation = true;
        j += cont;
        chunkStart = j;
        continue;
      }
      if (c === ' ' || c === '\t' || c === '\n' || c === '\r') break;
      if (c === '$') {
        const afterDollar = skipLineContinuations(input, j + 1);
        if (input[afterDollar] === '{') {
          if (afterDollar > j + 1) { flushChunk(j + 1); hadLineContinuation = true; chunkStart = afterDollar; }
          j = skipParamExpansion(input, j);
          continue;
        }
        if (input[afterDollar] === "'") {
          if (afterDollar > j + 1) { flushChunk(j + 1); hadLineContinuation = true; chunkStart = afterDollar; }
          j = skipAnsiCQuote(input, j);
          continue;
        }
        if (input[afterDollar] === '"') {
          if (afterDollar > j + 1) { flushChunk(j + 1); hadLineContinuation = true; chunkStart = afterDollar; }
          quote = '"';
          j = afterDollar + 1;
          continue;
        }
        if (input[afterDollar] === '(') {
          if (afterDollar > j + 1) { flushChunk(j + 1); hadLineContinuation = true; chunkStart = afterDollar; }
          j = skipBalancedParen(input, j);
          continue;
        }
      }
      if (c === '"' || c === "'") {
        quote = c;
        j++;
        continue;
      }
      // `<( ... )` and `>( ... )` are one word however much whitespace they hold.
      if ((c === '<' || c === '>') && input[skipLineContinuations(input, j + 1)] === '(') {
        const afterRedir = skipLineContinuations(input, j + 1);
        if (afterRedir > j + 1) { flushChunk(j + 1); hadLineContinuation = true; chunkStart = afterRedir; }
        j = skipBalancedParen(input, j);
        continue;
      }
      if (c === '`') {
        j = skipBacktick(input, j);
        continue;
      }
      if (c === ';' || c === '|' || c === '<' || c === '>') break;
      if (c === '(') {
        // Keep Bash array assignments (`a=(...)`, `a+=(...)`) and non-command-position
        // or case-pattern extglobs (`@(...)`, `+(...)`, `*(...)`, `?(...)`, `!(...)`) intact when balanced.
        const currentPrefix = hadLineContinuation ? builtWord + input.slice(chunkStart, j) : input.slice(i, j);
        const prev = currentPrefix.length > 0 ? currentPrefix[currentPrefix.length - 1] : undefined;
        const isArrayAssign = prev === '=' && isEnvAssignmentToken(currentPrefix);
        const topCase = topCaseAtDepth();
        const inCasePattern = topCase !== undefined && topCase.state === 'pattern';
        const isExtglob = (!atCommandPos || inCasePattern) && prev !== undefined && (prev === '@' || prev === '+' || prev === '*' || prev === '?' || prev === '!');
        if (isArrayAssign) {
          const close = findBalancedParenClose(input, j - 1);
          if (close >= 0) {
            j = close + 1;
            continue;
          }
        } else if (isExtglob) {
          const close = findExtglobClose(input, j);
          if (close >= 0) {
            j = close + 1;
            continue;
          }
        }
        break;
      }
      if (c === ')') break;
      if (c === '&') break;
      // Backslash escape: consume the next character as a literal
      if (c === '\\' && j + 1 < len) { j += 2; continue; }
      j++;
    }
    const word = hadLineContinuation ? (flushChunk(j), builtWord) : input.slice(i, j);
    results.push({ value: word, position: start });
    if (results.length >= maxTokens) return results;
    if (expectRedirectTarget) {
      expectRedirectTarget = false;
      afterFor = false;
      afterCoproc = false;
    } else if (inDoubleBracket) {
      if (word === ']]') {
        inDoubleBracket = false;
        clearPrefixStates();
        if (peekCompoundContinuationKeyword(input, j) !== undefined) {
          results.push({ value: ';', position: j });
          atCommandPos = true;
          if (results.length >= maxTokens) return results;
        } else {
          atCommandPos = false;
        }
      } else {
        clearPrefixStates();
        atCommandPos = false;
      }
    } else if (functionState === 'need-name') {
      clearPrefixStates();
      functionState = 'maybe-parens';
      atCommandPos = true;
    } else if (forState === 'need-var') {
      clearPrefixStates();
      forState = 'after-var';
      atCommandPos = false;
    } else if (forState === 'after-var') {
      clearPrefixStates();
      atCommandPos = word === 'do';
    } else if (afterTime && (word === '-p' || word === '--')) {
      clearPrefixStates();
      afterTime = word === '-p';
      atCommandPos = true;
    } else if (topCaseAtDepth()?.state === 'header') {
      const topCase = topCaseAtDepth()!;
      if (topCase.seenSubject && word === 'in') {
        topCase.state = 'pattern';
        topCase.patternStart = true;
      } else {
        topCase.seenSubject = true;
      }
      atCommandPos = false;
      clearPrefixStates();
    } else if (
      word === 'esac'
      && topCaseAtDepth() !== undefined
      && (
        (topCaseAtDepth()!.state === 'pattern' && topCaseAtDepth()!.patternStart)
        || (topCaseAtDepth()!.state === 'body' && atCommandPos)
      )
    ) {
      caseStack.pop();
      clearPrefixStates();
      if (peekCompoundContinuationKeyword(input, j) !== undefined) {
        results.push({ value: ';', position: j });
        atCommandPos = true;
        if (results.length >= maxTokens) return results;
      } else {
        atCommandPos = false;
      }
    } else if (topCaseAtDepth()?.state === 'pattern') {
      topCaseAtDepth()!.patternStart = false;
      atCommandPos = false;
      clearPrefixStates();
    } else if (atCommandPos && word === '[[') {
      inDoubleBracket = true;
      atCommandPos = false;
      clearPrefixStates();
    } else if (atCommandPos && word === 'case') {
      caseStack.push({ depth: parenDepth, state: 'header', seenSubject: false, patternStart: true });
      atCommandPos = false;
      clearPrefixStates();
    } else if (atCommandPos && COMPOUND_CLOSING_KEYWORDS.has(word)) {
      clearPrefixStates();
      if (peekCompoundContinuationKeyword(input, j) !== undefined) {
        results.push({ value: ';', position: j });
        atCommandPos = true;
        if (results.length >= maxTokens) return results;
      } else {
        atCommandPos = false;
      }
    } else if (atCommandPos && (word === 'for' || word === 'select')) {
      atCommandPos = false;
      clearPrefixStates();
      afterFor = word === 'for';
      forState = 'need-var';
    } else if (atCommandPos && word === 'time') {
      atCommandPos = true;
      clearPrefixStates();
      afterTime = true;
    } else if (atCommandPos && word === 'function') {
      atCommandPos = false;
      clearPrefixStates();
      functionState = 'need-name';
    } else if (atCommandPos && word === 'coproc') {
      atCommandPos = true;
      clearPrefixStates();
      afterCoproc = true;
    } else if (atCommandPos && (COMMAND_INTRO_KEYWORDS.has(word) || /^\(+$/.test(word))) {
      atCommandPos = true;
      clearPrefixStates();
    } else if (afterCoproc && /^[A-Za-z_][A-Za-z0-9_]*$/.test(word) && !COPROC_RESERVED_FOLLOWERS.has(word)) {
      atCommandPos = true;
      clearPrefixStates();
    } else {
      const wasCommandPos = atCommandPos && !afterTime && !afterCoproc && functionState === '';
      atCommandPos = false;
      clearPrefixStates();
      afterFuncCandidate = wasCommandPos && !isEnvAssignmentToken(word);
    }
    i = j;
  }

  return results;
}

/**
 * Tokenizes a raw shell command string into an ordered array of CommandTokens.
 *
 * @param command - The raw shell command string to tokenize.
 * @returns Ordered array of CommandToken objects.
 */
export function tokenize(command: string): CommandToken[] {
  return tokenizeBounded(command).tokens;
}

/** The tokens of a command, and whether the input was cut at the size or token limit (so the tokens do not cover all of it). */
export function tokenizeBounded(command: string): { readonly tokens: CommandToken[]; readonly truncated: boolean } {
  // Hard-truncate inputs that exceed the maximum length limit.
  // This emergency truncation bounds runtime independently of all
  // other logic, if the string is too long, we cut it before any parsing.
  const safe = command.length > MAX_INPUT_LENGTH ? command.slice(0, MAX_INPUT_LENGTH) : command;
  const raw = splitRaw(safe, MAX_TOKEN_COUNT);
  const truncated = command.length > MAX_INPUT_LENGTH || raw.length >= MAX_TOKEN_COUNT;
  const tokens: CommandToken[] = [];
  let seenCommand = false;
  let skipNextRedirectTarget = false;

  for (const { value, position } of raw) {
    const isOperator = OPERATOR_TOKENS.has(value) || isStandaloneRedirectOperator(value);
    if (skipNextRedirectTarget) {
      skipNextRedirectTarget = false;
      if (!isOperator) {
        const type = classifyTokenType(value, false);
        tokens.push({ value, type, position });
        continue;
      }
    }
    const isFirst = !seenCommand && !isOperator;

    const type = classifyTokenType(value, isFirst);

    // After an operator, the next non-operator token is a new command
    if (type === 'operator' || type === 'pipe') {
      seenCommand = false;
      skipNextRedirectTarget = false;
    } else if (type === 'redirect') {
      skipNextRedirectTarget = isStandaloneRedirectOperator(value);
    } else if (type === 'command' || (isFirst && type === 'path')) {
      // A path in command position (`/usr/bin/curl x`) is the command; what follows is its arguments.
      seenCommand = true;
    }

    tokens.push({ value, type, position });
  }

  return { tokens, truncated };
}
