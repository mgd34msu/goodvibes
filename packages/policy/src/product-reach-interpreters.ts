import { readFileSync, statSync } from 'node:fs';
import { splitTopLevelArgs } from './inline-code-inspection.ts';
import {
  expandShellAssignedVars,
  GOODVIBES_HOME_VAR_RE,
  INLINE_INTERPRETERS,
  normalizeCandidatePath,
  pathTouchesOrContainsHome,
  PRODUCT_ENV_MARK_RE,
  PRODUCT_HOME_LITERAL_RE,
  maskOwnWorktree,
  shellPathCandidateReachesHomes,
  wasPathWrittenInCommand,
  type ProductReachResult,
  type SameCommandWriteState,
} from './product-reach-paths.ts';
import { checkWholeCommandText, matchShortValueFlag } from './product-reach-rules.ts';
import { BUN_DENO_BENIGN_SUB_BOOL_FLAGS, BUN_DENO_BENIGN_SUB_VALUE_FLAGS, canDynamicWordBeFlag, type GlobHint } from './shell-ast/option-flag-specs.ts';

export const AWK_POSIX_REGEX_PRECEDING_KEYWORDS: ReadonlySet<string> = new Set([
  'print', 'printf', 'return', 'else', 'do', 'in',
  'BEGIN', 'END',
]);

export const AWK_REGEX_PRECEDING_KEYWORDS: ReadonlySet<string> = new Set([
  ...AWK_POSIX_REGEX_PRECEDING_KEYWORDS,
  'case', 'BEGINFILE', 'ENDFILE', 'switch',
]);

export const AWK_CONTROL_PAREN_KEYWORDS: ReadonlySet<string> = new Set(['if', 'while', 'for']);

/**
 * Single-pass AWK lexical stripper: replaces `"..."` strings with `""`, strips `#...\n` comments
 * (without letting a trailing `\` inside a comment continue onto the next line), strips `/.../`
 * regex literals (with `\/` escapes and `[...]` classes, distinguished from `/` division by the
 * preceding token and control-paren tracking), and folds non-comment `\\\r?\n` line continuations
 * to spaces. Reports `unterminated: true` fail-closed on unclosed strings, regexes, or classes.
 */
export function stripAwkLiteralsAndComments(
  code: string,
  regexPrecedingKeywords: ReadonlySet<string> = AWK_REGEX_PRECEDING_KEYWORDS,
): { readonly stripped: string; readonly unterminated: boolean } {
  let out = '';
  let canStartRegex = true;
  let pendingControlParen = false;
  const parenStack: boolean[] = [];
  const len = code.length;
  for (let i = 0; i < len; i += 1) {
    const ch = code[i]!;
    if (ch === '\\' && (code[i + 1] === '\n' || (code[i + 1] === '\r' && code[i + 2] === '\n'))) {
      i += code[i + 1] === '\r' ? 2 : 1;
      out += ' ';
      continue;
    }
    if (ch === '#') {
      while (i + 1 < len && code[i + 1] !== '\n') i += 1;
      out += ' ';
      continue;
    }
    if (ch === '"') {
      i += 1;
      let closed = false;
      while (i < len) {
        const c = code[i]!;
        if (c === '\\') {
          if (i + 1 >= len) {
            return { stripped: out, unterminated: true };
          }
          i += 2;
          continue;
        }
        if (c === '"') {
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        return { stripped: out, unterminated: true };
      }
      out += ' "" ';
      canStartRegex = false;
      pendingControlParen = false;
      continue;
    }
    if (ch === '/' && canStartRegex) {
      i += 1;
      let inClass = false;
      let closed = false;
      while (i < len) {
        const c = code[i]!;
        if (c === '\\') {
          if (i + 1 >= len) {
            return { stripped: out, unterminated: true };
          }
          i += 2;
          continue;
        }
        if (inClass) {
          if (c === '[' && (code[i + 1] === ':' || code[i + 1] === '.' || code[i + 1] === '=')) {
            const kind = code[i + 1]!;
            const endClass = code.indexOf(`${kind}]`, i + 2);
            if (endClass >= 0) {
              i = endClass + 2;
              continue;
            }
            return { stripped: out, unterminated: true };
          }
          if (c === ']') inClass = false;
          i += 1;
          continue;
        }
        if (c === '[') {
          inClass = true;
          i += 1;
          if (i < len && code[i] === '^') i += 1;
          if (i < len && code[i] === ']') i += 1;
          continue;
        }
        if (c === '/') {
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed || inClass) {
        return { stripped: out, unterminated: true };
      }
      out += ' // ';
      canStartRegex = false;
      pendingControlParen = false;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      out += ch;
      continue;
    }
    if (ch === '\n') {
      out += ch;
      canStartRegex = true;
      pendingControlParen = false;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let end = i + 1;
      while (end < len && /[A-Za-z0-9_]/.test(code[end]!)) end += 1;
      const ident = code.slice(i, end);
      out += ident;
      canStartRegex = regexPrecedingKeywords.has(ident);
      pendingControlParen = AWK_CONTROL_PAREN_KEYWORDS.has(ident);
      i = end - 1;
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === '.' && i + 1 < len && /[0-9]/.test(code[i + 1]!))) {
      let end = i + 1;
      while (end < len && /[0-9A-Za-z_.]/.test(code[end]!)) end += 1;
      out += code.slice(i, end);
      canStartRegex = false;
      pendingControlParen = false;
      i = end - 1;
      continue;
    }
    if (ch === '(') {
      out += ch;
      parenStack.push(pendingControlParen);
      pendingControlParen = false;
      canStartRegex = true;
      continue;
    }
    if (ch === ')') {
      out += ch;
      canStartRegex = parenStack.pop() ?? false;
      pendingControlParen = false;
      continue;
    }
    if (ch === ']') {
      out += ch;
      canStartRegex = false;
      pendingControlParen = false;
      continue;
    }
    if ((ch === '+' && code[i + 1] === '+') || (ch === '-' && code[i + 1] === '-')) {
      out += ch + code[i + 1]!;
      i += 1;
      pendingControlParen = false;
      continue;
    }
    out += ch;
    canStartRegex = true;
    pendingControlParen = false;
  }
  return { stripped: out, unterminated: false };
}

function hasAwkGetlineFileInput(stripped: string): boolean {
  const re = /\bgetline\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(stripped)) !== null) {
    // Fail closed whenever `<` (not `<=`) appears after `getline` before the next statement boundary
    // or closing parenthesis of an enclosing `(getline ...)` expression (handles unary field expressions
    // like `$+1`, `$++i`, `$!0`, multidimensional subscripts, and gawk namespaces like `awk::x`).
    let idx = m.index + m[0].length;
    let parenDepth = 0;
    while (idx < stripped.length) {
      const ch = stripped[idx]!;
      if (ch === ';' || ch === '}' || ch === '{' || ch === '\n') break;
      if (ch === '(') {
        parenDepth += 1;
        idx += 1;
        continue;
      }
      if (ch === ')') {
        if (parenDepth === 0) break;
        parenDepth -= 1;
        idx += 1;
        continue;
      }
      if (parenDepth === 0 && ch === '<' && stripped[idx + 1] !== '=') {
        return true;
      }
      idx += 1;
    }
  }
  return false;
}

function hasAwkPrintRedirection(stripped: string): boolean {
  for (const seg of stripped.split(/[;}]/)) {
    const m = /\bprint[f]?\b/.exec(seg);
    if (!m) continue;
    const rest = seg.slice(m.index + m[0].length);
    if (rest.includes('|') || rest.includes('>')) return true;
  }
  return false;
}

function awkStrippedCodeReaches(stripped: string): boolean {
  return (
    /\bsystem\s*\(|\|&?\s*getline/.test(stripped)
    || hasAwkGetlineFileInput(stripped)
    || hasAwkPrintRedirection(stripped)
    || /\b(?:ARGV|SYMTAB|FUNCTAB|ENVIRON)\b|@[A-Za-z_]|\bclose\s*\(/.test(stripped)
  );
}

export function awkCodeReaches(code: string): boolean {
  if (PRODUCT_HOME_LITERAL_RE.test(code) || checkWholeCommandText(code) !== null) return true;
  // Evaluate under BOTH gawk keywords (`case`/`switch`/`BEGINFILE`/`ENDFILE`) AND strict POSIX
  // keywords (`--posix`/`--traditional`/`mawk`/`nawk`) so a `case / system(...) / 1` regex-vs-division
  // differential can never hide dangerous AWK code in either dialect.
  const gawkPass = stripAwkLiteralsAndComments(code, AWK_REGEX_PRECEDING_KEYWORDS);
  if (gawkPass.unterminated || awkStrippedCodeReaches(gawkPass.stripped)) return true;
  const posixPass = stripAwkLiteralsAndComments(code, AWK_POSIX_REGEX_PRECEDING_KEYWORDS);
  if (posixPass.unterminated || awkStrippedCodeReaches(posixPass.stripped)) return true;
  return false;
}

export const AWK_SHORT_BOOL_FLAGS = new Set([
  'b', 'c', 'C', 'g', 'h', 'I', 'k', 'M', 'n', 'N', 'O', 'P', 'r', 's', 'S', 't', 'V',
]);

export const AWK_SAFE_BOOL_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--bignum', '--characters-as-bytes', '--copyright', '--csv', '--gen-pot', '--help',
  '--lint-old', '--non-decimal-data', '--no-optimize', '--optimize', '--posix',
  '--re-interval', '--sandbox', '--traditional', '--use-lc-numeric', '--version',
]);
export const AWK_SAFE_OPTIONAL_LONG_FLAGS: ReadonlySet<string> = new Set(['--lint']);

export function checkAwkArgs(
  args: readonly string[],
  cmdBase: string,
  homeDir: string,
  argBuiltFlags?: readonly boolean[],
  writeState?: SameCommandWriteState,
  argGlobFlags?: readonly GlobHint[],
  gvHomes: readonly string[] = [],
): ProductReachResult | null {
  const programFiles: Array<{ readonly path: string; readonly built: boolean }> = [];
  const sourceSnippets: Array<{ readonly text: string; readonly built: boolean }> = [];
  let hasMainProgram = false;
  const awkLongValueFlags = new Set(['--field-separator', '--assign']);
  let positionalAt = args.length;
  for (let at = 0; at < args.length; at += 1) {
    const word = args[at]!;
    const built = argBuiltFlags?.[at] === true;
    if (word === '--') {
      positionalAt = at + 1;
      break;
    }
    if (canDynamicWordBeFlag(word, built, argGlobFlags?.[at])) {
      return { reachesProduct: true, reason: `awk uses dynamic option "${word}".` };
    }
    if (!word.startsWith('-') || word === '-') {
      positionalAt = at;
      break;
    }
    if (word.startsWith('--')) {
      if (word === '--load' || word.startsWith('--load=')) {
        return { reachesProduct: true, reason: 'awk loads dynamic extension (--load/-l).' };
      }
      if (
        word === '--debug' || word.startsWith('--debug=')
        || word === '--profile' || word.startsWith('--profile=')
        || word === '--pretty-print' || word.startsWith('--pretty-print=')
        || word === '--dump-variables' || word.startsWith('--dump-variables=')
      ) {
        return { reachesProduct: true, reason: `awk uses restricted debug or file-writing option (${word}).` };
      }
      if (word === '--file' || word === '--exec' || word === '--include') {
        const val = args[at + 1];
        if (val === undefined) return { reachesProduct: true, reason: `awk ${word} missing program file.` };
        programFiles.push({ path: val, built: argBuiltFlags?.[at + 1] === true });
        if (word !== '--include') hasMainProgram = true;
        at += 1;
        continue;
      }
      if (word.startsWith('--file=') || word.startsWith('--exec=') || word.startsWith('--include=')) {
        programFiles.push({ path: word.slice(word.indexOf('=') + 1), built });
        if (!word.startsWith('--include=')) hasMainProgram = true;
        continue;
      }
      if (word === '--source') {
        const val = args[at + 1];
        if (val === undefined) return { reachesProduct: true, reason: `awk ${word} missing source text.` };
        sourceSnippets.push({ text: val, built: argBuiltFlags?.[at + 1] === true });
        hasMainProgram = true;
        at += 1;
        continue;
      }
      if (word.startsWith('--source=')) {
        sourceSnippets.push({ text: word.slice('--source='.length), built });
        hasMainProgram = true;
        continue;
      }
      const eq = word.indexOf('=');
      if (eq > 0) {
        const flagName = word.slice(0, eq);
        if (awkLongValueFlags.has(flagName) || AWK_SAFE_OPTIONAL_LONG_FLAGS.has(flagName)) {
          continue;
        }
        return { reachesProduct: true, reason: `awk uses unrecognized or abbreviated long option "${word}".` };
      }
      if (awkLongValueFlags.has(word)) {
        if (at + 1 >= args.length) return { reachesProduct: true, reason: `awk ${word} missing value.` };
        at += 1;
        continue;
      }
      if (AWK_SAFE_BOOL_LONG_FLAGS.has(word) || AWK_SAFE_OPTIONAL_LONG_FLAGS.has(word)) {
        continue;
      }
      return { reachesProduct: true, reason: `awk uses unrecognized or abbreviated long option "${word}".` };
    }
    for (let pos = 1; pos < word.length; pos += 1) {
      const ch = word[pos]!;
      if (ch === 'l') {
        return { reachesProduct: true, reason: 'awk loads dynamic extension (--load/-l).' };
      }
      if (ch === 'f' || ch === 'E' || ch === 'i') {
        const attached = word.slice(pos + 1);
        if (attached.length > 0) {
          programFiles.push({ path: attached, built });
        } else {
          const val = args[at + 1];
          if (val === undefined) return { reachesProduct: true, reason: `awk -${ch} missing program file.` };
          programFiles.push({ path: val, built: argBuiltFlags?.[at + 1] === true });
          at += 1;
        }
        if (ch !== 'i') hasMainProgram = true;
        break;
      }
      if (ch === 'e') {
        const attached = word.slice(pos + 1);
        if (attached.length > 0) {
          sourceSnippets.push({ text: attached, built });
        } else {
          const val = args[at + 1];
          if (val === undefined) return { reachesProduct: true, reason: 'awk -e missing source text.' };
          sourceSnippets.push({ text: val, built: argBuiltFlags?.[at + 1] === true });
          at += 1;
        }
        hasMainProgram = true;
        break;
      }
      if (ch === 'F' || ch === 'v') {
        const attached = word.slice(pos + 1);
        if (attached.length === 0) {
          if (at + 1 >= args.length) return { reachesProduct: true, reason: `awk -${ch} missing value.` };
          at += 1;
        }
        break;
      }
      if (!AWK_SHORT_BOOL_FLAGS.has(ch)) {
        return { reachesProduct: true, reason: `awk uses unrecognized or restricted short option "-${ch}" in "${word}".` };
      }
    }
  }
  for (const pf of programFiles) {
    if (pf.built || pf.path === '-') {
      return { reachesProduct: true, reason: `awk program file "${pf.path}" is dynamic or read from stdin.` };
    }
    const norm = normalizeCandidatePath(pf.path, cmdBase, homeDir);
    if (!norm) return { reachesProduct: true, reason: `awk program file "${pf.path}" could not be resolved.` };
    if (wasPathWrittenInCommand(norm, writeState)) {
      return {
        reachesProduct: true,
        reason: `awk program file "${pf.path}" was written or modified in the same command and cannot be trusted from disk.`,
      };
    }
    try {
      const st = statSync(norm);
      if (!st.isFile() || st.size > 256 * 1024) {
        return { reachesProduct: true, reason: `awk program file "${pf.path}" cannot be safely inspected.` };
      }
      const text = readFileSync(norm, 'utf8');
      if (awkCodeReaches(maskOwnWorktree(text, gvHomes))) {
        return { reachesProduct: true, reason: `awk program file "${pf.path}" executes commands or accesses environment/files.` };
      }
    } catch {
      return { reachesProduct: true, reason: `awk program file "${pf.path}" could not be read.` };
    }
  }
  for (const snippet of sourceSnippets) {
    if (snippet.built) {
      return { reachesProduct: true, reason: 'awk executes dynamic source expression.' };
    }
    if (awkCodeReaches(maskOwnWorktree(snippet.text, gvHomes))) {
      return { reachesProduct: true, reason: 'awk program executes commands or accesses environment/files.' };
    }
  }
  if (!hasMainProgram && positionalAt < args.length) {
    if (argBuiltFlags?.[positionalAt] === true) {
      return { reachesProduct: true, reason: 'awk executes dynamic inline program.' };
    }
    const code = args[positionalAt] ?? '';
    if (code && awkCodeReaches(maskOwnWorktree(code, gvHomes))) {
      return { reachesProduct: true, reason: 'awk program executes commands or accesses environment/files.' };
    }
  }
  return null;
}

export interface SedScriptAnalysis {
  readonly hasExec: boolean;
  readonly unterminated: boolean;
  readonly readFiles: readonly string[];
  readonly writeFiles: readonly string[];
}

const COMPLETE_SED_ADDR_CMD_RE = /^(?:\d+(?:,\d+|~\d+)?|\$)[dDpPqQ=]$/;

function hasCompleteSedDelimitedCmd(token: string): boolean {
  let i = 0;
  const len = token.length;
  if (i < len && token[i] === '$') {
    i += 1;
  } else {
    while (i < len && token[i]! >= '0' && token[i]! <= '9') i += 1;
    if (i < len && (token[i] === ',' || token[i] === '~')) {
      i += 1;
      while (i < len && token[i]! >= '0' && token[i]! <= '9') i += 1;
    }
  }
  while (i < len && (token[i] === ' ' || token[i] === '\t')) i += 1;
  if (i + 3 >= len) return false;
  const cmd = token[i]!;
  if (cmd !== 's' && cmd !== 'y') return false;
  const delim = token[i + 1]!;
  return !/[a-zA-Z0-9_\s\\]/.test(delim);
}

function isLikelyCompleteGnuSedScript(token: string): boolean {
  if (!token || token.startsWith('.')) return false;
  const analysis = analyzeSedScript(token);
  if (analysis.unterminated) return false;
  if (token.includes('/') || token.includes(';') || token.includes('\n') || token.includes('{') || /\s/.test(token)) {
    return true;
  }
  return hasCompleteSedDelimitedCmd(token) || COMPLETE_SED_ADDR_CMD_RE.test(token);
}

/**
 * Classifies whether `positionals[1]` of a `sed -i ...` command (without `-e`/`-f`)
 * could be a BSD `sed -i <suffix> <script> <file...>` script rather than a GNU `sed -i <script> <file...>` target filename.
 */
export function classifyBsdInPlaceSecondPositional(
  positionals: readonly string[],
): 'definite-script' | 'candidate-script' | 'filename' {
  if (positionals.length < 3) return 'filename';
  const first = positionals[0]!;
  if (first === '' || first.startsWith('.')) return 'definite-script';
  if (isLikelyCompleteGnuSedScript(first)) return 'filename';
  return 'candidate-script';
}

/**
 * Statement-level GNU/POSIX `sed` script analyzer.
 * Detects GNU shell execution (`e` command, `s///e` substitute flag), unterminated delimiters or
 * trailing escapes, and file read/write directives (`r`, `R`, `w`, `W`, `s///w`) in strictly O(N) time
 * without false positives on `s/e/x/g`, `y/e/E/`, `:end`, or comments.
 */
export function analyzeSedScript(script: string): SedScriptAnalysis {
  let hasExec = false;
  let unterminated = false;
  const readFiles: string[] = [];
  const writeFiles: string[] = [];
  const len = script.length;
  let i = 0;

  // Detect trailing unescaped backslash at EOF (can continue into another `-e`/`-f` fragment).
  let trailingSlashes = 0;
  for (let k = len - 1; k >= 0 && script[k] === '\\'; k -= 1) {
    trailingSlashes += 1;
  }
  if (trailingSlashes % 2 === 1) {
    unterminated = true;
  }

  // Per-script negative caches for POSIX bracket class close markers (`:]`, `.]`, `=]`) so
  // pathological `[:[:[:...` inputs never degrade to O(N^2) scanning.
  let noColonClose = false;
  let noDotClose = false;
  let noEqClose = false;

  const skipWs = (): void => {
    while (i < len && (script[i] === ' ' || script[i] === '\t')) i += 1;
  };
  const skipRegex = (delim: string): boolean => {
    while (i < len) {
      const ch = script[i]!;
      if (ch === '\\' && i + 1 < len) { i += 2; continue; }
      if (ch === '\\') { unterminated = true; i += 1; return false; }
      if (ch === delim) { i += 1; return true; }
      if (ch === '[') {
        i += 1;
        if (i < len && script[i] === '^') i += 1;
        if (i < len && script[i] === ']') i += 1;
        let closedBracket = false;
        while (i < len) {
          if (script[i] === ']') {
            i += 1;
            closedBracket = true;
            break;
          }
          if (script[i] === '[' && i + 1 < len) {
            const nextCh = script[i + 1]!;
            if (nextCh === ':' || nextCh === '.' || nextCh === '=') {
              const alreadyMissing =
                nextCh === ':' ? noColonClose : nextCh === '.' ? noDotClose : noEqClose;
              if (!alreadyMissing) {
                const closeIdx = script.indexOf(`${nextCh}]`, i + 2);
                if (closeIdx >= 0) {
                  i = closeIdx + 2;
                  continue;
                }
                if (nextCh === ':') noColonClose = true;
                else if (nextCh === '.') noDotClose = true;
                else noEqClose = true;
              }
              i += 2;
              continue;
            }
          }
          i += 1;
        }
        if (!closedBracket) {
          unterminated = true;
          return false;
        }
        continue;
      }
      i += 1;
    }
    unterminated = true;
    return false;
  };
  const consumeLineRest = (): string => {
    const start = i;
    while (i < len && script[i] !== '\n') i += 1;
    return script.slice(start, i).trim();
  };

  while (i < len) {
    skipWs();
    if (i >= len) break;
    const startCh = script[i]!;
    if (startCh === '\n' || startCh === ';' || startCh === '{' || startCh === '}') {
      i += 1;
      continue;
    }
    if (startCh === '#') {
      consumeLineRest();
      continue;
    }
    // Skip optional sed addresses (`1`, `1,2`, `1~2`, `$`, `/re/I`, `\XreX`, `+2`, `!`)
    for (let addrPass = 0; addrPass < 2; addrPass += 1) {
      skipWs();
      if (i >= len) break;
      const ch = script[i]!;
      if (ch === '$') {
        i += 1;
      } else if (ch >= '0' && ch <= '9') {
        while (i < len && script[i]! >= '0' && script[i]! <= '9') i += 1;
        if (script[i] === '~') {
          i += 1;
          while (i < len && script[i]! >= '0' && script[i]! <= '9') i += 1;
        }
      } else if (ch === '+') {
        i += 1;
        while (i < len && script[i]! >= '0' && script[i]! <= '9') i += 1;
      } else if (ch === '/') {
        i += 1;
        if (!skipRegex('/')) break;
        while (i < len && /[IMim]/.test(script[i]!)) i += 1;
      } else if (ch === '\\' && i + 1 < len) {
        const delim = script[i + 1]!;
        i += 2;
        if (!skipRegex(delim)) break;
        while (i < len && /[IMim]/.test(script[i]!)) i += 1;
      } else {
        break;
      }
      skipWs();
      if (addrPass === 0 && script[i] === ',') {
        i += 1;
        continue;
      }
      break;
    }
    skipWs();
    while (i < len && (script[i] === '!' || script[i] === ' ' || script[i] === '\t')) i += 1;
    if (i >= len) break;
    const cmd = script[i]!;
    if (cmd === '\n' || cmd === ';' || cmd === '{' || cmd === '}') {
      i += 1;
      continue;
    }
    if (cmd === '#') {
      consumeLineRest();
      continue;
    }
    i += 1;
    if (cmd === 'e') {
      hasExec = true;
      consumeLineRest();
      continue;
    }
    if (cmd === 's') {
      if (i >= len) { unterminated = true; break; }
      const delim = script[i]!;
      i += 1;
      if (!skipRegex(delim)) break;
      // Replacement text up to unescaped delim
      let closedRepl = false;
      while (i < len) {
        if (script[i] === '\\' && i + 1 < len) { i += 2; continue; }
        if (script[i] === '\\') { unterminated = true; i += 1; break; }
        if (script[i] === delim) { i += 1; closedRepl = true; break; }
        i += 1;
      }
      if (!closedRepl) {
        unterminated = true;
        break;
      }
      // Flags after 3rd delimiter
      while (i < len && script[i] !== ';' && script[i] !== '\n' && script[i] !== '}') {
        const fch = script[i]!;
        i += 1;
        if (fch === 'e') {
          hasExec = true;
        } else if (fch === 'w') {
          const file = consumeLineRest();
          if (file) writeFiles.push(file);
          break;
        }
      }
      continue;
    }
    if (cmd === 'y') {
      if (i >= len) { unterminated = true; break; }
      const delim = script[i]!;
      i += 1;
      let closedY = true;
      for (let half = 0; half < 2; half += 1) {
        let closedHalf = false;
        while (i < len) {
          if (script[i] === '\\' && i + 1 < len) { i += 2; continue; }
          if (script[i] === '\\') { unterminated = true; i += 1; break; }
          if (script[i] === delim) { i += 1; closedHalf = true; break; }
          i += 1;
        }
        if (!closedHalf) {
          closedY = false;
          unterminated = true;
          break;
        }
      }
      if (!closedY) break;
      continue;
    }
    if (cmd === 'r' || cmd === 'R') {
      const file = consumeLineRest();
      if (file) readFiles.push(file);
      continue;
    }
    if (cmd === 'w' || cmd === 'W') {
      const file = consumeLineRest();
      if (file) writeFiles.push(file);
      continue;
    }
    if (cmd === 'a' || cmd === 'i' || cmd === 'c') {
      while (i < len) {
        if (script[i] === '\\' && i + 1 < len) { i += 2; continue; }
        if (script[i] === '\n') { i += 1; break; }
        i += 1;
      }
      continue;
    }
    if (cmd === ':' || cmd === 'b' || cmd === 't' || cmd === 'T' || cmd === 'q' || cmd === 'Q' || cmd === 'l' || cmd === 'v') {
      while (i < len && script[i] !== ';' && script[i] !== '\n' && script[i] !== '}') i += 1;
      continue;
    }
  }
  return { hasExec, unterminated, readFiles, writeFiles };
}

export function checkSedArgs(
  args: readonly string[],
  cmdBase: string,
  homeDir: string,
  gvHomes: readonly string[],
  argBuiltFlags?: readonly boolean[],
  writeState?: SameCommandWriteState,
  assignedValues?: ReadonlyMap<string, readonly string[]>,
  argGlobFlags?: readonly GlobHint[],
): ProductReachResult | null {
  type SedFragment =
    | { readonly kind: 'expr'; readonly text: string; readonly built: boolean }
    | { readonly kind: 'file'; readonly path: string; readonly built: boolean };
  const scriptEntries: SedFragment[] = [];
  const positionals: Array<{ readonly text: string; readonly built: boolean }> = [];
  let sawScriptOpt = false;
  let sawBareShortInPlace = false;
  let afterDoubleDash = false;
  for (let at = 0; at < args.length; at += 1) {
    const word = args[at]!;
    const built = argBuiltFlags?.[at] === true;
    if (!afterDoubleDash && word === '--') {
      afterDoubleDash = true;
      continue;
    }
    // GNU `sed` uses `getopt_long` permutation by default and parses `-e`, `-f`, `--expression`,
    // `--file`, and `-i` even AFTER positional filenames; keep scanning all args until `--`.
    if (afterDoubleDash || !word.startsWith('-') || word === '-') {
      if (!afterDoubleDash && canDynamicWordBeFlag(word, false, argGlobFlags?.[at])) {
        return { reachesProduct: true, reason: `sed uses globbed option "${word}".` };
      }
      if (!afterDoubleDash && built && (positionals.length > 0 || sawScriptOpt)) {
        let couldBeOption = true;
        if (assignedValues && assignedValues.size > 0 && word.includes('$')) {
          const exp = expandShellAssignedVars(word, assignedValues, homeDir, cmdBase);
          if (
            !exp.truncated
            && !exp.hasOpaqueAssignedVar
            && !exp.hasUnresolvedVar
            && !exp.hasUnsupportedExpansion
            && exp.values.length > 0
            && exp.values.every((v) => !v.includes('$') && !v.includes('`') && (!v.startsWith('-') || v === '-'))
          ) {
            couldBeOption = false;
          }
        }
        if (couldBeOption) {
          return {
            reachesProduct: true,
            reason: `sed receives dynamic argument "${word}" before "--" which may permute into -e/-f options.`,
          };
        }
      }
      positionals.push({ text: word, built });
      continue;
    }
    if (built) {
      return { reachesProduct: true, reason: `sed uses dynamic option "${word}".` };
    }
    if (word.startsWith('--')) {
      const SED_SAFE_BOOL_LONG_FLAGS = new Set([
        '--quiet', '--silent', '--regexp-extended', '--posix', '--separate', '--unbuffered',
        '--null-data', '--zero-terminated', '--sandbox', '--follow-symlinks', '--debug',
        '--binary', '--help', '--version',
      ]);
      const eq = word.indexOf('=');
      const flag = eq > 0 ? word.slice(0, eq) : word;
      if (flag.length >= 3 && '--expression'.startsWith(flag)) {
        sawScriptOpt = true;
        if (eq > 0) {
          scriptEntries.push({ kind: 'expr', text: word.slice(eq + 1), built });
        } else {
          const val = args[at + 1];
          if (val === undefined) return { reachesProduct: true, reason: `sed ${word} missing script.` };
          scriptEntries.push({ kind: 'expr', text: val, built: argBuiltFlags?.[at + 1] === true });
          at += 1;
        }
        continue;
      }
      if (flag.length >= 3 && '--file'.startsWith(flag)) {
        sawScriptOpt = true;
        if (eq > 0) {
          scriptEntries.push({ kind: 'file', path: word.slice(eq + 1), built });
        } else {
          const val = args[at + 1];
          if (val === undefined) return { reachesProduct: true, reason: `sed ${word} missing script path.` };
          scriptEntries.push({ kind: 'file', path: val, built: argBuiltFlags?.[at + 1] === true });
          at += 1;
        }
        continue;
      }
      if (flag === '--line-length') {
        if (eq < 0) at += 1;
        continue;
      }
      if (flag.length >= 4 && '--in-place'.startsWith(flag)) {
        continue;
      }
      if (eq < 0 && SED_SAFE_BOOL_LONG_FLAGS.has(flag)) {
        continue;
      }
      return { reachesProduct: true, reason: `sed uses unrecognized or abbreviated long option "${word}".` };
    }
    if (word === '-l') {
      at += 1;
      continue;
    }
    for (let pos = 1; pos < word.length; pos += 1) {
      const ch = word[pos]!;
      if (ch === 'e') {
        sawScriptOpt = true;
        const attached = word.slice(pos + 1);
        if (attached.length > 0) {
          scriptEntries.push({ kind: 'expr', text: attached, built });
        } else {
          const val = args[at + 1];
          if (val === undefined) return { reachesProduct: true, reason: 'sed -e missing script.' };
          scriptEntries.push({ kind: 'expr', text: val, built: argBuiltFlags?.[at + 1] === true });
          at += 1;
        }
        break;
      }
      if (ch === 'f') {
        sawScriptOpt = true;
        const attached = word.slice(pos + 1);
        if (attached.length > 0) {
          scriptEntries.push({ kind: 'file', path: attached, built });
        } else {
          const val = args[at + 1];
          if (val === undefined) return { reachesProduct: true, reason: 'sed -f missing script path.' };
          scriptEntries.push({ kind: 'file', path: val, built: argBuiltFlags?.[at + 1] === true });
          at += 1;
        }
        break;
      }
      if (ch === 'i') {
        // GNU sed `-i[SUFFIX]`: remainder is optional backup suffix; on BSD sed bare `-i` takes next arg as suffix.
        if (pos === word.length - 1) sawBareShortInPlace = true;
        break;
      }
      if (ch === 'l') {
        if (pos === word.length - 1 && at + 1 < args.length) at += 1;
        break;
      }
      if (!'nErsuzbcVh'.includes(ch)) {
        return { reachesProduct: true, reason: `sed uses unrecognized short option "-${ch}".` };
      }
    }
  }

  const checkOneScript = (scriptText: string, label: string, ignoreUnterminated = false): ProductReachResult | null => {
    const analysis = analyzeSedScript(scriptText);
    if (analysis.hasExec) {
      return { reachesProduct: true, reason: `GNU sed ${label} executes arbitrary shell commands via e / s///e.` };
    }
    if (!ignoreUnterminated && analysis.unterminated) {
      return { reachesProduct: true, reason: `sed ${label} contains unterminated delimiters or trailing continuation backslash.` };
    }
    for (const f of [...analysis.readFiles, ...analysis.writeFiles]) {
      if (PRODUCT_HOME_LITERAL_RE.test(maskOwnWorktree(f, gvHomes)) || shellPathCandidateReachesHomes(f, cmdBase, gvHomes, homeDir, false, undefined, assignedValues, true)) {
        return { reachesProduct: true, reason: `sed ${label} accesses GoodVibes state file "${f}".` };
      }
    }
    return null;
  };

  if (!sawScriptOpt && positionals.length > 0) {
    const firstPos = positionals[0]!;
    if (firstPos.built) {
      return { reachesProduct: true, reason: 'sed executes dynamic expression.' };
    }
    const hit0 = checkOneScript(firstPos.text, 'expression');
    if (hit0) return hit0;
    if (sawBareShortInPlace) {
      const bsdMode = classifyBsdInPlaceSecondPositional(positionals.map((p) => p.text));
      if (bsdMode !== 'filename') {
        const secondPos = positionals[1]!;
        if (secondPos.built) {
          return { reachesProduct: true, reason: 'sed executes dynamic expression.' };
        }
        const hit1 = checkOneScript(secondPos.text, 'expression', bsdMode === 'candidate-script');
        if (hit1) return hit1;
      }
    }
    return null;
  }

  // GNU sed concatenates `-e` and `-f` script fragments in CLI order with `\n`, allowing a trailing `\`
  // in one `-e` to continue an `s///` replacement into the next `-e` (e.g. `sed -e 's/a/id\' -e '/e'`).
  const orderedTexts: string[] = [];
  for (const entry of scriptEntries) {
    if (entry.kind === 'expr') {
      if (entry.built) {
        return { reachesProduct: true, reason: 'sed executes dynamic expression.' };
      }
      orderedTexts.push(entry.text);
      continue;
    }
    if (entry.built || entry.path === '-') {
      return { reachesProduct: true, reason: `sed script file "${entry.path}" is dynamic or read from stdin.` };
    }
    const norm = normalizeCandidatePath(entry.path, cmdBase, homeDir);
    if (!norm) {
      return { reachesProduct: true, reason: `sed script file "${entry.path}" could not be resolved.` };
    }
    if (wasPathWrittenInCommand(norm, writeState)) {
      return {
        reachesProduct: true,
        reason: `sed script file "${entry.path}" was written or modified in the same command and cannot be trusted from disk.`,
      };
    }
    try {
      const st = statSync(norm);
      if (!st.isFile() || st.size > 256 * 1024) {
        return { reachesProduct: true, reason: `sed script file "${entry.path}" cannot be safely inspected.` };
      }
      orderedTexts.push(readFileSync(norm, 'utf8'));
    } catch {
      return { reachesProduct: true, reason: `sed script file "${entry.path}" could not be read.` };
    }
  }
  if (orderedTexts.length > 0) {
    const combined = orderedTexts.join('\n');
    const hit = checkOneScript(combined, orderedTexts.length > 1 ? 'combined script' : 'script');
    if (hit) return hit;
  }
  return null;
}

export const BUN_DENO_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--cwd', '--env-file', '-F', '--filter', '--port',
  '--conditions', '--define', '-d', '--tsconfig-override',
  '--title', '--import-map', '--lock', '--ext', '--cert', '--location', '--seed',
  '--log-level', '--main-fields', '--extension-order', '--jsx-factory',
  '--jsx-fragment', '--jsx-import-source', '--jsx-runtime', '--console-depth',
  '--drop', '--feature', '--install', '--unhandled-rejections',
  '--dns-result-order', '--max-http-header-size', '--cpu-prof-interval',
  '--cpu-prof-name', '--cpu-prof-dir', '--heap-prof-name', '--heap-prof-dir',
  '--cron-title', '--cron-period', '--v8-flags', '--node-modules-dir',
  '--ca-file', '--tls-cipher-list',
]);
export const BUN_DENO_BOOL_FLAGS: ReadonlySet<string> = new Set([
  '--silent', '--bun', '-b', '--watch', '--hot', '--smol', '--no-clear-screen',
  '--no-env-file', '--no-install', '--no-macros', '--prefer-offline', '--prefer-latest',
  '--no-check', '--no-prompt', '--no-lock', '--no-remote', '--no-npm', '--no-config',
  '--cached-only', '--quiet', '-q', '-v', '-V', '--version', '-h', '--help', '-A',
  '--allow-all', '--allow-read', '--allow-write', '--allow-net', '--allow-env',
  '--allow-run', '--allow-ffi', '--allow-sys', '--allow-hrtime', '--allow-import',
  '--deny-read', '--deny-write', '--deny-net', '--deny-env', '--deny-run', '--deny-ffi', '--deny-sys',
  '--unstable', '--inspect', '--inspect-wait', '--inspect-brk',
]);
export const NODE_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '-C', '--conditions', '--inspect-port', '--env-file', '--env-file-if-exists',
  '--input-type', '--title', '--redirect-warnings', '--diagnostic-dir',
  '--max-old-space-size', '--v8-pool-size', '--unhandled-rejections', '--dns-result-order',
  '--cpu-prof-dir', '--cpu-prof-name', '--cpu-prof-interval',
  '--heap-prof-dir', '--heap-prof-name', '--heap-prof-interval',
]);
export const PYTHON_VALUE_FLAGS: ReadonlySet<string> = new Set(['-W', '-X', '-Q']);
export const RUBY_VALUE_FLAGS: ReadonlySet<string> = new Set(['-I', '-C', '-E', '-F', '-K']);
export const RUBY_ATTACHED_OPTIONAL_FLAGS: ReadonlySet<string> = new Set(['-x', '-i']);
export const PERL_VALUE_FLAGS: ReadonlySet<string> = new Set(['-I', '-F']);
export const PERL_ATTACHED_OPTIONAL_FLAGS: ReadonlySet<string> = new Set(['-i', '-x']);
export const PHP_VALUE_FLAGS: ReadonlySet<string> = new Set(['-f', '--file']);
export const EMPTY_INTERP_FLAGS: ReadonlySet<string> = new Set();

export const INTERPRETER_SHARED_BOOL_FLAGS: ReadonlySet<string> = new Set([
  '-v', '-V', '--version', '-h', '--help', '-q', '--quiet', '-s', '-S', '-u', '-B', '-w', '-t', '-T', '-a', '-n', '-b',
  '--no-warnings', '--no-deprecation', '--trace-warnings', '--trace-deprecation', '--enable-source-maps',
  '--experimental-strip-types', '--preserve-symlinks', '--preserve-symlinks-main', '--test', '--watch', '--check',
]);
export const PYTHON_BOOL_FLAGS: ReadonlySet<string> = new Set([...INTERPRETER_SHARED_BOOL_FLAGS, '-O', '-I', '-E', '-P', '-d', '-x']);
export const PERL_BOOL_FLAGS: ReadonlySet<string> = new Set([...INTERPRETER_SHARED_BOOL_FLAGS, '-W', '-X', '-C', '-l']);
export const RUBY_BOOL_FLAGS: ReadonlySet<string> = new Set([...INTERPRETER_SHARED_BOOL_FLAGS, '-W', '-d', '-l', '-S']);
export const PHP_BOOL_FLAGS: ReadonlySet<string> = new Set(['-v', '-h', '--help', '--version', '-l', '-n', '-q', '-s', '-w', '-m', '--modules', '--ini', '--no-php-ini']);
export const BENIGN_INTERPRETER_QUERY_FLAGS: ReadonlySet<string> = new Set(['-v', '-V', '--version', '-h', '--help']);

export const BUN_BENIGN_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'test', 'install', 'i', 'add', 'remove', 'rm', 'update', 'outdated', 'link', 'unlink',
  'pm', 'build', 'init', 'create', 'upgrade', 'completions', 'help', 'info', 'audit',
  'why', 'patch', 'patch-commit', 'publish', 'whoami', 'login', 'logout', 'feedback', 'ci',
]);
export const DENO_BENIGN_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'check', 'fmt', 'lint', 'doc', 'info', 'types', 'help', 'completions', 'outdated', 'clean', 'coverage',
]);

export const CODE_HOME_RE = /expanduser\s*\(|\bhomedir\s*\(|Path\.home\s*\(|Dir\.home\b|getpwuid|expand_path\s*\(\s*['"]~|(?:^|[\s'"`])~\/|getenv\s*\(\s*['"]HOME['"]|environ(?:\.get)?\s*[[(]\s*['"]HOME['"]|process\.env\.HOME\b|process\.env\[\s*['"]HOME['"]|Bun\.env\.HOME\b|Deno\.env\.get\s*\(\s*['"]HOME|ENV\[\s*['"]HOME['"]|\$ENV\{\s*['"]?HOME|UserHomeDir|\$HOME\b/;
const CODE_PROC_LITERAL_RE = /['"`]\/proc\/?['"`]/;
const CODE_PROC_TAIL_RE = /(?:environ|cmdline|\/mem\b)/;

/** Linear-time O(N) check for `/proc/...(environ|cmdline|/mem)` or quoted `/proc` references. */
export function codeReferencesProc(text: string): boolean {
  if (!text.includes('/proc')) return false;
  if (CODE_PROC_LITERAL_RE.test(text)) return true;
  let idx = text.indexOf('/proc/');
  while (idx >= 0) {
    let end = idx + 6;
    while (end < text.length) {
      const ch = text[end]!;
      if (ch === "'" || ch === '"' || ch === '`' || ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') break;
      end += 1;
    }
    if (CODE_PROC_TAIL_RE.test(text.slice(idx + 6, end))) return true;
    idx = text.indexOf('/proc/', end);
  }
  return false;
}

export const CODE_RUNS_RE = /\b(?:os\.system|os\.popen|os\.exec\w*|os\.spawn\w*|subprocess\b|pty\.spawn|commands\.getoutput|child_process|execSync|spawnSync|execFile\w*|Bun\.spawn\w*|Bun\.\$|Deno\.(?:run|Command)|IO\.popen|Open3\b|Process\.spawn|Kernel\.(?:system|exec|spawn|send|public_send|__send__)|Object\.const_get|instance_eval|class_eval|module_eval|shell_exec|passthru|proc_open|Runtime\.getRuntime|importlib\b|ctypes\b|__builtins__|builtins\b|process\.binding|process\.dlopen|vm\.runIn\w*)\b|\b(?:system|popen|exec[lv]?p?e?|eval|compile|getattr|__import__|__send__|call_user_func(?:_array)?|create_function)\s*\(|\b(?:new\s+)?Function\s*\(|\$[A-Za-z_][A-Za-z0-9_]*\s*\(|%x[({[]|\bqx\s*[({[/]/;
export const CODE_GLOB_WALK_RE = /\b(?:glob\.i?glob|fs\.glob(?:Sync)?|Dir\.glob|Bun\.Glob|File::Find|filepath\.(?:Glob|Walk(?:Dir)?)|Deno\.readDir(?:Sync)?|os\.(?:walk|scandir|listdir))\b|\.\s*r?glob\s*\(|\bDir\s*\[/;
export const CODE_IO_OR_ENV_RE = /\b(?:open|readFile\w*|writeFile\w*|appendFile\w*|createReadStream|createWriteStream|readdir\w*|unlink\w*|rename\w*|copyFile\w*|stat\w*|lstat\w*|realpath\w*|readlink\w*|mkdir\w*|rmdir\w*|rmSync|os\.(?:remove|replace|chmod|chown|symlink|link|truncate|open|stat|lstat|readlink|access|environ|getenv|walk|listdir|scandir|path)|fs\.(?:rm|cp|cpSync|chmod|chmodSync|chown|chownSync|symlink|symlinkSync|link|linkSync|open|openSync|promises)|node:fs|node:sqlite|bun:sqlite|better-sqlite3|sqlite3|SQLite3|Database|PDO|Bun\.file|Bun\.write|Deno\.(?:read\w*|write\w*|open\w*|stat\w*|env|remove\w*|copyFile\w*|chmod\w*|symlink\w*)|pathlib|Path|shutil|tarfile|zipfile|configparser|fileinput|linecache|process\.env|Bun\.env|FileUtils|File\.(?:read|open|write|readlines|binread|delete|unlink|chmod|symlink|rename)|IO\.(?:read|foreach|readlines|binread)|file_get_contents|file_put_contents|fopen|readfile|scandir|io\.open)\b|\$ENV\s*\{|\bENV\s*\[/;
export const CODE_CHDIR_RE = /\b(?:os\.|process\.|Dir\.|Deno\.)?(?:f?chdir)(?:\s*\(\s*(?:['"`][^'"`\n]*(?:\.\.|~|\/)|[^'"`\s)])|\s+['"`][^'"`\n]*(?:\.\.|~|\/))/;
export const CODE_BUILT_RE = /(['"])[^'"\n]*\1\s*(?:(?:\+|\.\.?|,)\s*)?(['"])|['"`][^'"`\n]*['"`]\s*(?:\+|\.\.?)\s*[A-Za-z_$]|\b[A-Za-z_][A-Za-z0-9_]*\s*(?:\+|\.\.?)\s*['"`]|#\{|\.join\s*\(|\bchr\s*\(|fromCharCode|\bbytes\s*\(|\bbytearray\s*\(|Buffer\.from\s*\(|\bb64decode|base64|\batob\s*\(|\.decode\s*\(|fromhex|unhexlify|\[::-1\]|\.reverse\s*\(|\bcodecs\b|rot13|\bpack\s*\(|\$\{|%\s*\(|\bf['"]|\.format\s*\(|\bsprintf\b|\bconcat\s*\(|\beval\s*\(|new Function\s*\(|\bcompile\s*\(|\bgetattr\s*\(|\b__import__\s*\(|\\x[0-9a-fA-F]{2}|\\u[0-9a-fA-F]{4}|\\u\{[0-9a-fA-F]+\}|\\U[0-9a-fA-F]{8}|\\o\{[0-7]+\}|\\[0-7]{2,3}|\b(?:os\.|process\.|Dir\.|Deno\.)?f?chdir(?:\s*\(|\s+['"`])/;

const DYNAMIC_IO_CALL_HEAD_RE =
  /\b(?:open|readFile\w*|writeFile\w*|appendFile\w*|createReadStream|createWriteStream|readdir\w*|unlink\w*|rename\w*|copyFile\w*|stat\w*|lstat\w*|realpath\w*|readlink\w*|mkdir\w*|rmdir\w*|rmSync|os\.(?:remove|replace|chmod|chown|symlink|link|open)|fs\.(?:rm|cp|cpSync|chmod|chmodSync|symlink|symlinkSync|open|openSync)|sqlite3\.connect|Database|system|popen|exec\w*|spawn\w*|File\.\w+|IO\.\w+|Path|file_get_contents|file_put_contents|fopen|readfile|io\.open|shutil\.\w+|rmtree|copytree|copyfile|copy2|os\.(?:removedirs|walk|listdir|scandir)|(?:tarfile|zipfile)\.\w+)\s*\(/g;
const DYNAMIC_IO_CALL_OP_RE = /\+|\.\.?|<<|#\{/;
const DYNAMIC_MODULE_LOAD_HEAD_RE = /\b(?:require|import)\s*\(/g;
const STATIC_MODULE_SPEC_RE = /^\s*(?:'[^'\\]*'|"[^"\\]*")\s*$/;

/** Single-pass O(N) check for dynamic JS/TS `require(expr)` or `import(expr)` calls. */
function hasDynamicRequireOrImport(text: string): boolean {
  if (!text.includes('(')) return false;
  DYNAMIC_MODULE_LOAD_HEAD_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  let scannedUntil = 0;
  while ((m = DYNAMIC_MODULE_LOAD_HEAD_RE.exec(text)) !== null) {
    const openAfter = m.index + m[0].length;
    if (openAfter < scannedUntil) continue;
    let depth = 1;
    let idx = openAfter;
    const limit = Math.min(text.length, openAfter + 512);
    while (idx < limit && depth > 0) {
      const ch = text[idx]!;
      if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
      idx += 1;
    }
    const argSlice = text.slice(openAfter, depth === 0 ? idx - 1 : idx);
    if (depth !== 0 || !STATIC_MODULE_SPEC_RE.test(argSlice)) {
      return true;
    }
    scannedUntil = idx;
  }
  return false;
}

const STRING_LITERAL_RE = /(['"`])(?:\\[\s\S]|(?!\1)[^\\])*\1/g;

/**
 * Single-pass O(N) multi-line scanner for a value put together inside the arguments of the calls that open
 * files or start processes. An operator written inside a string (`data.txt`) joins nothing.
 */
function hasBuiltIoCallArg(text: string): boolean {
  if (!text.includes('(')) return false;
  DYNAMIC_IO_CALL_HEAD_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  let scannedUntil = 0;
  while ((m = DYNAMIC_IO_CALL_HEAD_RE.exec(text)) !== null) {
    const openAfter = m.index + m[0].length;
    if (openAfter < scannedUntil) continue;
    let depth = 1;
    let idx = openAfter;
    const limit = Math.min(text.length, openAfter + 1024);
    while (idx < limit && depth > 0) {
      const ch = text[idx]!;
      if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
      idx += 1;
    }
    const sliceEnd = depth === 0 ? idx - 1 : idx;
    const builtArg = (arg: string): boolean =>
      CODE_BUILT_RE.test(arg) || DYNAMIC_IO_CALL_OP_RE.test(arg.replace(STRING_LITERAL_RE, '$1$1'));
    if (splitTopLevelArgs(text.slice(openAfter, sliceEnd)).some(builtArg)) return true;
    scannedUntil = idx;
  }
  return false;
}

/** Strictly O(N) check for Python named Unicode escapes (`\N{...}`). */
function hasNamedUnicodeEscape(text: string): boolean {
  let idx = text.indexOf('\\N{');
  while (idx >= 0) {
    const close = text.indexOf('}', idx + 3);
    if (close < 0) return false;
    if (close > idx + 3) return true;
    idx = text.indexOf('\\N{', close + 1);
  }
  return false;
}

export function codeHasBuiltExpression(code: string): boolean {
  return hasBuiltIoCallArg(withoutPatternCalls(code)) || hasNamedUnicodeEscape(code);
}

const PATTERN_NAME_RE = /\b([A-Za-z_$][\w$]*)\s*=\s*(?:\/(?![/*])|new\s+RegExp\b)/g;

/** `text` without `re.compile(` and the `.exec(` of a regular expression: neither starts a process. */
function withoutPatternCalls(text: string): string {
  let out = text.replace(/(?<![\w$.])re\s*\.\s*compile\s*\(/g, '(');
  if (!out.includes('exec')) return out;
  const names = new Set(Array.from(out.matchAll(PATTERN_NAME_RE), (m) => m[1]!));
  out = out.replace(/(\/(?:\\.|\[(?:\\.|[^\]\\\n])*\]|[^/\\\n[])+\/[a-z]*|\bRegExp\s*\([^()\n]*\))\s*\.\s*exec\s*\(/g, '(');
  return out.replace(/(?<![\w$.])([A-Za-z_$][\w$]*)\s*\.\s*exec\s*\(/g, (call, name: string) => (names.has(name) ? '(' : call));
}

function decodeCodeStringEscapes(code: string): string {
  if (!code.includes('\\')) return code;
  return code
    .replace(/\\x([0-9a-fA-F]{2})/g, (_, h: string) => String.fromCharCode(Number.parseInt(h, 16)))
    .replace(/\\u\{([0-9a-fA-F]{1,6})\}/g, (full, h: string) => {
      const cp = Number.parseInt(h, 16);
      return cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
    })
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, h: string) => String.fromCharCode(Number.parseInt(h, 16)))
    .replace(/\\U([0-9a-fA-F]{8})/g, (full, h: string) => {
      const cp = Number.parseInt(h, 16);
      return cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
    })
    .replace(/\\o\{([0-7]{1,6})\}/g, (full, o: string) => {
      const cp = Number.parseInt(o, 8);
      return cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
    })
    .replace(/\\([0-7]{2,3})/g, (_, o: string) => String.fromCharCode(Number.parseInt(o, 8)));
}

export function codeReachesProduct(code: string, gvHomes: readonly string[]): boolean {
  const decoded = decodeCodeStringEscapes(code);
  const forms = decoded !== code ? [code, decoded] : [code];
  for (const form of forms) {
    const text = maskOwnWorktree(form, gvHomes);
    if (
      /(['"`])goodvibes(?:-agent|-daemon)?\1/.test(text)
      || /\bgoodvibes(?:-agent|-daemon)?\s+(?:do|find|run|serve|pair|secrets|config|permissions|capabilities)\b/.test(text)
      || PRODUCT_HOME_LITERAL_RE.test(text)
      || PRODUCT_ENV_MARK_RE.test(text)
      || GOODVIBES_HOME_VAR_RE.test(text)
      || gvHomes.some((h) => text.includes(h))
    ) {
      return true;
    }
    if (CODE_HOME_RE.test(text) || codeReferencesProc(text) || CODE_CHDIR_RE.test(text)) return true;
    if (CODE_RUNS_RE.test(withoutPatternCalls(text)) || CODE_GLOB_WALK_RE.test(text) || hasDynamicRequireOrImport(text)) return true;
  }
  if (forms.some((text) => CODE_IO_OR_ENV_RE.test(text)) && codeHasBuiltExpression(code)) {
    return true;
  }
  return false;
}

export const BUNX_REACH_BOOL_FLAGS: ReadonlySet<string> = new Set([
  '--bun', '-b', '--yes', '-y', '--no-install', '--silent',
  '--prefer-offline', '--prefer-latest', '-h', '--help', '-v', '-V', '--version',
]);
export const NPX_REACH_BOOL_FLAGS: ReadonlySet<string> = new Set([
  '-y', '--yes', '-q', '--quiet', '--no-install', '--no',
  '--prefer-online', '--prefer-offline', '--offline', '--ignore-existing',
  '-h', '--help', '-v', '-V', '--version',
]);
export const NPX_REACH_VALUE_FLAGS: ReadonlySet<string> = new Set([
  '--cache', '--prefix', '--workspace', '-w',
]);

export function checkInterpreterChdirTarget(
  label: string,
  dir: string | undefined,
  cmdBase: string,
  homeDir: string,
  gvHomes: readonly string[],
  isDynamic?: boolean,
): ProductReachResult | null {
  if (dir === undefined || dir.trim() === '' || isDynamic || /[$`]/.test(dir)) {
    return {
      reachesProduct: true,
      reason: `Interpreter "${label}" changes working directory to dynamic or empty target ("${dir ?? ''}").`,
    };
  }
  if (shellPathCandidateReachesHomes(dir, cmdBase, gvHomes, homeDir, true, isDynamic)) {
    return {
      reachesProduct: true,
      reason: `Interpreter "${label}" working directory "${dir}" reaches or encloses GoodVibes state directory.`,
    };
  }
  const resolvedDir = normalizeCandidatePath(dir, cmdBase, homeDir);
  if (resolvedDir === null || pathTouchesOrContainsHome(resolvedDir, gvHomes, true)) {
    return {
      reachesProduct: true,
      reason: `Interpreter "${label}" working directory "${dir}" reaches or encloses GoodVibes state directory.`,
    };
  }
  return null;
}

export function checkBunXArgs(
  label: 'bunx' | 'bun x',
  args: readonly string[],
  cmdBase: string,
  homeDir: string,
  gvHomes: readonly string[],
  argBuiltFlags?: readonly boolean[],
  argGlobFlags?: readonly GlobHint[],
): ProductReachResult | null {
  if (args.length > 0 && args.every((w, idx) => !argBuiltFlags?.[idx] && !argGlobFlags?.[idx] && BENIGN_INTERPRETER_QUERY_FLAGS.has(w))) {
    return null;
  }
  let at = 0;
  while (at < args.length) {
    const word = args[at]!;
    if (word === '--') {
      at += 1;
      break;
    }
    if (argBuiltFlags?.[at] || canDynamicWordBeFlag(word, false, argGlobFlags?.[at])) {
      return { reachesProduct: true, reason: `Command "${label}" uses dynamic option or package "${word}".` };
    }
    if (!word.startsWith('-') || word === '-') break;
    if (
      word === '-p'
      || word === '--package'
      || word.startsWith('--package=')
      || (!word.startsWith('--') && /^-[A-Za-z0-9]*p/.test(word))
    ) {
      return {
        reachesProduct: true,
        reason: `Command "${label}" specifies external package option (${word}) whose code cannot be verified.`,
      };
    }
    if (word === '--cwd' || word.startsWith('--cwd=')) {
      const targetDir = word === '--cwd' ? args[at + 1] : word.slice('--cwd='.length);
      const isDyn = word === '--cwd' ? argBuiltFlags?.[at + 1] : argBuiltFlags?.[at];
      const chdirHit = checkInterpreterChdirTarget(label, targetDir, cmdBase, homeDir, gvHomes, isDyn);
      if (chdirHit) return chdirHit;
      at += word === '--cwd' ? 2 : 1;
      continue;
    }
    if (!word.includes('=') && BUN_DENO_VALUE_FLAGS.has(word)) {
      if (at + 1 >= args.length) {
        return { reachesProduct: true, reason: `Command "${label}" option "${word}" is missing its value.` };
      }
      at += 2;
      continue;
    }
    if (word.startsWith('--') && word.includes('=')) {
      const flagName = word.slice(0, word.indexOf('='));
      if (BUN_DENO_VALUE_FLAGS.has(flagName)) {
        at += 1;
        continue;
      }
      return {
        reachesProduct: true,
        reason: `Command "${label}" uses unrecognized or restricted option "${flagName}" before command.`,
      };
    }
    if (BUNX_REACH_BOOL_FLAGS.has(word) || (!word.startsWith('--') && /^-[byhvV]+$/.test(word))) {
      at += 1;
      continue;
    }
    return {
      reachesProduct: true,
      reason: `Command "${label}" uses unrecognized option "${word}" before command.`,
    };
  }
  if (at >= args.length) {
    return { reachesProduct: true, reason: `Command "${label}" has no executable command operand.` };
  }
  return null;
}

export function checkNpxArgs(
  args: readonly string[],
  cmdBase: string,
  homeDir: string,
  gvHomes: readonly string[],
  argBuiltFlags?: readonly boolean[],
  label = 'npx',
  argGlobFlags?: readonly GlobHint[],
): ProductReachResult | null {
  if (args.length > 0 && args.every((w, idx) => !argBuiltFlags?.[idx] && !argGlobFlags?.[idx] && BENIGN_INTERPRETER_QUERY_FLAGS.has(w))) {
    return null;
  }
  const isPnpmOrYarn = label.startsWith('pnpm') || label.startsWith('yarn') || label === 'pnpx';
  let at = 0;
  let sawCallFlag = false;
  while (at < args.length) {
    const word = args[at]!;
    if (word === '--') {
      at += 1;
      break;
    }
    if (argBuiltFlags?.[at] || canDynamicWordBeFlag(word, false, argGlobFlags?.[at])) {
      return { reachesProduct: true, reason: `Command "${label}" uses dynamic option or package "${word}".` };
    }
    if (!word.startsWith('-') || word === '-') break;
    if (
      word === '-p'
      || word === '--package'
      || word.startsWith('--package=')
      || (!word.startsWith('--') && /^-[A-Za-z0-9]*p/.test(word))
    ) {
      return {
        reachesProduct: true,
        reason: `Command "${label}" specifies external package option (${word}) whose code cannot be verified.`,
      };
    }
    if (word === '-c' || word === '--call') {
      sawCallFlag = true;
      if (at + 1 >= args.length) {
        return { reachesProduct: true, reason: `Command "${label}" option "${word}" has no command text.` };
      }
      at += 2;
      continue;
    }
    if (word.startsWith('--call=')) {
      sawCallFlag = true;
      at += 1;
      continue;
    }
    if (!word.startsWith('--') && /^-[yqhvV]*c/.test(word)) {
      sawCallFlag = true;
      const cIdx = word.indexOf('c');
      if (cIdx === word.length - 1) {
        if (at + 1 >= args.length) {
          return { reachesProduct: true, reason: `Command "${label}" option "${word}" has no command text.` };
        }
        at += 2;
      } else {
        at += 1;
      }
      continue;
    }
    if (
      word === '--prefix' || word.startsWith('--prefix=')
      || word === '--dir' || word.startsWith('--dir=')
      || word === '--cwd' || word.startsWith('--cwd=')
      || word === '-C'
    ) {
      const hasEq = word.includes('=');
      const targetDir = hasEq ? word.slice(word.indexOf('=') + 1) : args[at + 1];
      const isDyn = hasEq ? argBuiltFlags?.[at] : argBuiltFlags?.[at + 1];
      const chdirHit = checkInterpreterChdirTarget(label, targetDir, cmdBase, homeDir, gvHomes, isDyn);
      if (chdirHit) return chdirHit;
      at += hasEq ? 1 : 2;
      continue;
    }
    if (!word.includes('=') && (NPX_REACH_VALUE_FLAGS.has(word) || (isPnpmOrYarn && (word === '--filter' || word === '-F')))) {
      if (at + 1 >= args.length) {
        return { reachesProduct: true, reason: `Command "${label}" option "${word}" is missing its value.` };
      }
      at += 2;
      continue;
    }
    if (word.startsWith('--') && word.includes('=')) {
      const flagName = word.slice(0, word.indexOf('='));
      if (NPX_REACH_VALUE_FLAGS.has(flagName) || (isPnpmOrYarn && flagName === '--filter')) {
        at += 1;
        continue;
      }
      return {
        reachesProduct: true,
        reason: `Command "${label}" uses unrecognized or restricted option "${flagName}" before command.`,
      };
    }
    if (
      NPX_REACH_BOOL_FLAGS.has(word)
      || (isPnpmOrYarn && (word === '--shell-mode' || word === '-s' || word === '--recursive' || word === '-r' || word === '--parallel'))
      || (!word.startsWith('--') && /^-[yqhvV]+$/.test(word))
    ) {
      at += 1;
      continue;
    }
    return {
      reachesProduct: true,
      reason: `Command "${label}" uses unrecognized option "${word}" before command.`,
    };
  }
  if (!sawCallFlag && at >= args.length) {
    return { reachesProduct: true, reason: `Command "${label}" has no executable command operand.` };
  }
  // npm/pnpm/yarn also parse global config/shell/chdir options after the command name up to `--`.
  const postHit = scanPkgRunnerOptions(label, args.slice(at), cmdBase, homeDir, gvHomes, argBuiltFlags?.slice(at), true, argGlobFlags?.slice(at));
  if (postHit) return postHit;
  return null;
}

const PKG_RESTRICTED_LONG_OPTS: ReadonlySet<string> = new Set([
  '--userconfig',
  '--globalconfig',
  '--shell',
  '--script-shell',
  '--onload-script',
  '--node-options',
]);
const PKG_RESTRICTED_CONFIG_KEY_RE = /^--config\.(?:script-shell|shell|userconfig|globalconfig|onload-script|node-options)$/i;
const PKG_CHDIR_LONG_OPTS: ReadonlySet<string> = new Set(['--prefix', '--dir', '--cwd']);
const PKG_GLOBAL_SAFE_VAL_FLAGS: ReadonlySet<string> = new Set([
  '--workspace', '-w', '--filter', '-F', '--cache', '--registry', '--loglevel', '--location',
  '--tag', '--scope', '--proxy', '--https-proxy', '--store-dir', '--fetch-retries',
  '--otp', '--access', '--omit', '--include', '--depth', '--os', '--cpu', '--libc', '--before',
]);
const PKG_SAFE_BOOL_LONG_FLAGS: ReadonlySet<string> = new Set([
  '--silent', '--quiet', '--verbose', '--json', '--long', '--parseable', '--global',
  '--workspaces', '--no-workspaces', '--if-present', '--ignore-scripts', '--include-workspace-root',
  '--yes', '--no', '--dry-run', '--force', '--help', '--version', '--offline', '--prefer-offline',
  '--prefer-online', '--recursive', '--parallel', '--stream', '--workspace-root', '--prod',
  '--production', '--dev', '--no-optional', '--frozen-lockfile', '--no-save', '--save',
  '--save-dev', '--save-exact', '--save-optional', '--save-peer', '--save-prod', '--save-bundle',
  '--audit', '--no-audit', '--fund', '--no-fund', '--progress', '--no-progress', '--timing',
  '--unicode', '--no-unicode',
]);
const PKG_SAFE_BOOL_SHORT_CHARS: ReadonlySet<string> = new Set([
  's', 'q', 'v', 'g', 'y', 'f', 'h', 'V', 'r', 'D', 'E', 'O', 'P', 'S', 'B', 'l', 'p',
]);

function scanPkgRunnerOptions(
  label: string,
  args: readonly string[],
  cmdBase: string,
  homeDir: string,
  gvHomes: readonly string[],
  argBuiltFlags: readonly boolean[] | undefined,
  postCommandOnly: boolean,
  argGlobFlags?: readonly GlobHint[],
): ProductReachResult | null {
  let prevFlagCouldTakeValue = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--') {
      if (prevFlagCouldTakeValue) {
        prevFlagCouldTakeValue = false;
        continue;
      }
      break;
    }
    prevFlagCouldTakeValue = false;
    if ((argBuiltFlags?.[i] && !postCommandOnly) || canDynamicWordBeFlag(arg, false, argGlobFlags?.[i])) {
      return { reachesProduct: true, reason: `Command "${label}" uses dynamic option or argument "${arg}".` };
    }
    if (!arg.startsWith('-') || arg === '-') continue;
    const eq = arg.indexOf('=');
    const flagName = eq > 0 ? arg.slice(0, eq) : arg;
    if (PKG_RESTRICTED_LONG_OPTS.has(flagName) || PKG_RESTRICTED_CONFIG_KEY_RE.test(flagName)) {
      return {
        reachesProduct: true,
        reason: `Command "${label}" uses restricted option "${arg}".`,
      };
    }
    if (PKG_CHDIR_LONG_OPTS.has(flagName)) {
      const hasEq = eq > 0;
      const targetDir = hasEq ? arg.slice(eq + 1) : args[i + 1];
      const isDyn = hasEq ? argBuiltFlags?.[i] : argBuiltFlags?.[i + 1];
      const chdirHit = checkInterpreterChdirTarget(label, targetDir, cmdBase, homeDir, gvHomes, isDyn);
      if (chdirHit) return chdirHit;
      if (!hasEq && i + 1 < args.length) i += 1;
      continue;
    }
    if (arg === '-C' || (!arg.startsWith('--') && arg.startsWith('-C') && arg.length > 2)) {
      const attached = arg.length > 2 ? arg.slice(2) : undefined;
      const targetDir = attached ?? args[i + 1];
      const isDyn = attached !== undefined ? argBuiltFlags?.[i] : argBuiltFlags?.[i + 1];
      const chdirHit = checkInterpreterChdirTarget(label, targetDir, cmdBase, homeDir, gvHomes, isDyn);
      if (chdirHit) return chdirHit;
      if (attached === undefined && i + 1 < args.length) i += 1;
      continue;
    }
    if (eq < 0 && PKG_GLOBAL_SAFE_VAL_FLAGS.has(arg)) {
      if (i + 1 < args.length) i += 1;
      continue;
    }
    if (arg.startsWith('--')) {
      if (eq < 0 && !PKG_SAFE_BOOL_LONG_FLAGS.has(arg)) {
        prevFlagCouldTakeValue = true;
      }
    } else if (arg.length >= 2) {
      for (let pos = 1; pos < arg.length; pos += 1) {
        const ch = arg[pos]!;
        if (ch === 'w' || ch === 'F') {
          if (pos === arg.length - 1 && i + 1 < args.length) i += 1;
          break;
        }
        if (!PKG_SAFE_BOOL_SHORT_CHARS.has(ch)) {
          prevFlagCouldTakeValue = true;
          break;
        }
      }
    }
  }
  return null;
}

export function checkPackageRunnerArgs(
  name: string,
  args: readonly string[],
  cmdBase: string,
  homeDir: string,
  gvHomes: readonly string[],
  argBuiltFlags?: readonly boolean[],
  argGlobFlags?: readonly GlobHint[],
): ProductReachResult | null {
  if (name === 'npx' || name === 'pnpx') {
    return checkNpxArgs(args, cmdBase, homeDir, gvHomes, argBuiltFlags, name, argGlobFlags);
  }
  if (name !== 'npm' && name !== 'pnpm' && name !== 'yarn') return null;

  // Scan ALL arguments up to `--` (both before AND after the subcommand), because npm/pnpm/yarn
  // accept global config, script-shell, onload-script, and working-directory options anywhere before `--`.
  const optHit = scanPkgRunnerOptions(name, args, cmdBase, homeDir, gvHomes, argBuiltFlags, false, argGlobFlags);
  if (optHit) return optHit;

  // Locate the first positional subcommand (skipping leading flags and their values).
  let pi = 0;
  let prevGlobalCouldTakeValue = false;
  while (pi < args.length) {
    const arg = args[pi]!;
    if (argBuiltFlags?.[pi]) break;
    if (arg === '--') {
      if (prevGlobalCouldTakeValue) {
        prevGlobalCouldTakeValue = false;
        pi += 1;
        continue;
      }
      break;
    }
    if (!arg.startsWith('-') || arg === '-') {
      if (prevGlobalCouldTakeValue) {
        prevGlobalCouldTakeValue = false;
        pi += 1;
        continue;
      }
      break;
    }
    prevGlobalCouldTakeValue = false;
    const eq = arg.indexOf('=');
    const flagName = eq > 0 ? arg.slice(0, eq) : arg;
    if (
      eq < 0
      && (PKG_CHDIR_LONG_OPTS.has(flagName) || arg === '-C' || PKG_GLOBAL_SAFE_VAL_FLAGS.has(arg))
    ) {
      pi += pi + 1 < args.length ? 2 : 1;
      continue;
    }
    if (eq < 0 && arg.startsWith('--') && !PKG_SAFE_BOOL_LONG_FLAGS.has(arg)) {
      prevGlobalCouldTakeValue = true;
    } else if (!arg.startsWith('--') && arg.length >= 2) {
      for (let pos = 1; pos < arg.length; pos += 1) {
        const ch = arg[pos]!;
        if (ch === 'w' || ch === 'F') {
          if (pos === arg.length - 1 && pi + 1 < args.length) pi += 1;
          break;
        }
        if (!PKG_SAFE_BOOL_SHORT_CHARS.has(ch)) {
          prevGlobalCouldTakeValue = true;
          break;
        }
      }
    }
    pi += 1;
  }
  const sub = args[pi];
  if (!sub) return null;
  if (argBuiltFlags?.[pi]) {
    return { reachesProduct: true, reason: `Command "${name}" uses dynamic subcommand "${sub}".` };
  }
  if (
    (name === 'npm' && (sub === 'exec' || sub === 'x'))
    || ((name === 'pnpm' || name === 'yarn') && (sub === 'exec' || sub === 'dlx'))
  ) {
    return checkNpxArgs(
      args.slice(pi + 1), cmdBase, homeDir, gvHomes, argBuiltFlags?.slice(pi + 1), `${name} ${sub}`, argGlobFlags?.slice(pi + 1),
    );
  }
  return null;
}

export const VERSIONED_PYTHON_RE = /^python\d+(?:\.\d+)?t?$/;
export const VERSIONED_PYPY_RE = /^pypy\d*(?:\.\d+)?$/;
export const VERSIONED_LUA_RE = /^lua(?:jit)?\d*(?:\.\d+)?$/;
export const VERSIONED_NODE_RE = /^node(?:js)?\d+(?:\.\d+)?$/;
export const VERSIONED_RUBY_RE = /^ruby\d+(?:\.\d+)?$/;
export const VERSIONED_PERL_RE = /^perl\d+(?:\.\d+)?$/;
export const VERSIONED_PHP_RE = /^php\d+(?:\.\d+)?$/;

export function isInlineInterpreterName(rawName: string): boolean {
  const name = rawName.toLowerCase();
  return (
    INLINE_INTERPRETERS.has(name)
    || VERSIONED_PYTHON_RE.test(name)
    || VERSIONED_PYPY_RE.test(name)
    || VERSIONED_LUA_RE.test(name)
    || VERSIONED_NODE_RE.test(name)
    || VERSIONED_RUBY_RE.test(name)
    || VERSIONED_PERL_RE.test(name)
    || VERSIONED_PHP_RE.test(name)
  );
}

export function isRecognizedShortFlagCluster(
  word: string,
  valueFlags: ReadonlySet<string>,
  boolFlags: ReadonlySet<string>,
  attachedOptionalFlags?: ReadonlySet<string>,
  options?: { readonly isPerl?: boolean },
):
  | { readonly kind: 'bool' | 'value-attached' | 'value-next' | 'unknown' | 'inline' | 'module' }
  | { readonly kind: 'attached-optional'; readonly flag: string; readonly attached: string } {
  if (!word.startsWith('-') || word.startsWith('--') || word.length < 2) return { kind: 'unknown' };
  const isPerl = options?.isPerl === true;
  if (!isPerl) {
    if (attachedOptionalFlags?.has(word)) return { kind: 'attached-optional', flag: word, attached: '' };
    if (valueFlags.has(word)) return { kind: 'value-next' };
    if (boolFlags.has(word)) return { kind: 'bool' };
  }
  for (let pos = 1; pos < word.length; pos += 1) {
    const rawCh = word[pos]!;
    const ch = `-${rawCh}`;
    if (isPerl) {
      if (rawCh === 'e' || rawCh === 'E' || rawCh === 'c' || rawCh === 'r' || rawCh === 'p') {
        return { kind: 'inline' };
      }
      if (rawCh === 'M' || rawCh === 'm') {
        return { kind: 'module' };
      }
      if (rawCh === '0' || rawCh === 'l') {
        if (
          rawCh === '0'
          && pos + 2 < word.length
          && (word[pos + 1] === 'x' || word[pos + 1] === 'X')
          && /[0-9a-fA-F]/.test(word[pos + 2]!)
        ) {
          pos += 2;
          while (pos + 1 < word.length && /[0-9a-fA-F]/.test(word[pos + 1]!)) {
            pos += 1;
          }
        } else {
          while (pos + 1 < word.length && /[0-7]/.test(word[pos + 1]!)) {
            pos += 1;
          }
        }
        continue;
      }
    }
    if (attachedOptionalFlags?.has(ch)) {
      return { kind: 'attached-optional', flag: ch, attached: word.slice(pos + 1) };
    }
    if (valueFlags.has(ch)) {
      return { kind: pos === word.length - 1 ? 'value-next' : 'value-attached' };
    }
    if (!boolFlags.has(ch)) return { kind: 'unknown' };
  }
  return { kind: 'bool' };
}

/**
 * Python modules that are the usual development tools, so `python -m NAME` is the same run as the
 * tool's own command. Modules that serve files or run code taken from their arguments are not here.
 */
const PYTHON_TOOL_MODULES: ReadonlySet<string> = new Set([
  'pytest', 'unittest', 'tox', 'nox', 'venv', 'virtualenv', 'pip', 'build', 'compileall', 'json.tool',
  'ruff', 'mypy', 'pyright', 'pylint', 'flake8', 'black', 'isort', 'pre_commit',
]);

export function checkInlineInterpreterArgs(
  rawName: string,
  args: readonly string[],
  cmdBase: string,
  homeDir: string,
  gvHomes: readonly string[],
  argBuiltFlags?: readonly boolean[],
  unsandboxed = true,
  argGlobFlags?: readonly GlobHint[],
): ProductReachResult | null {
  const name = rawName.toLowerCase();
  if (!isInlineInterpreterName(name)) return null;
  const isPython = name === 'python' || name === 'pypy' || VERSIONED_PYTHON_RE.test(name) || VERSIONED_PYPY_RE.test(name);
  const isRuby = name === 'ruby' || VERSIONED_RUBY_RE.test(name);
  const isPerl = name === 'perl' || VERSIONED_PERL_RE.test(name);
  const isPhp = name === 'php' || VERSIONED_PHP_RE.test(name);
  const isLua = VERSIONED_LUA_RE.test(name);
  const isBunOrDeno = name === 'bun' || name === 'deno';
  const isNode = name === 'node' || name === 'nodejs' || name === 'tsx' || name === 'ts-node' || VERSIONED_NODE_RE.test(name);
  const isPwsh = name === 'pwsh' || name === 'powershell';
  const isJulia = name === 'julia';
  const isElixir = name === 'elixir';
  const isErl = name === 'erl';
  const isGuile = name === 'guile';
  const isRacket = name === 'racket';
  const isSwift = name === 'swift';

  const isInlineOrPreload = (word: string): boolean =>
    ['-c', '-e', '-r', '-p', '--eval', '--print', '--require', '--import', '--loader', '--experimental-loader', '--preload'].includes(word)
    || (!word.startsWith('--') && /^-[A-Za-z0-9]*[cerp]/.test(word))
    || (isPhp && (
      ['-d', '-z', '--define', '--zend-extension', '--php-ini'].includes(word)
      || /^--(?:define|zend-extension|php-ini)=/.test(word)
      || (!word.startsWith('--') && /^-[A-Za-z0-9]*[BREFdz]/.test(word))
    ))
    || (isBunOrDeno && (
      word === '--config' || word.startsWith('--config=')
      || word === '--shell' || word.startsWith('--shell=')
      || word === '-c' || (!word.startsWith('--') && /^-[A-Za-z0-9]*c/.test(word))
    ))
    || (isPerl && !word.startsWith('--') && /^-[A-Za-z0-9]*E/.test(word))
    || (isLua && !word.startsWith('--') && /^-[A-Za-z0-9]*l/.test(word))
    || (isPwsh && /^--?(?:c|command|e|ec|enc|encodedcommand|f|file)(?:=|:|$)/i.test(word))
    || (isJulia && (
      word === '-E' || word === '-L' || word === '--load' || word.startsWith('--load=')
      || (!word.startsWith('--') && /^-[A-Za-z0-9]*[EL]/.test(word))
    ))
    || (isElixir && (
      word === '-S' || word === '-pr' || word === '--rpc-eval' || word.startsWith('--rpc-eval=')
    ))
    || (isErl && (
      word === '-eval' || word === '--eval' || word.startsWith('--eval=') || word === '-s' || word === '-run'
    ))
    || (isGuile && (
      word === '-l' || word === '-s' || (!word.startsWith('--') && /^-[A-Za-z0-9]*[ls]/.test(word))
    ))
    || (isRacket && (
      word === '-f' || word === '-t' || word === '-l' || word === '--load' || word.startsWith('--load=')
      || (!word.startsWith('--') && /^-[A-Za-z0-9]*[ftl]/.test(word))
    ))
    || /^--(?:eval|print|require|import|loader|experimental-loader|preload)=/.test(word);

  const isModuleFlag = (word: string): boolean =>
    (isPython && !word.startsWith('--') && /^-[A-Za-z0-9]*m/.test(word))
    || (isPerl && !word.startsWith('--') && /^-[A-Za-z0-9]*[Mm]/.test(word));

  const valueFlags: ReadonlySet<string> = isBunOrDeno
    ? BUN_DENO_VALUE_FLAGS
    : isNode
      ? NODE_VALUE_FLAGS
      : isPython
        ? PYTHON_VALUE_FLAGS
        : isRuby
          ? RUBY_VALUE_FLAGS
          : isPerl
            ? PERL_VALUE_FLAGS
            : isPhp
              ? PHP_VALUE_FLAGS
              : EMPTY_INTERP_FLAGS;
  const attachedOptionalFlags: ReadonlySet<string> | undefined = isPerl
    ? PERL_ATTACHED_OPTIONAL_FLAGS
    : isRuby
      ? RUBY_ATTACHED_OPTIONAL_FLAGS
      : undefined;
  const boolFlags: ReadonlySet<string> = isBunOrDeno
    ? BUN_DENO_BOOL_FLAGS
    : isPython
      ? PYTHON_BOOL_FLAGS
      : isPerl
        ? PERL_BOOL_FLAGS
        : isRuby
          ? RUBY_BOOL_FLAGS
          : isPhp
            ? PHP_BOOL_FLAGS
            : INTERPRETER_SHARED_BOOL_FLAGS;

  const isBenignQueryFlag = (w: string): boolean =>
    BENIGN_INTERPRETER_QUERY_FLAGS.has(w) && !(w === '-v' && (isPython || isErl));
  if (args.length > 0 && args.every((w, idx) => !argBuiltFlags?.[idx] && !argGlobFlags?.[idx] && isBenignQueryFlag(w))) {
    return null;
  }

  let firstPositionalIdx = args.length;
  for (let i = 0; i < args.length; i += 1) {
    const word = args[i]!;
    if (word === '--') {
      firstPositionalIdx = i + 1;
      break;
    }
    if (word === '-') {
      return { reachesProduct: true, reason: `Interpreter "${name}" reads code from standard input (-).` };
    }
    if (argBuiltFlags?.[i] || canDynamicWordBeFlag(word, false, argGlobFlags?.[i])) {
      return { reachesProduct: true, reason: `Interpreter "${name}" uses dynamic or globbed option or operand "${word}".` };
    }
    if (!word.startsWith('-')) {
      firstPositionalIdx = i;
      break;
    }
    // A development tool takes everything after its name, and those words are read with the command.
    const moduleMatch = isPython ? /^-[bBdEhIOPqRsSuvx]*m([\s\S]*)$/.exec(word) : null;
    if (moduleMatch) {
      const at = moduleMatch[1] ? i : i + 1;
      const moduleName = moduleMatch[1] || args[at];
      if (moduleName !== undefined && !argBuiltFlags?.[at] && PYTHON_TOOL_MODULES.has(moduleName)) return null;
    }
    if (
      ((isPython || isLua || isNode || isJulia) && (word === '--interactive' || (!word.startsWith('--') && /^-[A-Za-z0-9]*i/.test(word))))
      || (isPhp && (word === '--interactive' || (!word.startsWith('--') && /^-[A-Za-z0-9]*a/.test(word))))
    ) {
      return { reachesProduct: true, reason: `Interpreter "${name}" enters interactive stdin execution (${word}).` };
    }
    if (isInlineOrPreload(word)) {
      return { reachesProduct: true, reason: `Interpreter "${name}" executes inline or preloaded code (${word}).` };
    }
    if (isModuleFlag(word)) {
      return { reachesProduct: true, reason: `Interpreter "${name}" runs module flag (${word}) whose code cannot be verified.` };
    }
    if (isBunOrDeno && (word === '--cwd' || word.startsWith('--cwd='))) {
      const targetDir = word === '--cwd' ? args[i + 1] : word.slice('--cwd='.length);
      const isDyn = word === '--cwd' ? argBuiltFlags?.[i + 1] : argBuiltFlags?.[i];
      const chdirHit = checkInterpreterChdirTarget(name, targetDir, cmdBase, homeDir, gvHomes, isDyn);
      if (chdirHit) return chdirHit;
      if (word === '--cwd') i += 1;
      continue;
    }
    if (word.startsWith('--')) {
      const eq = word.indexOf('=');
      if (eq > 0) {
        const flagName = word.slice(0, eq);
        if (valueFlags.has(flagName) && !isInlineOrPreload(flagName)) {
          continue;
        }
        return { reachesProduct: true, reason: `Interpreter "${name}" uses unrecognized or restricted option "${flagName}" before operand.` };
      }
      if (valueFlags.has(word)) {
        i += 1;
        continue;
      }
      if (boolFlags.has(word)) continue;
      return { reachesProduct: true, reason: `Interpreter "${name}" uses unrecognized option "${word}" before operand.` };
    }
    const shortRes = isRecognizedShortFlagCluster(word, valueFlags, boolFlags, attachedOptionalFlags, { isPerl });
    if (shortRes.kind === 'inline') {
      return { reachesProduct: true, reason: `Interpreter "${name}" executes inline or preloaded code (${word}).` };
    }
    if (shortRes.kind === 'module') {
      return { reachesProduct: true, reason: `Interpreter "${name}" runs module flag (${word}) whose code cannot be verified.` };
    }
    if (shortRes.kind === 'unknown') {
      return { reachesProduct: true, reason: `Interpreter "${name}" uses unrecognized short option "${word}" before operand.` };
    }
    if (shortRes.kind === 'attached-optional') {
      if ((isPerl || isRuby) && shortRes.flag === '-x' && shortRes.attached.length > 0) {
        const chdirHit = checkInterpreterChdirTarget(name, shortRes.attached, cmdBase, homeDir, gvHomes, argBuiltFlags?.[i]);
        if (chdirHit) return chdirHit;
      }
      continue;
    }
    if (isRuby) {
      const cMatch = matchShortValueFlag(word, args[i + 1], 'C', RUBY_VALUE_FLAGS);
      if (cMatch) {
        const isDyn = cMatch.step === 2 ? argBuiltFlags?.[i + 1] : argBuiltFlags?.[i];
        const chdirHit = checkInterpreterChdirTarget(name, cMatch.value, cmdBase, homeDir, gvHomes, isDyn);
        if (chdirHit) return chdirHit;
      }
    }
    if (shortRes.kind === 'value-next') {
      i += 1;
      continue;
    }
    if (shortRes.kind === 'value-attached' || shortRes.kind === 'bool') {
      continue;
    }
  }

  const firstPos = args[firstPositionalIdx];
  if (firstPos === undefined) {
    return {
      reachesProduct: true,
      reason: `Interpreter "${name}" reads code from standard input or interactive session.`,
    };
  }
  if (isBunOrDeno) {
    if (argBuiltFlags?.[firstPositionalIdx]) {
      return { reachesProduct: true, reason: `Interpreter "${name}" uses dynamic subcommand or target "${firstPos}".` };
    }
    if (firstPos === 'repl' || (name === 'deno' && firstPos === 'eval')) {
      return { reachesProduct: true, reason: `Interpreter "${name} ${firstPos}" executes inline or interactive code.` };
    }
    if (name === 'bun' && firstPos === 'x') {
      return checkBunXArgs(
        'bun x',
        args.slice(firstPositionalIdx + 1),
        cmdBase,
        homeDir,
        gvHomes,
        argBuiltFlags?.slice(firstPositionalIdx + 1),
        argGlobFlags?.slice(firstPositionalIdx + 1),
      );
    }
    if (name === 'bun' && firstPos === 'exec') {
      let targetIdx = args.length;
      for (let j = firstPositionalIdx + 1; j < args.length; j += 1) {
        const w = args[j]!;
        if (w === '--') {
          targetIdx = j + 1;
          break;
        }
        if (w === '-') {
          return { reachesProduct: true, reason: 'Interpreter "bun exec" reads code from standard input (-).' };
        }
        if (argBuiltFlags?.[j] || canDynamicWordBeFlag(w, false, argGlobFlags?.[j])) {
          return { reachesProduct: true, reason: `Interpreter "bun exec" uses dynamic or globbed option or command "${w}".` };
        }
        if (!w.startsWith('-')) {
          targetIdx = j;
          break;
        }
        if (isInlineOrPreload(w)) {
          return { reachesProduct: true, reason: `Interpreter "bun exec" executes inline or preloaded code (${w}).` };
        }
        if (w === '--cwd' || w.startsWith('--cwd=')) {
          const targetDir = w === '--cwd' ? args[j + 1] : w.slice('--cwd='.length);
          const isDyn = w === '--cwd' ? argBuiltFlags?.[j + 1] : argBuiltFlags?.[j];
          const chdirHit = checkInterpreterChdirTarget('bun exec', targetDir, cmdBase, homeDir, gvHomes, isDyn);
          if (chdirHit) return chdirHit;
          if (w === '--cwd') j += 1;
          continue;
        }
        if (w.startsWith('--')) {
          const eq = w.indexOf('=');
          if (eq > 0) {
            const flagName = w.slice(0, eq);
            if (BUN_DENO_VALUE_FLAGS.has(flagName) && !isInlineOrPreload(flagName)) {
              continue;
            }
            return { reachesProduct: true, reason: `Interpreter "bun exec" uses unrecognized or restricted option "${flagName}".` };
          }
          if (BUN_DENO_VALUE_FLAGS.has(w)) { j += 1; continue; }
          if (BUN_DENO_BOOL_FLAGS.has(w)) continue;
          return { reachesProduct: true, reason: `Interpreter "bun exec" uses unrecognized option "${w}".` };
        }
        const sk = isRecognizedShortFlagCluster(w, BUN_DENO_VALUE_FLAGS, BUN_DENO_BOOL_FLAGS);
        if (sk.kind === 'value-next') { j += 1; continue; }
        if (sk.kind === 'value-attached' || sk.kind === 'bool') continue;
        return { reachesProduct: true, reason: `Interpreter "bun exec" uses unrecognized short option "${w}".` };
      }
      if (args[targetIdx] === undefined) {
        return { reachesProduct: true, reason: 'Interpreter "bun exec" has no command operand.' };
      }
      return null;
    }
    if (firstPos === 'run') {
      let targetIdx = args.length;
      for (let j = firstPositionalIdx + 1; j < args.length; j += 1) {
        const w = args[j]!;
        if (w === '--') {
          targetIdx = j + 1;
          break;
        }
        if (w === '-') {
          return { reachesProduct: true, reason: `Interpreter "${name} run" reads code from standard input (-).` };
        }
        if (argBuiltFlags?.[j] || canDynamicWordBeFlag(w, false, argGlobFlags?.[j])) {
          return { reachesProduct: true, reason: `Interpreter "${name} run" uses dynamic or globbed option or target "${w}".` };
        }
        if (!w.startsWith('-')) {
          targetIdx = j;
          break;
        }
        if (isInlineOrPreload(w)) {
          return { reachesProduct: true, reason: `Interpreter "${name} run" executes inline or preloaded code (${w}).` };
        }
        if (w === '--cwd' || w.startsWith('--cwd=')) {
          const targetDir = w === '--cwd' ? args[j + 1] : w.slice('--cwd='.length);
          const isDyn = w === '--cwd' ? argBuiltFlags?.[j + 1] : argBuiltFlags?.[j];
          const chdirHit = checkInterpreterChdirTarget(`${name} run`, targetDir, cmdBase, homeDir, gvHomes, isDyn);
          if (chdirHit) return chdirHit;
          if (w === '--cwd') j += 1;
          continue;
        }
        if (w.startsWith('--')) {
          const eq = w.indexOf('=');
          if (eq > 0) {
            const flagName = w.slice(0, eq);
            if (BUN_DENO_VALUE_FLAGS.has(flagName) && !isInlineOrPreload(flagName)) {
              continue;
            }
            return { reachesProduct: true, reason: `Interpreter "${name} run" uses unrecognized or restricted option "${flagName}".` };
          }
          if (BUN_DENO_VALUE_FLAGS.has(w)) { j += 1; continue; }
          if (BUN_DENO_BOOL_FLAGS.has(w)) continue;
          return { reachesProduct: true, reason: `Interpreter "${name} run" uses unrecognized option "${w}".` };
        }
        const sk = isRecognizedShortFlagCluster(w, BUN_DENO_VALUE_FLAGS, BUN_DENO_BOOL_FLAGS);
        if (sk.kind === 'value-next') { j += 1; continue; }
        if (sk.kind === 'value-attached' || sk.kind === 'bool') continue;
        return { reachesProduct: true, reason: `Interpreter "${name} run" uses unrecognized short option "${w}".` };
      }
      const target = args[targetIdx];
      if (target === undefined) {
        return { reachesProduct: true, reason: `Interpreter "${name} run" has no verifiable target operand.` };
      }
      if (name === 'deno' && target.includes(':')) {
        return { reachesProduct: true, reason: `Interpreter "deno run" target "${target}" cannot be verified locally.` };
      }
      return null;
    }
    if (name === 'deno' && firstPos.includes(':')) {
      return { reachesProduct: true, reason: `Interpreter "deno" remote/specifier target "${firstPos}" cannot be verified.` };
    }
    const benign = name === 'bun' ? BUN_BENIGN_SUBCOMMANDS : DENO_BENIGN_SUBCOMMANDS;
    if (
      !benign.has(firstPos)
      && !firstPos.includes('/')
      && !/\.[cm]?[jt]sx?$/.test(firstPos)
    ) {
      return { reachesProduct: true, reason: `Interpreter "${name}" subcommand "${firstPos}" cannot be verified.` };
    }
    if (benign.has(firstPos)) {
      // Inspect post-subcommand flags (`bun test --config=./evil.toml`, `bun test --shell=...`, `--preload`, `--cwd`, `deno check -c ...`)
      let afterDoubleDash = false;
      let prevSubFlagCouldTakeValue = false;
      for (let j = firstPositionalIdx + 1; j < args.length; j += 1) {
        const w = args[j]!;
        if (!afterDoubleDash && w === '--') {
          if (prevSubFlagCouldTakeValue) {
            prevSubFlagCouldTakeValue = false;
            continue;
          }
          afterDoubleDash = true;
          continue;
        }
        prevSubFlagCouldTakeValue = false;
        if (!afterDoubleDash && (argBuiltFlags?.[j] || canDynamicWordBeFlag(w, false, argGlobFlags?.[j]))) {
          return { reachesProduct: true, reason: `Interpreter "${name} ${firstPos}" uses dynamic or globbed option or argument "${w}".` };
        }
        if (!afterDoubleDash && w.startsWith('-') && w !== '-') {
          if (
            isInlineOrPreload(w)
            || (!w.startsWith('--') && /^-[A-Za-z0-9]*c/.test(w))
          ) {
            return { reachesProduct: true, reason: `Interpreter "${name} ${firstPos}" uses restricted config/preload/code option (${w}).` };
          }
          if (w === '--cwd' || w.startsWith('--cwd=')) {
            const targetDir = w === '--cwd' ? args[j + 1] : w.slice('--cwd='.length);
            const isDyn = w === '--cwd' ? argBuiltFlags?.[j + 1] : argBuiltFlags?.[j];
            const chdirHit = checkInterpreterChdirTarget(`${name} ${firstPos}`, targetDir, cmdBase, homeDir, gvHomes, isDyn);
            if (chdirHit) return chdirHit;
            if (w === '--cwd') j += 1;
            continue;
          }
          if (!w.includes('=')) {
            if (BUN_DENO_BENIGN_SUB_VALUE_FLAGS.has(w)) {
              if (j + 1 < args.length) j += 1;
            } else if (!BUN_DENO_BENIGN_SUB_BOOL_FLAGS.has(w)) {
              prevSubFlagCouldTakeValue = true;
            }
          }
          continue;
        }
        if (name === 'deno' && w.includes(':')) {
          return { reachesProduct: true, reason: `Interpreter "deno ${firstPos}" remote/specifier target "${w}" cannot be verified.` };
        }
      }
    }
  }

  if (isSwift) {
    if (argBuiltFlags?.[firstPositionalIdx]) {
      return { reachesProduct: true, reason: `Interpreter "swift" uses dynamic subcommand "${firstPos}".` };
    }
    if (firstPos === 'repl') {
      return { reachesProduct: true, reason: 'Interpreter "swift repl" executes interactive code.' };
    }
    if (unsandboxed && firstPos === 'run') {
      return { reachesProduct: true, reason: 'Unsandboxed "swift run" executes arbitrary built code that cannot be verified.' };
    }
  }

  return null;
}

export function isLiteralShellTestCommand(raw: string): boolean {
  return raw === '[' || raw === '[[' || raw === '/bin/[' || raw === '/usr/bin/[';
}

export const MAKE_OTHER_SHORT_VALUE_FLAGS_FOR_F = new Set(['I', 'W', 'o', 'O', 'E', 'C']);
export const MAKE_OTHER_SHORT_VALUE_FLAGS_FOR_E = new Set(['I', 'W', 'o', 'O', 'f', 'C']);
export const MAKE_OTHER_SHORT_VALUE_FLAGS_FOR_C = new Set(['I', 'W', 'o', 'O', 'f', 'E']);
export const MAKE_LONG_VALUE_FLAGS_SAFE = new Set(['--include-dir', '--old-file', '--assume-old', '--what-if', '--new-file', '--assume-new']);
export const MAKE_SHORT_VALUE_FLAGS_SAFE = new Set(['I', 'W', 'o']);

export function checkUnsandboxedBuildRun(
  name: string,
  args: readonly string[],
  unsandboxed: boolean,
  argBuiltFlags?: readonly boolean[],
  argGlobFlags?: readonly GlobHint[],
): ProductReachResult | null {
  if (!unsandboxed) return null;
  if (name === 'make' || name === 'gmake' || name === 'bmake') {
    const MAKE_SAFE_BOOL_LONG_FLAGS = new Set([
      '--always-make', '--check-symlink-times', '--environment-overrides', '--ignore-errors',
      '--keep-going', '--no-builtin-rules', '--no-builtin-variables', '--just-print', '--dry-run',
      '--recon', '--print-data-base', '--question', '--no-keep-going', '--stop', '--silent',
      '--quiet', '--touch', '--trace', '--version', '--print-directory', '--no-print-directory',
      '--warn-undefined-variables', '--help',
    ]);
    const MAKE_SAFE_BOOL_SHORT_CHARS = new Set([
      'B', 'b', 'd', 'e', 'h', 'i', 'k', 'L', 'm', 'n', 'p', 'q', 'r', 'R', 'S', 's', 't', 'v', 'w',
    ]);
    let prevMakeFlagCouldTakeValue = false;
    for (let i = 0; i < args.length; i += 1) {
      const w = args[i]!;
      if (w === '--') {
        if (prevMakeFlagCouldTakeValue) {
          prevMakeFlagCouldTakeValue = false;
          continue;
        }
        break;
      }
      prevMakeFlagCouldTakeValue = false;
      if (argBuiltFlags?.[i] || canDynamicWordBeFlag(w, false, argGlobFlags?.[i])) {
        return {
          reachesProduct: true,
          reason: `Unsandboxed "${name}" uses dynamic option or target "${w}" that cannot be verified clear of GoodVibes state.`,
        };
      }
      const eq = w.indexOf('=');
      const longFlag = w.startsWith('--') ? (eq > 0 ? w.slice(0, eq) : w) : '';
      if (
        (longFlag.length >= 3 && '--file'.startsWith(longFlag))
        || (longFlag.length >= 4 && '--makefile'.startsWith(longFlag))
        || matchShortValueFlag(w, args[i + 1], 'f', MAKE_OTHER_SHORT_VALUE_FLAGS_FOR_F) !== undefined
      ) {
        return {
          reachesProduct: true,
          reason: `Unsandboxed "${name}" with explicit makefile cannot be verified clear of GoodVibes state.`,
        };
      }
      if (
        (longFlag.length >= 4 && '--eval'.startsWith(longFlag))
        || matchShortValueFlag(w, args[i + 1], 'E', MAKE_OTHER_SHORT_VALUE_FLAGS_FOR_E) !== undefined
      ) {
        return {
          reachesProduct: true,
          reason: `Unsandboxed "${name}" with --eval/-E executes inline makefile code that cannot be verified clear of GoodVibes state.`,
        };
      }
      if (
        (longFlag.length >= 4 && '--directory'.startsWith(longFlag))
        || matchShortValueFlag(w, args[i + 1], 'C', MAKE_OTHER_SHORT_VALUE_FLAGS_FOR_C) !== undefined
      ) {
        return {
          reachesProduct: true,
          reason: `Unsandboxed "${name}" with --directory/-C executes makefile from another directory that cannot be verified clear of GoodVibes state.`,
        };
      }
      if (MAKE_LONG_VALUE_FLAGS_SAFE.has(w)) {
        i += 1;
        continue;
      }
      if (w.startsWith('--')) {
        if (eq < 0 && !MAKE_SAFE_BOOL_LONG_FLAGS.has(w)) {
          prevMakeFlagCouldTakeValue = true;
        }
        continue;
      }
      if (w.startsWith('-') && w.length >= 2) {
        for (let pos = 1; pos < w.length; pos += 1) {
          const ch = w[pos]!;
          if (MAKE_SHORT_VALUE_FLAGS_SAFE.has(ch)) {
            if (pos === w.length - 1 && i + 1 < args.length) i += 1;
            break;
          }
          if (!MAKE_SAFE_BOOL_SHORT_CHARS.has(ch)) {
            prevMakeFlagCouldTakeValue = true;
            break;
          }
        }
      }
    }
  }
  if (name === 'go') {
    const GO_SAFE_BOOL_FLAGS = new Set([
      'a', 'n', 'v', 'x', 'work', 'race', 'msan', 'asan', 'linkshared', 'trimpath',
      'short', 'failfast', 'json', 'c', 'i', 'benchmem', 'fullpath', 'cover', 'u',
      'd', 't', 'insecure', 'e', 'm', 'deps', 'export', 'find', 'compiled', 'test',
      'all', 'h', 'help',
    ]);
    const GO_SAFE_VALUE_FLAGS = new Set([
      'o', 'p', 'tags', 'ldflags', 'gcflags', 'asmflags', 'gccgoflags', 'buildmode',
      'buildvcs', 'compiler', 'installsuffix', 'mod', 'modfile', 'pgo', 'pkgdir',
      'vet', 'run', 'skip', 'bench', 'benchtime', 'blockprofile', 'blockprofilerate',
      'count', 'covermode', 'coverpkg', 'coverprofile', 'cpu', 'cpuprofile', 'fuzz',
      'fuzztime', 'fuzzminimizetime', 'list', 'memprofile', 'memprofilerate',
      'mutexprofile', 'mutexprofilefraction', 'outputdir', 'parallel', 'shuffle',
      'timeout', 'trace', 'f',
    ]);
    let prevGoFlagCouldTakeValue = false;
    for (let gi = 0; gi < args.length; gi += 1) {
      const a = args[gi]!;
      if (a === '--') {
        if (prevGoFlagCouldTakeValue) {
          prevGoFlagCouldTakeValue = false;
          continue;
        }
        break;
      }
      prevGoFlagCouldTakeValue = false;
      if (argBuiltFlags?.[gi] || canDynamicWordBeFlag(a, false, argGlobFlags?.[gi])) {
        return {
          reachesProduct: true,
          reason: `Unsandboxed "go" uses dynamic subcommand or option "${a}" that cannot be verified clear of GoodVibes state.`,
        };
      }
      if (a === 'run' || a === 'generate') {
        return {
          reachesProduct: true,
          reason: `Unsandboxed "go ${a}" executes arbitrary code that cannot be verified clear of GoodVibes state.`,
        };
      }
      if (
        a === '-C'
        || a === '--C'
        || a.startsWith('-C=')
        || a.startsWith('--C=')
      ) {
        return {
          reachesProduct: true,
          reason: `Unsandboxed "go ${a}" changes working directory to an unverified project.`,
        };
      }
      if (
        a === '-exec'
        || a === '--exec'
        || a.startsWith('-exec=')
        || a.startsWith('--exec=')
        || a === '-toolexec'
        || a === '--toolexec'
        || a.startsWith('-toolexec=')
        || a.startsWith('--toolexec=')
        || a === '-overlay'
        || a === '--overlay'
        || a.startsWith('-overlay=')
        || a.startsWith('--overlay=')
      ) {
        return {
          reachesProduct: true,
          reason: `Go command uses ${a} to execute or redirect code outside the gate.`,
        };
      }
      if (a.startsWith('-') && a !== '-' && !a.includes('=')) {
        const bare = a.startsWith('--') ? a.slice(2) : a.slice(1);
        if (GO_SAFE_VALUE_FLAGS.has(bare)) {
          if (gi + 1 < args.length) gi += 1;
        } else if (!GO_SAFE_BOOL_FLAGS.has(bare)) {
          prevGoFlagCouldTakeValue = true;
        }
      }
    }
  }
  if (name === 'cargo') {
    const CARGO_VALUE_FLAGS = new Set([
      '-C', '--color', '-Z', '-F', '--features', '--exclude',
      '--target', '--target-dir',
      '--profile', '-j', '--jobs', '--message-format', '--out-dir', '--artifact-dir',
      '--lockfile-path',
    ]);
    const CARGO_BOOL_LONG_FLAGS = new Set([
      '--verbose', '--quiet', '--offline', '--frozen', '--locked', '--release',
      '--all-targets', '--all-features', '--no-default-features', '--workspace',
      '--all', '--lib', '--bins', '--examples', '--tests', '--benches', '--doc',
      '--no-run', '--no-fail-fast', '--future-incompat-report', '--keep-going',
      '--ignore-rust-version', '--unit-graph', '--help', '--version', '--list',
    ]);
    const CARGO_BOOL_SHORT_CHARS = new Set(['v', 'q', 'r', 'h', 'V']);
    let cargoSub: string | undefined;
    let prevCargoFlagCouldTakeValue = false;
    for (let ci = 0; ci < args.length; ci += 1) {
      const a = args[ci]!;
      if (a === '--') {
        if (prevCargoFlagCouldTakeValue) {
          prevCargoFlagCouldTakeValue = false;
          continue;
        }
        break;
      }
      prevCargoFlagCouldTakeValue = false;
      if (argBuiltFlags?.[ci] || canDynamicWordBeFlag(a, false, argGlobFlags?.[ci])) {
        return {
          reachesProduct: true,
          reason: `Unsandboxed "cargo" uses dynamic subcommand or option "${a}" that cannot be verified clear of GoodVibes state.`,
        };
      }
      if (a === '--config' || a.startsWith('--config=')) {
        return {
          reachesProduct: true,
          reason: 'Unsandboxed "cargo --config" can override rustc-wrapper or build commands outside the gate.',
        };
      }
      if (a === '--manifest-path' || a.startsWith('--manifest-path=')) {
        return {
          reachesProduct: true,
          reason: 'Unsandboxed "cargo --manifest-path" targets an unverified project manifest outside the gate.',
        };
      }
      if (cargoSub === undefined) {
        if (
          a === '-C'
          || (a.startsWith('-C') && a.length > 2)
          || matchShortValueFlag(a, args[ci + 1], 'C', new Set(['F', 'p', 'j', 'Z'])) !== undefined
        ) {
          return {
            reachesProduct: true,
            reason: 'Unsandboxed "cargo -C" changes working directory to an unverified project.',
          };
        }
        if (a.startsWith('+')) continue;
        if (!a.startsWith('-') || a === '-') {
          cargoSub = a;
          continue;
        }
      }
      if (a.startsWith('-') && a !== '-') {
        if (!a.includes('=')) {
          if (CARGO_VALUE_FLAGS.has(a)) {
            if (ci + 1 < args.length) ci += 1;
          } else if (a.startsWith('--')) {
            if (!CARGO_BOOL_LONG_FLAGS.has(a)) {
              prevCargoFlagCouldTakeValue = true;
            }
          } else if (a.length >= 2) {
            for (let pos = 1; pos < a.length; pos += 1) {
              const ch = a[pos]!;
              if (ch === 'F' || ch === 'j' || ch === 'Z') {
                if (pos === a.length - 1 && ci + 1 < args.length) ci += 1;
                break;
              }
              if (!CARGO_BOOL_SHORT_CHARS.has(ch)) {
                prevCargoFlagCouldTakeValue = true;
                break;
              }
            }
          }
        }
      }
    }
    if (cargoSub === 'run' || cargoSub === 'r') {
      return {
        reachesProduct: true,
        reason: `Unsandboxed "cargo ${cargoSub}" executes arbitrary built code that cannot be verified clear of GoodVibes state.`,
      };
    }
  }
  if (name === 'swift') {
    const SWIFT_VALUE_FLAGS = new Set([
      '--scratch-path', '--build-path', '--configuration', '-c',
      '--triple', '--sdk', '--toolchain', '--swift-version', '-Xcc', '-Xswiftc',
      '-Xlinker', '-Xcxx', '--jobs', '-j',
    ]);
    const SWIFT_BOOL_FLAGS = new Set(['-v', '--verbose', '--very-verbose', '-q', '--quiet', '--help', '-h', '--version']);
    let prevSwiftFlagCouldTakeValue = false;
    for (let si = 0; si < args.length; si += 1) {
      const a = args[si]!;
      if (a === '--') {
        if (prevSwiftFlagCouldTakeValue) {
          prevSwiftFlagCouldTakeValue = false;
          continue;
        }
        break;
      }
      prevSwiftFlagCouldTakeValue = false;
      if (argBuiltFlags?.[si] || canDynamicWordBeFlag(a, false, argGlobFlags?.[si])) {
        return {
          reachesProduct: true,
          reason: `Unsandboxed "swift" uses dynamic subcommand or option "${a}" that cannot be verified clear of GoodVibes state.`,
        };
      }
      if (a === '--package-path' || a.startsWith('--package-path=')) {
        return {
          reachesProduct: true,
          reason: 'Unsandboxed "swift --package-path" targets an unverified project directory outside the gate.',
        };
      }
      if (a === 'run') {
        return {
          reachesProduct: true,
          reason: 'Unsandboxed "swift run" executes arbitrary built code that cannot be verified clear of GoodVibes state.',
        };
      }
      if (a.startsWith('-') && a !== '-' && !a.includes('=')) {
        if (SWIFT_VALUE_FLAGS.has(a)) {
          if (si + 1 < args.length) si += 1;
        } else if (!SWIFT_BOOL_FLAGS.has(a)) {
          prevSwiftFlagCouldTakeValue = true;
        }
      }
    }
  }
  return null;
}
