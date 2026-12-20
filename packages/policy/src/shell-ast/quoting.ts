/**
 * Shell quoting, line-continuation, ANSI-C decoding, heredoc, and keyword constants/helpers.
 */

export const COMPOUND_CONTINUATION_KEYWORDS: ReadonlySet<string> = new Set([
  'then',
  'else',
  'elif',
  'fi',
  'do',
  'done',
  'esac',
  'in',
  '}',
]);

export const SHELL_RESERVED_WORDS: ReadonlySet<string> = new Set([
  'if',
  'then',
  'else',
  'elif',
  'fi',
  'for',
  'while',
  'until',
  'do',
  'done',
  'case',
  'esac',
  'in',
  'function',
  'select',
  'time',
  '!',
]);

export const STANDALONE_REDIRECT_OPERATORS: ReadonlySet<string> = new Set([
  '<',
  '>',
  '>>',
  '<<',
  '<<-',
  '<<<',
  '<>',
  '>|',
  '>&',
  '<&',
  '&>',
  '&>>',
]);

export const REDIRECT_FD_PREFIX_RE = /^(?:\d+|\{[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]\r\n]+\])?\})/;

export const FD_REDIR_OPS = ['<<-', '<<<', '>>', '<<', '<>', '>|', '>&', '<&', '>', '<'] as const;


/**
 * Returns true if a raw heredoc delimiter contains unquoted `$'...'` or `$"..."`,
 * which Bash 5.2+ decodes differently from POSIX `/bin/sh` (`dash`/`ash` keep the literal `$`).
 */
export function hasDollarQuotedHeredocDelimiter(raw: string): boolean {
  const cleaned = raw.replace(/\\\n/g, '');
  let i = 0;
  while (i < cleaned.length) {
    const ch = cleaned[i]!;
    if (ch === '\\' && i + 1 < cleaned.length) {
      i += 2;
      continue;
    }
    if (ch === "'") {
      const close = cleaned.indexOf("'", i + 1);
      if (close < 0) return true;
      i = close + 1;
      continue;
    }
    if (ch === '"') {
      i += 1;
      while (i < cleaned.length && cleaned[i] !== '"') {
        if (cleaned[i] === '\\' && i + 1 < cleaned.length) i += 2;
        else i += 1;
      }
      if (i < cleaned.length) i += 1;
      continue;
    }
    if (ch === '$' && (cleaned[i + 1] === "'" || cleaned[i + 1] === '"')) {
      return true;
    }
    i += 1;
  }
  return false;
}

export function isEnvAssignmentToken(rawWord: string): boolean {
  const cleaned = rawWord.replace(/\\\n/g, '');
  return /^[A-Za-z_][A-Za-z0-9_]*(?:\[[\s\S]*\])?\+?=/.test(cleaned);
}

export function lineContinuationLength(input: string, index: number): number {
  if (input[index] !== '\\') return 0;
  if (input[index + 1] === '\n') return 2;
  return 0;
}

export function skipLineContinuations(input: string, index: number): number {
  let i = index;
  while (i < input.length) {
    const len = lineContinuationLength(input, i);
    if (len === 0) break;
    i += len;
  }
  return i;
}

export function findAnsiCQuoteClose(input: string, startAfterDollarQuote: number): number {
  let i = startAfterDollarQuote;
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === "'") return i;
    i += 1;
  }
  return -1;
}

export function decodeAnsiCBody(body: string): string {
  let out = '';
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (ch === '\0') {
      // Bash `ansicstr()` returns a NUL-terminated C string; truncate at first NUL byte.
      return out;
    }
    if (ch !== '\\' || i + 1 >= body.length) {
      out += ch;
      continue;
    }
    const next = body[++i]!;
    switch (next) {
      case 'a': out += '\x07'; break;
      case 'b': out += '\b'; break;
      case 'e':
      case 'E': out += '\x1b'; break;
      case 'f': out += '\f'; break;
      case 'n': out += '\n'; break;
      case 'r': out += '\r'; break;
      case 't': out += '\t'; break;
      case 'v': out += '\v'; break;
      case '\\': out += '\\'; break;
      case "'": out += "'"; break;
      case '"': out += '"'; break;
      case '?': out += '?'; break;
      case 'c': {
        if (i + 1 < body.length) {
          let ctrlCh = body[++i]!;
          if (ctrlCh === '\\' && i + 1 < body.length && body[i + 1] === '\\') {
            ctrlCh = body[++i]!;
          }
          const code = ctrlCh.charCodeAt(0) & 0x1f;
          if (code === 0) return out;
          out += String.fromCharCode(code);
        } else {
          out += '\\c';
        }
        break;
      }
      case 'x': {
        const hex = /^[0-9a-fA-F]{1,2}/.exec(body.slice(i + 1, i + 3))?.[0];
        if (hex) {
          const code = Number.parseInt(hex, 16);
          if (code === 0) return out;
          out += String.fromCharCode(code);
          i += hex.length;
        } else {
          out += '\\x';
        }
        break;
      }
      case 'u':
      case 'U': {
        const maxLen = next === 'u' ? 4 : 8;
        const hex = new RegExp(`^[0-9a-fA-F]{1,${maxLen}}`).exec(body.slice(i + 1, i + 1 + maxLen))?.[0];
        if (hex) {
          const cp = Number.parseInt(hex, 16);
          if (cp === 0) return out;
          if (cp > 0 && cp <= 0x10ffff) out += String.fromCodePoint(cp);
          i += hex.length;
        } else {
          out += `\\${next}`;
        }
        break;
      }
      default: {
        if (next >= '0' && next <= '7') {
          const oct = /^[0-7]{0,2}/.exec(body.slice(i + 1, i + 3))?.[0] ?? '';
          const fullOct = `${next}${oct}`;
          const code = Number.parseInt(fullOct, 8) & 0xff;
          if (code === 0) return out;
          out += String.fromCharCode(code);
          i += oct.length;
        } else {
          // Bash preserves the literal backslash for unrecognized ANSI-C escapes (`$'A\zB'` -> `A\zB`).
          out += `\\${next}`;
        }
      }
    }
  }
  return out;
}


/**
 * Returns the starting index of the command body for a Bash 5.3 / ksh93 / mksh no-fork
 * command substitution (`${ cmd; }`, `${\tcmd; }`, `${\ncmd\n}`, or `${| cmd; }`), or `-1`
 * if `input[openBraceIndex]` begins a regular `${...}` parameter expansion.
 */
export function getNoForkCmdSubBodyStart(input: string, openBraceIndex: number): number {
  if (input[openBraceIndex] !== '{') return -1;
  const afterOpen = skipLineContinuations(input, openBraceIndex + 1);
  const ch = input[afterOpen];
  if (ch === '|') return afterOpen + 1;
  if (ch === ' ' || ch === '\t' || ch === '\n') return afterOpen;
  return -1;
}

export function isNoForkCmdSubStart(input: string, openBraceIndex: number): boolean {
  return getNoForkCmdSubBodyStart(input, openBraceIndex) >= 0;
}


export function unquoteHeredocDelimiter(raw: string): string {
  let out = '';
  let i = 0;
  while (i < raw.length) {
    const cont = lineContinuationLength(raw, i);
    if (cont > 0) {
      i += cont;
      continue;
    }
    const ch = raw[i]!;
    if (ch === '\\') {
      if (i + 1 < raw.length) {
        out += raw[i + 1]!;
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    if (ch === '$' && raw[i + 1] === "'") {
      const close = findAnsiCQuoteClose(raw, i + 2);
      if (close >= 0) {
        out += decodeAnsiCBody(raw.slice(i + 2, close));
        i = close + 1;
        continue;
      }
      out += decodeAnsiCBody(raw.slice(i + 2));
      break;
    }
    if (ch === '$' && raw[i + 1] === '"') {
      i += 1;
      continue;
    }
    if (ch === "'") {
      const close = raw.indexOf("'", i + 1);
      if (close < 0) {
        out += raw.slice(i + 1);
        break;
      }
      out += raw.slice(i + 1, close);
      i = close + 1;
      continue;
    }
    if (ch === '"') {
      i += 1;
      while (i < raw.length && raw[i] !== '"') {
        const dcont = lineContinuationLength(raw, i);
        if (dcont > 0) {
          i += dcont;
          continue;
        }
        if (raw[i] === '\\' && i + 1 < raw.length) {
          const esc = raw[i + 1]!;
          if (esc === '"' || esc === '\\' || esc === '$' || esc === '`') {
            out += esc;
            i += 2;
            continue;
          }
        }
        out += raw[i]!;
        i += 1;
      }
      if (i < raw.length) i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}


export const ASSIGNMENT_START_KEYWORDS: ReadonlySet<string> = new Set([
  'if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', 'time', '{', 'coproc',
]);


export function findBacktickClose(input: string, startAfterTick: number): number {
  let i = startAfterTick;
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '`') return i;
    i += 1;
  }
  return -1;
}

export function findUnquotedCaseCloseParen(input: string, start = 0): number {
  let i = start;
  while (i < input.length) {
    const ch = input[i]!;
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === "'") {
      const close = input.indexOf("'", i + 1);
      if (close < 0) return -1;
      i = close + 1;
      continue;
    }
    if (ch === '"') {
      i += 1;
      while (i < input.length && input[i] !== '"') {
        if (input[i] === '\\') i += 2;
        else i += 1;
      }
      if (i >= input.length) return -1;
      i += 1;
      continue;
    }
    if (ch === ')') return i;
    i += 1;
  }
  return -1;
}

/**
 * POSIX backtick body unescaping: inside `` `...` ``, `\$`, `` \` ``, and `\\` (plus `\"` when inside `"..."`)
 * remove one layer of backslash before the nested command is parsed.
 */
export function unescapeBacktickBody(body: string, inDoubleQuotes: boolean): string {
  let out = '';
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (ch === '\\' && i + 1 < body.length) {
      const next = body[i + 1]!;
      if (next === '$' || next === '`' || next === '\\' || (inDoubleQuotes && next === '"')) {
        out += next;
        i += 1;
        continue;
      }
    }
    out += ch;
  }
  return out;
}


export interface PendingHeredoc {
  readonly delimiter: string;
  readonly stripTabs: boolean;
  readonly quoted: boolean;
  readonly targetTokenIndex: number;
}

/**
 * Consume pending POSIX here-document bodies starting immediately after `\n`.
 * Returns the new scan index, extracted bodies (aligned 1:1 with `pending`), and whether any heredoc hit EOF without its delimiter.
 */
export function consumePendingHeredocs(
  input: string,
  startIndex: number,
  pending: readonly PendingHeredoc[],
): { readonly nextIndex: number; readonly bodies: readonly string[]; readonly unterminated: boolean } {
  let i = startIndex;
  const bodies: string[] = [];
  let unterminated = false;
  for (const hd of pending) {
    let body = '';
    let matched = false;
    while (i < input.length) {
      const nl = input.indexOf('\n', i);
      const lineEnd = nl >= 0 ? nl : input.length;
      const rawLine = input.slice(i, lineEnd);
      const candidate = hd.stripTabs ? rawLine.replace(/^\t+/, '') : rawLine;
      i = nl >= 0 ? nl + 1 : input.length;
      if (candidate === hd.delimiter) {
        matched = true;
        break;
      }
      body += `${rawLine}${nl >= 0 ? '\n' : ''}`;
    }
    bodies.push(body);
    if (!matched) unterminated = true;
  }
  return { nextIndex: i, bodies, unterminated };
}
