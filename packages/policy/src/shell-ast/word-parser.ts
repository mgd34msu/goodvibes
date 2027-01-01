/**
 * Shell word parsing, line-continuation stripping, and top-level POSIX shell tokenization.
 */

import {
  ASSIGNMENT_START_KEYWORDS,
  decodeAnsiCBody,
  findAnsiCQuoteClose,
  findBacktickClose,
  getNoForkCmdSubBodyStart,
  hasDollarQuotedHeredocDelimiter,
  isEnvAssignmentToken,
  isNoForkCmdSubStart,
  lineContinuationLength,
  skipLineContinuations,
  unescapeBacktickBody,
} from './quoting.ts';
import { consumePendingHeredocs, otherReading, readingAs, ReadsAs, type OtherReading, type PendingHeredoc } from './here-documents.ts';
import {
  getCloseBracesRemaining,
  memoHasBudgetExceeded,
  pinParenMemo,
  unpinParenMemo,
  withOwnParenMemos,
  type ParenMemo,
} from './delimiter-memo.ts';
import {
  findArithmeticParenClose,
  findArrayAssignmentSubscriptClose,
  findArrayLiteralClose,
  findBalancedParenClose,
  findDollarParenClose,
  findExtglobParenClose,
  findParamExpansionClose,
  isRedirectFdPrefixWord,
  isStandaloneRedirectOperator,
  matchNamedFdPrefixLength,
  matchRedirectFdOperatorAt,
} from './delimiters.ts';
import {
  extractCompoundArraySubscripts,
  extractEmbeddedSubstitutions,
  extractParamArithmeticSlices,
  extractUnquotedHeredocSubstitutions,
} from './substitutions.ts';
import { hasUnquotedBraceExpansionAt } from './braces-and-globs.ts';
import { isInHaste, Memory, remembered, remembering } from './judgment-cache.ts';


export interface ShellWord {
  /** Raw source slice as written in the command string. */
  readonly raw: string;
  /** Unquoted / ANSI-C-decoded string representation. */
  readonly value: string;
  /** True when the shell builds this word dynamically via `$VAR`, `${...}`, `$(...)`, or backticks. */
  readonly built: boolean;
  /** Extracted nested command substitution bodies (`$(...)` and `` `...` ``) inside this word. */
  readonly substitutions: readonly string[];
  /** Extracted Bash 5.3 / ksh93 / mksh no-fork command substitution bodies (`${ cmd; }` and `${| cmd; }`) that execute in the current shell. */
  readonly currentShellSubstitutions?: readonly string[] | undefined;
  /** True when nested expansion extraction hit the recursion depth cap (must fail closed). */
  readonly truncated?: boolean | undefined;
  /** True when the word contains an unquoted shell glob character (`*`, `?`, `[`) excluding bare `[`/`[[`. */
  readonly hasUnquotedGlob?: boolean | undefined;
  /** True when the word contains an unquoted bash brace expansion (`{a,b}` or `{x..y}`). */
  readonly hasUnquotedBrace?: boolean | undefined;
  /** True when this word was produced by expanding an unquoted bash brace expression (`{a,b}` or `{x..y}`). */
  readonly fromBraceExpansion?: boolean | undefined;
  /** True for a brace expression as it is written that comes to more words than are taken for it. The first of them stand before it. */
  readonly hasMoreWords?: boolean | undefined;
  /** Raw unquoted here-document bodies attached to a `<<EOF` / `<<-EOF` delimiter token. */
  readonly heredocBodies?: readonly string[] | undefined;
  /** Raw quoted here-document bodies attached to a `<<'EOF'` / `<<"EOF"` / `<<\EOF` delimiter token (no shell expansion). */
  readonly quotedHeredocBodies?: readonly string[] | undefined;
  /** Where the word starts in the `text` that `tokenizeShell` returns. */
  readonly at?: number | undefined;
}

export type ShellToken =
  | { readonly kind: 'word'; readonly word: ShellWord }
  | {
      readonly kind: 'op';
      readonly op: string;
      /** The first bracket of `((…))`. */
      readonly opensSum?: boolean | undefined;
    };

/** Characters that mean nothing but themselves within a word, wherever in it they stand. */
const PLAIN_CHARS_RE = /[\w@%+:.,/=~^#-]+/y;
const PLAIN_WORD_RE = /^[\w@%+:.,/=~^#-]*$/;
/** The same within double quotes. */
const PLAIN_IN_QUOTES_RE = /[^"\\$`]+/y;

/** Where the plain characters from there on end, within double quotes. */
function endOfPlain(text: string, from: number): number {
  PLAIN_IN_QUOTES_RE.lastIndex = from;
  return PLAIN_IN_QUOTES_RE.test(text) ? PLAIN_IN_QUOTES_RE.lastIndex : from;
}

/**
 * Unquote a single raw shell word, preserving whether the shell builds it dynamically
 * (`$VAR`, `${...}`, `$(...)`, backticks) and extracting embedded command substitution bodies.
 */
export function parseShellWord(raw: string): ShellWord {
  if (PLAIN_WORD_RE.test(raw)) return { raw, value: raw, built: false, substitutions: [] };
  const rawMemo = pinParenMemo(raw);
  try {
  let value = '';
  let built = false;
  let hasUnquotedGlob = false;
  let hasUnquotedBrace = false;
  let lastBracketClose = -2;
  const braceScanBudget = { steps: 0, limit: Math.max(4_096, raw.length * 4), exceeded: false };
  const substitutions: string[] = [];
  const currentShellSubstitutions: string[] = [];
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
            extractEmbeddedSubstitutions(raw.slice(afterOpen + 1, firstClose), substitutions, 0, false, overflow, currentShellSubstitutions);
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
        const noForkStart = getNoForkCmdSubBodyStart(raw, afterDollar);
        const close = findParamExpansionClose(raw, afterDollar);
        if (close >= 0) {
          built = true;
          if (noForkStart >= 0) {
            const body = raw.slice(noForkStart, close);
            if (body.trim()) currentShellSubstitutions.push(body);
          } else {
            const paramBody = raw.slice(afterDollar + 1, close);
            extractEmbeddedSubstitutions(paramBody, substitutions, 0, true, overflow, currentShellSubstitutions);
            for (const arithSlice of extractParamArithmeticSlices(paramBody, 0, false)) {
              // Bash evaluates array subscripts & substring offsets after quote removal, so single quotes do not suppress `$(...)`.
              extractEmbeddedSubstitutions(arithSlice, substitutions, 0, false, overflow, currentShellSubstitutions);
            }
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
                extractEmbeddedSubstitutions(raw.slice(afterOpen + 1, firstClose), substitutions, 0, false, overflow, currentShellSubstitutions);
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
            const noForkStart = getNoForkCmdSubBodyStart(raw, afterDollar);
            const close = findParamExpansionClose(raw, afterDollar, true);
            if (close >= 0) {
              built = true;
              if (noForkStart >= 0) {
                const body = raw.slice(noForkStart, close);
                if (body.trim()) currentShellSubstitutions.push(body);
              } else {
                // Inside double-quoted `"${...}"`, single quotes do NOT suppress `$(...)`/backticks.
                const paramBody = raw.slice(afterDollar + 1, close);
                extractEmbeddedSubstitutions(paramBody, substitutions, 0, false, overflow, currentShellSubstitutions);
                for (const arithSlice of extractParamArithmeticSlices(paramBody, 0, true)) {
                  extractEmbeddedSubstitutions(arithSlice, substitutions, 0, false, overflow, currentShellSubstitutions);
                }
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
        const end = endOfPlain(raw, i + 1);
        value += raw.slice(i, end);
        i = end;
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
    if (ch === '*' || ch === '?') {
      hasUnquotedGlob = true;
    } else if (ch === '[' && !hasUnquotedGlob) {
      if (lastBracketClose === -2) lastBracketClose = raw.lastIndexOf(']');
      if (lastBracketClose > i) hasUnquotedGlob = true;
    } else if ((ch === '@' || ch === '+' || ch === '!') && !hasUnquotedGlob && raw[skipLineContinuations(raw, i + 1)] === '(') {
      hasUnquotedGlob = true;
    } else if (ch === '{' && !hasUnquotedBrace) {
      const remainingBraces = getCloseBracesRemaining(rawMemo);
      if (hasUnquotedBraceExpansionAt(raw, i, remainingBraces, braceScanBudget)) {
        hasUnquotedBrace = true;
        if (braceScanBudget.exceeded) overflow.truncated = true;
      }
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
        extractEmbeddedSubstitutions(sub, substitutions, 0, false, overflow, currentShellSubstitutions);
      }
    }
  }

  if (memoHasBudgetExceeded(rawMemo)) {
    overflow.truncated = true;
  }

  const effectiveGlob = hasUnquotedGlob && raw !== '[' && raw !== '[[' && !isEnvAssignmentToken(raw);
  return {
    raw,
    value,
    built,
    substitutions,
    ...(currentShellSubstitutions.length > 0 ? { currentShellSubstitutions } : {}),
    ...(overflow.truncated ? { truncated: true } : {}),
    ...(effectiveGlob ? { hasUnquotedGlob: true } : {}),
    ...(hasUnquotedBrace ? { hasUnquotedBrace: true } : {}),
  };
  } finally {
    unpinParenMemo(rawMemo);
  }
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
  commandContext = true,
): string {
  if (depth > 32) {
    if (overflow) overflow.truncated = true;
    return input;
  }
  if (!input.includes('\\\n') && !input.includes('\\\r\n')) return input;
  const memo = pinParenMemo(input);
  try {
  let linesBefore = '';
  let out = '';
  let i = 0;
  let unpairedDollar = false;
  let suppressHeredocUntil = -1;
  const trackCommands = !inDouble && commandContext;
  let atAssignmentPos = trackCommands;
  let afterTime: 'none' | 'time' | 'time-p' = 'none';
  let afterRedirectOp = false;
  let currentWord = '';
  const pendingHeredocs: PendingHeredoc[] = [];
  const flushStripWord = (): void => {
    if (!currentWord) return;
    if (afterRedirectOp) {
      afterRedirectOp = false;
    } else if (atAssignmentPos) {
      if (currentWord === 'time') {
        atAssignmentPos = true;
        afterTime = 'time';
      } else if (afterTime === 'time' && currentWord === '-p') {
        atAssignmentPos = true;
        afterTime = 'time-p';
      } else if ((afterTime === 'time' || afterTime === 'time-p') && currentWord === '--') {
        atAssignmentPos = true;
        afterTime = 'none';
      } else {
        afterTime = 'none';
        atAssignmentPos = isEnvAssignmentToken(currentWord) || ASSIGNMENT_START_KEYWORDS.has(currentWord);
      }
    } else {
      afterTime = 'none';
    }
    currentWord = '';
  };
  while (i < input.length) {
    if (suppressHeredocUntil >= 0 && i > suppressHeredocUntil) {
      suppressHeredocUntil = -1;
    }
    const ch = input[i]!;
    if (trackCommands && ch === '\n' && pendingHeredocs.length > 0) {
      flushStripWord();
      atAssignmentPos = true;
      afterTime = 'none';
      afterRedirectOp = false;
      out += '\n';
      i += 1;
      unpairedDollar = false;
      const { nextIndex, unterminated } = consumePendingHeredocs(input, i, pendingHeredocs.splice(0, pendingHeredocs.length), memo);
      out += input.slice(i, nextIndex);
      i = nextIndex;
      if (unterminated && overflow) overflow.truncated = true;
      continue;
    }
    if (
      trackCommands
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
        if (memo.bracketScanBudgetExceeded && overflow) overflow.truncated = true;
        if (subClose >= 0) {
          const innerSub = input.slice(identEnd + 1, subClose);
          const strippedInner = stripLineContinuationsOutsideSingleQuotes(innerSub, false, depth + 1, overflow, false);
          out += `${identStr}[${strippedInner}]`;
          currentWord = `${identStr}[0]`;
          i = subClose + 1;
          unpairedDollar = false;
          continue;
        }
      }
    }
    // Named-FD redirection `{var}>...` / `{arr[expr]}>...`: strip subscript in non-command context
    // without flushing it as a command word (preserving `atAssignmentPos`) so `1<<X` inside `[...]` never queues a heredoc.
    if (trackCommands && !afterRedirectOp && currentWord.length === 0 && ch === '{') {
      const namedFd = matchNamedFdPrefixLength(input, i);
      if (namedFd) {
        const afterFd = skipLineContinuations(input, namedFd.end);
        const redirCh = input[afterFd];
        if (redirCh === '<' || redirCh === '>') {
          const strippedSub = namedFd.rawSubscript !== undefined
            ? `[${stripLineContinuationsOutsideSingleQuotes(namedFd.rawSubscript, false, depth + 1, overflow, false)}]`
            : '';
          out += `{${namedFd.varName}${strippedSub}}`;
          i = afterFd;
          unpairedDollar = false;
          continue;
        }
      }
    }
    // Compound array literal `NAME=(...)` / `NAME+=(...)`: consume balanced array literal in non-command context
    // so `<<` inside array subscripts (`a=( [1<<'X'\n]=0 )`) never queues a fake heredoc!
    if (
      trackCommands
      && !afterRedirectOp
      && ch === '('
      && /^[A-Za-z_][A-Za-z0-9_]*\+?=$/.test(currentWord)
    ) {
      const arrClose = findArrayLiteralClose(input, i);
      if (memo.balancedScanBudgetExceeded && overflow) overflow.truncated = true;
      if (arrClose >= 0) {
        const inner = input.slice(i + 1, arrClose);
        const strippedInner = stripLineContinuationsOutsideSingleQuotes(inner, false, depth + 1, overflow, false);
        const arrOut = `(${strippedInner})`;
        out += arrOut;
        currentWord += arrOut;
        i = arrClose + 1;
        unpairedDollar = false;
        continue;
      }
    }
    // Process substitution `<(...)` / `>(...)` runs in its own command context with isolated heredocs.
    if (!inDouble && (ch === '<' || ch === '>')) {
      const nextAfterDir = skipLineContinuations(input, i + 1);
      if (input[nextAfterDir] === '(') {
        const close = findBalancedParenClose(input, nextAfterDir);
        if (memo.balancedScanBudgetExceeded && overflow) overflow.truncated = true;
        if (close >= 0) {
          const inner = input.slice(nextAfterDir + 1, close);
          const strippedInner = stripLineContinuationsOutsideSingleQuotes(inner, false, depth + 1, overflow, true);
          const procSubOut = `${ch}(${strippedInner})`;
          out += procSubOut;
          if (trackCommands) currentWord += procSubOut;
          i = close + 1;
          unpairedDollar = false;
          continue;
        }
      }
    }
    if (trackCommands && suppressHeredocUntil < 0 && ch === '<') {
      const next1 = skipLineContinuations(input, i + 1);
      if (input[next1] === '<') {
        if (isRedirectFdPrefixWord(currentWord)) {
          currentWord = '';
        } else {
          flushStripWord();
        }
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
          if (/[ \t\n;&|()<>]/.test(dch)) break;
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
          pendingHeredocs.push({ delimiter: parsedDelim.value, stripTabs, quoted: /['"\\]/.test(delimOut), targetTokenIndex: -1 });
        }
        out += `${stripTabs ? '<<-' : '<<'}${hadSpace ? ' ' : ''}${delimOut}`;
        i = j;
        unpairedDollar = false;
        continue;
      }
    }
    if (trackCommands) {
      if (ch === ' ' || ch === '\t') {
        flushStripWord();
      } else if (ch === '\n' || ch === ';' || ch === '&' || ch === '|' || ch === '(' || ch === ')') {
        flushStripWord();
        afterRedirectOp = false;
        afterTime = 'none';
        atAssignmentPos = true;
      } else if ((ch === '<' || ch === '>') && input[skipLineContinuations(input, i + 1)] !== '(') {
        if (isRedirectFdPrefixWord(currentWord)) {
          currentWord = '';
        } else {
          flushStripWord();
        }
        afterRedirectOp = true;
      }
    }
    if (
      !inDouble
      && ch === '#'
      && (!trackCommands || currentWord.length === 0)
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
      if (trackCommands) currentWord += input.slice(i, i + 2);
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
      if (trackCommands) currentWord += input.slice(i, end);
      i = end;
      unpairedDollar = false;
      continue;
    }
    if (trackCommands && !unpairedDollar && ch === '(') {
      const nextAfterCont = skipLineContinuations(input, i + 1);
      if (input[nextAfterCont] === '(') {
        const close = findArithmeticParenClose(input, i);
        if (close >= 0) {
          let firstClose = close - 1;
          while (firstClose > nextAfterCont && input[firstClose] !== ')') firstClose -= 1;
          const inner = input.slice(nextAfterCont + 1, firstClose);
          out += `((${stripLineContinuationsOutsideSingleQuotes(inner, false, depth + 1, overflow, false)}))`;
          i = close + 1;
          continue;
        } else {
          if (memo.arithScanBudgetExceeded && overflow) {
            overflow.truncated = true;
          }
          if (suppressHeredocUntil < input.length) {
            const innerClose = findBalancedParenClose(input, nextAfterCont);
            if (memo.balancedScanBudgetExceeded && overflow) overflow.truncated = true;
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
        let spanOut: string;
        if (input[nextAfterCont] === '(' && memo.arithCloseMemo.get(i) === close) {
          let firstClose = close - 1;
          while (firstClose > nextAfterCont && input[firstClose] !== ')') firstClose -= 1;
          const inner = input.slice(nextAfterCont + 1, firstClose);
          spanOut = `((${stripLineContinuationsOutsideSingleQuotes(inner, false, depth + 1, overflow, false)}))`;
        } else {
          const inner = input.slice(i + 1, close);
          spanOut = `(${stripLineContinuationsOutsideSingleQuotes(inner, false, depth + 1, overflow, true)})`;
        }
        out += spanOut;
        if (trackCommands) currentWord += spanOut;
        i = close + 1;
        continue;
      }
    }
    if (unpairedDollar && ch === '{') {
      unpairedDollar = false;
      const isNoFork = isNoForkCmdSubStart(input, i);
      const close = findParamExpansionClose(input, i, inDouble);
      if (close >= 0) {
        let spanOut: string;
        if (isNoFork) {
          const afterOpen = skipLineContinuations(input, i + 1);
          const leadCh = input[afterOpen]!;
          const body = input.slice(afterOpen + 1, close);
          spanOut = `{${leadCh}${stripLineContinuationsOutsideSingleQuotes(body, false, depth + 1, overflow, true)}}`;
        } else {
          const inner = input.slice(i + 1, close);
          spanOut = `{${stripLineContinuationsOutsideSingleQuotes(inner, inDouble, depth + 1, overflow, false)}}`;
        }
        out += spanOut;
        if (trackCommands) currentWord += spanOut;
        i = close + 1;
        continue;
      }
      if (overflow) overflow.truncated = true;
    }
    if (ch === '`') {
      unpairedDollar = false;
      const close = findBacktickClose(input, i + 1);
      if (close >= 0) {
        const inner = input.slice(i + 1, close);
        const spanOut = `\`${stripLineContinuationsOutsideSingleQuotes(inner, false, depth + 1, overflow, false)}\``;
        out += spanOut;
        if (trackCommands) currentWord += spanOut;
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
            if (input[nextAfter] === '(' && memo.arithCloseMemo.get(j) === close) {
              let firstClose = close - 1;
              while (firstClose > nextAfter && input[firstClose] !== ')') firstClose -= 1;
              dqOut += `((${stripLineContinuationsOutsideSingleQuotes(input.slice(nextAfter + 1, firstClose), false, depth + 1, overflow, false)}))`;
            } else {
              dqOut += `(${stripLineContinuationsOutsideSingleQuotes(input.slice(j + 1, close), false, depth + 1, overflow, true)})`;
            }
            j = close + 1;
            continue;
          }
        }
        if (dqUnpairedDollar && dch === '{') {
          dqUnpairedDollar = false;
          const isNoFork = isNoForkCmdSubStart(input, j);
          const close = findParamExpansionClose(input, j, true);
          if (close >= 0) {
            if (isNoFork) {
              const afterOpen = skipLineContinuations(input, j + 1);
              const leadCh = input[afterOpen]!;
              const body = input.slice(afterOpen + 1, close);
              dqOut += `{${leadCh}${stripLineContinuationsOutsideSingleQuotes(body, false, depth + 1, overflow, true)}}`;
            } else {
              dqOut += `{${stripLineContinuationsOutsideSingleQuotes(input.slice(j + 1, close), true, depth + 1, overflow, false)}}`;
            }
            j = close + 1;
            continue;
          }
          if (overflow) overflow.truncated = true;
        }
        if (dch === '`') {
          dqUnpairedDollar = false;
          const close = findBacktickClose(input, j + 1);
          if (close >= 0) {
            dqOut += `\`${stripLineContinuationsOutsideSingleQuotes(input.slice(j + 1, close), false, depth + 1, overflow, false)}\``;
            j = close + 1;
            continue;
          }
        }
        dqOut += dch;
        dqUnpairedDollar = dch === '$' ? !dqUnpairedDollar : false;
        j += 1;
      }
      out += dqOut;
      if (trackCommands) currentWord += dqOut;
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
    if (trackCommands && !/[ \t\n;&|()<>]/.test(ch)) {
      currentWord += ch;
    }
    if (ch === '\n') {
      // The end of `out` is looked at for each `#`, which puts all of its parts together.
      linesBefore += out;
      out = '';
    }
    unpairedDollar = ch === '$' ? !unpairedDollar : false;
    i += 1;
  }
  if (overflow && memoHasBudgetExceeded(memo)) {
    overflow.truncated = true;
  }
  return linesBefore + out;
  } finally {
    unpinParenMemo(memo);
  }
}


/**
 * Tokenize a POSIX shell script/command into operator and word tokens (bounded by `maxTokens`).
 * `text` is the input the words were read from, without its line continuations. When it is `truncated`, the first `readable`
 * tokens are right all the same: those in the lines before the one that can't be read, or all when only a here-document is open
 * to the end, has something in it that can't be read, or has a mark at its end that not every shell reads the same way.
 */
export function tokenizeShell(rawInput: string, maxTokens = 8_192): ShellTokens {
  const last = remembered<{ read?: ShellTokens; maxTokens: number }>('tokens', rawInput, () => ({ maxTokens: 0 }));
  // Where the bound wasn't reached, a wider or narrower one that isn't reached either comes to the same.
  if (last.read && (last.maxTokens === maxTokens || (last.read.tokens.length < last.maxTokens && last.read.tokens.length <= maxTokens))) {
    return last.read;
  }
  last.read = readTokens(rawInput, maxTokens);
  last.maxTokens = maxTokens;
  return last.read;
}

interface ShellTokens {
  readonly tokens: readonly ShellToken[];
  readonly truncated: boolean;
  readonly readable: number;
  /** A shell can read it. It only has brackets in brackets to a depth at which the search for their ends was given up. */
  readonly isTooDeep: boolean;
  /** Where a here-document or an array in it ends elsewhere, see `otherReadings`. */
  readonly endsOtherwise: ParenMemo['endsOtherwise'];
  readonly text: string;
  readonly comments: readonly Comment[];
}

/** From its `#` to the end of the line. Those in `$( )` aren't among them. */
export interface Comment {
  readonly at: number;
  readonly end: number;
}

interface OtherReadings {
  readonly texts: readonly string[];
  /** There are too many places in it where they read otherwise to find out what comes of it. */
  readonly isCut: boolean;
}

const NONE: OtherReadings = { texts: [], isCut: false };
/** The text is read anew from each such place on. So many characters are read that way for one shell, and so many where everything else stands still for it. */
const MOST_READ_ANEW = 128 * 1024 * 1024;
const MOST_READ_ANEW_IN_HASTE = 1024 * 1024;

/**
 * The text as other shells read it, where a here-document or an array in it ends elsewhere for them: written so that it ends there for all.
 * None when they read the same. What only ksh reads otherwise counts where it may be the one that reads it.
 */
export function otherReadings(text: string, { endsOtherwise }: Pick<ShellTokens, 'endsOtherwise'>, isForKsh: boolean): OtherReadings {
  if (!endsOtherwise || (endsOtherwise === 'in ksh' && !isForKsh)) return NONE;
  return remembered(`other readings ${isForKsh} ${isInHaste()}`, text, () => {
    const readers: readonly Reader[] = [
      { rule: 'bash', losesRest: false },
      { rule: 'bash', losesRest: true },
      { rule: isForKsh ? 'ksh' : 'older bash', losesRest: false },
    ];
    const texts = new Set<string>();
    const most = isInHaste() ? MOST_READ_ANEW_IN_HASTE : MOST_READ_ANEW;
    for (const reader of readers) {
      const read = readAs(text, reader, most);
      if (read === 'cut') return { texts: [], isCut: true };
      if (read) texts.add(read.text);
    }
    return { texts: [...texts], isCut: false };
  });
}

type Reader = Pick<OtherReading, 'rule' | 'losesRest'>;

/** Nothing when it reads it no other way. */
function readAs(text: string, reader: Reader, most: number): { readonly text: string } | 'cut' | undefined {
  let isOther = false;
  let settled = '';
  let left = most;
  for (let rest = text; ; left -= rest.length) {
    if (left < 0) return 'cut';
    const reading: OtherReading = { ...reader, whole: rest, settled: 0 };
    const withEnds = (read: string, ends: Iterable<number>, upTo = read.length): string => {
      let at = 0;
      let out = '';
      for (const end of [...ends].filter((each) => each < upTo).sort((a, b) => a - b)) {
        out += `${read.slice(at, end)}\n`;
        at = end;
        isOther = true;
      }
      return out + read.slice(at, upTo);
    };
    try {
      const { text: read, ends } = withOwnParenMemos(() => remembering(() => readingAs(reading, () => readTokens(rest, Infinity)), new Memory()));
      settled += withEnds(read, ends);
      return isOther ? { text: settled } : undefined;
    } catch (error) {
      if (!(error instanceof ReadsAs)) throw error;
      isOther = true;
      settled += withEnds(error.input, error.ends, reading.settled);
      rest = error.input.slice(reading.settled, error.from) + error.text + error.input.slice(error.to);
    }
  }
}

function readTokens(rawInput: string, maxTokens: number): ShellTokens & { readonly ends: ReadonlySet<number> } {
  const stripOverflow = { truncated: false };
  const input = stripLineContinuationsOutsideSingleQuotes(rawInput, false, 0, stripOverflow, true);
  const reading = otherReading();
  if (reading) reading.whole = input;
  /** Up to here brackets were looked through for ends that only ksh sees. */
  let bracketsUntil = -1;
  const memo = pinParenMemo(input);
  try {
  const tokens: ShellToken[] = [];
  const comments: Comment[] = [];
  const pendingHeredocs: PendingHeredoc[] = [];
  let awaitingHeredocOp: '<<' | '<<-' | undefined;
  let atAssignmentPos = true;
  let afterTime: 'none' | 'time' | 'time-p' = 'none';
  let prevWasRedirect = false;
  let arithCloseIndex = -1;
  let suppressHeredocUntil = -1;
  let i = 0;
  let truncated = false;
  let isHeredocUnclear = false;
  let wholeLines = 0;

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
        || tok.op === ')'
        || tok.op === ';;'
        || tok.op === ';&'
        || tok.op === ';;&'
      ) {
        atAssignmentPos = true;
        afterTime = 'none';
        prevWasRedirect = false;
      } else if (isStandaloneRedirectOperator(tok.op)) {
        prevWasRedirect = true;
      }
    } else {
      if (prevWasRedirect) {
        prevWasRedirect = false;
      } else if (atAssignmentPos) {
        const isPlainUnquoted = !tok.word.built && !/['"\\]/.test(tok.word.raw);
        if (isPlainUnquoted && tok.word.value === 'time') {
          atAssignmentPos = true;
          afterTime = 'time';
        } else if (isPlainUnquoted && afterTime === 'time' && tok.word.value === '-p') {
          atAssignmentPos = true;
          afterTime = 'time-p';
        } else if (isPlainUnquoted && (afterTime === 'time' || afterTime === 'time-p') && tok.word.value === '--') {
          atAssignmentPos = true;
          afterTime = 'none';
        } else {
          afterTime = 'none';
          const keepAssign =
            isEnvAssignmentToken(tok.word.raw)
            || (isPlainUnquoted && ASSIGNMENT_START_KEYWORDS.has(tok.word.value));
          atAssignmentPos = keepAssign;
        }
      } else {
        afterTime = 'none';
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
      comments.push({ at: i, end: nl < 0 ? input.length : nl });
      if (nl < 0) break;
      i = nl;
      continue;
    }

    // Newline separator (+ consume any queued POSIX here-document bodies starting on the next line)
    if (ch === '\n') {
      awaitingHeredocOp = undefined;
      if (!pushToken({ kind: 'op', op: '\n' })) break;
      if (!truncated) wholeLines = tokens.length;
      i += 1;
      if (pendingHeredocs.length > 0) {
        const queued = pendingHeredocs.splice(0, pendingHeredocs.length);
        const consumed = consumePendingHeredocs(input, i, queued, memo);
        i = consumed.nextIndex;
        if (consumed.unterminated) isHeredocUnclear = true;
        for (let hi = 0; hi < queued.length; hi += 1) {
          const hd = queued[hi]!;
          const body = consumed.bodies[hi] ?? '';
          if (body.length > 0) {
            const targetTok = tokens[hd.targetTokenIndex];
            if (targetTok?.kind === 'word') {
              if (!hd.quoted) {
                const extraSubs: string[] = [];
                const extraCurrentShellSubs: string[] = [];
                const overflow = { truncated: false };
                const within = pinParenMemo(body);
                extractUnquotedHeredocSubstitutions(body, extraSubs, overflow, extraCurrentShellSubs);
                unpinParenMemo(within);
                // Only that one command doesn't come about then.
                if (overflow.truncated) isHeredocUnclear = true;
                if (within.endsOtherwise === 'in bash') memo.endsOtherwise = 'in bash';
                for (const end of within.ends) memo.ends.add(consumed.starts[hi]! + end);
                const mergedCurrentShellSubs = extraCurrentShellSubs.length > 0
                  ? [...(targetTok.word.currentShellSubstitutions ?? []), ...extraCurrentShellSubs]
                  : targetTok.word.currentShellSubstitutions;
                tokens[hd.targetTokenIndex] = {
                  kind: 'word',
                  word: {
                    ...targetTok.word,
                    substitutions: extraSubs.length > 0
                      ? [...targetTok.word.substitutions, ...extraSubs]
                      : targetTok.word.substitutions,
                    ...(mergedCurrentShellSubs && mergedCurrentShellSubs.length > 0
                      ? { currentShellSubstitutions: mergedCurrentShellSubs }
                      : {}),
                    heredocBodies: [...(targetTok.word.heredocBodies ?? []), body],
                  },
                };
              } else {
                tokens[hd.targetTokenIndex] = {
                  kind: 'word',
                  word: {
                    ...targetTok.word,
                    quotedHeredocBodies: [...(targetTok.word.quotedHeredocBodies ?? []), body],
                  },
                };
              }
            }
          }
        }
      }
      if (reading && suppressHeredocUntil < 0) reading.settled = i;
      continue;
    }

    // Check fd-prefixed redirections (`2>&1`, `0<file`, `2>>log`, `0<<EOF`)
    // and Bash 4.1+ named file-descriptor redirections (`{fd}>file`, `{arr[0]}<file`, `{a[$(cmd)]}>file`, `{fd}>&-`).
    const fdMatch = matchRedirectFdOperatorAt(input, i);
    if (fdMatch) {
      if (!pushToken({ kind: 'op', op: fdMatch.op })) break;
      const redirKind = fdMatch.redirKind;
      awaitingHeredocOp = arithCloseIndex < 0 && suppressHeredocUntil < 0 && (redirKind === '<<' || redirKind === '<<-') ? redirKind : undefined;
      i += fdMatch.op.length;
      continue;
    }

    // Multi-char operators
    const matchedOp = /[&|;<>]/.test(ch) ? MULTI_CHAR_OPS.find((op) => input.startsWith(op, i)) : undefined;
    if (matchedOp) {
      if (!pushToken({ kind: 'op', op: matchedOp })) break;
      awaitingHeredocOp = arithCloseIndex < 0 && suppressHeredocUntil < 0 && (matchedOp === '<<' || matchedOp === '<<-') ? matchedOp : undefined;
      i += matchedOp.length;
      continue;
    }

    // Single-char operators (excluding `<(...)` / `>(...)` process substitutions, which are part of a word)
    if (
      ch === ';'
      || ch === '|'
      || ch === '&'
      || ch === '('
      || ch === ')'
      || ((ch === '<' || ch === '>') && input[skipLineContinuations(input, i + 1)] !== '(')
    ) {
      awaitingHeredocOp = undefined;
      let opensSum = false;
      if (arithCloseIndex < 0 && ch === '(') {
        const secondOpen = skipLineContinuations(input, i + 1);
        if (input[secondOpen] === '(') {
          const close = findArithmeticParenClose(input, i);
          if (close >= 0) {
            arithCloseIndex = close;
            opensSum = true;
          } else {
            if (memo.arithScanBudgetExceeded || memo.depthLimitExceeded) truncated = true;
            // Bash `parse_dparen` rolls back nested subshells `(( ... ) ...)` and does NOT consume
            // heredoc bodies inside the inner `(` at newlines; suppress heredoc swallowing until inner `)` closes.
            if (suppressHeredocUntil < input.length) {
              const innerClose = findBalancedParenClose(input, secondOpen);
              if (memo.balancedScanBudgetExceeded || memo.depthLimitExceeded) truncated = true;
              suppressHeredocUntil = Math.max(suppressHeredocUntil, innerClose >= 0 ? innerClose : input.length);
            }
          }
        }
      }
      if (reading?.rule === 'ksh' && ch === '(' && i > bracketsUntil) bracketsUntil = findBalancedParenClose(input, i);
      if (!pushToken(opensSum ? { kind: 'op', op: ch, opensSum } : { kind: 'op', op: ch })) break;
      i += 1;
      continue;
    }

    // Word accumulation
    const wordStart = i;
    let lastUnquotedChar = '';
    while (i < input.length) {
      PLAIN_CHARS_RE.lastIndex = i;
      if (PLAIN_CHARS_RE.test(input)) {
        i = PLAIN_CHARS_RE.lastIndex;
        lastUnquotedChar = input[i - 1]!;
        if (i >= input.length) break;
      }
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
          if (memo.bracketScanBudgetExceeded) truncated = true;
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
        // (outside arithmetic `(( ... ))`, preserving standalone command-start `!(cmd)` negated subshells,
        // and preserving Bash function definitions whose name ends with `+`/`@`/`!`/`*`/`?` like `f+() { ...; }`).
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
          const prevTok = tokens[tokens.length - 1];
          const prevTokIsFunction =
            prevTok?.kind === 'word'
            && !prevTok.word.built
            && !/['"\\]/.test(prevTok.word.raw)
            && prevTok.word.value === 'function';
          const afterOpenParen = skipLineContinuations(input, i + 1);
          let isFunctionDefParen = false;
          if ((atAssignmentPos || prevTokIsFunction) && input[afterOpenParen] === ')') {
            let look = afterOpenParen + 1;
            while (look < input.length) {
              const lcont = lineContinuationLength(input, look);
              if (lcont > 0) { look += lcont; continue; }
              const lch = input[look]!;
              if (lch === ' ' || lch === '\t' || lch === '\n') { look += 1; continue; }
              break;
            }
            const restHead = input.slice(look);
            if (
              restHead.startsWith('{')
              || restHead.startsWith('(')
              || /^(?:\[\[|if|while|until|for|select|case)(?:[ \t\n;&|()<>]|$)/.test(restHead)
            ) {
              isFunctionDefParen = true;
            }
          }
          if (!isFunctionDefParen) {
            const extClose = findExtglobParenClose(input, i);
            if (extClose < 0) { truncated = true; i = input.length; break; }
            i = extClose + 1;
            lastUnquotedChar = '';
            continue;
          }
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
            i = endOfPlain(input, i + 1);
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

    if (memoHasBudgetExceeded(memo)) {
      truncated = true;
    }

    const rawWord = input.slice(wordStart, i);
    if (rawWord.length > 0) {
      const parsedWord = parseShellWord(rawWord);
      if (!pushToken({ kind: 'word', word: { ...parsedWord, at: wordStart } })) break;
      if (awaitingHeredocOp) {
        if (hasDollarQuotedHeredocDelimiter(parsedWord.raw)) {
          // Bash decodes `<<$'EOF'`/`<<$"EOF"` to `EOF`, while POSIX `/bin/sh` (`dash`/`ash`)
          // keeps the literal `$` (`$EOF`). Fail closed on cross-shell heredoc delimiter differentials.
          isHeredocUnclear = true;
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

  return {
    tokens, truncated: truncated || isHeredocUnclear || stripOverflow.truncated, readable: truncated ? wholeLines : tokens.length, isTooDeep: memoHasBudgetExceeded(memo),
    endsOtherwise: memo.endsOtherwise, ends: memo.ends, text: input, comments,
  };
  } finally {
    unpinParenMemo(memo);
  }
}
