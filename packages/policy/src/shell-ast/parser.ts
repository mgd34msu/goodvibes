import { remembered } from './judgment-cache.ts';
import {
  COMPOUND_CONTINUATION_KEYWORDS,
  isEnvAssignmentToken,
  isStandaloneRedirectOperator,
  tokenizeShell,
  type Comment,
  type ShellToken,
  type ShellWord,
} from './tokenizer.ts';

/**
 * Bounded POSIX shell AST parser.
 * Produces a typed AST (`list`, `pipeline`, `command`, `subshell`, `brace-group`, `compound`)
 * with strict node & nesting caps so adversarial deeply-nested shell scripts fail closed cleanly.
 */

export interface ShellRedirect {
  readonly operator: string;
  readonly target: ShellWord;
}

export interface CommandNode {
  readonly kind: 'command';
  readonly assignments: readonly ShellWord[];
  readonly words: readonly ShellWord[];
  readonly redirects: readonly ShellRedirect[];
}

export interface PipelineNode {
  readonly kind: 'pipeline';
  readonly negated: boolean;
  readonly commands: readonly ShellNode[];
}

export interface ListNode {
  readonly kind: 'list';
  readonly items: readonly { readonly node: ShellNode; readonly operator?: '&&' | '||' | ';' | '&' | '\n' | undefined }[];
}

export interface SubshellNode {
  readonly kind: 'subshell';
  readonly body: ShellNode;
  readonly redirects: readonly ShellRedirect[];
  /** It is `((…))`: what reads as commands in it are sums. */
  readonly isSum?: boolean | undefined;
}

export interface BraceGroupNode {
  readonly kind: 'brace-group';
  readonly body: ShellNode;
  readonly redirects: readonly ShellRedirect[];
}

export interface CompoundNode {
  readonly kind: 'compound';
  readonly keyword: 'if' | 'while' | 'until' | 'for' | 'select' | 'case' | 'function' | '[[';
  readonly name?: string | undefined;
  /** Header words (`for x in <words>`, `for (( ... ))`, `case <word> in <patterns>`, `[[ <expr> ]]`) preserved so command substitutions and arithmetic assignments are walked. */
  readonly headerWords?: readonly ShellWord[] | undefined;
  /** True for C-style arithmetic `for (( init; cond; step ))` headers. */
  readonly arithmeticHeader?: boolean | undefined;
  /** Of a `case` all of whose branches end with `;;`: which one is for which patterns. */
  readonly branches?: readonly CaseBranch[] | undefined;
  readonly body: readonly ShellNode[];
  readonly redirects: readonly ShellRedirect[];
}

export interface CaseBranch {
  /** Its patterns among the header words, from this one up to that one. */
  readonly from: number;
  readonly to: number;
  /** Which part of the body it is. Nothing when there is nothing in it. */
  readonly part?: number | undefined;
}

export type ShellNode =
  | CommandNode
  | PipelineNode
  | ListNode
  | SubshellNode
  | BraceGroupNode
  | CompoundNode;

export interface ParseShellResult {
  readonly ok: true;
  readonly ast: ShellNode | null;
  readonly truncated: boolean;
  /** Where it is read as other commands, see `otherReadings`. */
  readonly endsOtherwise: 'in bash' | 'in ksh' | undefined;
  /** The input without its line continuations, which each word's `at` counts in. */
  readonly text: string;
  readonly comments: readonly Comment[];
}

export interface ParseShellFailure {
  readonly ok: false;
  readonly reason: 'too-deep' | 'node-limit' | 'truncated';
  /** Cut off because it has more words than are read, and not because it stops in the middle. */
  readonly isTooLong: boolean;
  /** Where it is read as other commands, see `otherReadings`. */
  readonly endsOtherwise: 'in bash' | 'in ksh' | undefined;
  /** With `readsWhatRuns` or `readsUnclosed`: the commands a shell carries out before it comes to what can't be read. */
  readonly runs?: ShellNode | undefined;
}

export const MAX_SHELL_AST_DEPTH = 24;
export const MAX_SHELL_AST_NODES = 2_048;

type ListItem = ListNode['items'][number];

interface ParseOptions {
  readonly maxDepth?: number | undefined;
  readonly maxNodes?: number | undefined;
  readonly readsWhatRuns?: boolean | undefined;
  /** With it `runs` is also what stands in the line of a quote that is never closed: as if there were no quote. */
  readonly readsUnclosed?: boolean | undefined;
}

export function parseCommandASTBounded(input: string, options?: ParseOptions): ParseShellResult | ParseShellFailure {
  const question = `tree ${options?.maxDepth ?? ''} ${options?.maxNodes ?? ''} ${options?.readsWhatRuns === true} ${options?.readsUnclosed === true}`;
  return remembered(question, input, () => parse(input, options));
}

function parse(input: string, options: ParseOptions | undefined): ParseShellResult | ParseShellFailure {
  const maxDepth = Math.max(4, options?.maxDepth ?? MAX_SHELL_AST_DEPTH);
  const maxNodes = Math.max(32, options?.maxNodes ?? MAX_SHELL_AST_NODES);
  const readsUnclosed = options?.readsUnclosed === true;
  const tellsWhatRuns = readsUnclosed || options?.readsWhatRuns === true;
  const { tokens: allTokens, truncated, readable, isTooDeep, endsOtherwise, text, comments } = tokenizeShell(input, maxNodes * 4);
  const isTooLong = truncated && allTokens.length >= maxNodes * 4;
  if (truncated && !tellsWhatRuns) {
    return { ok: false, reason: 'truncated', isTooLong, endsOtherwise };
  }
  const tokens = truncated && !readsUnclosed ? allTokens.slice(0, readable) : allTokens;
  /** The list that isn't part of anything, and how many of its commands end with their line. A shell carries those out before it reads on. */
  let topItems: readonly ListItem[] = [];
  let enteredItems = 0;

  let pos = 0;
  let nodes = 0;
  let failReason: ParseShellFailure['reason'] | null = null;

  const bumpNode = (): boolean => {
    nodes += 1;
    if (nodes > maxNodes) {
      failReason = 'node-limit';
      return false;
    }
    return true;
  };

  const peek = (): ShellToken | undefined => tokens[pos];
  const next = (): ShellToken | undefined => tokens[pos++];

  const skipNewlines = (): void => {
    while (pos < tokens.length) {
      const t = tokens[pos]!;
      if (t.kind === 'op' && (t.op === '\n' || t.op === ';')) {
        pos += 1;
      } else {
        break;
      }
    }
  };

  const parseTrailingRedirects = (): ShellRedirect[] => {
    const out: ShellRedirect[] = [];
    while (pos < tokens.length) {
      const t = peek();
      if (t?.kind === 'op' && isStandaloneRedirectOperator(t.op)) {
        next();
        const targetTok = peek();
        if (targetTok?.kind === 'word') {
          next();
          out.push({ operator: t.op, target: targetTok.word });
        }
        continue;
      }
      break;
    }
    return out;
  };

  const OPERATOR_STOPS = new Set([')', ';;', ';&', ';;&']);

  // Strip `\\\n` line continuations from `word.raw` so `cop\\\nroc` and `fun\\\nction`
  // match reserved words while quoted/escaped words (`'fi'`, `'}'`, `\fi`) never match.
  const unquotedKeyword = (word: ShellWord): string | undefined => {
    const stripped = word.raw.replace(/\\\n/g, '');
    return stripped === word.value && !/['"\\$`]/.test(stripped) ? stripped : undefined;
  };

  const isStopToken = (t: ShellToken | undefined, stops: ReadonlySet<string>): boolean => {
    if (!t) return true;
    if (t.kind === 'op' && stops.has(t.op)) return true;
    if (t.kind === 'word') {
      const kw = unquotedKeyword(t.word);
      if (kw !== undefined && !OPERATOR_STOPS.has(kw) && stops.has(kw)) return true;
    }
    return false;
  };

  const parseList = (depth: number, stops: ReadonlySet<string>, inArith = false): ShellNode | null => {
    if (depth > maxDepth) {
      failReason = 'too-deep';
      return null;
    }
    const items: ListItem[] = [];
    const noteEntered = (): void => {
      if (depth > 0) return;
      let last = pos - 1;
      let ends = pos >= tokens.length;
      for (; last >= 0; last -= 1) {
        const before = tokens[last]!;
        if (before.kind !== 'op' || (before.op !== '\n' && before.op !== ';')) break;
        ends ||= before.op === '\n';
      }
      const operator = last >= 0 ? tokens[last]! : undefined;
      // After one of these the command goes on in the next line.
      if (!ends || (operator?.kind === 'op' && ['&&', '||', '|', '|&'].includes(operator.op))) return;
      topItems = items;
      enteredItems = items.length;
    };
    while (pos < tokens.length && !failReason) {
      skipNewlines();
      noteEntered();
      if (pos >= tokens.length || isStopToken(peek(), stops)) break;
      const startPos = pos;
      const pipe = parsePipeline(depth + 1, stops, inArith);
      if (failReason) return null;
      if (!pipe) {
        if (isStopToken(peek(), stops)) break;
        if (pos === startPos) {
          // Stray unparseable delimiter or misplaced keyword (e.g. stray `in`, `)`, `fi`, `done`, `;;`): fail closed.
          failReason = 'truncated';
          return null;
        }
        continue;
      }
      let operator: '&&' | '||' | ';' | '&' | '\n' | undefined;
      const sep = peek();
      if (sep?.kind === 'op' && (sep.op === '&&' || sep.op === '||' || sep.op === ';' || sep.op === '&' || sep.op === '\n')) {
        operator = sep.op;
        next();
      } else if (!inArith && sep && !isStopToken(sep, stops)) {
        // Unseparated adjacent token (e.g. `word(sub)rest` or malformed syntax): fail closed rather than splitting into unrelated commands.
        failReason = 'truncated';
        return null;
      }
      items.push({ node: pipe, ...(operator ? { operator } : {}) });
    }
    noteEntered();
    if (items.length === 0) return null;
    if (items.length === 1) return items[0]!.node;
    if (!bumpNode()) return null;
    return { kind: 'list', items };
  };

  const parsePipeline = (depth: number, stops: ReadonlySet<string>, inArith = false): ShellNode | null => {
    if (depth > maxDepth) {
      failReason = 'too-deep';
      return null;
    }
    let negated = false;
    // Consume leading pipeline-prefix reserved words (`!` and `time [-p] [--]`) in any order,
    // matching bash/zsh syntax (`time ! cmd`, `! time cmd`, `time FOO=1 cd ws`, `time { ...; }`).
    while (pos < tokens.length) {
      const t = peek();
      if (t?.kind !== 'word') break;
      const prefixKw = unquotedKeyword(t.word);
      if (prefixKw === '!') {
        negated = !negated;
        next();
        continue;
      }
      if (prefixKw === 'time') {
        // Peek ahead past optional `-p`/`--` to make sure a command/pipeline actually follows `time`
        let look = pos + 1;
        while (look < tokens.length) {
          const lt = tokens[look]!;
          if (lt.kind === 'word' && (lt.word.value === '-p' || lt.word.value === '--')) {
            look += 1;
            if (lt.word.value === '--') break;
            continue;
          }
          break;
        }
        const afterTime = tokens[look];
        if (
          afterTime
          && !isStopToken(afterTime, stops)
          && (afterTime.kind === 'word' || afterTime.op === '(' || isStandaloneRedirectOperator(afterTime.op))
        ) {
          pos = look;
          continue;
        }
      }
      break;
    }
    const commands: ShellNode[] = [];
    while (pos < tokens.length && !failReason) {
      const cmd = parseCommandOrCompound(depth + 1, stops, inArith);
      if (failReason) return null;
      if (!cmd) break;
      commands.push(cmd);
      const t = peek();
      if (t?.kind === 'op' && (t.op === '|' || t.op === '|&')) {
        next();
        while (peek()?.kind === 'op' && (peek() as { kind: 'op'; op: string }).op === '\n') next();
        continue;
      }
      break;
    }
    if (commands.length === 0) return null;
    if (commands.length === 1 && !negated) return commands[0]!;
    if (!bumpNode()) return null;
    return { kind: 'pipeline', negated, commands };
  };

  const makeEmptyCommandNode = (): CommandNode => ({
    kind: 'command',
    assignments: [],
    words: [],
    redirects: [],
  });

  const parseCommandOrCompound = (depth: number, stops: ReadonlySet<string>, inArith = false): ShellNode | null => {
    if (depth > maxDepth) {
      failReason = 'too-deep';
      return null;
    }
    const first = peek();
    if (!first || isStopToken(first, stops)) return null;

    // Subshell `( ... )` (including empty `(( )) < <(...)` which still evaluates attached redirections in Bash)
    if (first.kind === 'op' && first.op === '(') {
      const childArith = inArith || (tokens[pos + 1]?.kind === 'op' && (tokens[pos + 1] as { kind: 'op'; op: string }).op === '(');
      next();
      const body = parseList(depth + 1, new Set([')']), childArith);
      if (failReason) return null;
      if (peek()?.kind === 'op' && (peek() as { kind: 'op'; op: string }).op === ')') {
        next();
      } else {
        failReason = 'truncated';
        return null;
      }
      const redirects = parseTrailingRedirects();
      if (!body && redirects.length === 0) return null;
      if (!bumpNode()) return null;
      return { kind: 'subshell', body: body ?? makeEmptyCommandNode(), redirects, ...(first.opensSum ? { isSum: true } : {}) };
    }

    // Brace group `{ ...; }` (only unquoted `{` / `}` are shell reserved words; preserve redirects even on empty body)
    if (first.kind === 'word' && unquotedKeyword(first.word) === '{') {
      next();
      const body = parseList(depth + 1, new Set(['}']));
      if (failReason) return null;
      const closeBrace = peek();
      if (closeBrace?.kind === 'word' && unquotedKeyword(closeBrace.word) === '}') {
        next();
      } else {
        failReason = 'truncated';
        return null;
      }
      const redirects = parseTrailingRedirects();
      if (!body && redirects.length === 0) return null;
      if (!bumpNode()) return null;
      return { kind: 'brace-group', body: body ?? makeEmptyCommandNode(), redirects };
    }

    // Bash/Zsh extended conditional compound command `[[ ... ]]`
    if (first.kind === 'word' && unquotedKeyword(first.word) === '[[') {
      next();
      const headerWords: ShellWord[] = [];
      let condParenDepth = 0;
      let closed = false;
      while (pos < tokens.length) {
        const t = peek();
        if (!t) break;
        if (t.kind === 'op' && t.op === '(') {
          condParenDepth += 1;
          next();
          continue;
        }
        if (t.kind === 'op' && t.op === ')') {
          if (condParenDepth > 0) condParenDepth -= 1;
          next();
          continue;
        }
        if (t.kind === 'word' && condParenDepth === 0 && unquotedKeyword(t.word) === ']]') {
          next();
          closed = true;
          break;
        }
        if (t.kind === 'word') headerWords.push(t.word);
        next();
      }
      if (!closed) {
        failReason = 'truncated';
        return null;
      }
      const redirects = parseTrailingRedirects();
      if (!bumpNode()) return null;
      return {
        kind: 'compound',
        keyword: '[[',
        ...(headerWords.length > 0 ? { headerWords } : {}),
        body: [],
        redirects,
      };
    }

    // Compound keywords: if / while / until / for / select / case / coproc / function (must be unquoted reserved words)
    if (first.kind === 'word') {
      const kw = unquotedKeyword(first.word);
      if (kw === 'if' || kw === 'while' || kw === 'until' || kw === 'for' || kw === 'select') {
        next();
        const closeKw = kw === 'if' ? 'fi' : 'done';
        const parts: ShellNode[] = [];
        const headerWords: ShellWord[] = [];
        let arithmeticHeader = false;
        // For `for`/`select x in ...; do ... done` and C-style `for (( i=0; cd=1; i++ )); do ... done`,
        // collect loop header words up to `;` or `\n` or `do` at paren depth 0 so all clauses and
        // embedded `$(...)` / backtick substitutions are inspected.
        // POSIX/Bash permits newlines between `for`/`select <name>` and `in <wordlist>`.
        if (kw === 'for' || kw === 'select') {
          let headerParenDepth = 0;
          let sawIn = false;
          while (pos < tokens.length) {
            const t = peek();
            if (!t) break;
            if (t.kind === 'op' && t.op === '(') {
              if (kw === 'for' && headerWords.length === 0 && headerParenDepth === 0) {
                arithmeticHeader = true;
              }
              headerParenDepth += 1;
              next();
              continue;
            }
            if (t.kind === 'op' && t.op === ')') {
              if (headerParenDepth > 0) headerParenDepth -= 1;
              next();
              continue;
            }
            if (headerParenDepth === 0 && t.kind === 'op' && t.op === '\n') {
              if (!arithmeticHeader && !sawIn && headerWords.length >= 1) {
                let look = pos + 1;
                while (
                  look < tokens.length
                  && tokens[look]!.kind === 'op'
                  && (tokens[look] as { kind: 'op'; op: string }).op === '\n'
                ) {
                  look += 1;
                }
                const afterNl = tokens[look];
                if (afterNl?.kind === 'word' && unquotedKeyword(afterNl.word) === 'in') {
                  pos = look;
                  continue;
                }
              }
              next();
              break;
            }
            if (headerParenDepth === 0 && t.kind === 'op' && t.op === ';') {
              next();
              break;
            }
            if (
              headerParenDepth === 0
              && t.kind === 'word'
              && (unquotedKeyword(t.word) === 'do' || (arithmeticHeader && unquotedKeyword(t.word) === '{'))
            ) {
              break;
            }
            if (headerParenDepth > 0 && t.kind === 'op' && (t.op === '<<' || t.op === '>>')) {
              next();
              const afterRedir = peek();
              if (afterRedir?.kind === 'word' && afterRedir.word.value.startsWith('=')) {
                next();
                headerWords.push({
                  raw: `${t.op}${afterRedir.word.raw}`,
                  value: `${t.op}${afterRedir.word.value}`,
                  built: afterRedir.word.built,
                  substitutions: afterRedir.word.substitutions,
                });
              } else {
                headerWords.push({
                  raw: t.op,
                  value: t.op,
                  built: false,
                  substitutions: [],
                });
              }
              continue;
            }
            if (t.kind === 'word') {
              if (headerParenDepth === 0 && !arithmeticHeader && !sawIn && headerWords.length >= 1 && unquotedKeyword(t.word) === 'in') {
                sawIn = true;
              }
              headerWords.push(t.word);
            }
            next();
          }
          if (headerParenDepth > 0) {
            failReason = 'truncated';
            return null;
          }
          // Bash also accepts brace-group bodies for `for` loops: `for (( ... )) { list; }` and `for x in ...; { list; }`.
          skipNewlines();
          const afterHeader = peek();
          if (afterHeader?.kind === 'word' && unquotedKeyword(afterHeader.word) === '{') {
            next();
            const braceBody = parseList(depth + 1, new Set(['}']));
            if (failReason) return null;
            const closeBrace = peek();
            if (closeBrace?.kind === 'word' && unquotedKeyword(closeBrace.word) === '}') {
              next();
            } else {
              failReason = 'truncated';
              return null;
            }
            if (braceBody) parts.push(braceBody);
            const redirects = parseTrailingRedirects();
            if (!bumpNode()) return null;
            return {
              kind: 'compound',
              keyword: kw,
              ...(headerWords.length > 0 ? { headerWords } : {}),
              ...(arithmeticHeader ? { arithmeticHeader: true } : {}),
              body: parts,
              redirects,
            };
          }
        }
        const innerStops = kw === 'if'
          ? new Set(['fi', 'then', 'else', 'elif'])
          : new Set(['done', 'do']);
        let closed = false;
        while (pos < tokens.length && !failReason) {
          skipNewlines();
          const t = peek();
          if (!t) break;
          const tk = t.kind === 'word' ? unquotedKeyword(t.word) : undefined;
          if (tk === closeKw) {
            next();
            closed = true;
            break;
          }
          if (tk !== undefined && innerStops.has(tk)) {
            next();
            continue;
          }
          const part = parseList(depth + 1, innerStops);
          if (failReason) return null;
          if (part) parts.push(part);
          else break;
        }
        if (!closed) {
          failReason = 'truncated';
          return null;
        }
        const redirects = parseTrailingRedirects();
        if (!bumpNode()) return null;
        return {
          kind: 'compound',
          keyword: kw,
          ...(headerWords.length > 0 ? { headerWords } : {}),
          ...(arithmeticHeader ? { arithmeticHeader: true } : {}),
          body: parts,
          redirects,
        };
      }

      if (kw === 'case') {
        next();
        const headerWords: ShellWord[] = [];
        // Collect `case <word> in` header words so `case $(cmd) in` substitutions are inspected.
        // Require at least one subject word before recognizing `in` (`case in in esac; cmd`).
        let sawIn = false;
        while (pos < tokens.length) {
          const t = peek();
          if (!t) break;
          if (t.kind === 'op' && t.op !== '\n') {
            failReason = 'truncated';
            return null;
          }
          next();
          if (t.kind === 'word') {
            if (unquotedKeyword(t.word) === 'in' && headerWords.length >= 1) {
              sawIn = true;
              break;
            }
            headerWords.push(t.word);
          }
        }
        if (!sawIn) {
          failReason = 'truncated';
          return null;
        }
        const parts: ShellNode[] = [];
        const branchStops = new Set([';;', ';&', ';;&', 'esac']);
        const branches: CaseBranch[] = [];
        let areSettled = headerWords.length === 1;
        let closed = false;
        while (pos < tokens.length && !failReason) {
          skipNewlines();
          const t = peek();
          if (!t) break;
          if (t.kind === 'word' && unquotedKeyword(t.word) === 'esac') {
            next();
            closed = true;
            break;
          }
          // Collect pattern words up to `)` so substitutions in case patterns are inspected.
          // `esac` ONLY closes `case` when it is the very first token of a pattern (not `(esac)` or `a|esac)`).
          let patternTokenCount = 0;
          let sawPatternClose = false;
          const from = headerWords.length;
          while (pos < tokens.length) {
            const pt = peek();
            if (!pt) break;
            if (patternTokenCount === 0 && pt.kind === 'word' && unquotedKeyword(pt.word) === 'esac') break;
            next();
            patternTokenCount += 1;
            if (pt.kind === 'word') headerWords.push(pt.word);
            else if (pt.op !== '|' && pt.op !== ')' && !(pt.op === '(' && patternTokenCount === 1)) areSettled = false;
            if (pt.kind === 'op' && pt.op === ')') {
              sawPatternClose = true;
              break;
            }
          }
          if (!sawPatternClose) {
            failReason = 'truncated';
            return null;
          }
          const branchBody = parseList(depth + 1, branchStops);
          if (failReason) return null;
          branches.push({ from, to: headerWords.length, ...(branchBody ? { part: parts.length } : {}) });
          if (branchBody) parts.push(branchBody);
          const endTok = peek();
          if (endTok?.kind === 'op' && (endTok.op === ';&' || endTok.op === ';;&')) areSettled = false;
          if (endTok?.kind === 'op' && (endTok.op === ';;' || endTok.op === ';&' || endTok.op === ';;&')) {
            next();
          } else if (endTok?.kind === 'word' && unquotedKeyword(endTok.word) === 'esac') {
            next();
            closed = true;
            break;
          }
        }
        if (!closed) {
          failReason = 'truncated';
          return null;
        }
        const redirects = parseTrailingRedirects();
        if (!bumpNode()) return null;
        return {
          kind: 'compound',
          keyword: 'case',
          ...(headerWords.length > 0 ? { headerWords } : {}),
          ...(areSettled ? { branches } : {}),
          body: parts,
          redirects,
        };
      }

      if (kw === 'coproc') {
        next();
        // Bash `coproc [NAME] <command|compound>`: optional NAME is present when followed by a compound starter.
        const t1 = peek();
        const t2 = tokens[pos + 1];
        const isCompoundStarter = (t: ShellToken | undefined): boolean => {
          if (!t) return false;
          if (t.kind === 'op') return t.op === '(';
          const k = unquotedKeyword(t.word);
          return k === '{' || k === '[[' || k === 'if' || k === 'while' || k === 'until' || k === 'for' || k === 'select' || k === 'case';
        };
        if (t1?.kind === 'word' && !isCompoundStarter(t1) && isCompoundStarter(t2)) {
          next();
        }
        const body = parseCommandOrCompound(depth + 1, stops);
        if (failReason) return null;
        const redirects = parseTrailingRedirects();
        if (!body && redirects.length === 0) return null;
        if (!bumpNode()) return null;
        // `coproc` executes asynchronously in a subshell (does not mutate parent `cwd`).
        return { kind: 'subshell', body: body ?? makeEmptyCommandNode(), redirects };
      }

      if (kw === 'function') {
        next();
        // Capture function name + skip optional `()`
        let fnName: string | undefined;
        const nameTok = peek();
        if (nameTok?.kind === 'word') {
          fnName = nameTok.word.value;
          next();
        }
        if (
          tokens[pos]?.kind === 'op'
          && (tokens[pos] as { kind: 'op'; op: string }).op === '('
          && tokens[pos + 1]?.kind === 'op'
          && (tokens[pos + 1] as { kind: 'op'; op: string }).op === ')'
        ) {
          pos += 2;
        }
        skipNewlines();
        const body = parseCommandOrCompound(depth + 1, stops);
        if (failReason) return null;
        const redirects = parseTrailingRedirects();
        if (!bumpNode()) return null;
        return {
          kind: 'compound',
          keyword: 'function',
          ...(fnName !== undefined ? { name: fnName } : {}),
          body: body ? [body] : [],
          redirects,
        };
      }

      // POSIX function definition: `name() { ...; }`
      if (
        pos + 2 < tokens.length
        && tokens[pos + 1]?.kind === 'op'
        && (tokens[pos + 1] as { kind: 'op'; op: string }).op === '('
        && tokens[pos + 2]?.kind === 'op'
        && (tokens[pos + 2] as { kind: 'op'; op: string }).op === ')'
      ) {
        const fnName = first.word.value;
        pos += 3;
        skipNewlines();
        const body = parseCommandOrCompound(depth + 1, stops);
        if (failReason) return null;
        const redirects = parseTrailingRedirects();
        if (!bumpNode()) return null;
        return {
          kind: 'compound',
          keyword: 'function',
          name: fnName,
          body: body ? [body] : [],
          redirects,
        };
      }

      if (kw !== undefined && COMPOUND_CONTINUATION_KEYWORDS.has(kw)) {
        return null;
      }
    }

    // Simple command: assignments, words, and interleaved redirects
    const assignments: ShellWord[] = [];
    const words: ShellWord[] = [];
    const redirects: ShellRedirect[] = [];

    while (pos < tokens.length) {
      const t = peek();
      if (!t) break;
      // Reserved-word stops (`}`, `fi`, `done`, `esac`, `then`, `else`, `elif`, `do`) ONLY terminate
      // at command position — once a simple command has started (`echo }`, `echo fi`), they are plain arguments!
      const atCommandStart = words.length === 0 && assignments.length === 0 && redirects.length === 0;
      if (atCommandStart ? isStopToken(t, stops) : (t.kind === 'op' && stops.has(t.op))) break;
      if (t.kind === 'op') {
        if (isStandaloneRedirectOperator(t.op)) {
          next();
          const targetTok = peek();
          if (targetTok?.kind === 'word') {
            next();
            redirects.push({ operator: t.op, target: targetTok.word });
          }
          continue;
        }
        // Any non-redirect operator terminates the simple command
        break;
      }
      if (words.length === 0 && isEnvAssignmentToken(t.word.raw)) {
        assignments.push(t.word);
      } else {
        words.push(t.word);
      }
      next();
    }

    if (assignments.length === 0 && words.length === 0 && redirects.length === 0) {
      return null;
    }
    if (!bumpNode()) return null;
    return { kind: 'command', assignments, words, redirects };
  };

  const ast = parseList(0, new Set());
  if (truncated || failReason) {
    const [first, ...others] = topItems.slice(0, enteredItems);
    const entered: ShellNode | undefined = first && others.length > 0 ? { kind: 'list', items: [first, ...others] } : first?.node;
    const runs = readsUnclosed && !failReason ? ast ?? undefined : entered;
    const cutBy: ParseShellFailure['reason'] = tellsWhatRuns && isTooDeep ? 'too-deep' : 'truncated';
    return {
      ok: false,
      reason: truncated && !(readsUnclosed && failReason) ? cutBy : failReason ?? 'truncated',
      isTooLong,
      endsOtherwise,
      ...(tellsWhatRuns && runs ? { runs } : {}),
    };
  }
  return { ok: true, ast, truncated: false, endsOtherwise, text, comments };
}
