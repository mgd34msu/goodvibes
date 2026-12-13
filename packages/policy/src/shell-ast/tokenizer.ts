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

export function isStandaloneRedirectOperator(tok: string): boolean {
  const stripped = tok.replace(/^\d+/, '');
  return STANDALONE_REDIRECT_OPERATORS.has(stripped);
}

export function isEnvAssignmentToken(rawWord: string): boolean {
  const cleaned = rawWord.replace(/\\\r?\n/g, '');
  return /^[A-Za-z_][A-Za-z0-9_]*(?:\[[\s\S]*\])?\+?=/.test(cleaned);
}

export function lineContinuationLength(input: string, index: number): number {
  if (input[index] !== '\\') return 0;
  if (input[index + 1] === '\n') return 2;
  if (input[index + 1] === '\r' && input[index + 2] === '\n') return 3;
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
      case 'c': {
        if (i + 1 < body.length) {
          let ctrlCh = body[++i]!;
          if (ctrlCh === '\\' && i + 1 < body.length && body[i + 1] === '\\') {
            ctrlCh = body[++i]!;
          }
          out += String.fromCharCode(ctrlCh.charCodeAt(0) & 0x1f);
        } else {
          out += '\\c';
        }
        break;
      }
      case 'x': {
        const hex = /^[0-9a-fA-F]{1,2}/.exec(body.slice(i + 1))?.[0];
        if (hex) {
          out += String.fromCharCode(Number.parseInt(hex, 16));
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
          if (cp >= 0 && cp <= 0x10ffff) out += String.fromCodePoint(cp);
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
          out += String.fromCharCode(Number.parseInt(fullOct, 8) & 0xff);
          i += oct.length;
        } else {
          out += next;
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
let closeParensRemaining: Int32Array | null = null;
let arithScanSteps = 0;
let arithScanBudgetExceeded = false;
let parenScanDepth = 0;

function ensureParenMemo(input: string): void {
  if (memoInputRef !== input) {
    memoInputRef = input;
    arithCloseMemo = new Map<number, number>();
    balancedCloseMemo = new Map<number, number>();
    paramCloseMemo = new Map<number, number>();
    closeParensRemaining = null;
    arithScanSteps = 0;
    arithScanBudgetExceeded = false;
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
  if (parenScanDepth >= MAX_PAREN_SCAN_DEPTH) return -1;
  parenScanDepth += 1;
  try {
    let depth = 1;
    let i = openBraceIndex + 1;
    while (i < input.length) {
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
    if (ch === '(') {
      // Array literal assignment `a=(case x in a)` / `a+=(...)`: NOT a subshell command start!
      // Consume balanced array literal without pushing `caseDepthStack` so `(case x in a)` never desyncs `$(...)`.
      if (wordStarted && wordBuf.endsWith('=')) {
        wordHasQuoteOrEscape = true;
        emptyParenCandidate = false;
        let arrDepth = 1;
        let arrAtWordStart = true;
        i += 1;
        while (i < input.length && arrDepth > 0) {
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
          else if (ach === ')') arrDepth -= 1;
          i += 1;
        }
        if (arrDepth !== 0) return -1;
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
    if (ch === ' ' || ch === '\t' || (ch === '\r' && input[i + 1] === '\n')) {
      flushWord();
      i += 1;
      continue;
    }
    if (ch === '<' || ch === '>') {
      flushWord();
      emptyParenCandidate = false;
      afterCompoundClose = false;
      if (ch === '<' && arithCloseIndex < 0 && !inDoubleBracket) {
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

function extractEmbeddedSubstitutions(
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
    const ch = body[i]!;
    if (ch === '\\' && i + 1 < body.length) {
      i += 2;
      continue;
    }
    if (ch === '$' && body[i + 1] === '$') {
      i += 2;
      continue;
    }
    if (allowSingleQuotes && ch === '$' && body[i + 1] === "'") {
      const close = findAnsiCQuoteClose(body, i + 2);
      i = close >= 0 ? close + 1 : body.length;
      continue;
    }
    if (allowSingleQuotes && ch === "'") {
      const close = body.indexOf("'", i + 1);
      i = close >= 0 ? close + 1 : body.length;
      continue;
    }
    if (ch === '"') {
      i += 1;
      while (i < body.length && body[i] !== '"') {
        if (body[i] === '\\' && i + 1 < body.length) {
          i += 2;
          continue;
        }
        if (body[i] === '$' && body[i + 1] === '$') {
          i += 2;
          continue;
        }
        if (body[i] === '$' && body[i + 1] === '(' && body[i + 2] === '(') {
          const close = findArithmeticParenClose(body, i + 1);
          if (close >= 0) {
            extractEmbeddedSubstitutions(body.slice(i + 3, close - 1), out, depth + 1, false, overflow);
            i = close + 1;
            continue;
          }
        }
        if (body[i] === '$' && body[i + 1] === '(') {
          const close = findBalancedParenClose(body, i + 1);
          if (close >= 0) {
            const inner = body.slice(i + 2, close);
            if (inner.trim()) out.push(inner);
            i = close + 1;
            continue;
          }
        }
        if (body[i] === '$' && body[i + 1] === '{') {
          const close = findParamExpansionClose(body, i + 1, true);
          if (close >= 0) {
            extractEmbeddedSubstitutions(body.slice(i + 2, close), out, depth + 1, false, overflow);
            i = close + 1;
            continue;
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
    if (ch === '$' && body[i + 1] === '(' && body[i + 2] === '(') {
      const close = findArithmeticParenClose(body, i + 1);
      if (close >= 0) {
        extractEmbeddedSubstitutions(body.slice(i + 3, close - 1), out, depth + 1, false, overflow);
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
      const close = findParamExpansionClose(body, i + 1, !allowSingleQuotes);
      if (close >= 0) {
        extractEmbeddedSubstitutions(body.slice(i + 2, close), out, depth + 1, allowSingleQuotes, overflow);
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
 * Extract command substitutions from an unquoted POSIX here-document body where neither `'` nor `"`
 * suppresses `$()` / `` `...` `` / `${...}` / `$((...))` expansion and `#` is NOT a comment.
 */
function extractUnquotedHeredocSubstitutions(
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
        extractEmbeddedSubstitutions(body.slice(i + 2, close), out, 1, false, overflow);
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
    if (ch === '$' && raw[i + 1] === '$') {
      built = true;
      value += '$$';
      i += 2;
      continue;
    }
    if (ch === '$' && raw[i + 1] === "'") {
      const close = findAnsiCQuoteClose(raw, i + 2);
      if (close >= 0) {
        value += decodeAnsiCBody(raw.slice(i + 2, close));
        i = close + 1;
        continue;
      }
    }
    // Bash locale translation string `$"..."`: behaves like `"..."` (strips leading `$`).
    if (ch === '$' && raw[i + 1] === '"') {
      i += 1;
      continue;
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
        if (dch === '$' && raw[i + 1] === '$') {
          built = true;
          value += '$$';
          i += 2;
          continue;
        }
        if (dch === '$' && raw[i + 1] === '(' && raw[i + 2] === '(') {
          const close = findArithmeticParenClose(raw, i + 1);
          if (close >= 0) {
            built = true;
            extractEmbeddedSubstitutions(raw.slice(i + 3, close - 1), substitutions, 0, false, overflow);
            value += raw.slice(i, close + 1);
            i = close + 1;
            continue;
          }
        }
        if (dch === '$' && raw[i + 1] === '(') {
          const close = findBalancedParenClose(raw, i + 1);
          if (close >= 0) {
            built = true;
            const body = raw.slice(i + 2, close);
            if (body.trim()) substitutions.push(body);
            value += raw.slice(i, close + 1);
            i = close + 1;
            continue;
          }
        }
        if (dch === '$' && raw[i + 1] === '{') {
          const close = findParamExpansionClose(raw, i + 1, true);
          if (close >= 0) {
            built = true;
            // Inside double-quoted `"${...}"`, single quotes do NOT suppress `$(...)`/backticks.
            extractEmbeddedSubstitutions(raw.slice(i + 2, close), substitutions, 0, false, overflow);
            value += raw.slice(i, close + 1);
            i = close + 1;
            continue;
          }
        }
        if (dch === '$' && i + 1 < raw.length && /[A-Za-z0-9_@*#?$!-]/.test(raw[i + 1]!)) {
          built = true;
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
    if ((ch === '<' || ch === '>') && raw[i + 1] === '(') {
      const close = findBalancedParenClose(raw, i + 1);
      if (close >= 0) {
        built = true;
        const body = raw.slice(i + 2, close);
        if (body.trim()) substitutions.push(body);
        value += raw.slice(i, close + 1);
        i = close + 1;
        continue;
      }
      built = true;
      overflow.truncated = true;
    }
    if (ch === '$' && raw[i + 1] === '(' && raw[i + 2] === '(') {
      const close = findArithmeticParenClose(raw, i + 1);
      if (close >= 0) {
        built = true;
        // Inside `$((...))`, single quotes do NOT suppress `$(...)`/backtick expansion.
        extractEmbeddedSubstitutions(raw.slice(i + 3, close - 1), substitutions, 0, false, overflow);
        value += raw.slice(i, close + 1);
        i = close + 1;
        continue;
      }
    }
    if (ch === '$' && raw[i + 1] === '(') {
      const close = findBalancedParenClose(raw, i + 1);
      if (close >= 0) {
        built = true;
        const body = raw.slice(i + 2, close);
        if (body.trim()) substitutions.push(body);
        value += raw.slice(i, close + 1);
        i = close + 1;
        continue;
      }
    }
    if (ch === '$' && raw[i + 1] === '{') {
      const close = findParamExpansionClose(raw, i + 1);
      if (close >= 0) {
        built = true;
        extractEmbeddedSubstitutions(raw.slice(i + 2, close), substitutions, 0, true, overflow);
        value += raw.slice(i, close + 1);
        i = close + 1;
        continue;
      }
    }
    if (ch === '$' && i + 1 < raw.length && /[A-Za-z0-9_@*#?$!-]/.test(raw[i + 1]!)) {
      built = true;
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
    value += ch;
    i += 1;
  }

  return overflow.truncated
    ? { raw, value, built, substitutions, truncated: true }
    : { raw, value, built, substitutions };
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
  if (!input.includes('\\\n') && !input.includes('\\\r\n')) return input;
  let out = '';
  let i = 0;
  let unpairedDollar = false;
  let arithCloseIndex = -1;
  const pendingHeredocs: Array<{ readonly delimiter: string; readonly stripTabs: boolean }> = [];
  while (i < input.length) {
    if (arithCloseIndex >= 0 && i > arithCloseIndex) {
      arithCloseIndex = -1;
    }
    const ch = input[i]!;
    if (!inDouble && depth === 0 && ch === '\n' && pendingHeredocs.length > 0) {
      out += '\n';
      i += 1;
      unpairedDollar = false;
      const queued = pendingHeredocs.splice(0, pendingHeredocs.length);
      for (const hd of queued) {
        while (i < input.length) {
          const nl = input.indexOf('\n', i);
          const lineEnd = nl >= 0 ? nl : input.length;
          const rawLine = input.slice(i, lineEnd);
          const cleanLine = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
          const candidate = hd.stripTabs ? cleanLine.replace(/^\t+/, '') : cleanLine;
          out += `${rawLine}${nl >= 0 ? '\n' : ''}`;
          i = nl >= 0 ? nl + 1 : input.length;
          if (candidate === hd.delimiter) break;
        }
      }
      continue;
    }
    if (!inDouble && depth === 0 && arithCloseIndex < 0 && ch === '<' && input[i + 1] === '<' && input[i + 2] !== '<') {
      const stripTabs = input[i + 2] === '-';
      const opLen = stripTabs ? 3 : 2;
      let j = i + opLen;
      while (j < input.length && (input[j] === ' ' || input[j] === '\t')) j += 1;
      const delimStart = j;
      while (j < input.length && !/[\s;&|()<>]/.test(input[j]!)) {
        const dcont = lineContinuationLength(input, j);
        if (dcont > 0) { j += dcont; continue; }
        if (input[j] === '\\' && j + 1 < input.length) { j += 2; continue; }
        if (input[j] === "'") {
          const c = input.indexOf("'", j + 1);
          j = c >= 0 ? c + 1 : input.length;
          continue;
        }
        if (input[j] === '"') {
          j += 1;
          while (j < input.length && input[j] !== '"') {
            if (input[j] === '\\') j += 2;
            else j += 1;
          }
          if (j < input.length) j += 1;
          continue;
        }
        j += 1;
      }
      const rawDelim = input.slice(delimStart, j);
      const cleanRawDelim = rawDelim.replace(/\\\r?\n/g, '');
      if (cleanRawDelim.length > 0) {
        const parsedDelim = parseShellWord(cleanRawDelim);
        pendingHeredocs.push({ delimiter: parsedDelim.value, stripTabs });
      }
      out += input.slice(i, delimStart) + cleanRawDelim;
      i = j;
      unpairedDollar = false;
      continue;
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
        } else if (arithScanBudgetExceeded && overflow) {
          overflow.truncated = true;
        }
      }
    }
    if (!inDouble && depth === 0 && arithCloseIndex < 0 && ch === '(' && input[i + 1] === '(') {
      const close = findArithmeticParenClose(input, i);
      if (close >= 0) arithCloseIndex = close;
      else if (arithScanBudgetExceeded && overflow) overflow.truncated = true;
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
    unpairedDollar = ch === '$' ? !unpairedDollar : false;
    i += 1;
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
      const cleanLine = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      const candidate = hd.stripTabs ? cleanLine.replace(/^\t+/, '') : cleanLine;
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
  let arithCloseIndex = -1;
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
      if (ch === ' ' || ch === '\t' || (ch === '\r' && input[i + 1] === '\n')) {
        i += 1;
        continue;
      }
      break;
    }
    if (i >= input.length) break;

    if (arithCloseIndex >= 0 && i > arithCloseIndex) {
      arithCloseIndex = -1;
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
              if (extraSubs.length > 0) {
                tokens[hd.targetTokenIndex] = {
                  kind: 'word',
                  word: {
                    ...targetTok.word,
                    substitutions: [...targetTok.word.substitutions, ...extraSubs],
                  },
                };
              }
            }
          }
        }
      }
      continue;
    }

    // Check fd-prefixed redirections (`2>&1`, `0<file`, `2>>log`, `0<<EOF`)
    const fdMatch = /^(\d+)(<<-|<<<|>>|<<|<>|>\||>&|<&|>|<)/.exec(input.slice(i));
    if (fdMatch) {
      if (!pushToken({ kind: 'op', op: fdMatch[0] })) break;
      const redirKind = fdMatch[2];
      awaitingHeredocOp = arithCloseIndex < 0 && (redirKind === '<<' || redirKind === '<<-') ? redirKind : undefined;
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
      awaitingHeredocOp = arithCloseIndex < 0 && (matchedOp === '<<' || matchedOp === '<<-') ? matchedOp : undefined;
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
        else if (arithScanBudgetExceeded) truncated = true;
      }
      if (!pushToken({ kind: 'op', op: ch })) break;
      i += 1;
      continue;
    }

    // Word accumulation
    const wordStart = i;
    while (i < input.length) {
      const cont = lineContinuationLength(input, i);
      if (cont > 0) {
        i += cont;
        continue;
      }
      const wch = input[i]!;
      if ((wch === '<' || wch === '>') && input[i + 1] === '(') {
        const close = findBalancedParenClose(input, i + 1);
        if (close < 0) { truncated = true; i = input.length; } else { i = close + 1; }
        continue;
      }
      if (
        wch === ' '
        || wch === '\t'
        || (wch === '\r' && input[i + 1] === '\n')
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
        continue;
      }
      if (wch === '$' && input[i + 1] === '$') {
        i += 2;
        continue;
      }
      if (wch === '$' && input[i + 1] === "'") {
        const close = findAnsiCQuoteClose(input, i + 2);
        if (close < 0) { truncated = true; i = input.length; } else { i = close + 1; }
        continue;
      }
      if (wch === "'") {
        const close = input.indexOf("'", i + 1);
        if (close < 0) { truncated = true; i = input.length; } else { i = close + 1; }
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
        continue;
      }
      if (wch === '$' && input[i + 1] === '(') {
        const close = findDollarParenClose(input, i + 1);
        if (close < 0) { truncated = true; i = input.length; } else { i = close + 1; }
        continue;
      }
      if (wch === '$' && input[i + 1] === '{') {
        const close = findParamExpansionClose(input, i + 1);
        if (close < 0) { truncated = true; i = input.length; } else { i = close + 1; }
        continue;
      }
      if (wch === '`') {
        const close = findBacktickClose(input, i + 1);
        if (close < 0) { truncated = true; i = input.length; } else { i = close + 1; }
        continue;
      }
      i += 1;
    }

    const rawWord = input.slice(wordStart, i);
    if (rawWord.length > 0) {
      const parsedWord = parseShellWord(rawWord);
      if (!pushToken({ kind: 'word', word: parsedWord })) break;
      if (awaitingHeredocOp) {
        pendingHeredocs.push({
          delimiter: parsedWord.value,
          stripTabs: awaitingHeredocOp === '<<-',
          quoted: /['"\\]/.test(parsedWord.raw.replace(/\\\r?\n/g, '')),
          targetTokenIndex: tokens.length - 1,
        });
      }
      awaitingHeredocOp = undefined;
    }
  }

  return { tokens, truncated };
}
