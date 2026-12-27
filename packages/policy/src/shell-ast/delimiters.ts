/**
 * Balanced shell delimiter matchers and named-FD redirect prefix matchers.
 */

import {
  FD_REDIR_OPS,
  REDIRECT_FD_PREFIX_RE,
  STANDALONE_REDIRECT_OPERATORS,
  findAnsiCQuoteClose,
  findBacktickClose,
  isNoForkCmdSubStart,
  lineContinuationLength,
  skipLineContinuations,
} from './quoting.ts';
import {
  enterParenScan,
  getCloseBracesRemaining,
  getCloseBracketsRemaining,
  getCloseParensRemaining,
  getParenMemo,
  isParenScanDepthExceeded,
  leaveParenScan,
  type ParenMemo,
} from './delimiter-memo.ts';
import {
  findBalancedParenCloseUncached,
  findNoForkCmdSubCloseUncached,
  type CommandScanCallbacks,
} from './delimiter-command-scan.ts';
import { leaveArray } from './here-documents.ts';


export function matchNamedFdPrefixLength(
  input: string,
  start: number,
): { readonly end: number; readonly varName: string; readonly rawSubscript?: string | undefined } | null {
  if (input[start] !== '{') return null;
  let j = start + 1;
  if (j >= input.length || !/[A-Za-z_]/.test(input[j]!)) return null;
  const nameStart = j;
  j += 1;
  while (j < input.length && /[A-Za-z0-9_]/.test(input[j]!)) j += 1;
  const varName = input.slice(nameStart, j);
  let rawSubscript: string | undefined;
  if (input[j] === '[') {
    const close = findBalancedBracketSubscriptClose(input, j);
    if (close < 0 || close === j + 1) return null;
    rawSubscript = input.slice(j + 1, close);
    j = close + 1;
  }
  if (input[j] !== '}') return null;
  return {
    end: j + 1,
    varName,
    ...(rawSubscript !== undefined ? { rawSubscript } : {}),
  };
}

export function extractNamedFdRedirectParts(
  tok: string,
): { readonly varName: string; readonly rawSubscript?: string | undefined; readonly operator: string } | null {
  const matched = matchNamedFdPrefixLength(tok, 0);
  if (!matched) return null;
  return {
    varName: matched.varName,
    ...(matched.rawSubscript !== undefined ? { rawSubscript: matched.rawSubscript } : {}),
    operator: tok.slice(matched.end),
  };
}

export function isRedirectFdPrefixWord(word: string): boolean {
  if (/^\d+$/.test(word)) return true;
  if (word.startsWith('{') && word.endsWith('}')) {
    const matched = matchNamedFdPrefixLength(word, 0);
    return matched !== null && matched.end === word.length;
  }
  return false;
}

export function matchRedirectFdOperatorAt(
  input: string,
  start: number,
): { readonly op: string; readonly redirKind: string } | null {
  const first = input[start];
  if (!first) return null;
  let j = start;
  if (first >= '0' && first <= '9') {
    while (j < input.length && input[j]! >= '0' && input[j]! <= '9') j += 1;
  } else if (first === '{') {
    const matched = matchNamedFdPrefixLength(input, start);
    if (!matched) return null;
    j = matched.end;
  } else {
    return null;
  }
  for (const redir of FD_REDIR_OPS) {
    if (input.startsWith(redir, j)) {
      return { op: input.slice(start, j + redir.length), redirKind: redir };
    }
  }
  return null;
}

export function stripRedirectFdPrefix(tok: string): string {
  if (tok.startsWith('{')) {
    const matched = matchNamedFdPrefixLength(tok, 0);
    if (matched) return tok.slice(matched.end);
  }
  return tok.replace(REDIRECT_FD_PREFIX_RE, '');
}

export function isStandaloneRedirectOperator(tok: string): boolean {
  const stripped = stripRedirectFdPrefix(tok);
  return STANDALONE_REDIRECT_OPERATORS.has(stripped);
}


/**
 * Resolve the closing `)` of a `$(...)` or `$((...))` construct starting at `openParenIndex`.
 * Memoized per input string + depth-bounded so nested unclosed `$((` runs in strict O(N) linear time
 * (eliminating exponential O(2^N) backtracking).
 */
export function findDollarParenClose(input: string, openParenIndex: number): number {
  const memo = getParenMemo(input);
  if (isParenScanDepthExceeded()) {
    memo.depthLimitExceeded = true;
    return -1;
  }
  enterParenScan();
  try {
    const afterOpen = skipLineContinuations(input, openParenIndex + 1);
    if (input[afterOpen] === '(') {
      let arithClose = memo.arithCloseMemo.get(openParenIndex);
      if (arithClose === undefined) {
        arithClose = findArithmeticParenClose(input, openParenIndex);
        if (arithClose >= 0 || (!memo.arithScanBudgetExceeded && !memo.depthLimitExceeded)) {
          memo.arithCloseMemo.set(openParenIndex, arithClose);
        }
      }
      if (arithClose >= 0) return arithClose;
    }
    let balClose = memo.balancedCloseMemo.get(openParenIndex);
    if (balClose === undefined) {
      balClose = findBalancedParenClose(input, openParenIndex);
      if (balClose >= 0 || (!memo.balancedScanBudgetExceeded && !memo.depthLimitExceeded)) {
        memo.balancedCloseMemo.set(openParenIndex, balClose);
      }
    }
    return balClose;
  } finally {
    leaveParenScan();
  }
}


export function findParamExpansionClose(
  input: string,
  openBraceIndex: number,
  inDoubleQuotes = false,
): number {
  const memo = getParenMemo(input);
  const isNoFork = isNoForkCmdSubStart(input, openBraceIndex);
  const memoKey = openBraceIndex * 2 + (isNoFork ? 0 : (inDoubleQuotes ? 1 : 0));
  const cached = memo.paramCloseMemo.get(memoKey);
  if (cached !== undefined) return cached;
  const remainingBraces = getCloseBracesRemaining(memo);
  if (remainingBraces[openBraceIndex + 1]! < 1) {
    memo.paramCloseMemo.set(memoKey, -1);
    return -1;
  }
  const scanLimit = Math.max(65_536, input.length * 8);
  if (memo.paramScanBudgetExceeded || memo.paramScanSteps > scanLimit) {
    memo.paramScanBudgetExceeded = true;
    return -1;
  }
  if (isParenScanDepthExceeded()) {
    memo.depthLimitExceeded = true;
    return -1;
  }
  enterParenScan();
  try {
    if (isNoFork) {
      const close = findNoForkCmdSubCloseUncached(input, openBraceIndex, remainingBraces, scanLimit, memo, COMMAND_SCAN_CALLBACKS);
      if (close >= 0 || (!memo.paramScanBudgetExceeded && !memo.depthLimitExceeded)) {
        memo.paramCloseMemo.set(memoKey, close);
      }
      return close;
    }
    let depth = 1;
    let i = openBraceIndex + 1;
    while (i < input.length) {
      memo.paramScanSteps += 1;
      if (memo.paramScanSteps > scanLimit) {
        memo.paramScanBudgetExceeded = true;
        return -1;
      }
      if (depth > remainingBraces[i]!) {
        memo.paramCloseMemo.set(memoKey, -1);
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
          memo.paramCloseMemo.set(memoKey, i);
          return i;
        }
      }
      i += 1;
    }
    if (!memo.paramScanBudgetExceeded && !memo.depthLimitExceeded) {
      memo.paramCloseMemo.set(memoKey, -1);
    }
    return -1;
  } finally {
    leaveParenScan();
  }
}


export function findBalancedParenClose(input: string, openParenIndex: number): number {
  const memo = getParenMemo(input);
  const cached = memo.balancedCloseMemo.get(openParenIndex);
  if (cached !== undefined) return cached;
  const remainingCloses = getCloseParensRemaining(memo);
  if (remainingCloses[openParenIndex + 1]! < 1) {
    memo.balancedCloseMemo.set(openParenIndex, -1);
    return -1;
  }
  const scanLimit = Math.max(65_536, input.length * 8);
  if (memo.balancedScanBudgetExceeded || memo.balancedScanSteps > scanLimit) {
    memo.balancedScanBudgetExceeded = true;
    return -1;
  }
  if (isParenScanDepthExceeded()) {
    memo.depthLimitExceeded = true;
    return -1;
  }
  const res = findBalancedParenCloseUncached(input, openParenIndex, remainingCloses, scanLimit, memo, COMMAND_SCAN_CALLBACKS);
  if (res >= 0 || (!memo.balancedScanBudgetExceeded && !memo.depthLimitExceeded)) {
    memo.balancedCloseMemo.set(openParenIndex, res);
  }
  return res;
}


export function findArrayLiteralClose(input: string, openParenIndex: number): number {
  if (input[openParenIndex] !== '(') return -1;
  const memo = getParenMemo(input);
  const remainingCloses = getCloseParensRemaining(memo);
  const scanLimit = Math.max(65_536, input.length * 8);
  if (memo.balancedScanBudgetExceeded || memo.balancedScanSteps > scanLimit) {
    memo.balancedScanBudgetExceeded = true;
    return -1;
  }
  let arrDepth = 1;
  let arrAtWordStart = true;
  /** Something can't stand in an array. */
  let isBroken = false;
  /** The end of the index in front of a value, `[1<<2]=`. */
  let indexUntil = -1;
  let i = openParenIndex + 1;
  while (i < input.length && arrDepth > 0) {
    memo.balancedScanSteps += 1;
    if (memo.balancedScanSteps > scanLimit) {
      memo.balancedScanBudgetExceeded = true;
      return -1;
    }
    // It never closes. Whether it breaks off before that still counts.
    if (arrDepth > remainingCloses[i]! && (isBroken || arrDepth > 1)) return -1;
    const acont = lineContinuationLength(input, i);
    if (acont > 0) { i += acont; continue; }
    const ach = input[i]!;
    if (!isBroken && arrDepth === 1 && i > indexUntil) {
      if (ach === '[' && arrAtWordStart) indexUntil = input.indexOf(']', i);
      else if (';&|'.includes(ach) || (ach === '(' ? !'@+*?!<>'.includes(input[i - 1]!) : '<>'.includes(ach) && input[i + 1] !== '(')) {
        isBroken = true;
        leaveArray(input, openParenIndex, i, memo);
      }
    }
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
export function findExtglobParenClose(input: string, openParenIndex: number): number {
  if (input[openParenIndex] !== '(') return -1;
  const memo = getParenMemo(input);
  const cached = memo.extglobCloseMemo.get(openParenIndex);
  if (cached !== undefined) return cached;
  const remainingCloses = getCloseParensRemaining(memo);
  if (remainingCloses[openParenIndex + 1]! < 1) {
    memo.extglobCloseMemo.set(openParenIndex, -1);
    return -1;
  }
  const scanLimit = Math.max(65_536, input.length * 8);
  if (memo.balancedScanBudgetExceeded || memo.balancedScanSteps > scanLimit) {
    memo.balancedScanBudgetExceeded = true;
    return -1;
  }
  let pDepth = 1;
  let i = openParenIndex + 1;
  while (i < input.length && pDepth > 0) {
    memo.balancedScanSteps += 1;
    if (memo.balancedScanSteps > scanLimit) {
      memo.balancedScanBudgetExceeded = true;
      return -1;
    }
    if (pDepth > remainingCloses[i]!) {
      memo.extglobCloseMemo.set(openParenIndex, -1);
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
        if (c < 0) { memo.extglobCloseMemo.set(openParenIndex, -1); return -1; }
        i = c + 1;
        continue;
      }
      if (nextCh === '(') {
        const c = findDollarParenClose(input, afterDollar);
        if (c < 0) { memo.extglobCloseMemo.set(openParenIndex, -1); return -1; }
        i = c + 1;
        continue;
      }
      if (nextCh === '{') {
        const c = findParamExpansionClose(input, afterDollar);
        if (c < 0) { memo.extglobCloseMemo.set(openParenIndex, -1); return -1; }
        i = c + 1;
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === "'") {
      const c = input.indexOf("'", i + 1);
      if (c < 0) { memo.extglobCloseMemo.set(openParenIndex, -1); return -1; }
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
            if (c < 0) { memo.extglobCloseMemo.set(openParenIndex, -1); return -1; }
            i = c + 1;
            continue;
          }
          if (nextCh === '{') {
            const c = findParamExpansionClose(input, afterDollar, true);
            if (c < 0) { memo.extglobCloseMemo.set(openParenIndex, -1); return -1; }
            i = c + 1;
            continue;
          }
          i += 1;
          continue;
        }
        if (input[i] === '`') {
          const c = findBacktickClose(input, i + 1);
          if (c < 0) { memo.extglobCloseMemo.set(openParenIndex, -1); return -1; }
          i = c + 1;
          continue;
        }
        i += 1;
      }
      if (i >= input.length) { memo.extglobCloseMemo.set(openParenIndex, -1); return -1; }
      i += 1;
      continue;
    }
    if (ch === '`') {
      const c = findBacktickClose(input, i + 1);
      if (c < 0) { memo.extglobCloseMemo.set(openParenIndex, -1); return -1; }
      i = c + 1;
      continue;
    }
    if (ch === '(') pDepth += 1;
    else if (ch === ')') {
      pDepth -= 1;
      if (pDepth === 0) {
        memo.extglobCloseMemo.set(openParenIndex, i);
        return i;
      }
    }
    i += 1;
  }
  memo.extglobCloseMemo.set(openParenIndex, -1);
  return -1;
}


/**
 * Match a balanced `[...]` array subscript in a bash array-element assignment `IDENT[expr]=...`
 * or `IDENT[expr]+=...`. Returns the index of the closing `]` ONLY when immediately followed
 * (modulo line continuations) by `=` or `+=`, else `-1`.
 */
export function findArrayAssignmentSubscriptClose(input: string, openBracketIndex: number): number {
  if (input[openBracketIndex] !== '[') return -1;
  const memo = getParenMemo(input);
  const cached = memo.arraySubscriptCloseMemo.get(openBracketIndex);
  if (cached !== undefined) return cached;
  const remainingCloses = getCloseBracketsRemaining(memo);
  if (remainingCloses[openBracketIndex + 1]! < 1) {
    memo.arraySubscriptCloseMemo.set(openBracketIndex, -1);
    return -1;
  }
  const scanLimit = Math.max(65_536, input.length * 8);
  if (memo.bracketScanBudgetExceeded || memo.bracketScanSteps > scanLimit) {
    memo.bracketScanBudgetExceeded = true;
    return -1;
  }
  const res = findArrayAssignmentSubscriptCloseUncached(input, openBracketIndex, remainingCloses, scanLimit, memo);
  if (!memo.bracketScanBudgetExceeded) {
    memo.arraySubscriptCloseMemo.set(openBracketIndex, res);
  }
  return res;
}

function findArrayAssignmentSubscriptCloseUncached(
  input: string,
  openBracketIndex: number,
  remainingCloses: Int32Array,
  scanLimit: number,
  memo: ParenMemo,
): number {
  let bDepth = 1;
  let i = openBracketIndex + 1;
  while (i < input.length && bDepth > 0) {
    memo.bracketScanSteps += 1;
    if (memo.bracketScanSteps > scanLimit) {
      memo.bracketScanBudgetExceeded = true;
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
  const memo = getParenMemo(input);
  const cached = memo.arithCloseMemo.get(firstOpenParenIndex);
  if (cached !== undefined) return cached;
  const secondOpen = skipLineContinuations(input, firstOpenParenIndex + 1);
  if (input[firstOpenParenIndex] !== '(' || input[secondOpen] !== '(') return -1;
  const remainingCloses = getCloseParensRemaining(memo);
  if (remainingCloses[secondOpen + 1]! < 2) {
    memo.arithCloseMemo.set(firstOpenParenIndex, -1);
    return -1;
  }
  const scanLimit = Math.max(65_536, input.length * 8);
  if (memo.arithScanBudgetExceeded || memo.arithScanSteps > scanLimit) {
    memo.arithScanBudgetExceeded = true;
    return -1;
  }
  let depth = 0;
  let i = secondOpen + 1;
  while (i < input.length) {
    memo.arithScanSteps += 1;
    if (memo.arithScanSteps > scanLimit) {
      memo.arithScanBudgetExceeded = true;
      return -1;
    }
    if (depth + 2 > remainingCloses[i]!) {
      memo.arithCloseMemo.set(firstOpenParenIndex, -1);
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
        memo.arithCloseMemo.set(firstOpenParenIndex, -1);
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
        memo.arithCloseMemo.set(firstOpenParenIndex, -1);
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
          memo.arithCloseMemo.set(firstOpenParenIndex, -1);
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
        if (res >= 0 || (!memo.arithScanBudgetExceeded && !memo.depthLimitExceeded)) {
          memo.arithCloseMemo.set(firstOpenParenIndex, res);
        }
        return res;
      }
      depth -= 1;
    }
    i += 1;
  }
  if (!memo.arithScanBudgetExceeded && !memo.depthLimitExceeded) {
    memo.arithCloseMemo.set(firstOpenParenIndex, -1);
  }
  return -1;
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
  const memo = getParenMemo(input);
  const remainingCloses = getCloseBracketsRemaining(memo);
  if (remainingCloses[openBracketIndex + 1]! < 1) return -1;
  const scanLimit = Math.max(65_536, input.length * 8);
  if (memo.bracketScanBudgetExceeded || memo.bracketScanSteps > scanLimit) {
    memo.bracketScanBudgetExceeded = true;
    return -1;
  }
  let bDepth = 1;
  let i = openBracketIndex + 1;
  while (i < input.length && bDepth > 0) {
    memo.bracketScanSteps += 1;
    if (memo.bracketScanSteps > scanLimit) {
      memo.bracketScanBudgetExceeded = true;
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

const COMMAND_SCAN_CALLBACKS: CommandScanCallbacks = {
  findParamExpansionClose,
  findDollarParenClose,
  findBalancedParenClose,
  findArrayAssignmentSubscriptClose,
  findArrayLiteralClose,
  findArithmeticParenClose,
  matchNamedFdPrefixLength,
  isRedirectFdPrefixWord,
};
