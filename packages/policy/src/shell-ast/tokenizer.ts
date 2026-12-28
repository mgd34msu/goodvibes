/**
 * POSIX shell scanner & tokenizer facade for `packages/policy/src/shell-ast/`.
 *
 * Re-exports 100% of the tokenizer API decomposed into cohesive submodules:
 * - `./quoting.ts` — keyword/operator constants, ANSI-C & heredoc quoting, line continuations
 * - `./here-documents.ts` — where here-documents end, and where they do in other shells
 * - `./delimiters.ts` — balanced delimiter matchers & named-FD redirect helpers
 * - `./substitutions.ts` — embedded substitution, arithmetic, array-subscript & transform extractors
 * - `./braces-and-globs.ts` — brace expansion & POSIX glob matching
 * - `./word-parser.ts` — `parseShellWord`, `tokenizeShell`, and token types
 */

export {
  COMPOUND_CONTINUATION_KEYWORDS,
  REDIRECT_FD_PREFIX_RE,
  SHELL_RESERVED_WORDS,
  STANDALONE_REDIRECT_OPERATORS,
  decodeAnsiCBody,
  findAnsiCQuoteClose,
  findBacktickClose,
  findUnquotedCaseCloseParen,
  getNoForkCmdSubBodyStart,
  isEnvAssignmentToken,
  isNoForkCmdSubStart,
  lineContinuationLength,
  skipLineContinuations,
} from './quoting.ts';

export {
  extractNamedFdRedirectParts,
  findArithmeticParenClose,
  findBalancedBracketSubscriptClose,
  findBalancedParenClose,
  findParamExpansionClose,
  isStandaloneRedirectOperator,
  stripRedirectFdPrefix,
} from './delimiters.ts';

export {
  extractArithmeticExprsFromWord,
  extractCompoundArraySubscripts,
  extractEmbeddedSubstitutions,
  extractIndirectParamTargets,
  extractParamArithmeticSlices,
  extractPromptTransformVars,
  extractUnquotedHeredocSubstitutions,
} from './substitutions.ts';

export {
  expandShellBraces,
  shellGlobMatches,
  type BraceExpansionResult,
} from './braces-and-globs.ts';

export {
  otherReadings,
  parseShellWord,
  tokenizeShell,
  type Comment,
  type ShellToken,
  type ShellWord,
} from './word-parser.ts';
