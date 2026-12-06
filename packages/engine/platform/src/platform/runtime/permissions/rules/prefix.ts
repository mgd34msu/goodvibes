/**
 * Prefix matching policy rule evaluator.
 *
 * PrefixRule matches tool calls by tool name and optionally the command prefix
 * of the first string argument. Independently testable, no external dependencies.
 */

import type {
  PrefixRule,
  EvaluationStep,
} from '../types.js';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { execShellCommands } from '../exec-command-text.js';
import {
  COMPOUND_CLOSING_KEYWORDS,
  extractUnquotedHeredocSubstitutions,
  findArithmeticParenClose,
  findBalancedParenClose,
  findExtglobClose,
  findParamExpansionClose,
  findUnquotedCaseCloseParen,
  isEmptyParenAhead,
  lineContinuationLength,
  matchRedirectAt,
  paramExpansionHasCommandSub,
  parseHeredocDelimiter,
  peekCompoundContinuationKeyword,
  skipAnsiCQuote,
  skipBacktick,
  skipBalancedParen,
  skipHeredocBody,
  skipLineContinuations,
  skipParamExpansion,
} from '../normalization/tokenizer.js';
import { isEnvAssignmentToken, matchEnvAssignmentPrefix } from '../normalization/canonicalizer.js';

/** Result returned by evaluatePrefixRule. */
export interface PrefixRuleResult {
  matched: boolean;
  step: EvaluationStep;
}

/**
 * toolMatchesPrefixPattern, Returns true if `toolName` is matched by the rule's
 * `toolPattern` field (which may be a single string, `'*'`, or an array).
 */
function toolMatchesPrefixPattern(
  toolName: string,
  toolPattern: string | string[],
): boolean {
  if (Array.isArray(toolPattern)) {
    return toolPattern.some((p) => p === '*' || p === toolName);
  }
  return toolPattern === '*' || toolPattern === toolName;
}

/**
 * extractCommandArgs, Extracts EVERY command string from args.
 * Understands the exec tool's real shape (`commands: [{ cmd | cmd_base64 }, ...]`),
 * flat `command`/`cmd` strings and installed commands (a workflow schedule or
 * hook action), all of them at once, so an allow rule must vouch for every
 * command text in the call; falls back to the first string value only for a
 * call that carries no command-bearing field at all.
 */
export function extractCommandArgs(args: Record<string, unknown>): string[] {
  const texts = execShellCommands(args);
  if (texts.length > 0) return texts;
  // A `commands` list that carries no text must not hand rules some other argument (the working directory) to judge.
  if (Array.isArray(args['commands'])) return [];
  for (const v of Object.values(args)) {
    if (typeof v === 'string') return [v];
  }
  return [];
}


const SPLIT_COMMAND_INTRO_KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'do', 'while', 'until', '{', '!']);

const SPLIT_COPROC_RESERVED_FOLLOWERS = new Set([
  'if', 'for', 'select', 'while', 'until', 'case', 'time', 'function', 'coproc', '{', '!', '[[',
]);

const STRIP_COPROC_COMPOUND_OPENERS = new Set([
  '{', '(', 'if', 'for', 'select', 'while', 'until', 'case', '[[', '((',
]);

function isSplitDelimiterChar(ch: string | undefined): boolean {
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
 * The shell command split at its top-level control operators (`;`, `&&`, `||`, `|`, `&`, newline).
 * `opaque` is true when the text also carries something that can run or write elsewhere without
 * being a separate segment: a command substitution (backticks, `$(`), an ANSI-C quote (`$'...'`),
 * a locale-translated string (`$"..."`), an unclosed or substitution-bearing `${...}`, a
 * redirection/heredoc, a subshell/arithmetic command, or a quote left open. Quoted text is data,
 * except that backticks, `$(`, and `${...}` still expand inside double quotes and unquoted heredoc
 * bodies.
 */
interface SplitShellSegmentEntry {
  readonly text: string;
  readonly inCasePattern: boolean;
}

function splitShellCommandDetailed(
  command: string,
  paramQuoteMode: 'strict' | 'bash' | 'posix' = 'strict',
): {
  readonly segments: readonly string[];
  readonly entries: readonly SplitShellSegmentEntry[];
  readonly opaque: boolean;
} {
  const entries: SplitShellSegmentEntry[] = [];
  let current = '';
  let opaque = false;
  let quote: '' | '\'' | '"' = '';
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
  let lastUnquotedChar = '';
  let parenDepth = 0;
  const caseStack: Array<{ readonly depth: number; state: 'header' | 'pattern' | 'body'; seenSubject: boolean; patternStart: boolean }> = [];
  const topCaseAtDepth = (): { readonly depth: number; state: 'header' | 'pattern' | 'body'; seenSubject: boolean; patternStart: boolean } | undefined => {
    const top = caseStack[caseStack.length - 1];
    return top !== undefined && top.depth === parenDepth ? top : undefined;
  };
  const isInCaseHeaderOrPattern = (): boolean => {
    const top = topCaseAtDepth();
    return top !== undefined && (top.state === 'header' || top.state === 'pattern');
  };
  let currentInCasePattern = false;
  const markCaseWord = (): void => {
    if (quote !== '') return;
    const top = topCaseAtDepth();
    if (top === undefined) return;
    if (top.state === 'header') top.seenSubject = true;
    else if (top.state === 'pattern') top.patternStart = false;
  };
  const pendingHeredocs: Array<{ readonly delimiter: string; readonly stripTabs: boolean; readonly wasQuoted: boolean }> = [];
  const flush = (): void => {
    const trimmed = current.trim();
    if (trimmed.length > 0) {
      entries.push({ text: trimmed, inCasePattern: currentInCasePattern });
    }
    current = '';
    currentInCasePattern = isInCaseHeaderOrPattern();
  };
  const clearPrefixStates = (): void => {
    afterFor = false;
    forState = '';
    afterTime = false;
    afterCoproc = false;
    functionState = '';
    afterFuncCandidate = false;
  };
  const len = command.length;
  for (let i = 0; i < len; i++) {
    const ch = command[i]!;
    if (quote === '\'') {
      if (ch === '\'') quote = '';
      current += ch;
      continue;
    }
    const cont = lineContinuationLength(command, i);
    if (cont > 0) {
      i += cont - 1;
      continue;
    }
    if (ch === '\\') {
      markCaseWord();
      current += ch + (command[i + 1] ?? '');
      i++;
      atWordStart = false;
      atCommandPos = false;
      lastUnquotedChar = '';
      clearPrefixStates();
      continue;
    }
    if (ch === '$') {
      const afterDollar = skipLineContinuations(command, i + 1);
      if (command[afterDollar] === '{') {
        markCaseWord();
        const close = findParamExpansionClose(command, i, quote === '"', paramQuoteMode);
        const end = close >= 0 ? close + 1 : len;
        if (close < 0 || paramExpansionHasCommandSub(command, i, close, quote === '"')) {
          opaque = true;
        }
        current += afterDollar === i + 1 ? command.slice(i, end) : `$${command.slice(afterDollar, end)}`;
        i = end - 1;
        atWordStart = false;
        atCommandPos = false;
        lastUnquotedChar = '';
        clearPrefixStates();
        continue;
      }
      if (command[afterDollar] === '(') {
        markCaseWord();
        opaque = true;
        const end = skipBalancedParen(command, i);
        current += afterDollar === i + 1 ? command.slice(i, end) : `$${command.slice(afterDollar, end)}`;
        i = end - 1;
        atWordStart = false;
        atCommandPos = false;
        lastUnquotedChar = '';
        clearPrefixStates();
        continue;
      }
    }
    if (ch === '`') {
      markCaseWord();
      opaque = true;
      const end = skipBacktick(command, i);
      current += command.slice(i, end);
      i = end - 1;
      atWordStart = false;
      atCommandPos = false;
      lastUnquotedChar = '';
      clearPrefixStates();
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = '';
      current += ch;
      continue;
    }
    // Unquoted `#` at word start begins a comment to end of line; leave `\n`/`\r` for separators and pending heredocs.
    if (atWordStart && ch === '#') {
      while (i + 1 < len && command[i + 1] !== '\n' && command[i + 1] !== '\r') i++;
      continue;
    }
    if (ch === '$') {
      const afterDollar = skipLineContinuations(command, i + 1);
      if (command[afterDollar] === '\'') {
        markCaseWord();
        opaque = true;
        const end = skipAnsiCQuote(command, i);
        current += afterDollar === i + 1 ? command.slice(i, end) : `$${command.slice(afterDollar, end)}`;
        i = end - 1;
        atWordStart = false;
        atCommandPos = false;
        clearPrefixStates();
        continue;
      }
      if (command[afterDollar] === '"') {
        markCaseWord();
        opaque = true;
        quote = '"';
        current += '$"';
        i = afterDollar;
        atWordStart = false;
        atCommandPos = false;
        clearPrefixStates();
        continue;
      }
    }
    if (ch === '\'' || ch === '"') {
      markCaseWord();
      quote = ch;
      current += ch;
      atWordStart = false;
      atCommandPos = false;
      lastUnquotedChar = '';
      clearPrefixStates();
      continue;
    }
    const afterCh = skipLineContinuations(command, i + 1);
    if ((ch === '<' || ch === '>') && command[afterCh] === '(') {
      markCaseWord();
      opaque = true;
      const end = skipBalancedParen(command, i);
      current += afterCh === i + 1 ? command.slice(i, end) : `${ch}${command.slice(afterCh, end)}`;
      i = end - 1;
      atWordStart = false;
      atCommandPos = false;
      clearPrefixStates();
      continue;
    }
    // Bash arithmetic command `(( ... ))` at command position or after `for`:
    // scan balanced parens without enqueueing `<<` in pendingHeredocs.
    if (!inDoubleBracket && (atCommandPos || afterFor) && ch === '(' && command[afterCh] === '(') {
      const arithClose = findArithmeticParenClose(command, i);
      if (arithClose >= 0) {
        const wasAfterFor = afterFor;
        opaque = true;
        current += command.slice(i, arithClose + 1);
        i = arithClose;
        clearPrefixStates();
        inEmptyFuncParens = false;
        if (peekCompoundContinuationKeyword(command, arithClose + 1, wasAfterFor) !== undefined) {
          flush();
          atWordStart = true;
          atCommandPos = true;
        } else {
          atWordStart = false;
          atCommandPos = false;
        }
        continue;
      }
    }
    // POSIX/Bash redirections (`[fd]<<-`, `[fd]<<<`, `[fd]<<`, `[fd]>>`, `[fd]<&`, `[fd]>&`,
    // `[fd]<>`, `[fd]>|`, `[fd]<`, `[fd]>`, `{varname}<...`, `{varname}>...`, `&>`, `&>>`):
    // consume intact before `&`/`|` control-operator splitting. Keep `opaque` unchanged ONLY
    // when the redirection is a proven harmless fd-dup/close or `/dev/null` sink/source.
    if (
      !inDoubleBracket
      && (
        ch === '<'
        || ch === '>'
        || (ch === '&' && command[afterCh] === '>')
        || (atWordStart && (ch === '{' || (ch >= '0' && ch <= '9')))
      )
    ) {
      const redir = matchRedirectAt(command, i);
      if (redir !== undefined) {
        if (redir.isHeredoc) {
          opaque = true;
          let k = redir.end;
          while (k < len) {
            const c2 = lineContinuationLength(command, k);
            if (c2 > 0) { k += c2; continue; }
            if (command[k] === ' ' || command[k] === '\t') { k++; continue; }
            break;
          }
          const parsed = parseHeredocDelimiter(command, k);
          if (parsed.end > k) {
            pendingHeredocs.push({ delimiter: parsed.delimiter, stripTabs: redir.stripTabs, wasQuoted: parsed.wasQuoted });
          }
          current += redir.operator + command.slice(redir.end, parsed.end);
          i = parsed.end - 1;
          atWordStart = true;
          afterFor = false;
          continue;
        }
        const afterOp = command.slice(redir.end);
        let harmlessTarget: string | undefined;
        if (!redir.operator.startsWith('{')) {
          if (/^(?:\d+)?(?:>&|<&)$/.test(redir.operator)) {
            harmlessTarget = /^[ \t]*(?:\d+|-)(?=$|[\s;&|<>()])/.exec(afterOp)?.[0];
          } else if (/^(?:\d*(?:>>?|>\||<)|&>>?)$/.test(redir.operator)) {
            harmlessTarget = /^[ \t]*\/dev\/null(?=$|[\s;&|<>()])/.exec(afterOp)?.[0];
          }
        }
        if (harmlessTarget !== undefined) {
          current += redir.operator + harmlessTarget;
          i = redir.end + harmlessTarget.length - 1;
        } else {
          opaque = true;
          current += redir.operator;
          i = redir.end - 1;
        }
        atWordStart = true;
        afterFor = false;
        continue;
      }
    }
    // Keep Bash extglob patterns (`@(...)`, `+(...)`, `*(...)`, `?(...)`, `!(...)`) intact so
    // inner `|` alternations (e.g. `case ax in @(a|b)x) cmd ;; esac`) do not split the segment.
    if (
      !inDoubleBracket
      && ch === '('
      && (lastUnquotedChar === '@' || lastUnquotedChar === '+' || lastUnquotedChar === '*' || lastUnquotedChar === '?' || lastUnquotedChar === '!')
      && (!atCommandPos || topCaseAtDepth()?.state === 'pattern')
    ) {
      const extClose = findExtglobClose(command, i);
      if (extClose >= 0) {
        opaque = true;
        current += command.slice(i, extClose + 1);
        i = extClose;
        atWordStart = false;
        atCommandPos = false;
        lastUnquotedChar = '';
        const topCase = topCaseAtDepth();
        if (topCase !== undefined && topCase.state === 'pattern') topCase.patternStart = false;
        clearPrefixStates();
        continue;
      }
    }
    if (ch === '>' || ch === '<' || ch === '(' || ch === ')') {
      opaque = true;
      current += ch;
      atWordStart = true;
      lastUnquotedChar = '';
      const topCase = topCaseAtDepth();
      if (ch === '(') {
        if (!inDoubleBracket && topCase !== undefined && topCase.state === 'pattern') {
          topCase.patternStart = false;
          atCommandPos = false;
        } else if (!inDoubleBracket && (afterFuncCandidate || functionState === 'maybe-parens') && isEmptyParenAhead(command, i + 1)) {
          parenDepth++;
          inEmptyFuncParens = true;
          atCommandPos = false;
        } else if (!inDoubleBracket) {
          parenDepth++;
          atCommandPos = true;
        }
      } else if (ch === ')') {
        if (!inDoubleBracket && topCase !== undefined && topCase.state === 'pattern') {
          topCase.state = 'body';
          topCase.patternStart = true;
          atCommandPos = true;
        } else if (inEmptyFuncParens) {
          if (parenDepth > 0) parenDepth--;
          inEmptyFuncParens = false;
          atCommandPos = true;
        } else if (!inDoubleBracket && peekCompoundContinuationKeyword(command, i + 1) !== undefined) {
          if (parenDepth > 0) parenDepth--;
          flush();
          atCommandPos = true;
        } else {
          if (!inDoubleBracket && parenDepth > 0) parenDepth--;
          atCommandPos = false;
        }
      }
      clearPrefixStates();
      continue;
    }
    if (ch === '\n') {
      if (pendingHeredocs.length > 0) {
        let pos = i;
        for (const heredoc of pendingHeredocs.splice(0)) {
          const skipped = skipHeredocBody(command, pos, heredoc.delimiter, heredoc.stripTabs);
          if (!heredoc.wasQuoted) {
            for (const sub of extractUnquotedHeredocSubstitutions(command, skipped.bodyStart, skipped.bodyEnd, true)) {
              current += (current.length > 0 ? ' ' : '') + sub.value;
            }
          }
          pos = skipped.afterTerminator;
          if (pos < len && command[pos - 1] === '\n') pos -= 1;
        }
        flush();
        i = pos < len && command[pos] === '\n' ? pos : len;
        const caseAfterHeredoc = topCaseAtDepth();
        atWordStart = true;
        atCommandPos = caseAfterHeredoc === undefined || caseAfterHeredoc.state === 'body';
        clearPrefixStates();
        inEmptyFuncParens = false;
        inDoubleBracket = false;
        continue;
      }
      flush();
      const caseAtNewline = topCaseAtDepth();
      atWordStart = true;
      atCommandPos = caseAtNewline === undefined || caseAtNewline.state === 'body';
      clearPrefixStates();
      inEmptyFuncParens = false;
      inDoubleBracket = false;
      continue;
    }
    if (ch === '\r') {
      if (pendingHeredocs.length > 0 && command[i + 1] === '\n') {
        continue;
      }
      flush();
      const caseAtCr = topCaseAtDepth();
      atWordStart = true;
      atCommandPos = caseAtCr === undefined || caseAtCr.state === 'body';
      clearPrefixStates();
      inEmptyFuncParens = false;
      inDoubleBracket = false;
      continue;
    }
    if (ch === ';') {
      const topCase = topCaseAtDepth();
      if (topCase !== undefined && topCase.state === 'body' && (command[afterCh] === ';' || command[afterCh] === '&')) {
        topCase.state = 'pattern';
        topCase.patternStart = true;
      }
      flush();
      atWordStart = true;
      atCommandPos = topCase === undefined || topCase.state === 'body';
      lastUnquotedChar = '';
      clearPrefixStates();
      inEmptyFuncParens = false;
      inDoubleBracket = false;
      continue;
    }
    if (ch === '&' || ch === '|') {
      const isDouble = command[afterCh] === ch;
      const isPipeAmp = ch === '|' && command[afterCh] === '&';
      if (isDouble || isPipeAmp) i = afterCh;
      const topCase = topCaseAtDepth();
      if (ch === '|' && !isDouble && !isPipeAmp && topCase !== undefined && topCase.state === 'pattern') {
        topCase.patternStart = false;
      }
      flush();
      atWordStart = true;
      lastUnquotedChar = '';
      clearPrefixStates();
      inEmptyFuncParens = false;
      if (!isDouble) inDoubleBracket = false;
      atCommandPos = !inDoubleBracket && (topCase === undefined || topCase.state === 'body');
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      atWordStart = true;
      lastUnquotedChar = '';
      current += ch;
      continue;
    }
    const activeCaseState = topCaseAtDepth()?.state;
    if (atWordStart && (atCommandPos || inDoubleBracket || afterCoproc || functionState !== '' || forState !== '' || activeCaseState === 'header' || activeCaseState === 'pattern')) {
      let end = i;
      let word = '';
      while (end < len) {
        const c2 = lineContinuationLength(command, end);
        if (c2 > 0) {
          end += c2;
          continue;
        }
        const c = command[end]!;
        if (
          isSplitDelimiterChar(c)
          || c === '"'
          || c === '\''
          || c === '\\'
          || c === '`'
          || c === '$'
        ) {
          break;
        }
        word += c;
        end++;
      }
      if (word.length > 0 && isSplitDelimiterChar(command[end])) {
        current += word;
        i = end - 1;
        lastUnquotedChar = word[word.length - 1] ?? '';
        const topCase = topCaseAtDepth();
        if (inDoubleBracket) {
          clearPrefixStates();
          if (word === ']]') {
            inDoubleBracket = false;
            if (peekCompoundContinuationKeyword(command, end) !== undefined) {
              flush();
              atWordStart = true;
              atCommandPos = true;
            } else {
              atWordStart = false;
              atCommandPos = false;
            }
          } else {
            atWordStart = false;
            atCommandPos = false;
          }
        } else if (functionState === 'need-name') {
          clearPrefixStates();
          functionState = 'maybe-parens';
          atWordStart = false;
          atCommandPos = true;
        } else if (forState === 'need-var') {
          clearPrefixStates();
          forState = 'after-var';
          atWordStart = false;
          atCommandPos = false;
        } else if (forState === 'after-var') {
          clearPrefixStates();
          atWordStart = false;
          atCommandPos = word === 'do';
        } else if (afterTime && (word === '-p' || word === '--')) {
          clearPrefixStates();
          afterTime = word === '-p';
          atWordStart = false;
          atCommandPos = true;
        } else if (topCase !== undefined && topCase.state === 'header') {
          if (topCase.seenSubject && word === 'in') {
            topCase.state = 'pattern';
            topCase.patternStart = true;
          } else {
            topCase.seenSubject = true;
          }
          atWordStart = false;
          atCommandPos = false;
          clearPrefixStates();
        } else if (
          word === 'esac'
          && topCase !== undefined
          && ((topCase.state === 'pattern' && topCase.patternStart) || (topCase.state === 'body' && atCommandPos))
        ) {
          caseStack.pop();
          clearPrefixStates();
          if (peekCompoundContinuationKeyword(command, end) !== undefined) {
            flush();
            atWordStart = true;
            atCommandPos = true;
          } else {
            atWordStart = false;
            atCommandPos = false;
          }
        } else if (topCase !== undefined && topCase.state === 'pattern') {
          topCase.patternStart = false;
          atWordStart = false;
          atCommandPos = false;
          clearPrefixStates();
        } else if (atCommandPos && word === '[[') {
          inDoubleBracket = true;
          atWordStart = false;
          atCommandPos = false;
          clearPrefixStates();
        } else if (atCommandPos && word === 'case') {
          caseStack.push({ depth: parenDepth, state: 'header', seenSubject: false, patternStart: true });
          atWordStart = false;
          atCommandPos = false;
          clearPrefixStates();
        } else if (atCommandPos && COMPOUND_CLOSING_KEYWORDS.has(word)) {
          clearPrefixStates();
          if (peekCompoundContinuationKeyword(command, end) !== undefined) {
            flush();
            atWordStart = true;
            atCommandPos = true;
          } else {
            atWordStart = false;
            atCommandPos = false;
          }
        } else if (atCommandPos && (word === 'for' || word === 'select')) {
          atWordStart = false;
          atCommandPos = false;
          clearPrefixStates();
          afterFor = word === 'for';
          forState = 'need-var';
        } else if (atCommandPos && word === 'time') {
          atWordStart = false;
          atCommandPos = true;
          clearPrefixStates();
          afterTime = true;
        } else if (atCommandPos && word === 'function') {
          atWordStart = false;
          atCommandPos = false;
          clearPrefixStates();
          functionState = 'need-name';
        } else if (atCommandPos && word === 'coproc') {
          atWordStart = false;
          atCommandPos = true;
          clearPrefixStates();
          afterCoproc = true;
        } else if (atCommandPos && SPLIT_COMMAND_INTRO_KEYWORDS.has(word)) {
          atWordStart = false;
          atCommandPos = true;
          clearPrefixStates();
        } else if (afterCoproc && /^[A-Za-z_][A-Za-z0-9_]*$/.test(word) && !SPLIT_COPROC_RESERVED_FOLLOWERS.has(word)) {
          atWordStart = false;
          atCommandPos = true;
          clearPrefixStates();
        } else {
          const wasCommandPos = atCommandPos && !afterTime && !afterCoproc && functionState === '';
          atWordStart = false;
          atCommandPos = false;
          clearPrefixStates();
          afterFuncCandidate = wasCommandPos && !isEnvAssignmentToken(word);
        }
        continue;
      }
    }
    atWordStart = false;
    atCommandPos = false;
    lastUnquotedChar = ch;
    markCaseWord();
    clearPrefixStates();
    current += ch;
  }
  if (quote !== '') opaque = true;
  flush();
  return { segments: entries.map((entry) => entry.text), entries, opaque };
}

export function splitShellCommand(
  command: string,
  paramQuoteMode: 'strict' | 'bash' | 'posix' = 'strict',
): { readonly segments: readonly string[]; readonly opaque: boolean } {
  const { segments, opaque } = splitShellCommandDetailed(command, paramQuoteMode);
  return { segments, opaque };
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).filter((key) => record[key] !== undefined).sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function nonEmptyDirValue(value: unknown): unknown {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string') return value.trim() === '' ? undefined : value;
  return value;
}

/**
 * What else an exec call fixes besides its command text: where it runs, its environment, whether it
 * detaches, and any file operations run first. An exact rule is bound to this as it was approved.
 */
export function execContextOf(args: Record<string, unknown>): string {
  const commands = Array.isArray(args['commands']) ? args['commands'] as unknown[] : [];
  const perCommand = commands.map((entry) => {
    const record = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
    const rawWorkingDir = nonEmptyDirValue(record['working_dir']);
    const rawCwd = nonEmptyDirValue(record['cwd']);
    const working_dir = rawWorkingDir ?? rawCwd;
    const cwd = rawWorkingDir !== undefined && rawCwd !== undefined && rawCwd !== rawWorkingDir ? rawCwd : undefined;
    return {
      env: record['env'],
      working_dir,
      cwd,
      background: record['background'],
      until: record['until'],
      cmd_base64: record['cmd_base64'],
    };
  });
  const rawTopWorkingDir = nonEmptyDirValue(args['working_dir']);
  const rawTopCwd = nonEmptyDirValue(args['cwd']);
  const topWorkingDir = rawTopWorkingDir ?? rawTopCwd;
  const topCwd = rawTopWorkingDir !== undefined && rawTopCwd !== undefined && rawTopCwd !== rawTopWorkingDir ? rawTopCwd : undefined;
  const fixed = canonicalJson({
    working_dir: topWorkingDir,
    cwd: topCwd,
    env: args['env'],
    background: args['background'],
    until: args['until'],
    file_ops: args['file_ops'],
    commands: perCommand,
  });
  // A call that fixes none of these is the empty context, however many commands it has.
  return fixed === canonicalJson({ commands: perCommand.map(() => ({})) }) ? '' : fixed;
}

/** Where a project root is unknown, folders are resolved against this stand-in, so `.` and absent still agree. */
const UNKNOWN_ROOT = '/.goodvibes-project-root';

/**
 * A context string from {@link execContextOf} (as a call makes it, or as an exact rule stored it)
 * with every folder resolved against the project root: an absent folder, `.`, `./` and the root's own
 * path are all the root and are left out, a relative folder becomes its absolute path. Two contexts
 * that run in the same place compare equal.
 */
export function resolvedExecContext(context: string, projectRoot?: string): string {
  if (context === '') return '';
  let parsed: unknown;
  try { parsed = JSON.parse(context); } catch { return context; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return context;
  const root = resolve(projectRoot ?? UNKNOWN_ROOT);
  const folder = (value: unknown): unknown => {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== 'string') return value;
    const absolute = value.trim() === '' ? root : resolve(root, value);
    return absolute === root ? undefined : absolute;
  };
  const record = parsed as Record<string, unknown>;
  const commands = Array.isArray(record['commands']) ? record['commands'].map((entry) => {
    const command = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
    return { ...command, working_dir: folder(command['working_dir']), cwd: folder(command['cwd']) };
  }) : [];
  return execContextOf({ ...record, working_dir: folder(record['working_dir']), cwd: folder(record['cwd']), commands });
}

function hasNonEmptyEnv(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'object' && !Array.isArray(value)) {
    return Object.keys(value as Record<string, unknown>).length > 0;
  }
  return true;
}

function promotesToBackground(record: Record<string, unknown>): boolean {
  if (record['background'] === true) return true;
  const until = record['until'];
  if (until !== undefined && until !== null) {
    if (typeof until !== 'object' || Array.isArray(until)) return true;
    return (until as Record<string, unknown>)['kill_after'] !== true;
  }
  return false;
}

/**
 * Whether an exec call carries side-channel execution context that a broad allow rule
 * (`command-class` or `commandPrefixes`) never vouched for: non-empty `file_ops`,
 * non-empty `env` (top-level or per-command), `background: true` (or `until` without
 * `kill_after: true`, which promotes to a persistent background job), or a `working_dir` /
 * `cwd` resolving outside `projectRoot`.
 */
function hasExtraAllowRiskContext(args: Record<string, unknown>, projectRoot?: string): boolean {
  const fileOps = args['file_ops'];
  if (fileOps !== undefined && fileOps !== null && (!Array.isArray(fileOps) || fileOps.length > 0)) {
    return true;
  }
  if (hasNonEmptyEnv(args['env'])) return true;
  if (promotesToBackground(args)) return true;

  const baseRoot = resolve(projectRoot ?? UNKNOWN_ROOT);
  const outsideRoot = (val: unknown, anchor: string): boolean => {
    if (val === undefined || val === null) return false;
    if (typeof val !== 'string') return true;
    const trimmed = val.trim();
    if (trimmed === '') return false;
    const abs = resolve(anchor, trimmed);
    const rel = relative(baseRoot, abs);
    return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
  };
  if (outsideRoot(args['working_dir'], baseRoot) || outsideRoot(args['cwd'], baseRoot)) {
    return true;
  }
  const effectiveTopDir = typeof args['working_dir'] === 'string' && args['working_dir'].trim() !== ''
    ? resolve(baseRoot, args['working_dir'].trim())
    : typeof args['cwd'] === 'string' && args['cwd'].trim() !== ''
      ? resolve(baseRoot, args['cwd'].trim())
      : baseRoot;
  if (Array.isArray(args['commands'])) {
    for (const entry of args['commands'] as unknown[]) {
      if (!entry || typeof entry !== 'object') continue;
      const record = entry as Record<string, unknown>;
      if (hasNonEmptyEnv(record['env'])) return true;
      if (promotesToBackground(record)) return true;
      if (outsideRoot(record['working_dir'], effectiveTopDir) || outsideRoot(record['cwd'], effectiveTopDir)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * evaluatePrefixRule, Evaluates a single PrefixRule against a tool call.
 *
 * Returns `matched: true` only when:
 *   1. The tool name matches the rule's `toolPattern`, AND
 *   2. Either no command constraint is specified, OR the call's command
 *      string(s) match the rule's exactCommands / commandPrefixes
 *      (exact commands are literal; prefixes are case-insensitive; allow rules
 *      need EVERY command to match, deny rules need ANY).
 *
 * @param rule    , The PrefixRule to evaluate.
 * @param toolName, Name of the tool being called.
 * @param args    , Arguments passed to the tool.
 */
export function evaluatePrefixRule(
  rule: PrefixRule,
  toolName: string,
  args: Record<string, unknown>,
  /** The commands the tool declares this call runs; read in place of probing argument names. */
  declaredCommands?: readonly string[],
  /** The project the call runs in: an exact rule's folder and the call's are compared resolved against it. */
  projectRoot?: string,
): PrefixRuleResult {
  const toolMatches = toolMatchesPrefixPattern(toolName, rule.toolPattern);

  if (!toolMatches) {
    return {
      matched: false,
      step: {
        layer: 'policy',
        check: `prefix-rule:${rule.id}`,
        matched: false,
        detail: `tool "${toolName}" does not match pattern "${rule.toolPattern}"`,
      },
    };
  }

  const hasPrefixes = (rule.commandPrefixes?.length ?? 0) > 0;
  const hasExact = (rule.exactCommands?.length ?? 0) > 0;

  // No command constraint, tool name match alone is sufficient
  if (!hasPrefixes && !hasExact) {
    return {
      matched: true,
      step: {
        layer: 'policy',
        check: `prefix-rule:${rule.id}`,
        matched: true,
        detail: `tool "${toolName}" matched (no prefix constraint)`,
      },
    };
  }

  const commandArgs = declaredCommands ? [...declaredCommands] : extractCommandArgs(args);
  if (commandArgs.length === 0) {
    return {
      matched: false,
      step: {
        layer: 'policy',
        check: `prefix-rule:${rule.id}`,
        matched: false,
        detail: 'no string argument found to match prefix against',
      },
    };
  }

  const classRule = rule.exactCommandMatch === 'command-class';
  const exactLiteral = (command: string): boolean => rule.exactCommands?.some((exact) => command === exact) ?? false;
  // An exact allow holds only for the environment, folder and detachment it was approved with; the
  // folder is compared resolved on both sides, so `.` and no folder are the same place.
  // A broad allow (command-class or commandPrefixes) never vouches for piggybacked file_ops, env,
  // background detachment, or a working directory outside projectRoot.
  // A deny or ask rule protects: it holds in any context, and any matching command or segment triggers it.
  const broadAllowSafe = rule.effect !== 'allow' || !hasExtraAllowRiskContext(args, projectRoot);
  const contextHolds = rule.effect !== 'allow' || classRule
    || resolvedExecContext(execContextOf(args), projectRoot) === resolvedExecContext(rule.exactContext ?? '', projectRoot);

  const isBareCommandWord = (segment: string): boolean => {
    const trimmed = segment.trimStart();
    if (trimmed.length === 0 || trimmed.startsWith('#') || matchRedirectAt(trimmed, 0) !== undefined) return false;
    const first = trimmed.split(/\s+/)[0] ?? '';
    if (first.length === 0 || isEnvAssignmentToken(first)) return false;
    if (
      ['!', 'time', 'coproc', 'function', '{', '}', '(', ')', 'if', 'then', 'elif', 'else', 'fi', 'for', 'select', 'while', 'until', 'do', 'done', 'case', 'esac', '[[', ']]'].includes(first)
    ) {
      return false;
    }
    return !/[=<>#!{}();|&$`'"\\]/.test(first);
  };

  const segmentMatches = (command: string, whole = false): boolean => {
    if (whole && !classRule && exactLiteral(command)) return contextHolds;
    if (classRule && rule.effect === 'allow' && !isBareCommandWord(command)) return false;
    const normalized = command.trim().toLowerCase();
    // Only an explicitly broad class rule may normalize a bare executable.
    // Never lowercase or trim an exact command's arguments or target path.
    if (classRule && normalized.length > 0 && !/\s/.test(normalized)
      && rule.exactCommands?.some((exact) => normalized === exact.trim().toLowerCase())) {
      return broadAllowSafe;
    }
    if (rule.commandPrefixes?.some((prefix) => normalized.startsWith(prefix.toLowerCase())) ?? false) {
      return broadAllowSafe;
    }
    return false;
  };

  const consumeShellWordFrom = (input: string, start: number, allowArrayParenAt?: number): number => {
    let i = start;
    const len = input.length;
    let quote: '' | '"' | '\'' = '';
    while (i < len) {
      const ch = input[i]!;
      if (quote === '\'') {
        if (ch === '\'') quote = '';
        i++;
        continue;
      }
      if (quote === '"') {
        const cont = lineContinuationLength(input, i);
        if (cont > 0) { i += cont; continue; }
        if (ch === '\\' && i + 1 < len) { i += 2; continue; }
        if (ch === '$' && input[skipLineContinuations(input, i + 1)] === '{') {
          i = skipParamExpansion(input, i, true);
          continue;
        }
        if (ch === '$' && input[skipLineContinuations(input, i + 1)] === '(') {
          i = skipBalancedParen(input, i);
          continue;
        }
        if (ch === '`') { i = skipBacktick(input, i); continue; }
        if (ch === '"') quote = '';
        i++;
        continue;
      }
      const cont = lineContinuationLength(input, i);
      if (cont > 0) { i += cont; continue; }
      if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') break;
      if (allowArrayParenAt !== undefined && ch === '(' && i === allowArrayParenAt) {
        const close = findBalancedParenClose(input, i - 1);
        if (close >= 0) { i = close + 1; continue; }
      }
      if (ch === ';' || ch === '|' || ch === '&' || ch === '<' || ch === '>' || ch === '(' || ch === ')') {
        if ((ch === '<' || ch === '>') && input[skipLineContinuations(input, i + 1)] === '(') {
          i = skipBalancedParen(input, i);
          continue;
        }
        break;
      }
      if (ch === '\\' && i + 1 < len) { i += 2; continue; }
      if (ch === '$') {
        const afterDollar = skipLineContinuations(input, i + 1);
        if (input[afterDollar] === '{') { i = skipParamExpansion(input, i); continue; }
        if (input[afterDollar] === '\'') { i = skipAnsiCQuote(input, i); continue; }
        if (input[afterDollar] === '"') { quote = '"'; i = afterDollar + 1; continue; }
        if (input[afterDollar] === '(') { i = skipBalancedParen(input, i); continue; }
      }
      if (ch === '`') { i = skipBacktick(input, i); continue; }
      if (ch === '"' || ch === '\'') { quote = ch; i++; continue; }
      i++;
    }
    return i;
  };

  const consumeLeadingEnvAssignment = (input: string): string | undefined => {
    const match = matchEnvAssignmentPrefix(input);
    if (match === undefined) return undefined;
    const end = consumeShellWordFrom(input, match.end, match.end);
    return input.slice(end).trimStart();
  };

  const stripLeadingShellKeywords = (
    segment: string,
    inCasePattern = false,
  ): string => {
    let rest = segment.trimStart();
    let strippedOpenParens = 0;
    let inCase = inCasePattern;
    for (;;) {
      // Strip leading `(` grouping parens for deny/ask matching.
      if (rest.startsWith('(')) {
        // In an active `case` pattern position, `(pat) cmd` is a pattern branch rather than a subshell.
        if (inCase) {
          const closeAt = findUnquotedCaseCloseParen(rest);
          if (closeAt > 0) {
            rest = rest.slice(closeAt + 1).trimStart();
            inCase = false;
            continue;
          }
        }
        rest = rest.slice(1).trimStart();
        strippedOpenParens++;
        continue;
      }
      // Strip leading POSIX/Bash redirections (`>/dev/null`, `2>&1`, `{fd}>/dev/null`, `<in`).
      const redir = matchRedirectAt(rest, 0);
      if (redir !== undefined) {
        let pos = redir.end;
        while (pos < rest.length && (rest[pos] === ' ' || rest[pos] === '\t')) pos++;
        pos = consumeShellWordFrom(rest, pos);
        const afterRedir = rest.slice(pos).trimStart();
        if (afterRedir !== rest) {
          rest = afterRedir;
          continue;
        }
      }
      // Strip leading POSIX/Bash env assignments (`FOO=1`, `FOO+=1`, `A[0]=1`, `A[a[0]]+=1`, `FOO="a b"`).
      const afterAssign = consumeLeadingEnvAssignment(rest);
      if (afterAssign !== undefined) {
        rest = afterAssign;
        continue;
      }
      // Strip `time [-p] [--]`.
      const timeMatch = /^time(?=$|[\s(])/.exec(rest);
      if (timeMatch !== null) {
        rest = rest.slice(timeMatch[0].length).trimStart();
        for (;;) {
          const flagMatch = /^-(?:p|-)(?=$|[\s(])/.exec(rest);
          if (flagMatch === null) break;
          rest = rest.slice(flagMatch[0].length).trimStart();
          if (flagMatch[0] === '--') break;
        }
        continue;
      }
      // Strip `coproc [NAME]` (only consume NAME when followed by a compound opener, including metacharacter-adjacent `coproc NAME(cmd)`).
      const coprocMatch = /^coproc(?=$|[\s(])/.exec(rest);
      if (coprocMatch !== null) {
        rest = rest.slice(coprocMatch[0].length).trimStart();
        const nameMatch = /^([A-Za-z_][A-Za-z0-9_]*)(?:\s+(.*)|(\(.*))$/s.exec(rest);
        if (nameMatch !== null) {
          const afterName = nameMatch[2] ?? nameMatch[3]!;
          const nextWord = /^(?:\(\(|\[\[|\{|\(|[A-Za-z_][A-Za-z0-9_]*)/.exec(afterName)?.[0];
          if (nextWord !== undefined && STRIP_COPROC_COMPOUND_OPENERS.has(nextWord)) {
            rest = afterName.trimStart();
          }
        }
        continue;
      }
      // Strip `function NAME [()]` or POSIX/Bash `NAME ()` (allowing non-identifier Bash function names like `my-fn()`).
      // Forms ending in `()` need no following whitespace because `)` is itself a shell token boundary
      // (`f()case ...`, `function f()if ...`); `function NAME` without `()` still requires a word boundary.
      const funcKwMatch = /^function\s+[^\s(]+(?:\s*\(\s*\)|(?=$|[\s({]))/.exec(rest);
      if (funcKwMatch !== null) {
        rest = rest.slice(funcKwMatch[0].length).trimStart();
        continue;
      }
      const posixFuncMatch = /^[^\s()&|;<>#'"`$]+\s*\(\s*\)/.exec(rest);
      if (posixFuncMatch !== null) {
        rest = rest.slice(posixFuncMatch[0].length).trimStart();
        continue;
      }
      // Strip `for ... do` / `for ((...)) { ... }` / `select ... do`.
      const loopMatch = /^(?:for|select)(?=$|[\s(])/.exec(rest);
      if (loopMatch !== null) {
        const afterLoop = rest.slice(loopMatch[0].length);
        const trimmedAfterLoop = afterLoop.trimStart();
        if (loopMatch[0] === 'for' && trimmedAfterLoop.startsWith('((')) {
          const arithClose = findArithmeticParenClose(trimmedAfterLoop, 0);
          if (arithClose >= 0) {
            const afterArith = trimmedAfterLoop.slice(arithClose + 1).trimStart();
            const bodyOpen = /^(?:do|\{)(?=$|[\s(])/.exec(afterArith);
            if (bodyOpen !== null) {
              rest = afterArith.slice(bodyOpen[0].length).trimStart();
              continue;
            }
          }
        }
        const doMatch = /\sdo(?=$|[\s(])/.exec(afterLoop);
        if (doMatch !== null) {
          rest = afterLoop.slice(doMatch.index + doMatch[0].length).trimStart();
          continue;
        }
      }
      // Strip `case <word> in <pat>)` consuming the subject word with shell quoting rules.
      const caseMatch = /^case\s+/.exec(rest);
      if (caseMatch !== null) {
        const subjectEnd = consumeShellWordFrom(rest, caseMatch[0].length);
        const afterSubject = rest.slice(subjectEnd).trimStart();
        const inMatch = /^in(?=$|[\s(])/.exec(afterSubject);
        if (inMatch !== null) {
          const afterIn = afterSubject.slice(inMatch[0].length).trimStart();
          const closeAt = findUnquotedCaseCloseParen(afterIn);
          if (closeAt >= 0) {
            rest = afterIn.slice(closeAt + 1).trimStart();
            inCase = false;
            continue;
          }
        }
      }
      // Strip multi-line `case` branch `in <pat>)` or `<pat>)` when in `case` header/pattern position.
      if (inCase) {
        const inOnlyMatch = /^in(?=$|[\s(])/.exec(rest);
        if (inOnlyMatch !== null) {
          const afterIn = rest.slice(inOnlyMatch[0].length).trimStart();
          const closeAt = findUnquotedCaseCloseParen(afterIn);
          if (closeAt >= 0) {
            rest = afterIn.slice(closeAt + 1).trimStart();
            inCase = false;
            continue;
          }
        }
        const closeAt = findUnquotedCaseCloseParen(rest);
        if (closeAt >= 0) {
          rest = rest.slice(closeAt + 1).trimStart();
          inCase = false;
          continue;
        }
      }
      const m = /^(?:if|then|else|elif|do|while|until|!|\{)(?=$|[\s(])/.exec(rest);
      if (m === null) break;
      rest = rest.slice(m[0].length).trimStart();
    }
    while (strippedOpenParens > 0 && rest.endsWith(')')) {
      rest = rest.slice(0, -1).trimEnd();
      strippedOpenParens--;
    }
    return rest;
  };

  const denySegmentsMatch = (entries: readonly SplitShellSegmentEntry[]): boolean => {
    for (const entry of entries) {
      if (segmentMatches(entry.text)) return true;
      const stripped = stripLeadingShellKeywords(entry.text, entry.inCasePattern);
      if (stripped !== entry.text.trimStart() && segmentMatches(stripped)) return true;
    }
    return false;
  };

  // A prefix or class cannot vouch for what follows a control operator: `git status; rm -rf ~` is not
  // "a git command". An allow needs every segment to match on its own and nothing opaque such as a
  // substitution or redirection; a deny matches when any segment does. A literal exact command is
  // matched whole, as approved.
  const commandMatches = (command: string): boolean => {
    if (!classRule && exactLiteral(command) && contextHolds) return true;
    const split = splitShellCommandDetailed(command);
    if (!split.opaque && split.segments.length <= 1) {
      if (rule.effect === 'allow') {
        const target = split.segments[0];
        return target !== undefined && segmentMatches(target);
      }
      const target = split.segments[0] ?? command;
      if (segmentMatches(command, true) || (target !== command && segmentMatches(target))) return true;
      const stripped = stripLeadingShellKeywords(target);
      return stripped !== target.trimStart() && segmentMatches(stripped);
    }
    if (rule.effect !== 'allow') {
      if (segmentMatches(command, true)) return true;
      if (denySegmentsMatch(split.entries)) return true;
      if (split.opaque) {
        // When strict scanning went opaque on Bash-vs-POSIX `"${...}"` quote divergence,
        // evaluate both dialects so trailing denied/asked segments are never swallowed.
        if (denySegmentsMatch(splitShellCommandDetailed(command, 'bash').entries)) return true;
        if (denySegmentsMatch(splitShellCommandDetailed(command, 'posix').entries)) return true;
      }
      return false;
    }
    return !split.opaque && split.segments.every((segment) => segmentMatches(segment));
  };

  // Effect-aware batch semantics: an allow rule only matches when EVERY
  // command in the call matches (a mixed batch must not ride in on a partial
  // grant); a deny rule matches when ANY command does.
  const matched = rule.effect !== 'allow'
    ? commandArgs.some(commandMatches)
    : commandArgs.every(commandMatches);

  return {
    matched,
    step: {
      layer: 'policy',
      check: `prefix-rule:${rule.id}`,
      matched,
      detail: matched
        ? `command(s) matched rule "${rule.id}" (${rule.effect})`
        : `command(s) did not match [${[...(rule.exactCommands ?? []), ...(rule.commandPrefixes ?? [])].join(', ')}]`,
    },
  };
}
