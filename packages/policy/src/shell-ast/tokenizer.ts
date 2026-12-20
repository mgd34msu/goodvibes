/**
 * POSIX shell scanner & tokenizer lifted from `main@0793f5bee:runtime/permissions/normalization/tokenizer.ts`
 * for `goodvibes-next`'s unified shell AST (`packages/policy/src/shell-ast/`).
 *
 * Handles single/double quotes, `$'...'` ANSI-C escape decoding, backslash escapes,
 * line continuations, `${...}` parameter expansions, `$(...)` command substitutions,
 * `$((...))` arithmetic expansions, backtick substitutions, redirections, and
 * shell operator / compound keyword recognition.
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

export function stripRedirectFdPrefix(tok: string): string {
  return tok.replace(REDIRECT_FD_PREFIX_RE, '');
}

export function isStandaloneRedirectOperator(tok: string): boolean {
  const stripped = stripRedirectFdPrefix(tok);
  return STANDALONE_REDIRECT_OPERATORS.has(stripped);
}

/**
 * Returns true if a raw heredoc delimiter contains unquoted `$'...'` or `$"..."`,
 * which Bash 5.2+ decodes differently from POSIX `/bin/sh` (`dash`/`ash` keep the literal `$`).
 */
function hasDollarQuotedHeredocDelimiter(raw: string): boolean {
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
        const hex = /^[0-9a-fA-F]{1,2}/.exec(body.slice(i + 1))?.[0];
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
        const hex = new RegExp(`^[0-9a-fA-F]{1,${maxLen}}`).exec(body.slice(i + 1))?.[0];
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
          const oct = /^[0-7]{0,2}/.exec(body.slice(i + 1))?.[0] ?? '';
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

const MAX_PAREN_SCAN_DEPTH = 32;
let memoInputRef = '';
let arithCloseMemo = new Map<number, number>();
let balancedCloseMemo = new Map<number, number>();
let paramCloseMemo = new Map<number, number>();
let arraySubscriptCloseMemo = new Map<number, number>();
let extglobCloseMemo = new Map<number, number>();
let closeParensRemaining: Int32Array | null = null;
let closeBracketsRemaining: Int32Array | null = null;
let closeBracesRemaining: Int32Array | null = null;
let arithScanSteps = 0;
let arithScanBudgetExceeded = false;
let balancedScanSteps = 0;
let balancedScanBudgetExceeded = false;
let bracketScanSteps = 0;
let bracketScanBudgetExceeded = false;
let paramScanSteps = 0;
let paramScanBudgetExceeded = false;
let parenScanDepth = 0;

function ensureParenMemo(input: string): void {
  if (memoInputRef !== input) {
    memoInputRef = input;
    arithCloseMemo = new Map<number, number>();
    balancedCloseMemo = new Map<number, number>();
    paramCloseMemo = new Map<number, number>();
    arraySubscriptCloseMemo = new Map<number, number>();
    extglobCloseMemo = new Map<number, number>();
    closeParensRemaining = null;
    closeBracketsRemaining = null;
    closeBracesRemaining = null;
    arithScanSteps = 0;
    arithScanBudgetExceeded = false;
    balancedScanSteps = 0;
    balancedScanBudgetExceeded = false;
    bracketScanSteps = 0;
    bracketScanBudgetExceeded = false;
    paramScanSteps = 0;
    paramScanBudgetExceeded = false;
  }
}

function getCloseParensRemaining(input: string): Int32Array {
  ensureParenMemo(input);
  if (closeParensRemaining !== null) return closeParensRemaining;
  const arr = new Int32Array(input.length + 1);
  let count = 0;
  for (let idx = input.length - 1; idx >= 0; idx -= 1) {
    if (input[idx] === ')') count += 1;
    arr[idx] = count;
  }
  closeParensRemaining = arr;
  return arr;
}

function getCloseBracketsRemaining(input: string): Int32Array {
  ensureParenMemo(input);
  if (closeBracketsRemaining !== null) return closeBracketsRemaining;
  const arr = new Int32Array(input.length + 1);
  let count = 0;
  for (let idx = input.length - 1; idx >= 0; idx -= 1) {
    if (input[idx] === ']') count += 1;
    arr[idx] = count;
  }
  closeBracketsRemaining = arr;
  return arr;
}

function getCloseBracesRemaining(input: string): Int32Array {
  ensureParenMemo(input);
  if (closeBracesRemaining !== null) return closeBracesRemaining;
  const arr = new Int32Array(input.length + 1);
  let count = 0;
  for (let idx = input.length - 1; idx >= 0; idx -= 1) {
    if (input[idx] === '}') count += 1;
    arr[idx] = count;
  }
  closeBracesRemaining = arr;
  return arr;
}

/**
 * Resolve the closing `)` of a `$(...)` or `$((...))` construct starting at `openParenIndex`.
 * Memoized per input string + depth-bounded so nested unclosed `$((` runs in strict O(N) linear time
 * (eliminating exponential O(2^N) backtracking).
 */
function findDollarParenClose(input: string, openParenIndex: number): number {
  ensureParenMemo(input);
  if (parenScanDepth >= MAX_PAREN_SCAN_DEPTH) return -1;
  parenScanDepth += 1;
  try {
    const afterOpen = skipLineContinuations(input, openParenIndex + 1);
    if (input[afterOpen] === '(') {
      let arithClose = arithCloseMemo.get(openParenIndex);
      if (arithClose === undefined) {
        arithClose = findArithmeticParenClose(input, openParenIndex);
        arithCloseMemo.set(openParenIndex, arithClose);
      }
      if (arithClose >= 0) return arithClose;
    }
    let balClose = balancedCloseMemo.get(openParenIndex);
    if (balClose === undefined) {
      balClose = findBalancedParenClose(input, openParenIndex);
      balancedCloseMemo.set(openParenIndex, balClose);
    }
    return balClose;
  } finally {
    parenScanDepth -= 1;
  }
}

export function findParamExpansionClose(
  input: string,
  openBraceIndex: number,
  inDoubleQuotes = false,
): number {
  ensureParenMemo(input);
  const memoKey = openBraceIndex * 2 + (inDoubleQuotes ? 1 : 0);
  const cached = paramCloseMemo.get(memoKey);
  if (cached !== undefined) return cached;
  const remainingBraces = getCloseBracesRemaining(input);
  if (remainingBraces[openBraceIndex + 1]! < 1) {
    paramCloseMemo.set(memoKey, -1);
    return -1;
  }
  const scanLimit = Math.max(65_536, input.length * 8);
  if (paramScanBudgetExceeded || paramScanSteps > scanLimit) {
    paramScanBudgetExceeded = true;
    return -1;
  }
  if (parenScanDepth >= MAX_PAREN_SCAN_DEPTH) return -1;
  parenScanDepth += 1;
  try {
    let depth = 1;
    let i = openBraceIndex + 1;
    while (i < input.length) {
      paramScanSteps += 1;
      if (paramScanSteps > scanLimit) {
        paramScanBudgetExceeded = true;
        return -1;
      }
      if (depth > remainingBraces[i]!) {
        paramCloseMemo.set(memoKey, -1);
        return -1;
      }
      const cont = lineContinuationLength(input, i);
      if (cont > 0) {
        i += cont;
        continue;
      }
      const ch = input[i]!;
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '$') {
        const afterDollar = skipLineContinuations(input, i + 1);
        const nextCh = input[afterDollar];
        if (nextCh === '$') {
          i = afterDollar + 1;
          continue;
        }
        if (!inDoubleQuotes && nextCh === "'") {
          const close = findAnsiCQuoteClose(input, afterDollar + 1);
          if (close < 0) return -1;
          i = close + 1;
          continue;
        }
        if (nextCh === '(') {
          const close = findDollarParenClose(input, afterDollar);
          if (close < 0) return -1;
          i = close + 1;
          continue;
        }
        if (nextCh === '{') {
          depth += 1;
          i = afterDollar + 1;
          continue;
        }
        i += 1;
        continue;
      }
      if (!inDoubleQuotes && ch === "'") {
        const close = input.indexOf("'", i + 1);
        if (close < 0) return -1;
        i = close + 1;
        continue;
      }
      if (ch === '"') {
        i += 1;
        while (i < input.length && input[i] !== '"') {
          const dcont = lineContinuationLength(input, i);
          if (dcont > 0) {
            i += dcont;
            continue;
          }
          if (input[i] === '\\') i += 2;
          else if (input[i] === '$') {
            const afterDollar = skipLineContinuations(input, i + 1);
            const nextCh = input[afterDollar];
            if (nextCh === '$') {
              i = afterDollar + 1;
            } else if (nextCh === '(') {
              const inner = findDollarParenClose(input, afterDollar);
              if (inner < 0) return -1;
              i = inner + 1;
            } else if (nextCh === '{') {
              const inner = findParamExpansionClose(input, afterDollar, true);
              if (inner < 0) return -1;
              i = inner + 1;
            } else {
              i += 1;
            }
          } else if (input[i] === '`') {
            const inner = findBacktickClose(input, i + 1);
            if (inner < 0) return -1;
            i = inner + 1;
          } else {
            i += 1;
          }
        }
        if (i >= input.length) return -1;
        i += 1;
        continue;
      }
      if (ch === '`') {
        const close = findBacktickClose(input, i + 1);
        if (close < 0) return -1;
        i = close + 1;
        continue;
      }
      if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          paramCloseMemo.set(memoKey, i);
          return i;
        }
      }
      i += 1;
    }
    paramCloseMemo.set(memoKey, -1);
    return -1;
  } finally {
    parenScanDepth -= 1;
  }
}

function unquoteHeredocDelimiter(raw: string): string {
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

export function findBalancedParenClose(input: string, openParenIndex: number): number {
  ensureParenMemo(input);
  const cached = balancedCloseMemo.get(openParenIndex);
  if (cached !== undefined) return cached;
  const remainingCloses = getCloseParensRemaining(input);
  if (remainingCloses[openParenIndex + 1]! < 1) {
    balancedCloseMemo.set(openParenIndex, -1);
    return -1;
  }
  const scanLimit = Math.max(65_536, input.length * 8);
  if (balancedScanBudgetExceeded || balancedScanSteps > scanLimit) {
    balancedScanBudgetExceeded = true;
    return -1;
  }
  const res = findBalancedParenCloseUncached(input, openParenIndex, remainingCloses, scanLimit);
  if (!balancedScanBudgetExceeded) {
    balancedCloseMemo.set(openParenIndex, res);
  }
  return res;
}

function findBalancedParenCloseUncached(
  input: string,
  openParenIndex: number,
  remainingCloses: Int32Array,
  scanLimit: number,
): number {
  let depth = 1;
  let i = openParenIndex + 1;
  // Track `case <word> in <pattern>) ... ;; esac` at command position so case-pattern `)`
  // never prematurely closes `$(...)` / `<(...)`, while argument-position `case`/`in`/`esac`
  // (`echo case in`, `echo esac`) never corrupts the stack.
  const caseDepthStack: Array<{
    awaitingIn: boolean;
    wordsSeen: number;
    inPattern: boolean;
    patternTokens: number;
    parenDepth: number;
  }> = [];
  let atCommandStart = true;
  let afterCompoundClose = false;
  let afterTime = false;
  let afterFnOrCoproc = false;
  let emptyParenCandidate = false;
  let inDoubleBracket = false;
  let doubleBracketParenDepth = -1;
  let arithCloseIndex = -1;
  let suppressHeredocDepth = -1;
  const pendingHeredocs: PendingHeredoc[] = [];
  let awaitingHeredocOp: '<<' | '<<-' | undefined;
  let wordBuf = '';
  let wordStarted = false;
  let wordStart = -1;
  let wordHasQuoteOrEscape = false;
  const CMD_START_KEYWORDS = new Set(['then', 'do', 'else', 'elif', 'if', 'while', 'until', 'coproc', 'function', '!', '{', 'time']);
  const COMPOUND_FOLLOW_KEYWORDS = new Set(['then', 'do', 'elif', 'else', '{', 'fi', 'done', 'esac']);
  const COMPOUND_CLOSE_KEYWORDS = new Set(['}', 'done', 'fi', 'esac']);
  const markWordStart = (pos: number): void => {
    if (!wordStarted) {
      wordStarted = true;
      wordStart = pos;
    }
  };
  const flushWord = (): void => {
    if (!wordStarted) return;
    const w = wordBuf;
    const quoted = wordHasQuoteOrEscape;
    const rawWordStart = wordStart;
    wordBuf = '';
    wordStarted = false;
    wordStart = -1;
    wordHasQuoteOrEscape = false;
    emptyParenCandidate = false;

    if (awaitingHeredocOp !== undefined) {
      const rawDelim = rawWordStart >= 0 ? input.slice(rawWordStart, i) : w;
      pendingHeredocs.push({
        delimiter: unquoteHeredocDelimiter(rawDelim),
        stripTabs: awaitingHeredocOp === '<<-',
        quoted,
        targetTokenIndex: -1,
      });
      awaitingHeredocOp = undefined;
      afterCompoundClose = false;
      return;
    }

    if (arithCloseIndex >= 0 && rawWordStart >= 0 && rawWordStart <= arithCloseIndex) {
      afterCompoundClose = false;
      afterTime = false;
      afterFnOrCoproc = false;
      return;
    }

    if (inDoubleBracket) {
      if (!quoted && w === ']]' && depth === doubleBracketParenDepth) {
        inDoubleBracket = false;
        doubleBracketParenDepth = -1;
        atCommandStart = false;
        afterCompoundClose = true;
      } else {
        afterCompoundClose = false;
      }
      afterTime = false;
      afterFnOrCoproc = false;
      return;
    }

    const top = caseDepthStack[caseDepthStack.length - 1];
    if (top && top.awaitingIn && top.parenDepth === depth) {
      if (!quoted && w === 'in' && top.wordsSeen >= 1) {
        top.awaitingIn = false;
        top.inPattern = true;
        top.patternTokens = 0;
        atCommandStart = false;
      } else {
        top.wordsSeen += 1;
        atCommandStart = false;
      }
      afterCompoundClose = false;
      afterTime = false;
      afterFnOrCoproc = false;
      return;
    }
    if (top && top.inPattern && top.parenDepth === depth) {
      if (!quoted && w === 'esac' && top.patternTokens === 0) {
        caseDepthStack.pop();
        atCommandStart = false;
        afterCompoundClose = true;
      } else {
        top.patternTokens += 1;
        atCommandStart = false;
        afterCompoundClose = false;
      }
      afterTime = false;
      afterFnOrCoproc = false;
      return;
    }
    if (!quoted && w === 'case' && atCommandStart) {
      caseDepthStack.push({ awaitingIn: true, wordsSeen: 0, inPattern: false, patternTokens: 0, parenDepth: depth });
      atCommandStart = false;
      afterCompoundClose = false;
      afterTime = false;
      afterFnOrCoproc = false;
      return;
    }
    if (!quoted && w === '[[' && atCommandStart) {
      inDoubleBracket = true;
      doubleBracketParenDepth = depth;
      atCommandStart = false;
      afterCompoundClose = false;
      afterTime = false;
      afterFnOrCoproc = false;
      return;
    }
    if (!quoted && w === 'esac' && (atCommandStart || afterCompoundClose) && top && !top.awaitingIn && top.parenDepth === depth) {
      caseDepthStack.pop();
      atCommandStart = false;
      afterCompoundClose = true;
      afterTime = false;
      afterFnOrCoproc = false;
      return;
    }
    if (!quoted && (atCommandStart || afterCompoundClose) && COMPOUND_CLOSE_KEYWORDS.has(w)) {
      atCommandStart = false;
      afterCompoundClose = true;
      afterTime = false;
      afterFnOrCoproc = false;
      return;
    }
    if (!quoted && afterCompoundClose && COMPOUND_FOLLOW_KEYWORDS.has(w)) {
      atCommandStart = true;
      afterCompoundClose = false;
      afterTime = false;
      afterFnOrCoproc = false;
      return;
    }
    if (afterTime && !quoted && (w === '-p' || w === '--')) {
      atCommandStart = true;
      afterCompoundClose = false;
      if (w === '--') afterTime = false;
      return;
    }
    if (afterFnOrCoproc && (quoted || !CMD_START_KEYWORDS.has(w))) {
      // Optional name after `function <name> { ... }` or `coproc "C" { ... }`:
      // the following `{` / compound keyword still begins at command position!
      atCommandStart = true;
      afterCompoundClose = false;
      afterFnOrCoproc = false;
      afterTime = false;
      return;
    }
    if (!quoted && atCommandStart && CMD_START_KEYWORDS.has(w)) {
      atCommandStart = true;
      afterCompoundClose = false;
      afterTime = w === 'time';
      afterFnOrCoproc = w === 'function' || w === 'coproc';
    } else {
      atCommandStart = false;
      afterCompoundClose = false;
      afterTime = false;
      afterFnOrCoproc = false;
    }
  };
  while (i < input.length) {
    balancedScanSteps += 1;
    if (balancedScanSteps > scanLimit) {
      balancedScanBudgetExceeded = true;
      return -1;
    }
    if (depth > remainingCloses[i]!) {
      return -1;
    }
    if (arithCloseIndex >= 0 && i > arithCloseIndex) {
      arithCloseIndex = -1;
    }
    const cont = lineContinuationLength(input, i);
    if (cont > 0) {
      // Line continuation `\\\n` joins tokens seamlessly without flushing `wordBuf` (`ca\\\nse`).
      i += cont;
      continue;
    }
    const ch = input[i]!;
    // Unquoted `# ... \n` comment at word start (after start/space/tab/newline/metacharacter including `)`)
    if (
      ch === '#'
      && !wordStarted
      && (i === openParenIndex + 1 || /[ \t;&|()\n]/.test(input[i - 1]!))
    ) {
      const nl = input.indexOf('\n', i);
      if (nl < 0) return -1;
      awaitingHeredocOp = undefined;
      i = nl;
      continue;
    }
    if (ch === '\\') {
      // Escaped char is part of the current word (does NOT flush `esac\a` into `esac`!)
      markWordStart(i);
      wordHasQuoteOrEscape = true;
      emptyParenCandidate = false;
      i += 2;
      continue;
    }
    if (ch === '$') {
      const afterDollar = skipLineContinuations(input, i + 1);
      const nextCh = input[afterDollar];
      if (nextCh === '$') {
        markWordStart(i);
        wordHasQuoteOrEscape = true;
        emptyParenCandidate = false;
        i = afterDollar + 1;
        continue;
      }
      if (nextCh === "'") {
        markWordStart(i);
        wordHasQuoteOrEscape = true;
        emptyParenCandidate = false;
        const close = findAnsiCQuoteClose(input, afterDollar + 1);
        if (close < 0) return -1;
        i = close + 1;
        continue;
      }
      if (nextCh === '{') {
        markWordStart(i);
        wordHasQuoteOrEscape = true;
        emptyParenCandidate = false;
        const close = findParamExpansionClose(input, afterDollar);
        if (close < 0) return -1;
        i = close + 1;
        continue;
      }
      if (nextCh === '(') {
        markWordStart(i);
        wordHasQuoteOrEscape = true;
        emptyParenCandidate = false;
        const close = findDollarParenClose(input, afterDollar);
        if (close < 0) return -1;
        i = close + 1;
        continue;
      }
    }
    if (ch === "'") {
      markWordStart(i);
      wordHasQuoteOrEscape = true;
      emptyParenCandidate = false;
      const close = input.indexOf("'", i + 1);
      if (close < 0) return -1;
      i = close + 1;
      continue;
    }
    if (ch === '"') {
      markWordStart(i);
      wordHasQuoteOrEscape = true;
      emptyParenCandidate = false;
      i += 1;
      while (i < input.length && input[i] !== '"') {
        const dcont = lineContinuationLength(input, i);
        if (dcont > 0) {
          i += dcont;
          continue;
        }
        if (input[i] === '\\') i += 2;
        else if (input[i] === '$') {
          const afterDollar = skipLineContinuations(input, i + 1);
          const nextCh = input[afterDollar];
          if (nextCh === '$') {
            i = afterDollar + 1;
          } else if (nextCh === '(') {
            const inner = findDollarParenClose(input, afterDollar);
            if (inner < 0) return -1;
            i = inner + 1;
          } else if (nextCh === '{') {
            const inner = findParamExpansionClose(input, afterDollar, true);
            if (inner < 0) return -1;
            i = inner + 1;
          } else {
            i += 1;
          }
        } else if (input[i] === '`') {
          const inner = findBacktickClose(input, i + 1);
          if (inner < 0) return -1;
          i = inner + 1;
        } else {
          i += 1;
        }
      }
      if (i >= input.length) return -1;
      i += 1;
      continue;
    }
    if (ch === '`') {
      markWordStart(i);
      wordHasQuoteOrEscape = true;
      emptyParenCandidate = false;
      const close = findBacktickClose(input, i + 1);
      if (close < 0) return -1;
      i = close + 1;
      continue;
    }
    if (ch === ';' && input[i + 1] === ';') {
      flushWord();
      awaitingHeredocOp = undefined;
      const top = caseDepthStack[caseDepthStack.length - 1];
      if (!inDoubleBracket && top && !top.awaitingIn && top.parenDepth === depth) {
        top.inPattern = true;
        top.patternTokens = 0;
      }
      if (!inDoubleBracket) {
        atCommandStart = true;
        afterCompoundClose = false;
        afterTime = false;
        afterFnOrCoproc = false;
      }
      emptyParenCandidate = false;
      i += input[i + 2] === '&' ? 3 : 2;
      continue;
    }
    if (ch === ';' && input[i + 1] === '&') {
      flushWord();
      awaitingHeredocOp = undefined;
      const top = caseDepthStack[caseDepthStack.length - 1];
      if (!inDoubleBracket && top && !top.awaitingIn && top.parenDepth === depth) {
        top.inPattern = true;
        top.patternTokens = 0;
      }
      if (!inDoubleBracket) {
        atCommandStart = true;
        afterCompoundClose = false;
        afterTime = false;
        afterFnOrCoproc = false;
      }
      emptyParenCandidate = false;
      i += 2;
      continue;
    }
    if (ch === '[' && atCommandStart && !awaitingHeredocOp && !inDoubleBracket && wordStarted && /^[A-Za-z_][A-Za-z0-9_]*$/.test(wordBuf)) {
      const subClose = findArrayAssignmentSubscriptClose(input, i);
      if (subClose >= 0) {
        wordBuf += input.slice(i, subClose + 1);
        wordHasQuoteOrEscape = true;
        emptyParenCandidate = false;
        i = subClose + 1;
        continue;
      }
    }
    if (ch === '(') {
      // Array literal assignment `a=(case x in a)` / `a+=(...)`: NOT a subshell command start!
      // Consume balanced array literal without pushing `caseDepthStack` so `(case x in a)` never desyncs `$(...)`.
      if (wordStarted && wordBuf.endsWith('=')) {
        wordHasQuoteOrEscape = true;
        emptyParenCandidate = false;
        const arrClose = findArrayLiteralClose(input, i);
        if (arrClose < 0) return -1;
        i = arrClose + 1;
        continue;
      }
      flushWord();
      awaitingHeredocOp = undefined;
      const top = caseDepthStack[caseDepthStack.length - 1];
      // POSIX optional leading `(` in a `case` pattern does not open a subshell.
      if (!inDoubleBracket && top && top.inPattern && top.parenDepth === depth && top.patternTokens === 0) {
        top.patternTokens += 1;
        emptyParenCandidate = false;
      } else {
        if (arithCloseIndex < 0 && !inDoubleBracket) {
          const secondOpen = skipLineContinuations(input, i + 1);
          if (input[secondOpen] === '(') {
            const close = findArithmeticParenClose(input, i);
            if (close >= 0) arithCloseIndex = close;
            else if (suppressHeredocDepth < 0) suppressHeredocDepth = depth + 2;
          }
        }
        depth += 1;
        if (!inDoubleBracket) {
          atCommandStart = true;
        }
        emptyParenCandidate = !inDoubleBracket;
      }
      afterCompoundClose = false;
      afterTime = false;
      afterFnOrCoproc = false;
      i += 1;
      continue;
    }
    if (ch === ')') {
      const wasEmptyParen = emptyParenCandidate && !wordStarted;
      flushWord();
      awaitingHeredocOp = undefined;
      const top = caseDepthStack[caseDepthStack.length - 1];
      if (!inDoubleBracket && top && top.inPattern && top.parenDepth === depth) {
        top.inPattern = false;
        top.patternTokens = 0;
        atCommandStart = true;
        afterCompoundClose = false;
        afterTime = false;
        afterFnOrCoproc = false;
        emptyParenCandidate = false;
        i += 1;
        continue;
      }
      depth -= 1;
      if (suppressHeredocDepth >= 0 && depth < suppressHeredocDepth) {
        suppressHeredocDepth = -1;
      }
      while (caseDepthStack.length > 0 && caseDepthStack[caseDepthStack.length - 1]!.parenDepth > depth) {
        caseDepthStack.pop();
      }
      if (inDoubleBracket && depth < doubleBracketParenDepth) {
        inDoubleBracket = false;
        doubleBracketParenDepth = -1;
      }
      if (depth === 0) return i;
      // After `f()` empty parentheses, the function body begins at command position (`f() case ...`).
      atCommandStart = !inDoubleBracket && wasEmptyParen;
      afterCompoundClose = !inDoubleBracket;
      afterTime = false;
      afterFnOrCoproc = false;
      emptyParenCandidate = false;
      i += 1;
      continue;
    }
    if (ch === '\n') {
      flushWord();
      awaitingHeredocOp = undefined;
      i += 1;
      if (pendingHeredocs.length > 0) {
        const queued = pendingHeredocs.splice(0, pendingHeredocs.length);
        const consumed = consumePendingHeredocs(input, i, queued);
        if (consumed.unterminated) return -1;
        i = consumed.nextIndex;
      }
      if (!inDoubleBracket) {
        atCommandStart = true;
        afterCompoundClose = false;
        afterTime = false;
        afterFnOrCoproc = false;
      }
      emptyParenCandidate = false;
      continue;
    }
    if (ch === ';' || ch === '&' || ch === '|') {
      flushWord();
      awaitingHeredocOp = undefined;
      const top = caseDepthStack[caseDepthStack.length - 1];
      if (!inDoubleBracket && ch === '|' && top && top.inPattern && top.parenDepth === depth) {
        top.patternTokens += 1;
        afterCompoundClose = false;
      } else if (!inDoubleBracket) {
        atCommandStart = true;
        afterCompoundClose = false;
        afterTime = false;
        afterFnOrCoproc = false;
      }
      emptyParenCandidate = false;
      i += 1;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      flushWord();
      i += 1;
      continue;
    }
    if (ch === '<' || ch === '>') {
      flushWord();
      emptyParenCandidate = false;
      afterCompoundClose = false;
      if (ch === '<' && arithCloseIndex < 0 && suppressHeredocDepth < 0 && !inDoubleBracket) {
        const next1 = skipLineContinuations(input, i + 1);
        if (input[next1] === '<') {
          const next2 = skipLineContinuations(input, next1 + 1);
          if (input[next2] === '<') {
            awaitingHeredocOp = undefined;
            i = next2 + 1;
            continue;
          }
          if (input[next2] === '-') {
            awaitingHeredocOp = '<<-';
            i = next2 + 1;
            continue;
          }
          awaitingHeredocOp = '<<';
          i = next1 + 1;
          continue;
        }
      }
      awaitingHeredocOp = undefined;
      i += 1;
      continue;
    }
    // Accumulate all word characters (including `-`, `*`, `.`, `/`, `$`, `?`) so `-` counts as
    // a case subject word (`case - in`) and `*esac` does not falsely match bare `esac`.
    markWordStart(i);
    wordBuf += ch;
    emptyParenCandidate = false;
    i += 1;
  }
  return -1;
}

function findArrayLiteralClose(input: string, openParenIndex: number): number {
  if (input[openParenIndex] !== '(') return -1;
  ensureParenMemo(input);
  const remainingCloses = getCloseParensRemaining(input);
  if (remainingCloses[openParenIndex + 1]! < 1) return -1;
  const scanLimit = Math.max(65_536, input.length * 8);
  if (balancedScanBudgetExceeded || balancedScanSteps > scanLimit) {
    balancedScanBudgetExceeded = true;
    return -1;
  }
  let arrDepth = 1;
  let arrAtWordStart = true;
  let i = openParenIndex + 1;
  while (i < input.length && arrDepth > 0) {
    balancedScanSteps += 1;
    if (balancedScanSteps > scanLimit) {
      balancedScanBudgetExceeded = true;
      return -1;
    }
    if (arrDepth > remainingCloses[i]!) return -1;
    const acont = lineContinuationLength(input, i);
    if (acont > 0) { i += acont; continue; }
    const ach = input[i]!;
    if (ach === '#' && arrAtWordStart) {
      const nl = input.indexOf('\n', i);
      if (nl < 0) return -1;
      i = nl + 1;
      arrAtWordStart = true;
      continue;
    }
    if (ach === ' ' || ach === '\t' || ach === '\n') {
      arrAtWordStart = true;
      i += 1;
      continue;
    }
    arrAtWordStart = false;
    if (ach === '\\') { i += 2; continue; }
    if (ach === '$') {
      const afterDollar = skipLineContinuations(input, i + 1);
      const nextCh = input[afterDollar];
      if (nextCh === '$') { i = afterDollar + 1; continue; }
      if (nextCh === "'") {
        const close = findAnsiCQuoteClose(input, afterDollar + 1);
        if (close < 0) return -1;
        i = close + 1;
        continue;
      }
      if (nextCh === '(') {
        const close = findDollarParenClose(input, afterDollar);
        if (close < 0) return -1;
        i = close + 1;
        continue;
      }
      if (nextCh === '{') {
        const close = findParamExpansionClose(input, afterDollar);
        if (close < 0) return -1;
        i = close + 1;
        continue;
      }
    }
    if (ach === "'") {
      const close = input.indexOf("'", i + 1);
      if (close < 0) return -1;
      i = close + 1;
      continue;
    }
    if (ach === '"') {
      i += 1;
      while (i < input.length && input[i] !== '"') {
        const dcont = lineContinuationLength(input, i);
        if (dcont > 0) {
          i += dcont;
          continue;
        }
        if (input[i] === '\\') i += 2;
        else if (input[i] === '$') {
          const afterDollar = skipLineContinuations(input, i + 1);
          const nextCh = input[afterDollar];
          if (nextCh === '$') {
            i = afterDollar + 1;
          } else if (nextCh === '(') {
            const close = findDollarParenClose(input, afterDollar);
            if (close < 0) return -1;
            i = close + 1;
          } else if (nextCh === '{') {
            const close = findParamExpansionClose(input, afterDollar, true);
            if (close < 0) return -1;
            i = close + 1;
          } else {
            i += 1;
          }
        } else if (input[i] === '`') {
          const close = findBacktickClose(input, i + 1);
          if (close < 0) return -1;
          i = close + 1;
        } else {
          i += 1;
        }
      }
      if (i >= input.length) return -1;
      i += 1;
      continue;
    }
    if (ach === '`') {
      const close = findBacktickClose(input, i + 1);
      if (close < 0) return -1;
      i = close + 1;
      continue;
    }
    if (ach === '(') arrDepth += 1;
    else if (ach === ')') {
      arrDepth -= 1;
      if (arrDepth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

/**
 * Match a balanced `(...)` Bash extglob pattern (`@(a|b)`, `+(a|b)`, `*(a|b)`, `?(a|b)`, `!(a|b)`),
 * respecting nested extglobs, quotes, escapes, and command/parameter substitutions.
 */
function findExtglobParenClose(input: string, openParenIndex: number): number {
  if (input[openParenIndex] !== '(') return -1;
  ensureParenMemo(input);
  const cached = extglobCloseMemo.get(openParenIndex);
  if (cached !== undefined) return cached;
  const remainingCloses = getCloseParensRemaining(input);
  if (remainingCloses[openParenIndex + 1]! < 1) {
    extglobCloseMemo.set(openParenIndex, -1);
    return -1;
  }
  const scanLimit = Math.max(65_536, input.length * 8);
  if (balancedScanBudgetExceeded || balancedScanSteps > scanLimit) {
    balancedScanBudgetExceeded = true;
    return -1;
  }
  let pDepth = 1;
  let i = openParenIndex + 1;
  while (i < input.length && pDepth > 0) {
    balancedScanSteps += 1;
    if (balancedScanSteps > scanLimit) {
      balancedScanBudgetExceeded = true;
      return -1;
    }
    if (pDepth > remainingCloses[i]!) {
      extglobCloseMemo.set(openParenIndex, -1);
      return -1;
    }
    const cont = lineContinuationLength(input, i);
    if (cont > 0) { i += cont; continue; }
    const ch = input[i]!;
    if (ch === '\\' && i + 1 < input.length) { i += 2; continue; }
    if (ch === '$') {
      const afterDollar = skipLineContinuations(input, i + 1);
      const nextCh = input[afterDollar];
      if (nextCh === '$') { i = afterDollar + 1; continue; }
      if (nextCh === "'") {
        const c = findAnsiCQuoteClose(input, afterDollar + 1);
        if (c < 0) { extglobCloseMemo.set(openParenIndex, -1); return -1; }
        i = c + 1;
        continue;
      }
      if (nextCh === '(') {
        const c = findDollarParenClose(input, afterDollar);
        if (c < 0) { extglobCloseMemo.set(openParenIndex, -1); return -1; }
        i = c + 1;
        continue;
      }
      if (nextCh === '{') {
        const c = findParamExpansionClose(input, afterDollar);
        if (c < 0) { extglobCloseMemo.set(openParenIndex, -1); return -1; }
        i = c + 1;
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === "'") {
      const c = input.indexOf("'", i + 1);
      if (c < 0) { extglobCloseMemo.set(openParenIndex, -1); return -1; }
      i = c + 1;
      continue;
    }
    if (ch === '"') {
      i += 1;
      while (i < input.length && input[i] !== '"') {
        const dcont = lineContinuationLength(input, i);
        if (dcont > 0) { i += dcont; continue; }
        if (input[i] === '\\' && i + 1 < input.length) { i += 2; continue; }
        if (input[i] === '$') {
          const afterDollar = skipLineContinuations(input, i + 1);
          const nextCh = input[afterDollar];
          if (nextCh === '$') { i = afterDollar + 1; continue; }
          if (nextCh === '(') {
            const c = findDollarParenClose(input, afterDollar);
            if (c < 0) { extglobCloseMemo.set(openParenIndex, -1); return -1; }
            i = c + 1;
            continue;
          }
          if (nextCh === '{') {
            const c = findParamExpansionClose(input, afterDollar, true);
            if (c < 0) { extglobCloseMemo.set(openParenIndex, -1); return -1; }
            i = c + 1;
            continue;
          }
          i += 1;
          continue;
        }
        if (input[i] === '`') {
          const c = findBacktickClose(input, i + 1);
          if (c < 0) { extglobCloseMemo.set(openParenIndex, -1); return -1; }
          i = c + 1;
          continue;
        }
        i += 1;
      }
      if (i >= input.length) { extglobCloseMemo.set(openParenIndex, -1); return -1; }
      i += 1;
      continue;
    }
    if (ch === '`') {
      const c = findBacktickClose(input, i + 1);
      if (c < 0) { extglobCloseMemo.set(openParenIndex, -1); return -1; }
      i = c + 1;
      continue;
    }
    if (ch === '(') pDepth += 1;
    else if (ch === ')') {
      pDepth -= 1;
      if (pDepth === 0) {
        extglobCloseMemo.set(openParenIndex, i);
        return i;
      }
    }
    i += 1;
  }
  extglobCloseMemo.set(openParenIndex, -1);
  return -1;
}

const ASSIGNMENT_START_KEYWORDS: ReadonlySet<string> = new Set([
  'if', 'then', 'else', 'elif', 'do', 'while', 'until', '!', 'time', '{', 'coproc',
]);

/**
 * Match a balanced `[...]` array subscript in a bash array-element assignment `IDENT[expr]=...`
 * or `IDENT[expr]+=...`. Returns the index of the closing `]` ONLY when immediately followed
 * (modulo line continuations) by `=` or `+=`, else `-1`.
 */
function findArrayAssignmentSubscriptClose(input: string, openBracketIndex: number): number {
  if (input[openBracketIndex] !== '[') return -1;
  ensureParenMemo(input);
  const cached = arraySubscriptCloseMemo.get(openBracketIndex);
  if (cached !== undefined) return cached;
  const remainingCloses = getCloseBracketsRemaining(input);
  if (remainingCloses[openBracketIndex + 1]! < 1) {
    arraySubscriptCloseMemo.set(openBracketIndex, -1);
    return -1;
  }
  const scanLimit = Math.max(65_536, input.length * 8);
  if (bracketScanBudgetExceeded || bracketScanSteps > scanLimit) {
    bracketScanBudgetExceeded = true;
    return -1;
  }
  const res = findArrayAssignmentSubscriptCloseUncached(input, openBracketIndex, remainingCloses, scanLimit);
  if (!bracketScanBudgetExceeded) {
    arraySubscriptCloseMemo.set(openBracketIndex, res);
  }
  return res;
}

function findArrayAssignmentSubscriptCloseUncached(
  input: string,
  openBracketIndex: number,
  remainingCloses: Int32Array,
  scanLimit: number,
): number {
  let bDepth = 1;
  let i = openBracketIndex + 1;
  while (i < input.length && bDepth > 0) {
    bracketScanSteps += 1;
    if (bracketScanSteps > scanLimit) {
      bracketScanBudgetExceeded = true;
      return -1;
    }
    if (bDepth > remainingCloses[i]!) return -1;
    const cont = lineContinuationLength(input, i);
    if (cont > 0) { i += cont; continue; }
    const ch = input[i]!;
    if (ch === '\\' && i + 1 < input.length) { i += 2; continue; }
    if (ch === '$') {
      const afterDollar = skipLineContinuations(input, i + 1);
      const nextCh = input[afterDollar];
      if (nextCh === '$') { i = afterDollar + 1; continue; }
      if (nextCh === "'") {
        const c = findAnsiCQuoteClose(input, afterDollar + 1);
        if (c < 0) return -1;
        i = c + 1;
        continue;
      }
      if (nextCh === '(') {
        const c = findDollarParenClose(input, afterDollar);
        if (c < 0) return -1;
        i = c + 1;
        continue;
      }
      if (nextCh === '{') {
        const c = findParamExpansionClose(input, afterDollar);
        if (c < 0) return -1;
        i = c + 1;
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === "'") {
      const c = input.indexOf("'", i + 1);
      if (c < 0) return -1;
      i = c + 1;
      continue;
    }
    if (ch === '"') {
      i += 1;
      while (i < input.length && input[i] !== '"') {
        const dcont = lineContinuationLength(input, i);
        if (dcont > 0) { i += dcont; continue; }
        if (input[i] === '\\' && i + 1 < input.length) { i += 2; continue; }
        if (input[i] === '$') {
          const afterDollar = skipLineContinuations(input, i + 1);
          const nextCh = input[afterDollar];
          if (nextCh === '$') { i = afterDollar + 1; continue; }
          if (nextCh === '(') {
            const c = findDollarParenClose(input, afterDollar);
            if (c < 0) return -1;
            i = c + 1;
            continue;
          }
          if (nextCh === '{') {
            const c = findParamExpansionClose(input, afterDollar, true);
            if (c < 0) return -1;
            i = c + 1;
            continue;
          }
          i += 1;
          continue;
        }
        if (input[i] === '`') {
          const c = findBacktickClose(input, i + 1);
          if (c < 0) return -1;
          i = c + 1;
          continue;
        }
        i += 1;
      }
      if (i >= input.length) return -1;
      i += 1;
      continue;
    }
    if (ch === '`') {
      const c = findBacktickClose(input, i + 1);
      if (c < 0) return -1;
      i = c + 1;
      continue;
    }
    if (ch === '[') {
      bDepth += 1;
      i += 1;
      continue;
    }
    if (ch === ']') {
      bDepth -= 1;
      if (bDepth === 0) {
        const afterClose = skipLineContinuations(input, i + 1);
        if (
          input[afterClose] === '='
          || (input[afterClose] === '+' && input[skipLineContinuations(input, afterClose + 1)] === '=')
        ) {
          return i;
        }
        return -1;
      }
      i += 1;
      continue;
    }
    i += 1;
  }
  return -1;
}

export function findArithmeticParenClose(input: string, firstOpenParenIndex: number): number {
  ensureParenMemo(input);
  const cached = arithCloseMemo.get(firstOpenParenIndex);
  if (cached !== undefined) return cached;
  const secondOpen = skipLineContinuations(input, firstOpenParenIndex + 1);
  if (input[firstOpenParenIndex] !== '(' || input[secondOpen] !== '(') return -1;
  const remainingCloses = getCloseParensRemaining(input);
  if (remainingCloses[secondOpen + 1]! < 2) {
    arithCloseMemo.set(firstOpenParenIndex, -1);
    return -1;
  }
  const scanLimit = Math.max(65_536, input.length * 8);
  if (arithScanSteps > scanLimit) {
    arithScanBudgetExceeded = true;
    return -1;
  }
  let depth = 0;
  let i = secondOpen + 1;
  while (i < input.length) {
    arithScanSteps += 1;
    if (arithScanSteps > scanLimit) {
      arithScanBudgetExceeded = true;
      return -1;
    }
    if (depth + 2 > remainingCloses[i]!) {
      arithCloseMemo.set(firstOpenParenIndex, -1);
      return -1;
    }
    const cont = lineContinuationLength(input, i);
    if (cont > 0) {
      i += cont;
      continue;
    }
    const ch = input[i]!;
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === "'") {
      const close = input.indexOf("'", i + 1);
      if (close < 0) {
        arithCloseMemo.set(firstOpenParenIndex, -1);
        return -1;
      }
      i = close + 1;
      continue;
    }
    if (ch === '"') {
      i += 1;
      while (i < input.length && input[i] !== '"') {
        const dcont = lineContinuationLength(input, i);
        if (dcont > 0) {
          i += dcont;
          continue;
        }
        if (input[i] === '\\') i += 2;
        else if (input[i] === '$') {
          const afterDollar = skipLineContinuations(input, i + 1);
          const nextCh = input[afterDollar];
          if (nextCh === '$') {
            i = afterDollar + 1;
          } else if (nextCh === '(') {
            const inner = findDollarParenClose(input, afterDollar);
            if (inner < 0) return -1;
            i = inner + 1;
          } else if (nextCh === '{') {
            const inner = findParamExpansionClose(input, afterDollar, true);
            if (inner < 0) return -1;
            i = inner + 1;
          } else {
            i += 1;
          }
        } else if (input[i] === '`') {
          const inner = findBacktickClose(input, i + 1);
          if (inner < 0) return -1;
          i = inner + 1;
        } else {
          i += 1;
        }
      }
      if (i >= input.length) {
        arithCloseMemo.set(firstOpenParenIndex, -1);
        return -1;
      }
      i += 1;
      continue;
    }
    if (ch === '$') {
      const afterDollar = skipLineContinuations(input, i + 1);
      const nextCh = input[afterDollar];
      if (nextCh === '$') {
        i = afterDollar + 1;
        continue;
      }
      if (nextCh === "'") {
        const close = findAnsiCQuoteClose(input, afterDollar + 1);
        if (close < 0) {
          arithCloseMemo.set(firstOpenParenIndex, -1);
          return -1;
        }
        i = close + 1;
        continue;
      }
      if (nextCh === '(') {
        const close = findDollarParenClose(input, afterDollar);
        if (close < 0) return -1;
        i = close + 1;
        continue;
      }
      if (nextCh === '{') {
        const close = findParamExpansionClose(input, afterDollar, true);
        if (close < 0) return -1;
        i = close + 1;
        continue;
      }
    }
    if (ch === '`') {
      const close = findBacktickClose(input, i + 1);
      if (close < 0) return -1;
      i = close + 1;
      continue;
    }
    if (ch === '(') {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === ')') {
      if (depth === 0) {
        const secondClose = skipLineContinuations(input, i + 1);
        const res = input[secondClose] === ')' ? secondClose : -1;
        arithCloseMemo.set(firstOpenParenIndex, res);
        return res;
      }
      depth -= 1;
    }
    i += 1;
  }
  arithCloseMemo.set(firstOpenParenIndex, -1);
  return -1;
}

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
function unescapeBacktickBody(body: string, inDoubleQuotes: boolean): string {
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

export function extractEmbeddedSubstitutions(
  body: string,
  out: string[],
  depth = 0,
  allowSingleQuotes = true,
  overflow?: { truncated: boolean },
): void {
  if (!body) return;
  if (depth > 16) {
    if (overflow) overflow.truncated = true;
    return;
  }
  let i = 0;
  while (i < body.length) {
    const cont = lineContinuationLength(body, i);
    if (cont > 0) {
      i += cont;
      continue;
    }
    const ch = body[i]!;
    if (ch === '\\' && i + 1 < body.length) {
      i += 2;
      continue;
    }
    if (ch === '$') {
      const afterDollar = skipLineContinuations(body, i + 1);
      const nextCh = body[afterDollar];
      if (nextCh === '$') {
        i = afterDollar + 1;
        continue;
      }
      if (allowSingleQuotes && nextCh === "'") {
        const close = findAnsiCQuoteClose(body, afterDollar + 1);
        i = close >= 0 ? close + 1 : body.length;
        continue;
      }
      if (nextCh === '(') {
        const afterOpen = skipLineContinuations(body, afterDollar + 1);
        if (body[afterOpen] === '(') {
          const close = findArithmeticParenClose(body, afterDollar);
          if (close >= 0) {
            let firstClose = close - 1;
            while (firstClose > afterOpen && body[firstClose] !== ')') firstClose -= 1;
            extractEmbeddedSubstitutions(body.slice(afterOpen + 1, firstClose), out, depth + 1, false, overflow);
            i = close + 1;
            continue;
          }
        }
        const close = findBalancedParenClose(body, afterDollar);
        if (close >= 0) {
          const inner = body.slice(afterDollar + 1, close);
          if (inner.trim()) out.push(inner);
          i = close + 1;
          continue;
        }
        if (overflow) overflow.truncated = true;
      }
      if (nextCh === '{') {
        const close = findParamExpansionClose(body, afterDollar, !allowSingleQuotes);
        if (close >= 0) {
          const nestedBody = body.slice(afterDollar + 1, close);
          extractEmbeddedSubstitutions(nestedBody, out, depth + 1, allowSingleQuotes, overflow);
          for (const arithSlice of extractParamArithmeticSlices(nestedBody)) {
            extractEmbeddedSubstitutions(arithSlice, out, depth + 1, false, overflow);
          }
          i = close + 1;
          continue;
        }
        if (overflow) overflow.truncated = true;
      }
    }
    if (allowSingleQuotes && ch === "'") {
      const close = body.indexOf("'", i + 1);
      i = close >= 0 ? close + 1 : body.length;
      continue;
    }
    if (ch === '"') {
      i += 1;
      while (i < body.length && body[i] !== '"') {
        const dcont = lineContinuationLength(body, i);
        if (dcont > 0) {
          i += dcont;
          continue;
        }
        if (body[i] === '\\' && i + 1 < body.length) {
          i += 2;
          continue;
        }
        if (body[i] === '$') {
          const afterDollar = skipLineContinuations(body, i + 1);
          const nextCh = body[afterDollar];
          if (nextCh === '$') {
            i = afterDollar + 1;
            continue;
          }
          if (nextCh === '(') {
            const afterOpen = skipLineContinuations(body, afterDollar + 1);
            if (body[afterOpen] === '(') {
              const close = findArithmeticParenClose(body, afterDollar);
              if (close >= 0) {
                let firstClose = close - 1;
                while (firstClose > afterOpen && body[firstClose] !== ')') firstClose -= 1;
                extractEmbeddedSubstitutions(body.slice(afterOpen + 1, firstClose), out, depth + 1, false, overflow);
                i = close + 1;
                continue;
              }
            }
            const close = findBalancedParenClose(body, afterDollar);
            if (close >= 0) {
              const inner = body.slice(afterDollar + 1, close);
              if (inner.trim()) out.push(inner);
              i = close + 1;
              continue;
            }
            if (overflow) overflow.truncated = true;
          }
          if (nextCh === '{') {
            const close = findParamExpansionClose(body, afterDollar, true);
            if (close >= 0) {
              const nestedBody = body.slice(afterDollar + 1, close);
              extractEmbeddedSubstitutions(nestedBody, out, depth + 1, false, overflow);
              for (const arithSlice of extractParamArithmeticSlices(nestedBody)) {
                extractEmbeddedSubstitutions(arithSlice, out, depth + 1, false, overflow);
              }
              i = close + 1;
              continue;
            }
            if (overflow) overflow.truncated = true;
          }
        }
        if (body[i] === '`') {
          const close = findBacktickClose(body, i + 1);
          if (close >= 0) {
            const inner = unescapeBacktickBody(body.slice(i + 1, close), true);
            if (inner.trim()) out.push(inner);
            i = close + 1;
            continue;
          }
        }
        i += 1;
      }
      if (i < body.length) i += 1;
      continue;
    }
    if (ch === '`') {
      const close = findBacktickClose(body, i + 1);
      if (close >= 0) {
        const inner = unescapeBacktickBody(body.slice(i + 1, close), false);
        if (inner.trim()) out.push(inner);
        i = close + 1;
        continue;
      }
    }
    i += 1;
  }
}

/**
 * Extract command substitutions from an unquoted POSIX here-document body (or prompt string)
 * where neither `'` nor `"` suppresses `$()` / `` `...` `` / `${...}` / `$((...))` expansion and `#` is NOT a comment.
 */
export function extractUnquotedHeredocSubstitutions(
  rawBody: string,
  out: string[],
  overflow?: { truncated: boolean },
): void {
  // In POSIX/bash unquoted here-documents, unescaped `\\\n` / `\\\r\n` is a line continuation,
  // while `\\\\` is an escaped literal backslash (`\\\\\n` stays `\\\\\n`, NOT `\`).
  let body = '';
  for (let k = 0; k < rawBody.length; ) {
    if (rawBody[k] === '\\' && rawBody[k + 1] === '\\') {
      body += '\\\\';
      k += 2;
      continue;
    }
    const cont = lineContinuationLength(rawBody, k);
    if (cont > 0) {
      k += cont;
      continue;
    }
    body += rawBody[k]!;
    k += 1;
  }
  let i = 0;
  while (i < body.length) {
    const ch = body[i]!;
    if (ch === '\\' && i + 1 < body.length) {
      const next = body[i + 1]!;
      if (next === '$' || next === '`' || next === '\\' || next === '\n') {
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === '$' && body[i + 1] === '$') {
      i += 2;
      continue;
    }
    if (ch === '$' && body[i + 1] === '(' && body[i + 2] === '(') {
      const close = findArithmeticParenClose(body, i + 1);
      if (close >= 0) {
        extractEmbeddedSubstitutions(body.slice(i + 3, close - 1), out, 1, false, overflow);
        i = close + 1;
        continue;
      }
    }
    if (ch === '$' && body[i + 1] === '(') {
      const close = findBalancedParenClose(body, i + 1);
      if (close >= 0) {
        const inner = body.slice(i + 2, close);
        if (inner.trim()) out.push(inner);
        i = close + 1;
        continue;
      }
    }
    if (ch === '$' && body[i + 1] === '{') {
      const close = findParamExpansionClose(body, i + 1, true);
      if (close >= 0) {
        const nestedBody = body.slice(i + 2, close);
        extractEmbeddedSubstitutions(nestedBody, out, 1, false, overflow);
        for (const arithSlice of extractParamArithmeticSlices(nestedBody)) {
          extractEmbeddedSubstitutions(arithSlice, out, 1, false, overflow);
        }
        i = close + 1;
        continue;
      }
    }
    if (ch === '`') {
      const close = findBacktickClose(body, i + 1);
      if (close >= 0) {
        const inner = unescapeBacktickBody(body.slice(i + 1, close), false);
        if (inner.trim()) out.push(inner);
        i = close + 1;
        continue;
      }
    }
    i += 1;
  }
}

/**
 * Extract bash arithmetic sub-expressions from inside a `${...}` parameter expansion body
 * (recursively handling nested `${y:-${a['b[$(cmd)]']}}` and `${y:-$(( x ))}`):
 * - Array subscripts (`${a[expr]}`, `${#a[expr]}`, `${!a[expr]}`)
 * - Substring offsets/lengths (`${var:offset[:length]}` where `:` is not followed by `-`/`=`/`+`/`?`).
 * Bash evaluates these after quote removal, so single quotes do NOT suppress `$(...)` or variable indirection.
 */
/**
 * Find the matching closing `]` for a `[...]` array subscript starting at `openBracketIndex`,
 * skipping escapes, single/ANSI-C/double quotes, `$(...)`, `${...}`, backticks, and nested `[...]`.
 * Returns the index of the closing `]`, or `-1` if unclosed.
 */
export function findBalancedBracketSubscriptClose(input: string, openBracketIndex: number): number {
  if (input[openBracketIndex] !== '[') return -1;
  ensureParenMemo(input);
  const remainingCloses = getCloseBracketsRemaining(input);
  if (remainingCloses[openBracketIndex + 1]! < 1) return -1;
  const scanLimit = Math.max(65_536, input.length * 8);
  if (bracketScanBudgetExceeded || bracketScanSteps > scanLimit) {
    bracketScanBudgetExceeded = true;
    return -1;
  }
  let bDepth = 1;
  let i = openBracketIndex + 1;
  while (i < input.length && bDepth > 0) {
    bracketScanSteps += 1;
    if (bracketScanSteps > scanLimit) {
      bracketScanBudgetExceeded = true;
      return -1;
    }
    if (bDepth > remainingCloses[i]!) return -1;
    const ch = input[i]!;
    if (ch === '\\' && i + 1 < input.length) {
      i += 2;
      continue;
    }
    if (ch === '$') {
      const afterDollar = skipLineContinuations(input, i + 1);
      const nextCh = input[afterDollar];
      if (nextCh === '$') {
        i = afterDollar + 1;
        continue;
      }
      if (nextCh === "'") {
        const c = findAnsiCQuoteClose(input, afterDollar + 1);
        if (c < 0) return -1;
        i = c + 1;
        continue;
      }
      if (nextCh === '(') {
        const c = findDollarParenClose(input, afterDollar);
        if (c < 0) return -1;
        i = c + 1;
        continue;
      }
      if (nextCh === '{') {
        const c = findParamExpansionClose(input, afterDollar);
        if (c < 0) return -1;
        i = c + 1;
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === "'") {
      const c = input.indexOf("'", i + 1);
      if (c < 0) return -1;
      i = c + 1;
      continue;
    }
    if (ch === '"') {
      i += 1;
      while (i < input.length && input[i] !== '"') {
        if (input[i] === '\\' && i + 1 < input.length) {
          i += 2;
          continue;
        }
        if (input[i] === '$') {
          const afterDollar = skipLineContinuations(input, i + 1);
          const nextCh = input[afterDollar];
          if (nextCh === '$') {
            i = afterDollar + 1;
            continue;
          }
          if (nextCh === '(') {
            const c = findDollarParenClose(input, afterDollar);
            if (c < 0) return -1;
            i = c + 1;
            continue;
          }
          if (nextCh === '{') {
            const c = findParamExpansionClose(input, afterDollar, true);
            if (c < 0) return -1;
            i = c + 1;
            continue;
          }
          i += 1;
          continue;
        }
        if (input[i] === '`') {
          const c = findBacktickClose(input, i + 1);
          if (c < 0) return -1;
          i = c + 1;
          continue;
        }
        i += 1;
      }
      if (i >= input.length) return -1;
      i += 1;
      continue;
    }
    if (ch === '`') {
      const c = findBacktickClose(input, i + 1);
      if (c < 0) return -1;
      i = c + 1;
      continue;
    }
    if (ch === '[') {
      bDepth += 1;
    } else if (ch === ']') {
      bDepth -= 1;
      if (bDepth === 0) return i;
    }
    i += 1;
  }
  return -1;
}

export function extractParamArithmeticSlices(body: string, depth = 0, inDoubleQuotes = false): string[] {
  if (depth > 16) return [];
  const slices: string[] = [];
  let i = 0;
  if (body[i] === '#' || body[i] === '!') i += 1;
  if (i < body.length && /[A-Za-z_]/.test(body[i]!)) {
    i += 1;
    while (i < body.length && /[A-Za-z0-9_]/.test(body[i]!)) i += 1;
  } else if (i < body.length && /[@*?#$!0-9-]/.test(body[i]!)) {
    i += 1;
  } else {
    return slices;
  }
  if (body[i] === '[') {
    const start = i + 1;
    const close = findBalancedBracketSubscriptClose(body, i);
    const end = close >= 0 ? close : body.length;
    i = close >= 0 ? close + 1 : body.length;
    const sub = body.slice(start, end);
    if (sub && sub !== '@' && sub !== '*') slices.push(sub);
  }
  if (body[i] === ':') {
    const nextCh = body[i + 1];
    if (nextCh !== undefined && nextCh !== '-' && nextCh !== '=' && nextCh !== '+' && nextCh !== '?') {
      const rest = body.slice(i + 1);
      if (rest.trim().length > 0) slices.push(rest);
    }
  }
  // Recurse into the parameter body remainder (e.g. `${y:-${a['b[$(cmd)]']}}`, `${y:-$(( x ))}`, `${y:-${a[HOME=1]}}`)
  if (i < body.length) {
    const nested = extractArithmeticExprsFromWord(body.slice(i), inDoubleQuotes, depth + 1, false);
    if (nested.length > 0) slices.push(...nested);
  }
  return slices;
}

/**
 * Extract all arithmetic expressions evaluated inside a shell word (`$((...))`, `${a[expr]}`, `${v:offset}`),
 * including arbitrarily nested expansions and unquoted here-document bodies (`heredocMode = true`).
 */
export function extractArithmeticExprsFromWord(
  raw: string,
  inDoubleQuotes = false,
  depth = 0,
  heredocMode = false,
): string[] {
  if (depth > 16) return [];
  const out: string[] = [];
  let source = raw;
  if (heredocMode) {
    let normalized = '';
    for (let k = 0; k < raw.length; ) {
      if (raw[k] === '\\' && raw[k + 1] === '\\') {
        normalized += '\\\\';
        k += 2;
        continue;
      }
      const cont = lineContinuationLength(raw, k);
      if (cont > 0) {
        k += cont;
        continue;
      }
      normalized += raw[k]!;
      k += 1;
    }
    source = normalized;
  }
  let i = 0;
  while (i < source.length) {
    if (!heredocMode) {
      const cont = lineContinuationLength(source, i);
      if (cont > 0) { i += cont; continue; }
    }
    const ch = source[i]!;
    if (ch === '\\' && i + 1 < source.length) {
      if (heredocMode) {
        const next = source[i + 1]!;
        if (next === '$' || next === '`' || next === '\\' || next === '\n') {
          i += 2;
          continue;
        }
        i += 1;
        continue;
      }
      i += 2;
      continue;
    }
    if (ch === '$') {
      const afterDollar = skipLineContinuations(source, i + 1);
      const nextCh = source[afterDollar];
      if (nextCh === '$') {
        i = afterDollar + 1;
        continue;
      }
      if (!heredocMode && !inDoubleQuotes && nextCh === "'") {
        const c = findAnsiCQuoteClose(source, afterDollar + 1);
        i = c >= 0 ? c + 1 : source.length;
        continue;
      }
      if (nextCh === '(') {
        const afterOpen = skipLineContinuations(source, afterDollar + 1);
        if (source[afterOpen] === '(') {
          const close = findArithmeticParenClose(source, afterDollar);
          if (close >= 0) {
            let firstClose = close - 1;
            while (firstClose > afterOpen && source[firstClose] !== ')') firstClose -= 1;
            const arithBody = source.slice(afterOpen + 1, firstClose);
            out.push(arithBody);
            out.push(...extractArithmeticExprsFromWord(arithBody, true, depth + 1, false));
            i = close + 1;
            continue;
          }
        }
      }
      if (nextCh === '{') {
        const close = findParamExpansionClose(source, afterDollar, heredocMode || inDoubleQuotes);
        if (close >= 0) {
          out.push(...extractParamArithmeticSlices(source.slice(afterDollar + 1, close), depth + 1, heredocMode || inDoubleQuotes));
          i = close + 1;
          continue;
        }
      }
    }
    if (!heredocMode && !inDoubleQuotes) {
      if (ch === "'") {
        const c = source.indexOf("'", i + 1);
        i = c >= 0 ? c + 1 : source.length;
        continue;
      }
      if (ch === '"') {
        i += 1;
        while (i < source.length && source[i] !== '"') {
          const dcont = lineContinuationLength(source, i);
          if (dcont > 0) { i += dcont; continue; }
          const dch = source[i]!;
          if (dch === '\\' && i + 1 < source.length) { i += 2; continue; }
          if (dch === '$') {
            const afterDollar = skipLineContinuations(source, i + 1);
            const nextCh = source[afterDollar];
            if (nextCh === '$') { i = afterDollar + 1; continue; }
            if (nextCh === '(') {
              const afterOpen = skipLineContinuations(source, afterDollar + 1);
              if (source[afterOpen] === '(') {
                const close = findArithmeticParenClose(source, afterDollar);
                if (close >= 0) {
                  let firstClose = close - 1;
                  while (firstClose > afterOpen && source[firstClose] !== ')') firstClose -= 1;
                  const arithBody = source.slice(afterOpen + 1, firstClose);
                  out.push(arithBody);
                  out.push(...extractArithmeticExprsFromWord(arithBody, true, depth + 1, false));
                  i = close + 1;
                  continue;
                }
              }
            }
            if (nextCh === '{') {
              const close = findParamExpansionClose(source, afterDollar, true);
              if (close >= 0) {
                out.push(...extractParamArithmeticSlices(source.slice(afterDollar + 1, close), depth + 1, true));
                i = close + 1;
                continue;
              }
            }
          }
          i += 1;
        }
        if (i < source.length) i += 1;
        continue;
      }
    }
    i += 1;
  }
  return out;
}

/**
 * Extract post-quote-removal arithmetic subscripts from a bash compound array literal
 * RHS like `(['b[$(cmd)]']=1 [x]=2 [HOME=1]=0)`.
 */
export function extractCompoundArraySubscripts(rawRhs: string): string[] {
  const cleaned = rawRhs.replace(/\\\r?\n/g, '').trim();
  if (!cleaned.startsWith('(') || !cleaned.endsWith(')')) return [];
  const inner = cleaned.slice(1, -1);
  const out: string[] = [];
  let i = 0;
  while (i < inner.length) {
    while (i < inner.length && /[ \t\r\n]/.test(inner[i]!)) i += 1;
    if (i >= inner.length) break;
    if (inner[i] === '#') {
      const nl = inner.indexOf('\n', i);
      if (nl < 0) break;
      i = nl + 1;
      continue;
    }
    // Accumulate one raw array element token
    const elemStart = i;
    while (i < inner.length) {
      const ch = inner[i]!;
      if (/[ \t\r\n]/.test(ch)) break;
      if (ch === '\\' && i + 1 < inner.length) { i += 2; continue; }
      if (ch === '$' && inner[i + 1] === "'") {
        const c = findAnsiCQuoteClose(inner, i + 2);
        i = c >= 0 ? c + 1 : inner.length;
        continue;
      }
      if (ch === "'") {
        const c = inner.indexOf("'", i + 1);
        i = c >= 0 ? c + 1 : inner.length;
        continue;
      }
      if (ch === '"') {
        i += 1;
        while (i < inner.length && inner[i] !== '"') {
          if (inner[i] === '\\' && i + 1 < inner.length) i += 2;
          else if (inner[i] === '$' && inner[i + 1] === '(') {
            const c = findDollarParenClose(inner, i + 1);
            i = c >= 0 ? c + 1 : inner.length;
          } else if (inner[i] === '$' && inner[i + 1] === '{') {
            const c = findParamExpansionClose(inner, i + 1, true);
            i = c >= 0 ? c + 1 : inner.length;
          } else if (inner[i] === '`') {
            const c = findBacktickClose(inner, i + 1);
            i = c >= 0 ? c + 1 : inner.length;
          } else {
            i += 1;
          }
        }
        if (i < inner.length) i += 1;
        continue;
      }
      if (ch === '$' && inner[i + 1] === '(') {
        const c = findDollarParenClose(inner, i + 1);
        i = c >= 0 ? c + 1 : inner.length;
        continue;
      }
      if (ch === '$' && inner[i + 1] === '{') {
        const c = findParamExpansionClose(inner, i + 1);
        i = c >= 0 ? c + 1 : inner.length;
        continue;
      }
      if (ch === '`') {
        const c = findBacktickClose(inner, i + 1);
        i = c >= 0 ? c + 1 : inner.length;
        continue;
      }
      i += 1;
    }
    const elem = inner.slice(elemStart, i);
    if (!elem.startsWith('[')) continue;
    // Find matching `]` followed by `=` or `+=`
    let bDepth = 0;
    let closeBracket = -1;
    for (let j = 0; j < elem.length; ) {
      const ech = elem[j]!;
      if (ech === '\\' && j + 1 < elem.length) { j += 2; continue; }
      if (ech === '$' && elem[j + 1] === "'") {
        const c = findAnsiCQuoteClose(elem, j + 2);
        j = c >= 0 ? c + 1 : elem.length;
        continue;
      }
      if (ech === "'") {
        const c = elem.indexOf("'", j + 1);
        j = c >= 0 ? c + 1 : elem.length;
        continue;
      }
      if (ech === '"') {
        j += 1;
        while (j < elem.length && elem[j] !== '"') {
          if (elem[j] === '\\' && j + 1 < elem.length) j += 2;
          else j += 1;
        }
        if (j < elem.length) j += 1;
        continue;
      }
      if (ech === '[') bDepth += 1;
      else if (ech === ']') {
        bDepth -= 1;
        if (bDepth === 0) {
          closeBracket = j;
          break;
        }
      }
      j += 1;
    }
    if (closeBracket > 0 && (elem[closeBracket + 1] === '=' || (elem[closeBracket + 1] === '+' && elem[closeBracket + 2] === '='))) {
      const rawSub = elem.slice(1, closeBracket);
      const unquotedSub = parseShellWord(rawSub).value;
      if (unquotedSub.length > 0) {
        out.push(unquotedSub);
      }
    }
  }
  return out;
}

/**
 * Extract variable names subject to Bash 4.4+ prompt transformation (`${var@P}`, `${a[0]@P}`, `${!ref@P}`),
 * which evaluates the expanded value as a PS1 prompt string and executes embedded `$(...)` / backticks.
 */
export function extractPromptTransformVars(
  raw: string,
  heredocMode = false,
  inDoubleQuotes = false,
  depth = 0,
): string[] {
  if (depth > 16) return [];
  const out: string[] = [];
  let source = raw;
  if (heredocMode) {
    let normalized = '';
    for (let k = 0; k < raw.length; ) {
      if (raw[k] === '\\' && raw[k + 1] === '\\') {
        normalized += '\\\\';
        k += 2;
        continue;
      }
      const cont = lineContinuationLength(raw, k);
      if (cont > 0) {
        k += cont;
        continue;
      }
      normalized += raw[k]!;
      k += 1;
    }
    source = normalized;
  }
  const inspectParamBody = (body: string, dq: boolean): void => {
    let p = 0;
    const isIndirect = body[p] === '!';
    if (isIndirect) p += 1;
    let varName = '';
    if (p < body.length && /[A-Za-z_]/.test(body[p]!)) {
      const start = p;
      p += 1;
      while (p < body.length && /[A-Za-z0-9_]/.test(body[p]!)) p += 1;
      varName = body.slice(start, p);
    } else if (p < body.length && /[@*?#$!0-9-]/.test(body[p]!)) {
      varName = body[p]!;
      p += 1;
    }
    if (varName) {
      if (body[p] === '[') {
        const close = findBalancedBracketSubscriptClose(body, p);
        p = close >= 0 ? close + 1 : body.length;
      }
      if (body.slice(p) === '@P') {
        out.push(isIndirect ? `!${varName}` : varName);
      }
    }
    // Recurse into the parameter body for nested `${y:-${x@P}}`
    if (p < body.length) {
      out.push(...extractPromptTransformVars(body.slice(p), false, dq, depth + 1));
    }
  };
  let i = 0;
  while (i < source.length) {
    if (!heredocMode) {
      const cont = lineContinuationLength(source, i);
      if (cont > 0) { i += cont; continue; }
    }
    const ch = source[i]!;
    if (ch === '\\' && i + 1 < source.length) {
      if (heredocMode) {
        const next = source[i + 1]!;
        if (next === '$' || next === '`' || next === '\\' || next === '\n') {
          i += 2;
          continue;
        }
        i += 1;
        continue;
      }
      i += 2;
      continue;
    }
    if (ch === '$') {
      const afterDollar = skipLineContinuations(source, i + 1);
      const nextCh = source[afterDollar];
      if (nextCh === '$') { i = afterDollar + 1; continue; }
      if (!heredocMode && !inDoubleQuotes && nextCh === "'") {
        const c = findAnsiCQuoteClose(source, afterDollar + 1);
        i = c >= 0 ? c + 1 : source.length;
        continue;
      }
      if (nextCh === '{') {
        const close = findParamExpansionClose(source, afterDollar, heredocMode || inDoubleQuotes);
        if (close >= 0) {
          inspectParamBody(source.slice(afterDollar + 1, close), heredocMode || inDoubleQuotes);
          i = close + 1;
          continue;
        }
      }
    }
    if (!heredocMode && !inDoubleQuotes) {
      if (ch === "'") {
        const c = source.indexOf("'", i + 1);
        i = c >= 0 ? c + 1 : source.length;
        continue;
      }
      if (ch === '"') {
        i += 1;
        while (i < source.length && source[i] !== '"') {
          const dcont = lineContinuationLength(source, i);
          if (dcont > 0) { i += dcont; continue; }
          const dch = source[i]!;
          if (dch === '\\' && i + 1 < source.length) { i += 2; continue; }
          if (dch === '$') {
            const afterDollar = skipLineContinuations(source, i + 1);
            const nextCh = source[afterDollar];
            if (nextCh === '$') { i = afterDollar + 1; continue; }
            if (nextCh === '{') {
              const close = findParamExpansionClose(source, afterDollar, true);
              if (close >= 0) {
                inspectParamBody(source.slice(afterDollar + 1, close), true);
                i = close + 1;
                continue;
              }
            }
          }
          i += 1;
        }
        if (i < source.length) i += 1;
        continue;
      }
    }
    i += 1;
  }
  return out;
}

function hasUnquotedBraceExpansionAt(raw: string, openBraceIndex: number): boolean {
  let depth = 1;
  let hasCommaOrRange = false;
  let i = openBraceIndex + 1;
  while (i < raw.length && depth > 0) {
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
        if (raw[i] === '\\' && i + 1 < raw.length) i += 2;
        else i += 1;
      }
      if (i >= raw.length) return false;
      i += 1;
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

function expandBraceSequence(inner: string, maxResults: number): { readonly items: readonly string[]; readonly truncated: boolean } | null {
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
    if (count > maxResults) return { items: [], truncated: true };
    const startDigits = startRaw.replace(/^-/, '');
    const endDigits = endRaw.replace(/^-/, '');
    const padWidth =
      (startDigits.length > 1 && startDigits.startsWith('0')) || (endDigits.length > 1 && endDigits.startsWith('0'))
        ? Math.max(startDigits.length, endDigits.length)
        : 0;
    const dir = start <= end ? 1 : -1;
    const items: string[] = [];
    for (let k = 0; k < count; k += 1) {
      const val = start + k * dir * step;
      if (padWidth > 0) {
        const neg = val < 0;
        const absStr = String(Math.abs(val)).padStart(padWidth, '0');
        items.push(neg ? `-${absStr}` : absStr);
      } else {
        items.push(String(val));
      }
    }
    return { items, truncated: false };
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
 * Skips `${...}` parameter expansions. Sets `truncated: true` when expansion exceeds `maxResults`.
 */
export function expandShellBraces(input: string, maxResults = 64): BraceExpansionResult {
  if (!input.includes('{') || !input.includes('}')) {
    return { values: [input], truncated: false };
  }
  let truncated = false;
  const expandOne = (text: string, depth: number): string[] => {
    if (depth > 8 || truncated) {
      truncated = true;
      return [text];
    }
    // Find the first expandable `{...}` (skipping `${...}`).
    for (let i = 0; i < text.length; i += 1) {
      if (text[i] === '\\' && i + 1 < text.length) {
        i += 1;
        continue;
      }
      if (text[i] !== '{' || (i > 0 && text[i - 1] === '$')) continue;
      let braceDepth = 1;
      let j = i + 1;
      const parts: string[] = [];
      let partStart = i + 1;
      while (j < text.length && braceDepth > 0) {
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
      let alternatives: readonly string[] | null = null;
      if (parts.length > 1) {
        alternatives = parts;
      } else {
        const seq = expandBraceSequence(parts[0] ?? '', maxResults);
        if (seq) {
          if (seq.truncated) {
            truncated = true;
            return [text];
          }
          alternatives = seq.items;
        }
      }
      if (!alternatives) continue;
      const prefix = text.slice(0, i);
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
    return [text];
  };
  const values = expandOne(input, 0);
  return { values, truncated };
}

/**
 * Test whether a POSIX shell glob pattern (`*`, `?`, `[...]`, `[!...]`) can match `target`.
 * `*` and `?` do not match `/`. Caps pattern length to avoid regex complexity issues.
 */
export function shellGlobMatches(pattern: string, target: string): boolean {
  if (pattern === target) return true;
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
      let j = i + 1;
      if (j < pattern.length && (pattern[j] === '!' || pattern[j] === '^')) j += 1;
      if (j < pattern.length && pattern[j] === ']') j += 1;
      while (j < pattern.length && pattern[j] !== ']') j += 1;
      if (j < pattern.length && pattern[j] === ']') {
        let cls = pattern.slice(i + 1, j);
        if (cls.startsWith('!')) cls = `^${cls.slice(1)}`;
        // Escape backslashes inside character class
        cls = cls.replace(/\\/g, '\\\\');
        rx += `[${cls}]`;
        i = j;
      } else {
        rx += '\\[';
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
    return false;
  }
}

export interface ShellWord {
  /** Raw source slice as written in the command string. */
  readonly raw: string;
  /** Unquoted / ANSI-C-decoded string representation. */
  readonly value: string;
  /** True when the shell builds this word dynamically via `$VAR`, `${...}`, `$(...)`, or backticks. */
  readonly built: boolean;
  /** Extracted nested command substitution bodies (`$(...)` and `` `...` ``) inside this word. */
  readonly substitutions: readonly string[];
  /** True when nested expansion extraction hit the recursion depth cap (must fail closed). */
  readonly truncated?: boolean | undefined;
  /** True when the word contains an unquoted shell glob character (`*`, `?`, `[`) excluding bare `[`/`[[`. */
  readonly hasUnquotedGlob?: boolean | undefined;
  /** True when the word contains an unquoted bash brace expansion (`{a,b}` or `{x..y}`). */
  readonly hasUnquotedBrace?: boolean | undefined;
  /** Raw unquoted here-document bodies attached to a `<<EOF` / `<<-EOF` delimiter token. */
  readonly heredocBodies?: readonly string[] | undefined;
}

export type ShellToken =
  | { readonly kind: 'word'; readonly word: ShellWord }
  | { readonly kind: 'op'; readonly op: string };

/**
 * Unquote a single raw shell word, preserving whether the shell builds it dynamically
 * (`$VAR`, `${...}`, `$(...)`, backticks) and extracting embedded command substitution bodies.
 */
export function parseShellWord(raw: string): ShellWord {
  let value = '';
  let built = false;
  let hasUnquotedGlob = false;
  let hasUnquotedBrace = false;
  const substitutions: string[] = [];
  const overflow = { truncated: false };
  let i = 0;

  while (i < raw.length) {
    const cont = lineContinuationLength(raw, i);
    if (cont > 0) {
      i += cont;
      continue;
    }
    const ch = raw[i]!;
    if (ch === '\\' && i + 1 < raw.length) {
      value += raw[i + 1]!;
      i += 2;
      continue;
    }
    if (ch === '$') {
      const afterDollar = skipLineContinuations(raw, i + 1);
      const nextCh = raw[afterDollar];
      if (nextCh === '$') {
        built = true;
        value += '$$';
        i = afterDollar + 1;
        continue;
      }
      if (nextCh === "'") {
        const close = findAnsiCQuoteClose(raw, afterDollar + 1);
        if (close >= 0) {
          value += decodeAnsiCBody(raw.slice(afterDollar + 1, close));
          i = close + 1;
          continue;
        }
      }
      // Bash locale translation string `$"..."`: behaves like `"..."` (strips leading `$`).
      if (nextCh === '"') {
        i = afterDollar;
        continue;
      }
      if (nextCh === '(') {
        const afterOpen = skipLineContinuations(raw, afterDollar + 1);
        if (raw[afterOpen] === '(') {
          const close = findArithmeticParenClose(raw, afterDollar);
          if (close >= 0) {
            let firstClose = close - 1;
            while (firstClose > afterOpen && raw[firstClose] !== ')') firstClose -= 1;
            built = true;
            // Inside `$((...))`, single quotes do NOT suppress `$(...)`/backtick expansion.
            extractEmbeddedSubstitutions(raw.slice(afterOpen + 1, firstClose), substitutions, 0, false, overflow);
            value += raw.slice(i, close + 1);
            i = close + 1;
            continue;
          }
        }
        const close = findBalancedParenClose(raw, afterDollar);
        if (close >= 0) {
          built = true;
          const body = raw.slice(afterDollar + 1, close);
          if (body.trim()) substitutions.push(body);
          value += raw.slice(i, close + 1);
          i = close + 1;
          continue;
        }
        built = true;
        overflow.truncated = true;
      }
      if (nextCh === '{') {
        const close = findParamExpansionClose(raw, afterDollar);
        if (close >= 0) {
          built = true;
          const paramBody = raw.slice(afterDollar + 1, close);
          extractEmbeddedSubstitutions(paramBody, substitutions, 0, true, overflow);
          for (const arithSlice of extractParamArithmeticSlices(paramBody)) {
            // Bash evaluates array subscripts & substring offsets after quote removal, so single quotes do not suppress `$(...)`.
            extractEmbeddedSubstitutions(arithSlice, substitutions, 0, false, overflow);
          }
          value += raw.slice(i, close + 1);
          i = close + 1;
          continue;
        }
        built = true;
        overflow.truncated = true;
      }
      if (nextCh !== undefined && /[A-Za-z0-9_@*#?$!-]/.test(nextCh)) {
        built = true;
      }
    }
    if (ch === "'") {
      const close = raw.indexOf("'", i + 1);
      if (close >= 0) {
        value += raw.slice(i + 1, close);
        i = close + 1;
        continue;
      }
      value += raw.slice(i + 1);
      break;
    }
    if (ch === '"') {
      i += 1;
      while (i < raw.length && raw[i] !== '"') {
        const dcont = lineContinuationLength(raw, i);
        if (dcont > 0) {
          i += dcont;
          continue;
        }
        const dch = raw[i]!;
        if (dch === '\\' && i + 1 < raw.length) {
          const next = raw[i + 1]!;
          if (next === '$' || next === '`' || next === '"' || next === '\\') {
            value += next;
          } else {
            value += `\\${next}`;
          }
          i += 2;
          continue;
        }
        if (dch === '$') {
          const afterDollar = skipLineContinuations(raw, i + 1);
          const nextCh = raw[afterDollar];
          if (nextCh === '$') {
            built = true;
            value += '$$';
            i = afterDollar + 1;
            continue;
          }
          if (nextCh === '(') {
            const afterOpen = skipLineContinuations(raw, afterDollar + 1);
            if (raw[afterOpen] === '(') {
              const close = findArithmeticParenClose(raw, afterDollar);
              if (close >= 0) {
                let firstClose = close - 1;
                while (firstClose > afterOpen && raw[firstClose] !== ')') firstClose -= 1;
                built = true;
                extractEmbeddedSubstitutions(raw.slice(afterOpen + 1, firstClose), substitutions, 0, false, overflow);
                value += raw.slice(i, close + 1);
                i = close + 1;
                continue;
              }
            }
            const close = findBalancedParenClose(raw, afterDollar);
            if (close >= 0) {
              built = true;
              const body = raw.slice(afterDollar + 1, close);
              if (body.trim()) substitutions.push(body);
              value += raw.slice(i, close + 1);
              i = close + 1;
              continue;
            }
            built = true;
            overflow.truncated = true;
          }
          if (nextCh === '{') {
            const close = findParamExpansionClose(raw, afterDollar, true);
            if (close >= 0) {
              built = true;
              // Inside double-quoted `"${...}"`, single quotes do NOT suppress `$(...)`/backticks.
              const paramBody = raw.slice(afterDollar + 1, close);
              extractEmbeddedSubstitutions(paramBody, substitutions, 0, false, overflow);
              for (const arithSlice of extractParamArithmeticSlices(paramBody, 0, true)) {
                extractEmbeddedSubstitutions(arithSlice, substitutions, 0, false, overflow);
              }
              value += raw.slice(i, close + 1);
              i = close + 1;
              continue;
            }
            built = true;
            overflow.truncated = true;
          }
          if (nextCh !== undefined && /[A-Za-z0-9_@*#?$!-]/.test(nextCh)) {
            built = true;
          }
        }
        if (dch === '`') {
          const close = findBacktickClose(raw, i + 1);
          if (close >= 0) {
            built = true;
            const body = unescapeBacktickBody(raw.slice(i + 1, close), true);
            if (body.trim()) substitutions.push(body);
            value += raw.slice(i, close + 1);
            i = close + 1;
            continue;
          }
        }
        value += dch;
        i += 1;
      }
      if (i < raw.length && raw[i] === '"') i += 1;
      continue;
    }
    if (ch === '<' || ch === '>') {
      const afterDir = skipLineContinuations(raw, i + 1);
      if (raw[afterDir] === '(') {
        const close = findBalancedParenClose(raw, afterDir);
        if (close >= 0) {
          built = true;
          const body = raw.slice(afterDir + 1, close);
          if (body.trim()) substitutions.push(body);
          value += raw.slice(i, close + 1);
          i = close + 1;
          continue;
        }
        built = true;
        overflow.truncated = true;
      }
    }
    if (ch === '`') {
      const close = findBacktickClose(raw, i + 1);
      if (close >= 0) {
        built = true;
        const body = unescapeBacktickBody(raw.slice(i + 1, close), false);
        if (body.trim()) substitutions.push(body);
        value += raw.slice(i, close + 1);
        i = close + 1;
        continue;
      }
    }
    if (ch === '*' || ch === '?' || (ch === '[' && raw.indexOf(']', i + 1) >= 0)) {
      hasUnquotedGlob = true;
    } else if ((ch === '@' || ch === '+' || ch === '!') && raw[skipLineContinuations(raw, i + 1)] === '(') {
      hasUnquotedGlob = true;
    } else if (ch === '{' && hasUnquotedBraceExpansionAt(raw, i)) {
      hasUnquotedBrace = true;
    }
    value += ch;
    i += 1;
  }

  // Compound array literal `NAME=([expr]=val)` / `NAME+=([expr]=val)`:
  // Bash evaluates `[expr]` in arithmetic context after quote removal (single quotes do not suppress `$(...)`).
  const eqMatch = /^([A-Za-z_][A-Za-z0-9_]*)\+?=\(/.exec(raw.replace(/\\\r?\n/g, ''));
  if (eqMatch) {
    const rawEq = raw.indexOf('=');
    if (rawEq >= 0) {
      for (const sub of extractCompoundArraySubscripts(raw.slice(rawEq + 1))) {
        extractEmbeddedSubstitutions(sub, substitutions, 0, false, overflow);
      }
    }
  }

  const effectiveGlob = hasUnquotedGlob && raw !== '[' && raw !== '[[' && !isEnvAssignmentToken(raw);
  return {
    raw,
    value,
    built,
    substitutions,
    ...(overflow.truncated ? { truncated: true } : {}),
    ...(effectiveGlob ? { hasUnquotedGlob: true } : {}),
    ...(hasUnquotedBrace ? { hasUnquotedBrace: true } : {}),
  };
}

const MULTI_CHAR_OPS = ['&&', '||', ';;', ';&', ';;&', '|&', '<<-', '<<<', '&>>', '>>', '<<', '<>', '>|', '>&', '<&', '&>'] as const;

/**
 * POSIX/bash line-continuation removal: outside single quotes (`'...'` and `$'...'`) and `#` comments,
 * unescaped `\\\n` / `\\\r\n` is removed BEFORE tokenization and expansion recognition (`X\\\n=1`,
 * `"$\\\n(...)"`, `$\\\n'...'`, `<\\\n(...)`, `cop\\\nroc`).
 *
 * Uses nested recursion for `"..."`, `$(...)`, `$((...))`, `${...}`, and `` `...` `` so inner quotes
 * inside `"$(echo "'")"` or `"${x:-"'"}"` never flip outer quote state, tracks an explicit
 * `unpairedDollar` flag so `\$'a\'` and `$$'a\'` are never misread as ANSI-C `$'...'`, and checks
 * `#` comment boundaries against the stripped output buffer `out`.
 */
function stripLineContinuationsOutsideSingleQuotes(
  input: string,
  inDouble = false,
  depth = 0,
  overflow?: { truncated: boolean },
): string {
  if (depth > 32) {
    if (overflow) overflow.truncated = true;
    return input;
  }
  if (!input.includes('\\\n')) return input;
  let out = '';
  let i = 0;
  let unpairedDollar = false;
  let suppressHeredocUntil = -1;
  let atAssignmentPos = !inDouble && depth === 0;
  let afterRedirectOp = false;
  let currentWord = '';
  const pendingHeredocs: Array<{ readonly delimiter: string; readonly stripTabs: boolean }> = [];
  const flushStripWord = (): void => {
    if (!currentWord) return;
    if (afterRedirectOp) {
      afterRedirectOp = false;
    } else if (atAssignmentPos) {
      atAssignmentPos = isEnvAssignmentToken(currentWord) || ASSIGNMENT_START_KEYWORDS.has(currentWord);
    }
    currentWord = '';
  };
  while (i < input.length) {
    if (suppressHeredocUntil >= 0 && i > suppressHeredocUntil) {
      suppressHeredocUntil = -1;
    }
    const ch = input[i]!;
    if (!inDouble && depth === 0 && ch === '\n' && pendingHeredocs.length > 0) {
      flushStripWord();
      atAssignmentPos = true;
      afterRedirectOp = false;
      out += '\n';
      i += 1;
      unpairedDollar = false;
      const queued = pendingHeredocs.splice(0, pendingHeredocs.length);
      for (const hd of queued) {
        while (i < input.length) {
          const nl = input.indexOf('\n', i);
          const lineEnd = nl >= 0 ? nl : input.length;
          const rawLine = input.slice(i, lineEnd);
          const candidate = hd.stripTabs ? rawLine.replace(/^\t+/, '') : rawLine;
          out += `${rawLine}${nl >= 0 ? '\n' : ''}`;
          i = nl >= 0 ? nl + 1 : input.length;
          if (candidate === hd.delimiter) break;
        }
      }
      continue;
    }
    if (
      !inDouble
      && depth === 0
      && atAssignmentPos
      && !afterRedirectOp
      && currentWord.length === 0
      && /[A-Za-z_]/.test(ch)
    ) {
      let identEnd = i;
      let identStr = '';
      while (identEnd < input.length) {
        const icont = lineContinuationLength(input, identEnd);
        if (icont > 0) { identEnd += icont; continue; }
        const ich = input[identEnd]!;
        if (/[A-Za-z0-9_]/.test(ich)) {
          identStr += ich;
          identEnd += 1;
        } else {
          break;
        }
      }
      if (input[identEnd] === '[') {
        const subClose = findArrayAssignmentSubscriptClose(input, identEnd);
        if (bracketScanBudgetExceeded && overflow) overflow.truncated = true;
        if (subClose >= 0) {
          const innerSub = input.slice(identEnd + 1, subClose);
          const strippedInner = stripLineContinuationsOutsideSingleQuotes(innerSub, false, depth + 1, overflow);
          out += `${identStr}[${strippedInner}]`;
          currentWord = `${identStr}[0]`;
          i = subClose + 1;
          unpairedDollar = false;
          continue;
        }
      }
    }
    if (!inDouble && depth === 0 && suppressHeredocUntil < 0 && ch === '<') {
      const next1 = skipLineContinuations(input, i + 1);
      if (input[next1] === '<') {
        flushStripWord();
        afterRedirectOp = false;
        const next2 = skipLineContinuations(input, next1 + 1);
        if (input[next2] === '<') {
          out += '<<<';
          afterRedirectOp = true;
          i = next2 + 1;
          unpairedDollar = false;
          continue;
        }
        const stripTabs = input[next2] === '-';
        const afterOp = stripTabs ? next2 + 1 : next1 + 1;
        let j = afterOp;
        while (j < input.length) {
          const wcont = lineContinuationLength(input, j);
          if (wcont > 0) { j += wcont; continue; }
          if (input[j] === ' ' || input[j] === '\t') { j += 1; continue; }
          break;
        }
        const hadSpace = j > afterOp && (input[afterOp] === ' ' || input[afterOp] === '\t' || input.slice(afterOp, j).includes(' ') || input.slice(afterOp, j).includes('\t'));
        let delimOut = '';
        let delimUnpairedDollar = false;
        while (j < input.length) {
          const dcont = lineContinuationLength(input, j);
          if (dcont > 0) { j += dcont; continue; }
          const dch = input[j]!;
          if (/[\s;&|()<>]/.test(dch)) break;
          if (dch === '\\' && j + 1 < input.length) {
            delimOut += input.slice(j, j + 2);
            j += 2;
            delimUnpairedDollar = false;
            continue;
          }
          if (dch === "'") {
            const c = delimUnpairedDollar
              ? findAnsiCQuoteClose(input, j + 1)
              : input.indexOf("'", j + 1);
            const end = c >= 0 ? c + 1 : input.length;
            delimOut += input.slice(j, end);
            j = end;
            delimUnpairedDollar = false;
            continue;
          }
          if (dch === '"') {
            delimOut += '"';
            j += 1;
            delimUnpairedDollar = false;
            while (j < input.length && input[j] !== '"') {
              const qcont = lineContinuationLength(input, j);
              if (qcont > 0) { j += qcont; continue; }
              if (input[j] === '\\' && j + 1 < input.length) {
                delimOut += input.slice(j, j + 2);
                j += 2;
              } else {
                delimOut += input[j]!;
                j += 1;
              }
            }
            if (j < input.length) {
              delimOut += '"';
              j += 1;
            }
            continue;
          }
          delimOut += dch;
          delimUnpairedDollar = dch === '$' ? !delimUnpairedDollar : false;
          j += 1;
        }
        if (delimOut.length > 0) {
          const parsedDelim = parseShellWord(delimOut);
          pendingHeredocs.push({ delimiter: parsedDelim.value, stripTabs });
        }
        out += `${stripTabs ? '<<-' : '<<'}${hadSpace ? ' ' : ''}${delimOut}`;
        i = j;
        unpairedDollar = false;
        continue;
      }
    }
    if (!inDouble && depth === 0) {
      if (ch === ' ' || ch === '\t') {
        flushStripWord();
      } else if (ch === '\n' || ch === ';' || ch === '&' || ch === '|' || ch === '(' || ch === ')') {
        flushStripWord();
        afterRedirectOp = false;
        atAssignmentPos = ch !== ')';
      } else if ((ch === '<' || ch === '>') && input[skipLineContinuations(input, i + 1)] !== '(') {
        flushStripWord();
        afterRedirectOp = true;
      }
    }
    if (
      !inDouble
      && ch === '#'
      && (out.length === 0 || /[ \t;&|()\n]/.test(out[out.length - 1]!))
    ) {
      const nl = input.indexOf('\n', i);
      if (nl < 0) {
        out += input.slice(i);
        break;
      }
      out += input.slice(i, nl);
      i = nl;
      unpairedDollar = false;
      continue;
    }
    const cont = lineContinuationLength(input, i);
    if (cont > 0) {
      // Preserve `unpairedDollar` across stripped `\\\r?\n` so `$\\\n'...'` and `$\\\n(...)` still match!
      i += cont;
      continue;
    }
    if (ch === '\\' && i + 1 < input.length) {
      out += input.slice(i, i + 2);
      if (!inDouble && depth === 0) currentWord += input.slice(i, i + 2);
      i += 2;
      unpairedDollar = false;
      continue;
    }
    if (!inDouble && ch === "'") {
      const close = unpairedDollar
        ? findAnsiCQuoteClose(input, i + 1)
        : input.indexOf("'", i + 1);
      const end = close >= 0 ? close + 1 : input.length;
      out += input.slice(i, end);
      if (depth === 0) currentWord += input.slice(i, end);
      i = end;
      unpairedDollar = false;
      continue;
    }
    if (!inDouble && !unpairedDollar && depth === 0 && ch === '(') {
      const nextAfterCont = skipLineContinuations(input, i + 1);
      if (input[nextAfterCont] === '(') {
        const close = findArithmeticParenClose(input, i);
        if (close >= 0) {
          let firstClose = close - 1;
          while (firstClose > nextAfterCont && input[firstClose] !== ')') firstClose -= 1;
          const inner = input.slice(nextAfterCont + 1, firstClose);
          out += `((${stripLineContinuationsOutsideSingleQuotes(inner, false, depth + 1, overflow)}))`;
          i = close + 1;
          continue;
        } else {
          if (arithScanBudgetExceeded && overflow) {
            overflow.truncated = true;
          }
          if (suppressHeredocUntil < input.length) {
            const innerClose = findBalancedParenClose(input, nextAfterCont);
            if (balancedScanBudgetExceeded && overflow) overflow.truncated = true;
            suppressHeredocUntil = Math.max(suppressHeredocUntil, innerClose >= 0 ? innerClose : input.length);
          }
        }
      }
    }
    if (unpairedDollar && ch === '(') {
      unpairedDollar = false;
      const close = findDollarParenClose(input, i);
      if (close >= 0) {
        const nextAfterCont = skipLineContinuations(input, i + 1);
        if (input[nextAfterCont] === '(' && arithCloseMemo.get(i) === close) {
          let firstClose = close - 1;
          while (firstClose > nextAfterCont && input[firstClose] !== ')') firstClose -= 1;
          const inner = input.slice(nextAfterCont + 1, firstClose);
          out += `((${stripLineContinuationsOutsideSingleQuotes(inner, false, depth + 1, overflow)}))`;
        } else {
          const inner = input.slice(i + 1, close);
          out += `(${stripLineContinuationsOutsideSingleQuotes(inner, false, depth + 1, overflow)})`;
        }
        i = close + 1;
        continue;
      }
    }
    if (unpairedDollar && ch === '{') {
      unpairedDollar = false;
      const close = findParamExpansionClose(input, i, inDouble);
      if (close >= 0) {
        const inner = input.slice(i + 1, close);
        out += `{${stripLineContinuationsOutsideSingleQuotes(inner, inDouble, depth + 1, overflow)}}`;
        i = close + 1;
        continue;
      }
    }
    if (ch === '`') {
      unpairedDollar = false;
      const close = findBacktickClose(input, i + 1);
      if (close >= 0) {
        const inner = input.slice(i + 1, close);
        out += `\`${stripLineContinuationsOutsideSingleQuotes(inner, false, depth + 1, overflow)}\``;
        i = close + 1;
        continue;
      }
    }
    if (!inDouble && ch === '"') {
      unpairedDollar = false;
      // Scan matching double-quoted span with nested expansion awareness
      let j = i + 1;
      let dqUnpairedDollar = false;
      let dqOut = '"';
      while (j < input.length) {
        const dcont = lineContinuationLength(input, j);
        if (dcont > 0) {
          j += dcont;
          continue;
        }
        const dch = input[j]!;
        if (dch === '\\' && j + 1 < input.length) {
          dqOut += input.slice(j, j + 2);
          j += 2;
          dqUnpairedDollar = false;
          continue;
        }
        if (dch === '"') {
          dqOut += '"';
          j += 1;
          break;
        }
        if (dqUnpairedDollar && dch === '(') {
          dqUnpairedDollar = false;
          const close = findDollarParenClose(input, j);
          if (close >= 0) {
            const nextAfter = skipLineContinuations(input, j + 1);
            if (input[nextAfter] === '(' && arithCloseMemo.get(j) === close) {
              let firstClose = close - 1;
              while (firstClose > nextAfter && input[firstClose] !== ')') firstClose -= 1;
              dqOut += `((${stripLineContinuationsOutsideSingleQuotes(input.slice(nextAfter + 1, firstClose), false, depth + 1, overflow)}))`;
            } else {
              dqOut += `(${stripLineContinuationsOutsideSingleQuotes(input.slice(j + 1, close), false, depth + 1, overflow)})`;
            }
            j = close + 1;
            continue;
          }
        }
        if (dqUnpairedDollar && dch === '{') {
          dqUnpairedDollar = false;
          const close = findParamExpansionClose(input, j, true);
          if (close >= 0) {
            dqOut += `{${stripLineContinuationsOutsideSingleQuotes(input.slice(j + 1, close), true, depth + 1, overflow)}}`;
            j = close + 1;
            continue;
          }
        }
        if (dch === '`') {
          dqUnpairedDollar = false;
          const close = findBacktickClose(input, j + 1);
          if (close >= 0) {
            dqOut += `\`${stripLineContinuationsOutsideSingleQuotes(input.slice(j + 1, close), false, depth + 1, overflow)}\``;
            j = close + 1;
            continue;
          }
        }
        dqOut += dch;
        dqUnpairedDollar = dch === '$' ? !dqUnpairedDollar : false;
        j += 1;
      }
      out += dqOut;
      if (depth === 0) currentWord += dqOut;
      i = j;
      continue;
    }
    if (inDouble && ch === '"') {
      // Nested double-quoted string inside `"${...}"` (e.g. `"${x:-"'"}"`): scan inner `"..."` without exiting outer double quotes
      unpairedDollar = false;
      let j = i + 1;
      let innerOut = '"';
      while (j < input.length) {
        const dcont = lineContinuationLength(input, j);
        if (dcont > 0) { j += dcont; continue; }
        const dch = input[j]!;
        if (dch === '\\' && j + 1 < input.length) {
          innerOut += input.slice(j, j + 2);
          j += 2;
          continue;
        }
        innerOut += dch;
        j += 1;
        if (dch === '"') break;
      }
      out += innerOut;
      i = j;
      continue;
    }
    out += ch;
    if (!inDouble && depth === 0 && !/[\s;&|()<>]/.test(ch)) {
      currentWord += ch;
    }
    unpairedDollar = ch === '$' ? !unpairedDollar : false;
    i += 1;
  }
  if (overflow && (arithScanBudgetExceeded || balancedScanBudgetExceeded || bracketScanBudgetExceeded || paramScanBudgetExceeded)) {
    overflow.truncated = true;
  }
  return out;
}

interface PendingHeredoc {
  readonly delimiter: string;
  readonly stripTabs: boolean;
  readonly quoted: boolean;
  readonly targetTokenIndex: number;
}

/**
 * Consume pending POSIX here-document bodies starting immediately after `\n`.
 * Returns the new scan index, extracted bodies (aligned 1:1 with `pending`), and whether any heredoc hit EOF without its delimiter.
 */
function consumePendingHeredocs(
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

/**
 * Tokenize a POSIX shell script/command into operator and word tokens (bounded by `maxTokens`).
 */
export function tokenizeShell(
  rawInput: string,
  maxTokens = 8_192,
): { readonly tokens: readonly ShellToken[]; readonly truncated: boolean } {
  const stripOverflow = { truncated: false };
  const input = stripLineContinuationsOutsideSingleQuotes(rawInput, false, 0, stripOverflow);
  const tokens: ShellToken[] = [];
  const pendingHeredocs: PendingHeredoc[] = [];
  let awaitingHeredocOp: '<<' | '<<-' | undefined;
  let atAssignmentPos = true;
  let prevWasRedirect = false;
  let arithCloseIndex = -1;
  let suppressHeredocUntil = -1;
  let i = 0;
  let truncated = stripOverflow.truncated;

  const pushToken = (tok: ShellToken): boolean => {
    if (tokens.length >= maxTokens) {
      truncated = true;
      return false;
    }
    if (tok.kind === 'word' && tok.word.truncated) {
      truncated = true;
    }
    tokens.push(tok);
    if (tok.kind === 'op') {
      if (
        tok.op === '\n'
        || tok.op === ';'
        || tok.op === '&&'
        || tok.op === '||'
        || tok.op === '&'
        || tok.op === '|'
        || tok.op === '|&'
        || tok.op === '('
        || tok.op === ';;'
        || tok.op === ';&'
        || tok.op === ';;&'
      ) {
        atAssignmentPos = true;
        prevWasRedirect = false;
      } else if (tok.op === ')') {
        atAssignmentPos = false;
        prevWasRedirect = false;
      } else if (isStandaloneRedirectOperator(tok.op)) {
        prevWasRedirect = true;
      }
    } else {
      if (prevWasRedirect) {
        prevWasRedirect = false;
      } else if (atAssignmentPos) {
        const keepAssign =
          isEnvAssignmentToken(tok.word.raw)
          || (!tok.word.built && !/['"\\]/.test(tok.word.raw) && ASSIGNMENT_START_KEYWORDS.has(tok.word.value));
        atAssignmentPos = keepAssign;
      }
    }
    return true;
  };

  while (i < input.length) {
    // Skip horizontal whitespace and line continuations
    while (i < input.length) {
      const cont = lineContinuationLength(input, i);
      if (cont > 0) {
        i += cont;
        continue;
      }
      const ch = input[i]!;
      if (ch === ' ' || ch === '\t') {
        i += 1;
        continue;
      }
      break;
    }
    if (i >= input.length) break;

    if (arithCloseIndex >= 0 && i > arithCloseIndex) {
      arithCloseIndex = -1;
    }
    if (suppressHeredocUntil >= 0 && i > suppressHeredocUntil) {
      suppressHeredocUntil = -1;
    }

    const ch = input[i]!;

    // Comment to end of line
    if (ch === '#') {
      const nl = input.indexOf('\n', i);
      if (nl < 0) break;
      i = nl;
      continue;
    }

    // Newline separator (+ consume any queued POSIX here-document bodies starting on the next line)
    if (ch === '\n') {
      awaitingHeredocOp = undefined;
      if (!pushToken({ kind: 'op', op: '\n' })) break;
      i += 1;
      if (pendingHeredocs.length > 0) {
        const queued = pendingHeredocs.splice(0, pendingHeredocs.length);
        const consumed = consumePendingHeredocs(input, i, queued);
        i = consumed.nextIndex;
        if (consumed.unterminated) truncated = true;
        for (let hi = 0; hi < queued.length; hi += 1) {
          const hd = queued[hi]!;
          const body = consumed.bodies[hi] ?? '';
          if (!hd.quoted && body.length > 0) {
            const targetTok = tokens[hd.targetTokenIndex];
            if (targetTok?.kind === 'word') {
              const extraSubs: string[] = [];
              const overflow = { truncated: false };
              extractUnquotedHeredocSubstitutions(body, extraSubs, overflow);
              if (overflow.truncated) truncated = true;
              tokens[hd.targetTokenIndex] = {
                kind: 'word',
                word: {
                  ...targetTok.word,
                  substitutions: extraSubs.length > 0
                    ? [...targetTok.word.substitutions, ...extraSubs]
                    : targetTok.word.substitutions,
                  heredocBodies: [...(targetTok.word.heredocBodies ?? []), body],
                },
              };
            }
          }
        }
      }
      continue;
    }

    // Check fd-prefixed redirections (`2>&1`, `0<file`, `2>>log`, `0<<EOF`)
    // and Bash 4.1+ named file-descriptor redirections (`{fd}>file`, `{arr[0]}<file`, `{fd}>&-`).
    const fdMatch = /^(\d+|\{[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]\r\n]+\])?\})(<<-|<<<|>>|<<|<>|>\||>&|<&|>|<)/.exec(input.slice(i));
    if (fdMatch) {
      if (!pushToken({ kind: 'op', op: fdMatch[0] })) break;
      const redirKind = fdMatch[2];
      awaitingHeredocOp = arithCloseIndex < 0 && suppressHeredocUntil < 0 && (redirKind === '<<' || redirKind === '<<-') ? redirKind : undefined;
      i += fdMatch[0].length;
      continue;
    }

    // Multi-char operators
    let matchedOp: string | undefined;
    for (const op of MULTI_CHAR_OPS) {
      if (input.startsWith(op, i)) {
        matchedOp = op;
        break;
      }
    }
    if (matchedOp) {
      if (!pushToken({ kind: 'op', op: matchedOp })) break;
      awaitingHeredocOp = arithCloseIndex < 0 && suppressHeredocUntil < 0 && (matchedOp === '<<' || matchedOp === '<<-') ? matchedOp : undefined;
      i += matchedOp.length;
      continue;
    }

    // Process substitution `<(...)` / `>(...)` is a word expanding to `/dev/fd/N` with an embedded command
    if ((ch === '<' || ch === '>') && input[i + 1] === '(') {
      awaitingHeredocOp = undefined;
      const close = findBalancedParenClose(input, i + 1);
      if (close < 0) truncated = true;
      const end = close >= 0 ? close + 1 : input.length;
      if (!pushToken({ kind: 'word', word: parseShellWord(input.slice(i, end)) })) break;
      i = end;
      continue;
    }

    // Single-char operators
    if (ch === ';' || ch === '|' || ch === '&' || ch === '(' || ch === ')' || ch === '<' || ch === '>') {
      awaitingHeredocOp = undefined;
      if (arithCloseIndex < 0 && ch === '(' && input[i + 1] === '(') {
        const close = findArithmeticParenClose(input, i);
        if (close >= 0) arithCloseIndex = close;
        else {
          if (arithScanBudgetExceeded) truncated = true;
          // Bash `parse_dparen` rolls back nested subshells `(( ... ) ...)` and does NOT consume
          // heredoc bodies inside the inner `(` at newlines; suppress heredoc swallowing until inner `)` closes.
          if (suppressHeredocUntil < input.length) {
            const innerClose = findBalancedParenClose(input, i + 1);
            if (balancedScanBudgetExceeded) truncated = true;
            suppressHeredocUntil = Math.max(suppressHeredocUntil, innerClose >= 0 ? innerClose : input.length);
          }
        }
      }
      if (!pushToken({ kind: 'op', op: ch })) break;
      i += 1;
      continue;
    }

    // Word accumulation
    const wordStart = i;
    let lastUnquotedChar = '';
    while (i < input.length) {
      const cont = lineContinuationLength(input, i);
      if (cont > 0) {
        i += cont;
        continue;
      }
      const wch = input[i]!;
      if (wch === '<' || wch === '>') {
        const afterDir = skipLineContinuations(input, i + 1);
        if (input[afterDir] === '(') {
          const close = findBalancedParenClose(input, afterDir);
          if (close < 0) { truncated = true; i = input.length; } else { i = close + 1; }
          lastUnquotedChar = '';
          continue;
        }
      }
      // Array-element assignment `NAME[expr]=val` / `NAME[expr]+=val` (e.g. `a[1<<2]=1`):
      // In assignment position, bash parses balanced `[...]` as part of the word, NOT a `<<` heredoc!
      if (wch === '[' && atAssignmentPos && !prevWasRedirect && !awaitingHeredocOp) {
        const prefix = input.slice(wordStart, i).replace(/\\\n/g, '');
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(prefix)) {
          const subClose = findArrayAssignmentSubscriptClose(input, i);
          if (bracketScanBudgetExceeded) truncated = true;
          if (subClose >= 0) {
            i = subClose + 1;
            lastUnquotedChar = '';
            continue;
          }
        }
      }
      // Array-literal assignment `NAME=(...)` / `NAME+=(...)` is a single compound assignment word in bash.
      if (wch === '(') {
        const prefix = input.slice(wordStart, i).replace(/\\\n/g, '');
        if (/^[A-Za-z_][A-Za-z0-9_]*\+?=$/.test(prefix)) {
          const arrClose = findArrayLiteralClose(input, i);
          if (arrClose < 0) { truncated = true; i = input.length; break; }
          i = arrClose + 1;
          lastUnquotedChar = '';
          continue;
        }
        // Bash extglob operators `@(...)`, `+(...)`, `*(...)`, `?(...)`, `!(...)` inside words
        // (outside arithmetic `(( ... ))`, and preserving standalone command-start `!(cmd)` negated subshells).
        if (
          arithCloseIndex < 0
          && (
            lastUnquotedChar === '@'
            || lastUnquotedChar === '+'
            || lastUnquotedChar === '*'
            || lastUnquotedChar === '?'
            || (lastUnquotedChar === '!' && (!atAssignmentPos || i - wordStart > 1))
          )
        ) {
          const extClose = findExtglobParenClose(input, i);
          if (extClose < 0) { truncated = true; i = input.length; break; }
          i = extClose + 1;
          lastUnquotedChar = '';
          continue;
        }
      }
      if (
        wch === ' '
        || wch === '\t'
        || wch === '\n'
        || wch === ';'
        || wch === '|'
        || wch === '&'
        || wch === '('
        || wch === ')'
        || wch === '<'
        || wch === '>'
      ) {
        break;
      }
      if (wch === '\\' && i + 1 < input.length) {
        i += 2;
        lastUnquotedChar = '';
        continue;
      }
      if (wch === '$') {
        const afterDollar = skipLineContinuations(input, i + 1);
        const nextCh = input[afterDollar];
        if (nextCh === '$') {
          i = afterDollar + 1;
          lastUnquotedChar = '';
          continue;
        }
        if (nextCh === "'") {
          const close = findAnsiCQuoteClose(input, afterDollar + 1);
          if (close < 0) { truncated = true; i = input.length; } else { i = close + 1; }
          lastUnquotedChar = '';
          continue;
        }
        if (nextCh === '(') {
          const close = findDollarParenClose(input, afterDollar);
          if (close < 0) { truncated = true; i = input.length; } else { i = close + 1; }
          lastUnquotedChar = '';
          continue;
        }
        if (nextCh === '{') {
          const close = findParamExpansionClose(input, afterDollar);
          if (close < 0) { truncated = true; i = input.length; } else { i = close + 1; }
          lastUnquotedChar = '';
          continue;
        }
      }
      if (wch === "'") {
        const close = input.indexOf("'", i + 1);
        if (close < 0) { truncated = true; i = input.length; } else { i = close + 1; }
        lastUnquotedChar = '';
        continue;
      }
      if (wch === '"') {
        i += 1;
        while (i < input.length && input[i] !== '"') {
          const dcont = lineContinuationLength(input, i);
          if (dcont > 0) {
            i += dcont;
            continue;
          }
          if (input[i] === '\\') i += 2;
          else if (input[i] === '$') {
            const afterDollar = skipLineContinuations(input, i + 1);
            const nextCh = input[afterDollar];
            if (nextCh === '$') {
              i = afterDollar + 1;
            } else if (nextCh === '(') {
              const close = findDollarParenClose(input, afterDollar);
              if (close < 0) { truncated = true; i = input.length; } else { i = close + 1; }
            } else if (nextCh === '{') {
              const close = findParamExpansionClose(input, afterDollar, true);
              if (close < 0) { truncated = true; i = input.length; } else { i = close + 1; }
            } else {
              i += 1;
            }
          } else if (input[i] === '`') {
            const close = findBacktickClose(input, i + 1);
            if (close < 0) { truncated = true; i = input.length; } else { i = close + 1; }
          } else {
            i += 1;
          }
        }
        if (i < input.length) i += 1;
        else truncated = true;
        lastUnquotedChar = '';
        continue;
      }
      if (wch === '`') {
        const close = findBacktickClose(input, i + 1);
        if (close < 0) { truncated = true; i = input.length; } else { i = close + 1; }
        lastUnquotedChar = '';
        continue;
      }
      lastUnquotedChar = wch;
      i += 1;
    }

    if (arithScanBudgetExceeded || balancedScanBudgetExceeded || bracketScanBudgetExceeded || paramScanBudgetExceeded) {
      truncated = true;
    }

    const rawWord = input.slice(wordStart, i);
    if (rawWord.length > 0) {
      const parsedWord = parseShellWord(rawWord);
      if (!pushToken({ kind: 'word', word: parsedWord })) break;
      if (awaitingHeredocOp) {
        if (hasDollarQuotedHeredocDelimiter(parsedWord.raw)) {
          // Bash decodes `<<$'EOF'`/`<<$"EOF"` to `EOF`, while POSIX `/bin/sh` (`dash`/`ash`)
          // keeps the literal `$` (`$EOF`). Fail closed on cross-shell heredoc delimiter differentials.
          truncated = true;
        }
        pendingHeredocs.push({
          delimiter: parsedWord.value,
          stripTabs: awaitingHeredocOp === '<<-',
          quoted: /['"\\]/.test(parsedWord.raw.replace(/\\\n/g, '')),
          targetTokenIndex: tokens.length - 1,
        });
      }
      awaitingHeredocOp = undefined;
    }
  }

  return { tokens, truncated };
}
