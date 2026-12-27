/**
 * Full command-aware balanced delimiter scanners for no-fork `${ cmd; }` command
 * substitutions and `$(...)` / `<(...)` / `>(...)` balanced parenthesized bodies.
 */

import {
  ASSIGNMENT_START_KEYWORDS,
  findAnsiCQuoteClose,
  findBacktickClose,
  getNoForkCmdSubBodyStart,
  isEnvAssignmentToken,
  lineContinuationLength,
  skipLineContinuations,
  unquoteHeredocDelimiter,
} from './quoting.ts';
import { enterParenScan, leaveParenScan, type ParenMemo } from './delimiter-memo.ts';
import { consumeBehindClose, consumePendingHeredocs, type PendingHeredoc } from './here-documents.ts';

export interface CommandScanCallbacks {
  readonly findParamExpansionClose: (input: string, openBraceIndex: number, inDoubleQuotes?: boolean) => number;
  readonly findDollarParenClose: (input: string, openParenIndex: number) => number;
  readonly findBalancedParenClose: (input: string, openParenIndex: number) => number;
  readonly findArrayAssignmentSubscriptClose: (input: string, openBracketIndex: number) => number;
  readonly findArrayLiteralClose: (input: string, openParenIndex: number) => number;
  readonly findArithmeticParenClose: (input: string, firstOpenParenIndex: number) => number;
  readonly matchNamedFdPrefixLength: (
    input: string,
    start: number,
  ) => { readonly end: number; readonly varName: string; readonly rawSubscript?: string | undefined } | null;
  readonly isRedirectFdPrefixWord: (word: string) => boolean;
}


export function findNoForkCmdSubCloseUncached(
  input: string,
  openBraceIndex: number,
  remainingBraces: Int32Array,
  scanLimit: number,
  memo: ParenMemo,
  callbacks: CommandScanCallbacks,
): number {
  const bodyStart = getNoForkCmdSubBodyStart(input, openBraceIndex);
  if (bodyStart < 0) return -1;
  let braceDepth = 1;
  let parenDepth = 0;
  let i = bodyStart;
  const caseDepthStack: Array<{
    awaitingIn: boolean;
    wordsSeen: number;
    inPattern: boolean;
    patternTokens: number;
    parenDepth: number;
    braceDepth: number;
  }> = [];
  let atCommandStart = true;
  let atAssignmentPos = true;
  let prevWasRedirect = false;
  let afterCompoundClose = false;
  let afterTime = false;
  let afterFnOrCoproc = false;
  let emptyParenCandidate = false;
  let inDoubleBracket = false;
  let doubleBracketParenDepth = -1;
  let doubleBracketBraceDepth = -1;
  let arithCloseIndex = -1;
  let suppressHeredocDepth = -1;
  const pendingHeredocs: PendingHeredoc[] = [];
  let awaitingHeredocOp: '<<' | '<<-' | undefined;
  let wordBuf = '';
  let wordStarted = false;
  let wordStart = -1;
  let wordHasQuoteOrEscape = false;
  const CMD_START_KEYWORDS = new Set(['then', 'do', 'else', 'elif', 'if', 'while', 'until', 'coproc', 'function', '!', 'time']);
  const COMPOUND_FOLLOW_KEYWORDS = new Set(['then', 'do', 'elif', 'else', 'fi', 'done', 'esac']);
  const COMPOUND_CLOSE_KEYWORDS = new Set(['done', 'fi', 'esac']);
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
      prevWasRedirect = false;
      afterCompoundClose = false;
      return;
    }
    if (prevWasRedirect) {
      prevWasRedirect = false;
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
      if (!quoted && w === ']]' && parenDepth === doubleBracketParenDepth && braceDepth === doubleBracketBraceDepth) {
        inDoubleBracket = false;
        doubleBracketParenDepth = -1;
        doubleBracketBraceDepth = -1;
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
    if (top && top.awaitingIn && top.parenDepth === parenDepth && top.braceDepth === braceDepth) {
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
    if (top && top.inPattern && top.parenDepth === parenDepth && top.braceDepth === braceDepth) {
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
    if (!quoted && w === '{' && (atCommandStart || afterCompoundClose)) {
      braceDepth += 1;
      atCommandStart = true;
      atAssignmentPos = true;
      afterCompoundClose = false;
      afterTime = false;
      afterFnOrCoproc = false;
      return;
    }
    if (!quoted && w === '}' && (atCommandStart || afterCompoundClose)) {
      if (braceDepth > 1) {
        braceDepth -= 1;
      }
      atCommandStart = false;
      afterCompoundClose = true;
      afterTime = false;
      afterFnOrCoproc = false;
      return;
    }
    if (!quoted && w === 'case' && atCommandStart) {
      caseDepthStack.push({ awaitingIn: true, wordsSeen: 0, inPattern: false, patternTokens: 0, parenDepth, braceDepth });
      atCommandStart = false;
      afterCompoundClose = false;
      afterTime = false;
      afterFnOrCoproc = false;
      return;
    }
    if (!quoted && w === '[[' && atCommandStart) {
      inDoubleBracket = true;
      doubleBracketParenDepth = parenDepth;
      doubleBracketBraceDepth = braceDepth;
      atCommandStart = false;
      afterCompoundClose = false;
      afterTime = false;
      afterFnOrCoproc = false;
      return;
    }
    if (!quoted && w === 'esac' && (atCommandStart || afterCompoundClose) && top && !top.awaitingIn && top.parenDepth === parenDepth && top.braceDepth === braceDepth) {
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
      atAssignmentPos = true;
      afterCompoundClose = false;
      if (w === '--') afterTime = false;
      return;
    }
    if (afterFnOrCoproc && (quoted || !CMD_START_KEYWORDS.has(w))) {
      atCommandStart = true;
      atAssignmentPos = true;
      afterCompoundClose = false;
      afterFnOrCoproc = false;
      afterTime = false;
      return;
    }
    if (!quoted && atCommandStart && CMD_START_KEYWORDS.has(w)) {
      atCommandStart = true;
      atAssignmentPos = true;
      afterCompoundClose = false;
      afterTime = w === 'time';
      afterFnOrCoproc = w === 'function' || w === 'coproc';
    } else {
      const rawWord = rawWordStart >= 0 ? input.slice(rawWordStart, i) : w;
      const keepAssign = atAssignmentPos && (isEnvAssignmentToken(rawWord) || (!quoted && ASSIGNMENT_START_KEYWORDS.has(w)));
      atCommandStart = false;
      atAssignmentPos = keepAssign;
      afterCompoundClose = false;
      afterTime = false;
      afterFnOrCoproc = false;
    }
  };
  while (i < input.length) {
    memo.paramScanSteps += 1;
    if (memo.paramScanSteps > scanLimit) {
      memo.paramScanBudgetExceeded = true;
      return -1;
    }
    if (braceDepth > remainingBraces[i]!) {
      return -1;
    }
    if (arithCloseIndex >= 0 && i > arithCloseIndex) {
      arithCloseIndex = -1;
    }
    const cont = lineContinuationLength(input, i);
    if (cont > 0) {
      i += cont;
      continue;
    }
    const ch = input[i]!;
    if (
      ch === '#'
      && !wordStarted
      && (i === bodyStart || /[ \t;&|()\n{}]/.test(input[i - 1]!))
    ) {
      const nl = input.indexOf('\n', i);
      if (nl < 0) return -1;
      awaitingHeredocOp = undefined;
      i = nl;
      continue;
    }
    if (ch === '\\') {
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
        const close = callbacks.findParamExpansionClose(input, afterDollar);
        if (close < 0) return -1;
        i = close + 1;
        continue;
      }
      if (nextCh === '(') {
        markWordStart(i);
        wordHasQuoteOrEscape = true;
        emptyParenCandidate = false;
        const close = callbacks.findDollarParenClose(input, afterDollar);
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
        if (dcont > 0) { i += dcont; continue; }
        if (input[i] === '\\') i += 2;
        else if (input[i] === '$') {
          const afterDollar = skipLineContinuations(input, i + 1);
          const nextCh = input[afterDollar];
          if (nextCh === '$') {
            i = afterDollar + 1;
          } else if (nextCh === '(') {
            const inner = callbacks.findDollarParenClose(input, afterDollar);
            if (inner < 0) return -1;
            i = inner + 1;
          } else if (nextCh === '{') {
            const inner = callbacks.findParamExpansionClose(input, afterDollar, true);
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
    if (
      ch === '}'
      && !wordStarted
      && (atCommandStart || afterCompoundClose)
      && !inDoubleBracket
      && !awaitingHeredocOp
      && !prevWasRedirect
      && parenDepth === 0
    ) {
      const top = caseDepthStack[caseDepthStack.length - 1];
      if (!(top && (top.awaitingIn || top.inPattern))) {
        if (braceDepth === 1) {
          consumeBehindClose(input, i, pendingHeredocs, memo, '}');
          return i;
        }
        const afterClose = skipLineContinuations(input, i + 1);
        const nextCh = input[afterClose];
        if (nextCh === undefined || /[ \t\n;&|()<>{}]/.test(nextCh)) {
          braceDepth -= 1;
          atCommandStart = false;
          afterCompoundClose = true;
          afterTime = false;
          afterFnOrCoproc = false;
          emptyParenCandidate = false;
          i += 1;
          continue;
        }
      }
    }
    if (ch === '{' && !wordStarted && !awaitingHeredocOp && !inDoubleBracket) {
      const namedFd = callbacks.matchNamedFdPrefixLength(input, i);
      if (namedFd) {
        const afterFd = skipLineContinuations(input, namedFd.end);
        const redirCh = input[afterFd];
        if (redirCh === '<' || redirCh === '>') {
          emptyParenCandidate = false;
          i = afterFd;
          continue;
        }
      }
    }
    if (ch === '[' && atAssignmentPos && !prevWasRedirect && !awaitingHeredocOp && !inDoubleBracket && wordStarted && /^[A-Za-z_][A-Za-z0-9_]*$/.test(wordBuf)) {
      const subClose = callbacks.findArrayAssignmentSubscriptClose(input, i);
      if (subClose >= 0) {
        wordBuf += input.slice(i, subClose + 1);
        wordHasQuoteOrEscape = true;
        emptyParenCandidate = false;
        i = subClose + 1;
        continue;
      }
    }
    if (ch === ';') {
      const next1 = skipLineContinuations(input, i + 1);
      if (input[next1] === ';' || input[next1] === '&') {
        flushWord();
        awaitingHeredocOp = undefined;
        prevWasRedirect = false;
        const top = caseDepthStack[caseDepthStack.length - 1];
        if (!inDoubleBracket && top && !top.awaitingIn && top.parenDepth === parenDepth && top.braceDepth === braceDepth) {
          top.inPattern = true;
          top.patternTokens = 0;
        }
        if (!inDoubleBracket) {
          atCommandStart = true;
          atAssignmentPos = true;
          afterCompoundClose = false;
          afterTime = false;
          afterFnOrCoproc = false;
        }
        emptyParenCandidate = false;
        if (input[next1] === ';') {
          const next2 = skipLineContinuations(input, next1 + 1);
          i = input[next2] === '&' ? next2 + 1 : next1 + 1;
        } else {
          i = next1 + 1;
        }
        continue;
      }
    }
    if (ch === '(') {
      if (wordStarted && wordBuf.endsWith('=')) {
        wordHasQuoteOrEscape = true;
        emptyParenCandidate = false;
        const arrClose = callbacks.findArrayLiteralClose(input, i);
        if (arrClose < 0) return -1;
        i = arrClose + 1;
        continue;
      }
      flushWord();
      awaitingHeredocOp = undefined;
      const top = caseDepthStack[caseDepthStack.length - 1];
      if (!inDoubleBracket && top && top.inPattern && top.parenDepth === parenDepth && top.braceDepth === braceDepth && top.patternTokens === 0) {
        top.patternTokens += 1;
        emptyParenCandidate = false;
      } else {
        if (arithCloseIndex < 0 && !inDoubleBracket) {
          const secondOpen = skipLineContinuations(input, i + 1);
          if (input[secondOpen] === '(') {
            const close = callbacks.findArithmeticParenClose(input, i);
            if (close >= 0) arithCloseIndex = close;
            else if (suppressHeredocDepth < 0) suppressHeredocDepth = parenDepth + 2;
          }
        }
        parenDepth += 1;
        if (!inDoubleBracket) {
          atCommandStart = true;
          atAssignmentPos = true;
          prevWasRedirect = false;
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
      if (!inDoubleBracket && top && top.inPattern && top.parenDepth === parenDepth && top.braceDepth === braceDepth) {
        top.inPattern = false;
        top.patternTokens = 0;
        atCommandStart = true;
        atAssignmentPos = true;
        prevWasRedirect = false;
        afterCompoundClose = false;
        afterTime = false;
        afterFnOrCoproc = false;
        emptyParenCandidate = false;
        i += 1;
        continue;
      }
      if (parenDepth > 0) parenDepth -= 1;
      if (suppressHeredocDepth >= 0 && parenDepth < suppressHeredocDepth) {
        suppressHeredocDepth = -1;
      }
      while (caseDepthStack.length > 0 && caseDepthStack[caseDepthStack.length - 1]!.parenDepth > parenDepth) {
        caseDepthStack.pop();
      }
      if (inDoubleBracket && parenDepth < doubleBracketParenDepth) {
        inDoubleBracket = false;
        doubleBracketParenDepth = -1;
        doubleBracketBraceDepth = -1;
      }
      atCommandStart = !inDoubleBracket && wasEmptyParen;
      atAssignmentPos = atCommandStart;
      prevWasRedirect = false;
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
        const consumed = consumePendingHeredocs(input, i, queued, memo, '}');
        if (consumed.unterminated) return -1;
        i = consumed.nextIndex;
      }
      if (!inDoubleBracket) {
        atCommandStart = true;
        atAssignmentPos = true;
        prevWasRedirect = false;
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
      prevWasRedirect = false;
      const top = caseDepthStack[caseDepthStack.length - 1];
      if (!inDoubleBracket && ch === '|' && top && top.inPattern && top.parenDepth === parenDepth && top.braceDepth === braceDepth) {
        top.patternTokens += 1;
        afterCompoundClose = false;
      } else if (!inDoubleBracket) {
        atCommandStart = true;
        atAssignmentPos = true;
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
      const nextAfterDir = skipLineContinuations(input, i + 1);
      if (input[nextAfterDir] === '(') {
        markWordStart(i);
        wordHasQuoteOrEscape = true;
        emptyParenCandidate = false;
        const close = callbacks.findBalancedParenClose(input, nextAfterDir);
        if (close < 0) return -1;
        i = close + 1;
        continue;
      }
      if (wordStarted && !wordHasQuoteOrEscape && callbacks.isRedirectFdPrefixWord(wordBuf)) {
        wordBuf = '';
        wordStarted = false;
        wordStart = -1;
        wordHasQuoteOrEscape = false;
      } else {
        flushWord();
      }
      emptyParenCandidate = false;
      afterCompoundClose = false;
      if (ch === '<' && arithCloseIndex < 0 && suppressHeredocDepth < 0 && !inDoubleBracket) {
        const next1 = skipLineContinuations(input, i + 1);
        if (input[next1] === '<') {
          const next2 = skipLineContinuations(input, next1 + 1);
          if (input[next2] === '<') {
            awaitingHeredocOp = undefined;
            prevWasRedirect = true;
            i = next2 + 1;
            continue;
          }
          if (input[next2] === '-') {
            awaitingHeredocOp = '<<-';
            prevWasRedirect = false;
            i = next2 + 1;
            continue;
          }
          awaitingHeredocOp = '<<';
          prevWasRedirect = false;
          i = next1 + 1;
          continue;
        }
      }
      awaitingHeredocOp = undefined;
      prevWasRedirect = !inDoubleBracket;
      i += 1;
      continue;
    }
    markWordStart(i);
    wordBuf += ch;
    emptyParenCandidate = false;
    i += 1;
  }
  return -1;
}


export function findBalancedParenCloseUncached(
  input: string,
  openParenIndex: number,
  remainingCloses: Int32Array,
  scanLimit: number,
  memo: ParenMemo,
  callbacks: CommandScanCallbacks,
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
  let atAssignmentPos = true;
  let prevWasRedirect = false;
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
      prevWasRedirect = false;
      afterCompoundClose = false;
      return;
    }

    if (prevWasRedirect) {
      prevWasRedirect = false;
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
      atAssignmentPos = true;
      afterCompoundClose = false;
      if (w === '--') afterTime = false;
      return;
    }
    if (afterFnOrCoproc && (quoted || !CMD_START_KEYWORDS.has(w))) {
      // Optional name after `function <name> { ... }` or `coproc "C" { ... }`:
      // the following `{` / compound keyword still begins at command position!
      atCommandStart = true;
      atAssignmentPos = true;
      afterCompoundClose = false;
      afterFnOrCoproc = false;
      afterTime = false;
      return;
    }
    if (!quoted && atCommandStart && CMD_START_KEYWORDS.has(w)) {
      atCommandStart = true;
      atAssignmentPos = true;
      afterCompoundClose = false;
      afterTime = w === 'time';
      afterFnOrCoproc = w === 'function' || w === 'coproc';
    } else {
      const rawWord = rawWordStart >= 0 ? input.slice(rawWordStart, i) : w;
      const keepAssign = atAssignmentPos && (isEnvAssignmentToken(rawWord) || (!quoted && ASSIGNMENT_START_KEYWORDS.has(w)));
      atCommandStart = false;
      atAssignmentPos = keepAssign;
      afterCompoundClose = false;
      afterTime = false;
      afterFnOrCoproc = false;
    }
  };
  while (i < input.length) {
    memo.balancedScanSteps += 1;
    if (memo.balancedScanSteps > scanLimit) {
      memo.balancedScanBudgetExceeded = true;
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
        const close = callbacks.findParamExpansionClose(input, afterDollar);
        if (close < 0) return -1;
        i = close + 1;
        continue;
      }
      if (nextCh === '(') {
        markWordStart(i);
        wordHasQuoteOrEscape = true;
        emptyParenCandidate = false;
        const close = callbacks.findDollarParenClose(input, afterDollar);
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
            const inner = callbacks.findDollarParenClose(input, afterDollar);
            if (inner < 0) return -1;
            i = inner + 1;
          } else if (nextCh === '{') {
            const inner = callbacks.findParamExpansionClose(input, afterDollar, true);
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
    if (ch === ';') {
      const next1 = skipLineContinuations(input, i + 1);
      if (input[next1] === ';') {
        flushWord();
        awaitingHeredocOp = undefined;
        prevWasRedirect = false;
        const top = caseDepthStack[caseDepthStack.length - 1];
        if (!inDoubleBracket && top && !top.awaitingIn && top.parenDepth === depth) {
          top.inPattern = true;
          top.patternTokens = 0;
        }
        if (!inDoubleBracket) {
          atCommandStart = true;
          atAssignmentPos = true;
          afterCompoundClose = false;
          afterTime = false;
          afterFnOrCoproc = false;
        }
        emptyParenCandidate = false;
        const next2 = skipLineContinuations(input, next1 + 1);
        i = input[next2] === '&' ? next2 + 1 : next1 + 1;
        continue;
      }
      if (input[next1] === '&') {
        flushWord();
        awaitingHeredocOp = undefined;
        prevWasRedirect = false;
        const top = caseDepthStack[caseDepthStack.length - 1];
        if (!inDoubleBracket && top && !top.awaitingIn && top.parenDepth === depth) {
          top.inPattern = true;
          top.patternTokens = 0;
        }
        if (!inDoubleBracket) {
          atCommandStart = true;
          atAssignmentPos = true;
          afterCompoundClose = false;
          afterTime = false;
          afterFnOrCoproc = false;
        }
        emptyParenCandidate = false;
        i = next1 + 1;
        continue;
      }
    }
    if (ch === '{' && !wordStarted && !awaitingHeredocOp && !inDoubleBracket) {
      const namedFd = callbacks.matchNamedFdPrefixLength(input, i);
      if (namedFd) {
        const afterFd = skipLineContinuations(input, namedFd.end);
        const redirCh = input[afterFd];
        if (redirCh === '<' || redirCh === '>') {
          emptyParenCandidate = false;
          i = afterFd;
          continue;
        }
      }
    }
    if (ch === '[' && atAssignmentPos && !prevWasRedirect && !awaitingHeredocOp && !inDoubleBracket && wordStarted && /^[A-Za-z_][A-Za-z0-9_]*$/.test(wordBuf)) {
      const subClose = callbacks.findArrayAssignmentSubscriptClose(input, i);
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
        const arrClose = callbacks.findArrayLiteralClose(input, i);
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
            const close = callbacks.findArithmeticParenClose(input, i);
            if (close >= 0) arithCloseIndex = close;
            else if (suppressHeredocDepth < 0) suppressHeredocDepth = depth + 2;
          }
        }
        depth += 1;
        if (!inDoubleBracket) {
          atCommandStart = true;
          atAssignmentPos = true;
          prevWasRedirect = false;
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
        atAssignmentPos = true;
        prevWasRedirect = false;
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
      if (depth === 0) {
        consumeBehindClose(input, i, pendingHeredocs, memo, ')');
        return i;
      }
      // After `f()` empty parentheses, the function body begins at command position (`f() case ...`).
      atCommandStart = !inDoubleBracket && wasEmptyParen;
      atAssignmentPos = atCommandStart;
      prevWasRedirect = false;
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
        const consumed = consumePendingHeredocs(input, i, queued, memo, ')');
        if (consumed.unterminated) return -1;
        i = consumed.nextIndex;
      }
      if (!inDoubleBracket) {
        atCommandStart = true;
        atAssignmentPos = true;
        prevWasRedirect = false;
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
      prevWasRedirect = false;
      const top = caseDepthStack[caseDepthStack.length - 1];
      if (!inDoubleBracket && ch === '|' && top && top.inPattern && top.parenDepth === depth) {
        top.patternTokens += 1;
        afterCompoundClose = false;
      } else if (!inDoubleBracket) {
        atCommandStart = true;
        atAssignmentPos = true;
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
      const nextAfterDir = skipLineContinuations(input, i + 1);
      if (input[nextAfterDir] === '(') {
        markWordStart(i);
        wordHasQuoteOrEscape = true;
        emptyParenCandidate = false;
        enterParenScan();
        let close = -1;
        try {
          close = callbacks.findBalancedParenClose(input, nextAfterDir);
        } finally {
          leaveParenScan();
        }
        if (close < 0) return -1;
        i = close + 1;
        continue;
      }
      if (wordStarted && !wordHasQuoteOrEscape && callbacks.isRedirectFdPrefixWord(wordBuf)) {
        wordBuf = '';
        wordStarted = false;
        wordStart = -1;
        wordHasQuoteOrEscape = false;
      } else {
        flushWord();
      }
      emptyParenCandidate = false;
      afterCompoundClose = false;
      if (ch === '<' && arithCloseIndex < 0 && suppressHeredocDepth < 0 && !inDoubleBracket) {
        const next1 = skipLineContinuations(input, i + 1);
        if (input[next1] === '<') {
          const next2 = skipLineContinuations(input, next1 + 1);
          if (input[next2] === '<') {
            awaitingHeredocOp = undefined;
            prevWasRedirect = true;
            i = next2 + 1;
            continue;
          }
          if (input[next2] === '-') {
            awaitingHeredocOp = '<<-';
            prevWasRedirect = false;
            i = next2 + 1;
            continue;
          }
          awaitingHeredocOp = '<<';
          prevWasRedirect = false;
          i = next1 + 1;
          continue;
        }
      }
      awaitingHeredocOp = undefined;
      prevWasRedirect = !inDoubleBracket;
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
