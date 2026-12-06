/**
 * Shell AST parser.
 *
 * Converts a flat CommandToken list into a ShellNode AST, preserving
 * operator relationships between segments (&&, ||, ;, |, subshells).
 *
 * Grammar (simplified, right-associative for simplicity):
 *
 *   compound := sequence
 *   sequence := pipe (('&&' | '||' | ';') pipe)*
 *   pipe     := atom ('|' atom)*
 *   atom     := subshell | command
 *
 * Obfuscation handling:
 *   - Backtick subshells (`cmd`) are extracted and recursively parsed.
 *   - $(...) subshells are extracted and recursively parsed.
 *   - Base64-like argument tokens are flagged for upper-layer analysis.
 *
 * @module normalization/parser
 */

import type { CommandToken } from './types.js';
import type {
  ShellNode,
  CommandNode,
  PipeNode,
  SequenceNode,
  SubshellNode,
} from './ast.js';
import { findBacktickClose, findBalancedParenClose, tokenize, tokenizeBounded } from './tokenizer.js';
import { canonicalize } from './canonicalizer.js';

// ── Token stream helpers ────────────────────────────────────────────────────────

type TokenCursor = { tokens: CommandToken[]; pos: number };

function peek(cur: TokenCursor): CommandToken | undefined {
  return cur.tokens[cur.pos];
}

function consume(cur: TokenCursor): CommandToken | undefined {
  return cur.tokens[cur.pos++];
}

function isAtEnd(cur: TokenCursor): boolean {
  return cur.pos >= cur.tokens.length;
}

// ── Subshell extraction helpers ────────────────────────────────────────────────

/**
 * Extracts inner content from a backtick subshell token and unescapes one POSIX
 * level of `\` before `` ` ``, `$`, and `\`.
 * Input: "`echo \`cmd\``" → Output: "echo `cmd`"
 */
function backtickInner(raw: string): string {
  const stripped = raw.startsWith('`') && raw.endsWith('`') && raw.length >= 2
    ? raw.slice(1, -1)
    : raw.startsWith('`')
      ? raw.slice(1)
      : raw;
  return stripped.replace(/\\([`$\\])/g, '$1');
}

/**
 * Extracts inner content from a `$(...)`, `<(...)`, or `>(...)` subshell token.
 * Input: "$(cmd arg)" / "<(cmd arg)" / ">(cmd arg)" → Output: "cmd arg"
 */
function parenSubshellInner(raw: string): string {
  if ((raw.startsWith('$(') || raw.startsWith('<(') || raw.startsWith('>(')) && raw.length >= 2) {
    return raw.endsWith(')') && raw.length >= 3 ? raw.slice(2, -1) : raw.slice(2);
  }
  return raw;
}

/**
 * Whether `raw` is a single balanced substitution (`$(...)`, `<(...)`, `>(...)`,
 * or `` `...` ``) spanning the entire token, not concatenated adjacent substitutions
 * like `` `a``b` `` or `$(a)$(b)` or a substitution with a trailing suffix.
 */
function isSingleBalancedSubshell(raw: string): boolean {
  if (raw.startsWith('`')) {
    return findBacktickClose(raw, 0) === raw.length - 1;
  }
  if (raw.startsWith('$(') || raw.startsWith('<(') || raw.startsWith('>(')) {
    return findBalancedParenClose(raw, 0) === raw.length - 1;
  }
  return false;
}

/**
 * Attempts to recursively parse a subshell expression.
 * Returns undefined if parsing fails or produces no nodes.
 */
function parseSubshellContent(raw: string): ShellNode | undefined {
  try {
    const inner = raw.startsWith('`') ? backtickInner(raw) : parenSubshellInner(raw);
    if (!inner.trim()) return undefined;
    const tokens = tokenize(inner);
    if (tokens.length === 0) return undefined;
    const cursor: TokenCursor = { tokens, pos: 0 };
    return parseSequence(cursor);
  } catch {
    return undefined;
  }
}

// ── Recursive descent parser ──────────────────────────────────────────────────

/**
 * parseAtom, Parses a single atomic unit: a subshell or a simple command.
 *
 * When a subshell token appears as the FIRST token, returns a SubshellNode.
 * When a subshell token appears after other tokens (e.g. `rm \`echo /tmp\``),
 * the subshell is included in the command's token list so that the command
 * node (rm) is correctly preserved and the subshell content is detectable
 * for obfuscation analysis.
 */
function parseAtom(cur: TokenCursor): ShellNode {
  const tokens: CommandToken[] = [];

  while (!isAtEnd(cur)) {
    const t = peek(cur)!;

    // Stop at any compound operator boundary
    if (t.type === 'operator' || t.type === 'pipe') break;

    consume(cur);

    // Subshell tokens:
    // - If this is the first token (no prior command tokens), emit a SubshellNode.
    // - Otherwise, include the subshell token in the current command's token list
    //   so the command context (e.g. `rm`) is preserved for classification.
    if (t.type === 'subshell') {
      const hasCommandContext = tokens.some((tok) => tok.type === 'command');
      if (!hasCommandContext && tokens.length === 0) {
        // A subshell in command-NAME position is only a standalone subshell
        // expression when nothing follows it in this atom. When arguments do
        // follow (`` `which rm` -rf /tmp/x ``), the substitution is supplying
        // the command NAME and the rest are its arguments, that is command
        // assembly, the shape the classifier already denies for $().
        //
        // Returning a SubshellNode here dropped every remaining token: the atom
        // ended at the subshell, `-rf /tmp/x` was never consumed by anything,
        // and the only node the classifier ever saw was the benign INNER
        // command (`which rm`, a read). The assembled command and its arguments
        // vanished, so backtick name assembly evaded a check that catches the
        // identical `$()` shape. Keep the subshell token in the command's token
        // list instead, so `raw` retains the backticks in first position.
        const next = peek(cur);
        const standalone =
          (next === undefined || next.type === 'operator' || next.type === 'pipe')
          && isSingleBalancedSubshell(t.value);
        if (standalone) {
          const inner = parseSubshellContent(t.value);
          return { kind: 'subshell', raw: t.value, inner };
        }
      }
      // Subshell used as an argument to a command, or supplying the command
      // name with arguments after it: include in the token list either way.
      tokens.push(t);
      continue;
    }

    tokens.push(t);
  }

  // Build a CommandNode from collected tokens
  return buildCommandNode(tokens);
}

/**
 * Builds a CommandNode from a list of tokens.
 */
function buildCommandNode(tokens: CommandToken[]): CommandNode {
  const commandToken = tokens.find((t) => t.type === 'command');
  const rawCommand = commandToken?.value ?? '';
  const command = canonicalize(rawCommand);

  const args = tokens.filter((t) => t.type === 'argument').map((t) => t.value);
  const flags = tokens.filter((t) => t.type === 'flag').map((t) => t.value);
  const raw = tokens.map((t) => t.value).join(' ');

  return { kind: 'command', raw, tokens, command, args, flags };
}

/**
 * parsePipe, Parses one or more atoms connected by pipe operators.
 */
function parsePipe(cur: TokenCursor): ShellNode {
  let left = parseAtom(cur);

  while (!isAtEnd(cur) && peek(cur)?.type === 'pipe' && peek(cur)?.value === '|') {
    consume(cur); // consume '|'
    const right = parseAtom(cur);
    const node: PipeNode = { kind: 'pipe', left, right };
    left = node;
  }

  return left;
}

/**
 * parseSequence, Parses one or more pipe expressions connected by &&, || or ;.
 */
function parseSequence(cur: TokenCursor): ShellNode {
  let left = parsePipe(cur);

  while (!isAtEnd(cur)) {
    const t = peek(cur);
    if (t?.type !== 'operator') break;
    if (t.value !== '&&' && t.value !== '||' && t.value !== ';') break;

    const operator = t.value as '&&' | '||' | ';';
    consume(cur); // consume operator
    // A command may end with `;` (or a newline, read as one): nothing follows, so there is no empty
    // command to refuse. A dangling `&&` / `||` is a real syntax error and still parses to an empty node.
    if (operator === ';' && isAtEnd(cur)) break;
    const right = parsePipe(cur);
    const node: SequenceNode = { kind: 'sequence', operator, left, right };
    left = node;
  }

  return left;
}

// ── Public API ─────────────────────────────────────────────────────────────────

/**
 * Parses a flat CommandToken list into a ShellNode AST.
 *
 * Handles compound commands (pipes, &&, ||, ;) and subshell expressions.
 * Falls back to a single CommandNode if parsing encounters errors.
 *
 * @param tokens - The flat token list from the tokenizer.
 * @returns The root ShellNode of the parsed AST.
 */
export function parseAST(tokens: CommandToken[]): ShellNode {
  if (tokens.length === 0) {
    return { kind: 'command', raw: '', tokens: [], command: '', args: [], flags: [] };
  }

  const cursor: TokenCursor = { tokens, pos: 0 };
  try {
    return parseSequence(cursor);
  } catch (err) {
    // Fall back to a flat command node on parse error
    const node = buildCommandNode(tokens);
    node.parseError = err instanceof Error ? err.message : 'Unknown parse error';
    return node;
  }
}

/**
 * Parses a raw shell command string into a ShellNode AST.
 *
 * Convenience wrapper: tokenizes and parses in one step.
 *
 * @param command - The raw shell command string.
 * @returns The root ShellNode of the parsed AST.
 */
export function parseCommandAST(command: string): ShellNode {
  const tokens = tokenize(command.trim());
  return parseAST(tokens);
}

/**
 * Parses a raw shell command string into a ShellNode AST while reporting whether
 * the tokenizer cut the input at its character or token limit.
 */
export function parseCommandASTBounded(command: string): { readonly ast: ShellNode; readonly truncated: boolean } {
  const { tokens, truncated } = tokenizeBounded(command.trim());
  return { ast: parseAST(tokens), truncated };
}
