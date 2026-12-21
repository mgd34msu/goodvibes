import { closeSync, lstatSync, openSync, readlinkSync, readSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { resolvePathThroughSymlinks } from '@goodvibes/sandbox';
import type { ShellNode, ShellRedirect } from './parser.ts';
import {
  extractCompoundArraySubscripts,
  extractEmbeddedSubstitutions,
  REDIRECT_FD_PREFIX_RE,
  stripRedirectFdPrefix,
  type ShellWord,
} from './tokenizer.ts';
import {
  applyShellCaseAttr,
  cloneChildProcessState,
  cloneWalkState,
  FIND_TWO_ARG_PREDICATES,
  findAssignmentEquals,
  isFindOneArgPredicate,
  markDynamicVarMutation,
  markOpaqueControlFlow,
  MAX_TRACKED_VAR_VALUE_CHARS,
  MAX_TRACKED_VARS,
  mergeFilesystemWrites,
  parseSocatCliArgs,
  splitSocatAddressKeywordAndRest,
  splitSocatAddressParamAndOptions,
  splitSocatDualAddresses,
  stripArraySubscript,
  unquoteSocatArg,
  type WalkContext,
  type WalkState,
} from './walk-types.ts';

const MAX_SYMLINK_HOPS = 40;

/**
 * Resolve `rawPath` relative to `baseDir` by following symlinks component-by-component
 * BEFORE applying `..` (matching POSIX kernel path resolution), so `/workspace/link/..`
 * where `link -> /home/user/docs` resolves to `/home/user` instead of lexically collapsing
 * to `/workspace`. Also follows dangling symlinks via `readlinkSync`.
 */
export function resolvePathFollowSymlinks(baseDir: string, rawPath: string): string {
  const cleaned = rawPath.replace(/\\/g, '/');
  const isAbs = cleaned.startsWith('/');
  let current: string;
  if (isAbs) {
    current = '/';
  } else if (baseDir.startsWith('/')) {
    current = resolvePathFollowSymlinks('/', baseDir);
  } else {
    current = resolvePathFollowSymlinks('/', resolve(baseDir));
  }
  const queue = cleaned.split('/').filter((seg) => seg.length > 0 && seg !== '.');
  let symlinksFollowed = 0;
  while (queue.length > 0) {
    const seg = queue.shift()!;
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      current = dirname(current);
      continue;
    }
    const next = current === '/' ? `/${seg}` : `${current}/${seg}`;
    try {
      const lst = lstatSync(next);
      if (lst.isSymbolicLink() && symlinksFollowed < MAX_SYMLINK_HOPS) {
        symlinksFollowed += 1;
        const target = readlinkSync(next).replace(/\\/g, '/');
        const targetSegs = target.split('/').filter((s) => s.length > 0 && s !== '.');
        if (target.startsWith('/')) {
          current = '/';
        }
        for (let k = targetSegs.length - 1; k >= 0; k -= 1) {
          queue.unshift(targetSegs[k]!);
        }
        continue;
      }
      current = next;
    } catch {
      current = next;
    }
  }
  return current;
}

type ShellPathClassification =
  | { readonly kind: 'home'; readonly resolved: string }
  | { readonly kind: 'absolute'; readonly resolved: string }
  | { readonly kind: 'relative'; readonly value: string }
  | { readonly kind: 'opaque-tilde'; readonly raw: string };

export function classifyShellPath(word: ShellWord, homeDir: string): ShellPathClassification {
  // POSIX tilde expansion ONLY occurs when the leading `~` prefix is unquoted in the raw token.
  // Quoted `'~'/...` or `\~/...` is a literal relative path, while unquoted `~-`, `~+`, `~user/...`
  // depend on runtime OLDPWD/dirstack/passwd state and must fail closed as opaque.
  if (word.raw === '~') {
    return { kind: 'home', resolved: homeDir };
  }
  if (word.raw.startsWith('~/')) {
    return { kind: 'home', resolved: resolvePathFollowSymlinks(homeDir, word.value.slice(2)) };
  }
  if (word.raw.startsWith('~')) {
    return { kind: 'opaque-tilde', raw: word.raw };
  }
  if (isAbsolute(word.value)) {
    return { kind: 'absolute', resolved: resolvePathFollowSymlinks('/', word.value) };
  }
  return { kind: 'relative', value: word.value };
}

function hasNativeBinaryMagic(buf: Buffer, length: number): boolean {
  if (length >= 4) {
    // ELF: 0x7f 'E' 'L' 'F'
    if (buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) return true;
    // Mach-O 32/64-bit & fat universal binaries
    const magic32 = (buf[0]! << 24) | (buf[1]! << 16) | (buf[2]! << 8) | buf[3]!;
    if (
      magic32 === (0xfeedface | 0)
      || magic32 === (0xfeedfacf | 0)
      || magic32 === (0xcefaedfe | 0)
      || magic32 === (0xcffaedfe | 0)
      || magic32 === (0xcafebabe | 0)
      || magic32 === (0xbebafeca | 0)
    ) {
      return true;
    }
  }
  // Windows PE/MZ executable: only on Windows, and only with a valid PE header (`e_lfanew` -> `PE\0\0`).
  // On Linux/macOS, the kernel rejects `MZ` with ENOEXEC and the shell falls back to `/bin/sh`,
  // so an `MZ`-prefixed NUL-byte polyglot script must NEVER be exempted as a native binary.
  if (process.platform === 'win32' && length >= 64 && buf[0] === 0x4d && buf[1] === 0x5a) {
    const peOffset = buf.readUInt32LE(0x3c);
    if (
      peOffset >= 0x40
      && peOffset + 4 <= length
      && buf[peOffset] === 0x50
      && buf[peOffset + 1] === 0x45
      && buf[peOffset + 2] === 0x00
      && buf[peOffset + 3] === 0x00
    ) {
      return true;
    }
  }
  return false;
}

export function readLocalScriptBounded(
  filePath: string,
  maxBytes: number,
):
  | { readonly ok: true; readonly content: string }
  | { readonly ok: false; readonly tooLarge?: number; readonly isBinary?: boolean; readonly reason: string } {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return { ok: false, reason: `Not a regular file: ${filePath}` };
    if (st.size > maxBytes) return { ok: false, tooLarge: st.size, reason: `Script exceeds ${maxBytes} byte limit` };
    const fd = openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(Math.min(st.size, maxBytes + 1));
      const n = readSync(fd, buf, 0, buf.length, 0);
      if (n > maxBytes) return { ok: false, tooLarge: n, reason: `Script exceeds ${maxBytes} byte limit` };
      const slice = buf.subarray(0, n);
      // Detect NUL bytes anywhere in the bounded script: genuine ELF/Mach-O/PE binaries are classified
      // as `isBinary: true`, while arbitrary NUL-byte scripts (which bash still executes by ignoring NUL)
      // fail closed as unreadable scripts.
      if (slice.includes(0)) {
        if (hasNativeBinaryMagic(buf, n)) {
          return { ok: false, isBinary: true, reason: `Binary executable: ${filePath}` };
        }
        return { ok: false, reason: `Script contains NUL byte and cannot be statically inspected: ${filePath}` };
      }
      return { ok: true, content: slice.toString('utf8') };
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    return { ok: false, reason: `Cannot read script "${filePath}": ${err instanceof Error ? err.message : String(err)}` };
  }
}

export function detectScriptLanguage(filePath: string, content: string): 'shell' | string {
  const firstLine = content.split('\n', 1)[0]?.trim() ?? '';
  if (firstLine.startsWith('#!')) {
    const shebang = firstLine.slice(2).trim().toLowerCase();
    if (/\b(?:sh|bash5?|zsh5?|dash|ksh(?:93)?|pdksh|oksh|ash|mksh|yash|fish|csh|tcsh|nu|nushell|elvish|xonsh|ion)\b/.test(shebang)) return 'shell';
    if (/\bpython/.test(shebang)) return 'python';
    if (/\b(?:node|bun|deno)\b/.test(shebang)) return 'javascript';
    if (/\bperl\b/.test(shebang)) return 'perl';
    if (/\bruby\b/.test(shebang)) return 'ruby';
    if (/\bphp\d*(?:\.\d+)?\b/.test(shebang)) return 'php';
    if (/\blua(?:jit)?\b/.test(shebang)) return 'lua';
  }
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.sh') || lower.endsWith('.bash') || lower.endsWith('.zsh')) return 'shell';
  if (lower.endsWith('.py')) return 'python';
  if (
    lower.endsWith('.js')
    || lower.endsWith('.mjs')
    || lower.endsWith('.cjs')
    || lower.endsWith('.jsx')
    || lower.endsWith('.ts')
    || lower.endsWith('.mts')
    || lower.endsWith('.cts')
    || lower.endsWith('.tsx')
  ) {
    return 'javascript';
  }
  if (lower.endsWith('.rb')) return 'ruby';
  if (lower.endsWith('.pl') || lower.endsWith('.pm')) return 'perl';
  if (lower.endsWith('.php')) return 'php';
  if (lower.endsWith('.lua')) return 'lua';
  return 'shell';
}

export function createPathWalkHelpers(ctx: WalkContext) {
  const { homeDir, readScripts, maxScriptBytes, visitor, visitedScripts, activeScripts, binaryExecutables, allAssignments, noteUnread, noteTooDeep } = ctx;
  const walkText = (text: string, state: WalkState, depth: number, pipedStdin = false): void =>
    ctx.walkText(text, state, depth, pipedStdin);

  const hasDynamicArithmeticAssignment = (expr: string): boolean =>
    (expr.includes('$') || expr.includes('`'))
    && /(?:\+\+|--|(?<![=!<>])(?:[+\-*/%&|^]|<<|>>)?=(?!=))/.test(expr);

  const recordArithmeticAssignments = (text: string, targetState: WalkState): void => {
    const isIdentStart = (ch: string): boolean => /[A-Za-z_]/.test(ch);
    const isIdentCont = (ch: string): boolean => /[A-Za-z0-9_]/.test(ch);
    const recordVar = (v: string): void => {
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(v)) {
        allAssignments.push(`${v}=`);
      }
      if (v === 'CDPATH') {
        targetState.cdpathSet = true;
        targetState.mutations += 1;
      } else if (v === 'HOME') {
        targetState.homeMutated = true;
        targetState.mutations += 1;
      } else if (v === 'DIRSTACK') {
        markOpaqueControlFlow(targetState);
        targetState.mutations += 1;
      } else if (v === 'PATH') {
        targetState.pathMutated = true;
        targetState.mutations += 1;
      }
    };
    let i = 0;
    while (i < text.length) {
      const ch = text[i]!;
      // Prefix `++var` / `--var`
      if ((ch === '+' && text[i + 1] === '+') || (ch === '-' && text[i + 1] === '-')) {
        let j = i + 2;
        while (j < text.length && /\s/.test(text[j]!)) j += 1;
        if (j < text.length && isIdentStart(text[j]!)) {
          let end = j + 1;
          while (end < text.length && isIdentCont(text[end]!)) end += 1;
          recordVar(text.slice(j, end));
        }
        i += 2;
        continue;
      }
      if (isIdentStart(ch)) {
        let end = i + 1;
        while (end < text.length && isIdentCont(text[end]!)) end += 1;
        const name = text.slice(i, end);
        let after = end;
        // Skip arbitrary-depth balanced `[...]` array subscript (`cd[0 + 1]`, `cd[a[b[0]]]`)
        if (text[after] === '[') {
          let bDepth = 0;
          while (after < text.length) {
            if (text[after] === '[') bDepth += 1;
            else if (text[after] === ']') {
              bDepth -= 1;
              if (bDepth === 0) { after += 1; break; }
            }
            after += 1;
          }
        }
        while (after < text.length && /\s/.test(text[after]!)) after += 1;
        const restStr = text.slice(after);
        if (/^(?:\+\+|--|(?:[+\-*/%&|^]|<<|>>)?=(?!=))/.test(restStr)) {
          recordVar(name);
        }
        i = end;
        continue;
      }
      i += 1;
    }
  };

  const collectAllNodeWords = (node: ShellNode, wordsOut: ShellWord[], assignsOut: ShellWord[]): void => {
    switch (node.kind) {
      case 'command': {
        assignsOut.push(...node.assignments);
        const hasShiftAssignRedir = node.redirects.some(
          (r) => (r.operator === '<<' || r.operator === '>>') && r.target.value.startsWith('='),
        );
        for (const w of node.words) {
          wordsOut.push(w);
          // Inside `(( cd <<= 1 ))` / `(( cd[0 + 1] <<= 1 ))` / `(( cd[a[0]] >>= 1 ))`, `<<`/`>>` was parsed
          // as a redirect so its position relative to `node.words` is lost; synthesize `<ident> <<=` for any
          // identifier (or array-indexed identifier prefix) in `node.words`.
          if (hasShiftAssignRedir) {
            const m = /^([A-Za-z_][A-Za-z0-9_]*)(?:\[|$)/.exec(w.value);
            if (m) {
              wordsOut.push({ raw: m[1]!, value: m[1]!, built: false, substitutions: [] });
              wordsOut.push({ raw: '<<=', value: '<<=', built: false, substitutions: [] });
            }
          }
        }
        for (const r of node.redirects) {
          wordsOut.push(r.target);
        }
        return;
      }
      case 'pipeline':
        for (const c of node.commands) collectAllNodeWords(c, wordsOut, assignsOut);
        return;
      case 'list':
        for (const it of node.items) collectAllNodeWords(it.node, wordsOut, assignsOut);
        return;
      case 'subshell':
      case 'brace-group':
        collectAllNodeWords(node.body, wordsOut, assignsOut);
        for (const r of node.redirects) wordsOut.push(r.target);
        return;
      case 'compound':
        if (node.headerWords) {
          for (const w of node.headerWords) wordsOut.push(w);
        }
        for (const b of node.body) collectAllNodeWords(b, wordsOut, assignsOut);
        for (const r of node.redirects) wordsOut.push(r.target);
        return;
    }
  };

  const scanArraySubscripts = (token: string, rawToken: string | undefined, targetState: WalkState, depth = 0): void => {
    const scanText = (text: string, recordArith: boolean): void => {
      let pos = text.indexOf('[');
      while (pos >= 0) {
        let bDepth = 0;
        let end = -1;
        for (let idx = pos; idx < text.length; idx += 1) {
          if (text[idx] === '[') bDepth += 1;
          else if (text[idx] === ']') {
            bDepth -= 1;
            if (bDepth === 0) {
              end = idx;
              break;
            }
          }
        }
        const inner = end >= 0 ? text.slice(pos + 1, end) : text.slice(pos + 1);
        if (end < 0) {
          markDynamicVarMutation(targetState);
          noteUnread(`Unclosed array subscript in "${text}"`);
        }
        if (recordArith) {
          inspectArithmeticExpr(inner, targetState, depth);
        }
        if (inner.includes('$') || inner.includes('`')) {
          markDynamicVarMutation(targetState);
          noteUnread(`Dynamic array subscript in "${text}"`);
        }
        if (end < 0) break;
        pos = text.indexOf('[', end + 1);
      }
    };
    if (token.includes('[')) {
      scanText(token, true);
    }
    if (rawToken && rawToken !== token && rawToken.includes('[')) {
      scanText(rawToken, false);
    }
  };

  /**
   * Inspect a bash arithmetic expression after quote removal (`(( ... ))`, `$(( ... ))`,
   * `for (( ... ))`, `[[ ... ]]`, `let`, `declare -i`, array subscripts, `${v:offset}`):
   * 1. Record arithmetic variable mutations (`cd=1`, `++HOME`, etc.).
   * 2. Extract and walk any embedded `$(...)` / backtick command substitutions (even those that
   *    originated inside single-quoted words before quote removal, e.g. `let 'a[$(cmd)]'`).
   * 3. Recursively resolve variable indirection (`x='a[$(cmd)]'; (( x ))`) via `targetState.varValues`.
   */
  const inspectArithmeticExpr = (
    expr: string,
    targetState: WalkState,
    depth: number,
    visitedVars?: Set<string>,
  ): void => {
    if (!expr || ctx.budgetExhausted) return;
    if (depth > ctx.maxDepth) {
      noteTooDeep(`Arithmetic expression recursion exceeded ${ctx.maxDepth}`);
      return;
    }
    recordArithmeticAssignments(expr, targetState);
    const subs: string[] = [];
    const currentShellSubs: string[] = [];
    const overflow = { truncated: false };
    extractEmbeddedSubstitutions(expr, subs, 0, false, overflow, currentShellSubs);
    if (overflow.truncated) {
      noteUnread(`Arithmetic expression nesting exceeded cap in "${expr.slice(0, 80)}"`);
    }
    for (const csub of currentShellSubs) {
      walkText(csub, targetState, depth + 1);
    }
    for (const sub of subs) {
      const subState = cloneWalkState(targetState);
      walkText(sub, subState, depth + 1);
      mergeFilesystemWrites(targetState, subState);
    }
    if (expr.includes('[')) {
      let pos = expr.indexOf('[');
      while (pos >= 0) {
        let bDepth = 0;
        let end = -1;
        for (let idx = pos; idx < expr.length; idx += 1) {
          if (expr[idx] === '[') bDepth += 1;
          else if (expr[idx] === ']') {
            bDepth -= 1;
            if (bDepth === 0) {
              end = idx;
              break;
            }
          }
        }
        const inner = end >= 0 ? expr.slice(pos + 1, end) : expr.slice(pos + 1);
        if (inner.includes('$') || inner.includes('`')) {
          markDynamicVarMutation(targetState);
          noteUnread(`Dynamic array subscript in arithmetic expression "${expr.slice(0, 80)}"`);
        }
        if (end < 0) break;
        pos = expr.indexOf('[', end + 1);
      }
    }
    if (targetState.varValues.size > 0 || targetState.opaqueVars.size > 0 || targetState.varTrackingOverflowed) {
      const seen = visitedVars ?? new Set<string>();
      const identRe = /\b([A-Za-z_][A-Za-z0-9_]*)\b/g;
      let m: RegExpExecArray | null;
      while ((m = identRe.exec(expr)) !== null) {
        const ident = m[1]!;
        if (seen.has(ident)) continue;
        if (targetState.opaqueVars.has(ident)) {
          seen.add(ident);
          markDynamicVarMutation(targetState);
          noteUnread(`Arithmetic expression references opaque/untracked variable "${ident}"`);
          const assignedVal = targetState.varValues.get(ident);
          if (assignedVal !== undefined) {
            inspectArithmeticExpr(assignedVal, targetState, depth + 1, seen);
          }
          continue;
        }
        const assignedVal = targetState.varValues.get(ident);
        if (assignedVal === undefined) {
          if (targetState.varTrackingOverflowed) {
            seen.add(ident);
            markDynamicVarMutation(targetState);
            noteUnread(`Arithmetic expression references variable "${ident}" after tracked-variable cap (${MAX_TRACKED_VARS}) overflowed`);
          }
          continue;
        }
        seen.add(ident);
        inspectArithmeticExpr(assignedVal, targetState, depth + 1, seen);
      }
    }
  };

  const recordWriteWord = (word: ShellWord | undefined, targetState: WalkState): void => {
    if (!word) {
      targetState.opaqueWrite = true;
      return;
    }
    if (word.built || word.hasUnquotedGlob || /[*?[{]/.test(word.value) || /[*?[{]/.test(word.raw)) {
      targetState.opaqueWrite = true;
      return;
    }
    if (
      word.value === '/dev/null'
      || word.value === '/dev/stdout'
      || word.value === '/dev/stderr'
      || word.value === '/dev/tty'
    ) {
      return;
    }
    const classified = classifyShellPath(word, homeDir);
    if (classified.kind === 'opaque-tilde') {
      targetState.opaqueWrite = true;
      return;
    }
    if (classified.kind === 'home' && targetState.homeMutated) {
      targetState.opaqueWrite = true;
      return;
    }
    if (classified.kind === 'relative' && targetState.cwdOpaque) {
      targetState.opaqueWrite = true;
      return;
    }
    const resolved =
      classified.kind === 'home' || classified.kind === 'absolute'
        ? classified.resolved
        : resolve(targetState.cwd, classified.value);
    targetState.writtenPaths.add(resolved);
    try {
      const followed =
        classified.kind === 'home' || classified.kind === 'absolute'
          ? classified.resolved
          : resolvePathFollowSymlinks(targetState.cwd, classified.value);
      targetState.writtenPaths.add(followed);
      targetState.writtenPaths.add(resolvePathThroughSymlinks(resolved));
    } catch {
      // keep lexical path when target or parent cannot be resolved
    }
  };

  const recordWritePathString = (rawPath: string, targetState: WalkState): void => {
    recordWriteWord({ raw: rawPath, value: rawPath, built: false, substitutions: [] }, targetState);
  };

  const recordWriteRedirects = (redirects: readonly ShellRedirect[], targetState: WalkState): void => {
    for (const r of redirects) {
      const op = stripRedirectFdPrefix(r.operator);
      const isFileWrite =
        op === '>' || op === '>>' || op === '>|' || op === '&>' || op === '&>>' || op === '<>'
        || (op === '>&' && !REDIRECT_FD_PREFIX_RE.test(r.operator) && !/^(?:\d+-?|-)$/.test(r.target.value));
      if (isFileWrite) {
        recordWriteWord(r.target, targetState);
      }
    }
  };

  /** Linear-time scanner for GNU/POSIX sed `e` / `w` / `W` and `s<d>...<d>...<d><flags>[ewW]` (no regex backtracking). */
  const hasSedExecOrWriteCommand = (script: string): boolean => {
    // Trailing unescaped backslash can join a subsequent `-e` script into `e`/`w`.
    if (/(?:^|[^\\])(?:\\\\)*\\$/.test(script)) {
      return true;
    }
    const n = script.length;
    let i = 0;
    let atCmdStart = true;
    const skipDelimited = (start: number, delim: string): number => {
      let p = start;
      while (p < n) {
        const ch = script[p]!;
        if (ch === '\\') {
          p += 2;
          continue;
        }
        if (ch === '[') {
          p += 1;
          if (p < n && script[p] === '^') p += 1;
          if (p < n && script[p] === ']') p += 1;
          while (p < n && script[p] !== ']') {
            if (script[p] === '[' && p + 1 < n && (script[p + 1] === ':' || script[p + 1] === '.' || script[p + 1] === '=')) {
              const closeIdx = script.indexOf(`${script[p + 1]!}]`, p + 2);
              if (closeIdx >= 0) {
                p = closeIdx + 2;
                continue;
              }
              return n;
            }
            p += 1;
          }
          if (p < n) p += 1;
          continue;
        }
        if (ch === delim) return p;
        p += 1;
      }
      return -1;
    };
    while (i < n) {
      const ch = script[i]!;
      if (ch === ' ' || ch === '\t' || ch === '\r') {
        i += 1;
        continue;
      }
      if (ch === ';' || ch === '\n' || ch === '{' || ch === '}') {
        atCmdStart = true;
        i += 1;
        continue;
      }
      if (ch === '#') {
        const nl = script.indexOf('\n', i);
        if (nl < 0) break;
        i = nl + 1;
        atCmdStart = true;
        continue;
      }
      if (!atCmdStart) {
        i += 1;
        continue;
      }
      // Consume optional sed addresses: numbers, `$`, `,`, `~`, `+`, `!`, `/regex/`, `\<d>regex<d>`
      if (/[0-9$,~+!]/.test(ch)) {
        i += 1;
        continue;
      }
      if (ch === '/') {
        const end = skipDelimited(i + 1, '/');
        if (end < 0) return true;
        i = end + 1;
        while (i < n && /[IM]/.test(script[i]!)) i += 1;
        continue;
      }
      if (ch === '\\' && i + 1 < n) {
        const delim = script[i + 1]!;
        const end = skipDelimited(i + 2, delim);
        if (end < 0) return true;
        i = end + 1;
        while (i < n && /[IM]/.test(script[i]!)) i += 1;
        continue;
      }
      if (ch === 'e') {
        return true;
      }
      if (ch === 'w' || ch === 'W') {
        // GNU/POSIX sed allows `w/path` (no space) AND `w /path`.
        const restAfterW = script.slice(i + 1).replace(/^[ \t]+/, '');
        if (restAfterW.length > 0 && restAfterW[0] !== '\n') {
          return true;
        }
        atCmdStart = false;
        i += 1;
        continue;
      }
      if (ch === 's' && i + 1 < n) {
        const delim = script[i + 1]!;
        if (delim === '\\' || /\s/.test(delim)) return true;
        const patEnd = skipDelimited(i + 2, delim);
        if (patEnd < 0) return true;
        let repEnd = patEnd + 1;
        while (repEnd < n) {
          const rch = script[repEnd]!;
          if (rch === '\\') {
            repEnd += 2;
            continue;
          }
          if (rch === delim) break;
          repEnd += 1;
        }
        if (repEnd >= n) return true;
        let f = repEnd + 1;
        while (f < n && /[0-9gipImM \t]/.test(script[f]!)) f += 1;
        if (f < n && (script[f] === 'e' || script[f] === 'w' || script[f] === 'W')) {
          return true;
        }
        i = f;
        atCmdStart = false;
        continue;
      }
      if (ch === 'y' && i + 1 < n) {
        const delim = script[i + 1]!;
        if (delim === '\\' || /\s/.test(delim)) return true;
        let p1 = i + 2;
        while (p1 < n) {
          if (script[p1] === '\\') { p1 += 2; continue; }
          if (script[p1] === delim) break;
          p1 += 1;
        }
        if (p1 >= n) return true;
        let p2 = p1 + 1;
        while (p2 < n) {
          if (script[p2] === '\\') { p2 += 2; continue; }
          if (script[p2] === delim) break;
          p2 += 1;
        }
        if (p2 >= n) return true;
        i = p2 + 1;
        atCmdStart = false;
        continue;
      }
      if ((ch === 'a' || ch === 'i' || ch === 'c') && i + 1 < n) {
        // Text commands consume through end of line (and continued lines ending with `\`).
        let p = i + 1;
        while (p < n) {
          const nl = script.indexOf('\n', p);
          if (nl < 0) { p = n; break; }
          const prevNonCr = nl > 0 && script[nl - 1] === '\r' ? nl - 2 : nl - 1;
          let bsCount = 0;
          let k = prevNonCr;
          while (k >= 0 && script[k] === '\\') {
            bsCount += 1;
            k -= 1;
          }
          p = nl + 1;
          if (bsCount % 2 === 0) break;
        }
        i = p;
        atCmdStart = true;
        continue;
      }
      atCmdStart = false;
      i += 1;
    }
    return false;
  };

  const recordFileWritingProgram = (prog: string, rest: readonly ShellWord[], targetState: WalkState): void => {
    if (prog === 'tee') {
      let afterDash = false;
      for (const w of rest) {
        if (!afterDash && w.value === '--') { afterDash = true; continue; }
        if (!afterDash && w.value.startsWith('-') && w.value.length > 1) {
          if (w.built) targetState.opaqueWrite = true;
          continue;
        }
        if (w.value === '-') continue;
        recordWriteWord(w, targetState);
      }
      return;
    }
    if (prog === 'dd') {
      for (const w of rest) {
        if (w.built) {
          targetState.opaqueWrite = true;
          continue;
        }
        if (w.value.startsWith('of=')) {
          const rawEq = w.raw.indexOf('=');
          recordWriteWord(
            {
              raw: rawEq >= 0 ? w.raw.slice(rawEq + 1) : w.value.slice(3),
              value: w.value.slice(3),
              built: w.built,
              substitutions: w.substitutions,
            },
            targetState,
          );
        }
      }
      return;
    }
    if (prog === 'cp' || prog === 'mv' || prog === 'install' || prog === 'ln') {
      const CP_VALUE_FLAGS = new Set(['-t', '--target-directory', '-S', '--suffix', '-m', '--mode', '-o', '--owner', '-g', '--group']);
      const CP_SHORT_VALUE_CHARS = new Set(['t', 'S', 'm', 'o', 'g']);
      let afterDash = false;
      let isRecursiveCp = false;
      let targetDirWord: ShellWord | undefined;
      const positionals: ShellWord[] = [];
      for (let idx = 0; idx < rest.length; idx += 1) {
        const w = rest[idx]!;
        if (!afterDash && w.value === '--') { afterDash = true; continue; }
        if (!afterDash && w.value.startsWith('-') && w.value.length > 1) {
          if (w.built) {
            targetState.opaqueWrite = true;
            continue;
          }
          if (prog === 'cp' && (w.value === '-r' || w.value === '-R' || w.value === '-a' || w.value === '--recursive' || w.value === '--archive')) {
            isRecursiveCp = true;
            continue;
          }
          if (prog === 'cp' && w.value.startsWith('--') && !w.value.includes('=')) {
            if (w.value.length >= 4 && ('--parents'.startsWith(w.value) || '--recursive'.startsWith(w.value) || '--archive'.startsWith(w.value))) {
              isRecursiveCp = true;
              continue;
            }
          }
          if (w.value === '-t' || (w.value.startsWith('--') && !w.value.includes('=') && w.value.length >= 4 && '--target-directory'.startsWith(w.value))) {
            targetDirWord = rest[idx + 1];
            if (targetDirWord) idx += 1;
            else targetState.opaqueWrite = true;
            continue;
          }
          if (w.value.startsWith('--') && w.value.includes('=')) {
            const eq = w.value.indexOf('=');
            const flagName = w.value.slice(0, eq);
            if (flagName.length >= 4 && '--target-directory'.startsWith(flagName)) {
              const rawEq = w.raw.indexOf('=');
              targetDirWord = {
                raw: rawEq >= 0 ? w.raw.slice(rawEq + 1) : w.value.slice(eq + 1),
                value: w.value.slice(eq + 1),
                built: w.built,
                substitutions: w.substitutions,
              };
              continue;
            }
          }
          if (!w.value.startsWith('--') && w.value.length > 2) {
            for (let cIdx = 1; cIdx < w.value.length; cIdx += 1) {
              const ch = w.value[cIdx]!;
              if (prog === 'cp' && (ch === 'r' || ch === 'R' || ch === 'a')) {
                isRecursiveCp = true;
                continue;
              }
              if (ch === 't') {
                const rem = w.value.slice(cIdx + 1);
                if (rem.length > 0) {
                  targetDirWord = {
                    raw: w.raw.slice(cIdx + 1),
                    value: rem,
                    built: w.built,
                    substitutions: w.substitutions,
                  };
                } else {
                  targetDirWord = rest[idx + 1];
                  if (targetDirWord) idx += 1;
                  else targetState.opaqueWrite = true;
                }
                break;
              }
              if (CP_SHORT_VALUE_CHARS.has(ch)) {
                if (cIdx === w.value.length - 1 && idx + 1 < rest.length) idx += 1;
                break;
              }
            }
            continue;
          }
          if (CP_VALUE_FLAGS.has(w.value)) {
            if (idx + 1 < rest.length) idx += 1;
          }
          continue;
        }
        positionals.push(w);
      }
      if (isRecursiveCp) {
        targetState.opaqueWrite = true;
      }
      if (prog === 'mv') {
        const sources = targetDirWord ? positionals : positionals.slice(0, -1);
        for (const src of sources) {
          if (src.value.endsWith('/')) {
            targetState.opaqueWrite = true;
            break;
          }
          if (!src.built && !src.hasUnquotedGlob && !targetState.cwdOpaque) {
            const cSrc = classifyShellPath(src, homeDir);
            if (cSrc.kind !== 'opaque-tilde' && !(cSrc.kind === 'home' && targetState.homeMutated)) {
              const resolvedSrc =
                cSrc.kind === 'home' || cSrc.kind === 'absolute'
                  ? cSrc.resolved
                  : resolve(targetState.cwd, cSrc.value);
              try {
                if (statSync(resolvedSrc).isDirectory()) {
                  targetState.opaqueWrite = true;
                  break;
                }
              } catch {
                // ignore nonexistent source
              }
            }
          }
        }
      }
      if (targetDirWord) {
        if (targetDirWord.built || targetDirWord.hasUnquotedGlob || targetState.cwdOpaque) {
          targetState.opaqueWrite = true;
          return;
        }
        const classifiedDir = classifyShellPath(targetDirWord, homeDir);
        if (classifiedDir.kind === 'opaque-tilde' || (classifiedDir.kind === 'home' && targetState.homeMutated)) {
          targetState.opaqueWrite = true;
          return;
        }
        const resolvedDir =
          classifiedDir.kind === 'home' || classifiedDir.kind === 'absolute'
            ? classifiedDir.resolved
            : resolve(targetState.cwd, classifiedDir.value);
        for (const src of positionals) {
          if (src.built || src.hasUnquotedGlob || /[*?[{]/.test(src.value)) {
            targetState.opaqueWrite = true;
          } else {
            recordWritePathString(join(resolvedDir, basename(src.value)), targetState);
          }
        }
      } else if (prog === 'ln' && positionals.length === 1) {
        // `ln [-sf] <target>` creates `./basename(target)` in the current working directory.
        const src = positionals[0]!;
        if (targetState.cwdOpaque || src.built || src.hasUnquotedGlob || /[*?[{]/.test(src.value)) {
          targetState.opaqueWrite = true;
        } else {
          recordWritePathString(join(targetState.cwd, basename(src.value)), targetState);
        }
      } else if (positionals.length >= 2) {
        const dest = positionals[positionals.length - 1]!;
        recordWriteWord(dest, targetState);
        if (!dest.built && !dest.hasUnquotedGlob && !targetState.cwdOpaque) {
          const classifiedDest = classifyShellPath(dest, homeDir);
          if (classifiedDest.kind !== 'opaque-tilde' && !(classifiedDest.kind === 'home' && targetState.homeMutated)) {
            const resolvedDest =
              classifiedDest.kind === 'home' || classifiedDest.kind === 'absolute'
                ? classifiedDest.resolved
                : resolve(targetState.cwd, classifiedDest.value);
            let destIsDir = dest.value.endsWith('/') || dest.value === '.' || dest.value === '..' || positionals.length > 2;
            if (!destIsDir) {
              try {
                destIsDir = statSync(resolvedDest).isDirectory();
              } catch {
                // ignore
              }
            }
            if (destIsDir) {
              for (const src of positionals.slice(0, -1)) {
                if (src.built || src.hasUnquotedGlob || /[*?[{]/.test(src.value)) {
                  targetState.opaqueWrite = true;
                } else {
                  recordWritePathString(join(resolvedDest, basename(src.value)), targetState);
                }
              }
            }
          }
        }
      }
      return;
    }
    if (prog === 'find') {
      for (let idx = 0; idx < rest.length; idx += 1) {
        const w = rest[idx]!;
        if (w.built) {
          targetState.opaqueWrite = true;
          continue;
        }
        if (w.value === '-fprint' || w.value === '-fprint0' || w.value === '-fls' || w.value === '-fprintf') {
          const target = rest[idx + 1];
          if (target) {
            recordWriteWord(target, targetState);
            idx += w.value === '-fprintf' ? 2 : 1;
          } else {
            targetState.opaqueWrite = true;
          }
          continue;
        }
        if (w.value === '-exec' || w.value === '-execdir' || w.value === '-ok' || w.value === '-okdir') {
          let j = idx + 1;
          let prevVal = '';
          while (j < rest.length) {
            const v = rest[j]!.value;
            if (v === ';' || (v === '+' && prevVal === '{}')) break;
            prevVal = v;
            j += 1;
          }
          idx = j;
          continue;
        }
        if (FIND_TWO_ARG_PREDICATES.has(w.value)) {
          idx += 2;
          continue;
        }
        if (isFindOneArgPredicate(w.value)) {
          idx += 1;
          continue;
        }
      }
      return;
    }
    if (prog === 'curl') {
      const CURL_SHORT_VALUE_CHARS = new Set([
        'A', 'b', 'c', 'C', 'd', 'D', 'e', 'E', 'F', 'H', 'K', 'm', 'o', 'P', 'Q', 'r', 't', 'T', 'u', 'U', 'w', 'x', 'X', 'Y', 'y', 'z',
      ]);
      const CURL_LONG_VALUE_FLAGS = new Set([
        '--output', '--output-dir', '--config', '--dump-header', '--cookie-jar', '--trace', '--trace-ascii', '--stderr', '--libcurl', '--etag-save', '--alt-svc', '--hsts', '--ssl-sessions',
        '--url', '--request', '--header', '--data', '--data-raw', '--data-binary', '--data-urlencode', '--data-ascii',
        '--json', '--form', '--form-string', '--user', '--user-agent', '--referer', '--proxy', '--proxy-user',
        '--cookie', '--max-time', '--connect-timeout', '--retry', '--resolve', '--connect-to', '--interface',
        '--cacert', '--capath', '--cert', '--key', '--unix-socket', '--upload-file', '--write-out', '--range',
      ]);
      const CURL_WRITE_LONG_FLAGS = new Set(['--output', '--dump-header', '--cookie-jar', '--trace', '--trace-ascii', '--stderr', '--libcurl', '--etag-save', '--alt-svc', '--hsts', '--ssl-sessions']);
      let afterDash = false;
      let outputDirWord: ShellWord | undefined;
      let sawRemoteName = false;
      let sawRemoteHeaderName = false;
      const writeTargets: ShellWord[] = [];
      const urlWords: ShellWord[] = [];
      const resolveWithOutputDir = (baseDirWord: ShellWord | undefined): string | undefined => {
        if (!baseDirWord) return targetState.cwdOpaque ? undefined : targetState.cwd;
        if (baseDirWord.built || baseDirWord.hasUnquotedGlob || targetState.cwdOpaque) return undefined;
        const c = classifyShellPath(baseDirWord, homeDir);
        if (c.kind === 'opaque-tilde' || (c.kind === 'home' && targetState.homeMutated)) return undefined;
        return c.kind === 'home' || c.kind === 'absolute' ? c.resolved : resolve(targetState.cwd, c.value);
      };
      const flushTransfer = (): void => {
        for (const tw of writeTargets) {
          if (outputDirWord && !tw.built && !isAbsolute(tw.value) && !tw.value.startsWith('~')) {
            const outDir = resolveWithOutputDir(outputDirWord);
            if (!outDir) targetState.opaqueWrite = true;
            else recordWritePathString(join(outDir, tw.value), targetState);
          } else {
            recordWriteWord(tw, targetState);
          }
        }
        if (sawRemoteName) {
          const outDir = resolveWithOutputDir(outputDirWord);
          if (sawRemoteHeaderName || !outDir || urlWords.length === 0) {
            targetState.opaqueWrite = true;
          } else {
            for (const uw of urlWords) {
              if (uw.built || uw.hasUnquotedGlob || uw.hasUnquotedBrace || /[*?[{]/.test(uw.value)) {
                targetState.opaqueWrite = true;
                continue;
              }
              let fileName = '';
              try {
                const parsed = new URL(uw.value.includes('://') ? uw.value : `https://${uw.value}`);
                fileName = basename(parsed.pathname);
              } catch {
                fileName = '';
              }
              if (!fileName || fileName === '/' || fileName === '.' || fileName === '..') {
                targetState.opaqueWrite = true;
              } else {
                recordWritePathString(join(outDir, fileName), targetState);
              }
            }
          }
        }
        afterDash = false;
        outputDirWord = undefined;
        sawRemoteName = false;
        sawRemoteHeaderName = false;
        writeTargets.length = 0;
        urlWords.length = 0;
      };
      for (let idx = 0; idx < rest.length; idx += 1) {
        const w = rest[idx]!;
        if (!afterDash && (w.value === '--next' || w.value === '-:')) {
          flushTransfer();
          continue;
        }
        if (!afterDash && w.value === '--') { afterDash = true; continue; }
        if (!afterDash && w.value.startsWith('-') && w.value.length > 1) {
          if (w.built) {
            targetState.opaqueWrite = true;
            continue;
          }
          if (w.value.startsWith('--')) {
            const eq = w.value.indexOf('=');
            const flagName = eq > 0 ? w.value.slice(0, eq) : w.value;
            const valWord: ShellWord | undefined = eq > 0
              ? {
                  raw: w.raw.indexOf('=') >= 0 ? w.raw.slice(w.raw.indexOf('=') + 1) : w.value.slice(eq + 1),
                  value: w.value.slice(eq + 1),
                  built: w.built,
                  substitutions: w.substitutions,
                }
              : (CURL_LONG_VALUE_FLAGS.has(flagName) ? rest[idx + 1] : undefined);
            if (eq < 0 && CURL_LONG_VALUE_FLAGS.has(flagName) && valWord) idx += 1;
            if (flagName.startsWith('--expand-')) {
              targetState.opaqueWrite = true;
              if (eq < 0 && idx + 1 < rest.length) idx += 1;
            } else if (flagName === '--remote-name' || flagName === '--remote-name-all') {
              sawRemoteName = true;
            } else if (flagName === '--remote-header-name') {
              sawRemoteHeaderName = true;
            } else if (flagName === '--config') {
              targetState.opaqueWrite = true;
            } else if (flagName === '--output-dir') {
              outputDirWord = valWord;
              if (!valWord) targetState.opaqueWrite = true;
            } else if (flagName === '--url' && valWord) {
              urlWords.push(valWord);
            } else if (CURL_WRITE_LONG_FLAGS.has(flagName)) {
              if (!valWord) targetState.opaqueWrite = true;
              else if (valWord.value !== '-') writeTargets.push(valWord);
            }
            continue;
          }
          for (let cIdx = 1; cIdx < w.value.length; cIdx += 1) {
            const ch = w.value[cIdx]!;
            if (ch === ':') {
              flushTransfer();
              continue;
            }
            if (ch === 'O') {
              sawRemoteName = true;
              continue;
            }
            if (ch === 'J') {
              sawRemoteHeaderName = true;
              continue;
            }
            if (ch === 'K') {
              targetState.opaqueWrite = true;
              if (cIdx === w.value.length - 1 && idx + 1 < rest.length) idx += 1;
              break;
            }
            if (ch === 'o' || ch === 'D' || ch === 'c') {
              const rem = w.value.slice(cIdx + 1);
              const valWord: ShellWord | undefined = rem.length > 0
                ? { raw: w.raw.slice(cIdx + 1), value: rem, built: w.built, substitutions: w.substitutions }
                : rest[idx + 1];
              if (rem.length === 0 && valWord) idx += 1;
              if (!valWord) targetState.opaqueWrite = true;
              else if (valWord.value !== '-') writeTargets.push(valWord);
              break;
            }
            if (CURL_SHORT_VALUE_CHARS.has(ch)) {
              if (cIdx === w.value.length - 1 && idx + 1 < rest.length) idx += 1;
              break;
            }
          }
          continue;
        }
        urlWords.push(w);
      }
      flushTransfer();
      return;
    }
    if (prog === 'wget') {
      const WGET_SHORT_VALUE_CHARS = new Set(['a', 'B', 'D', 'e', 'i', 'l', 'o', 'O', 'P', 'Q', 't', 'T', 'U', 'w', 'X']);
      const WGET_LONG_VALUE_FLAGS = new Set([
        '--output-document', '--directory-prefix', '--output-file', '--append-output', '--save-cookies',
        '--input-file', '--execute', '--config', '--header', '--post-data', '--post-file', '--user', '--password',
        '--http-user', '--http-password', '--user-agent', '--referer', '--timeout', '--tries', '--wait',
        '--limit-rate', '--load-cookies', '--ca-certificate', '--certificate', '--private-key', '--method', '--body-data',
      ]);
      const WGET_LOG_FLAGS = new Set(['--output-file', '--append-output', '--save-cookies']);
      let afterDash = false;
      let sawOutputDoc = false;
      let sawSpider = false;
      let sawRecursiveOrDynamicDest = false;
      let dirPrefixWord: ShellWord | undefined;
      const urlWords: ShellWord[] = [];
      for (let idx = 0; idx < rest.length; idx += 1) {
        const w = rest[idx]!;
        if (!afterDash && w.value === '--') { afterDash = true; continue; }
        if (!afterDash && w.value.startsWith('-') && w.value.length > 1) {
          if (w.built) {
            targetState.opaqueWrite = true;
            continue;
          }
          if (w.value.startsWith('--')) {
            const eq = w.value.indexOf('=');
            const flagName = eq > 0 ? w.value.slice(0, eq) : w.value;
            const valWord: ShellWord | undefined = eq > 0
              ? {
                  raw: w.raw.indexOf('=') >= 0 ? w.raw.slice(w.raw.indexOf('=') + 1) : w.value.slice(eq + 1),
                  value: w.value.slice(eq + 1),
                  built: w.built,
                  substitutions: w.substitutions,
                }
              : (WGET_LONG_VALUE_FLAGS.has(flagName) ? rest[idx + 1] : undefined);
            if (eq < 0 && WGET_LONG_VALUE_FLAGS.has(flagName) && valWord) idx += 1;
            if (flagName === '--output-document') {
              sawOutputDoc = true;
              if (!valWord) targetState.opaqueWrite = true;
              else if (valWord.value !== '-') recordWriteWord(valWord, targetState);
            } else if (flagName === '--directory-prefix') {
              dirPrefixWord = valWord;
              if (!valWord) targetState.opaqueWrite = true;
            } else if (WGET_LOG_FLAGS.has(flagName)) {
              if (!valWord) targetState.opaqueWrite = true;
              else if (valWord.value !== '-') recordWriteWord(valWord, targetState);
            } else if (flagName === '--spider') {
              sawSpider = true;
            } else if (
              flagName === '--recursive'
              || flagName === '--mirror'
              || flagName === '--content-disposition'
              || flagName === '--input-file'
              || flagName === '--execute'
              || flagName === '--config'
            ) {
              sawRecursiveOrDynamicDest = true;
            }
            continue;
          }
          for (let cIdx = 1; cIdx < w.value.length; cIdx += 1) {
            const ch = w.value[cIdx]!;
            if (ch === 'O') {
              sawOutputDoc = true;
              const rem = w.value.slice(cIdx + 1);
              const valWord: ShellWord | undefined = rem.length > 0
                ? { raw: w.raw.slice(cIdx + 1), value: rem, built: w.built, substitutions: w.substitutions }
                : rest[idx + 1];
              if (rem.length === 0 && valWord) idx += 1;
              if (!valWord) targetState.opaqueWrite = true;
              else if (valWord.value !== '-') recordWriteWord(valWord, targetState);
              break;
            }
            if (ch === 'P') {
              const rem = w.value.slice(cIdx + 1);
              dirPrefixWord = rem.length > 0
                ? { raw: w.raw.slice(cIdx + 1), value: rem, built: w.built, substitutions: w.substitutions }
                : rest[idx + 1];
              if (rem.length === 0 && dirPrefixWord) idx += 1;
              if (!dirPrefixWord) targetState.opaqueWrite = true;
              break;
            }
            if (ch === 'o' || ch === 'a') {
              const rem = w.value.slice(cIdx + 1);
              const valWord: ShellWord | undefined = rem.length > 0
                ? { raw: w.raw.slice(cIdx + 1), value: rem, built: w.built, substitutions: w.substitutions }
                : rest[idx + 1];
              if (rem.length === 0 && valWord) idx += 1;
              if (!valWord) targetState.opaqueWrite = true;
              else if (valWord.value !== '-') recordWriteWord(valWord, targetState);
              break;
            }
            if (ch === 'r' || ch === 'm') {
              sawRecursiveOrDynamicDest = true;
              continue;
            }
            if (ch === 'i' || ch === 'e') {
              sawRecursiveOrDynamicDest = true;
              if (cIdx === w.value.length - 1 && idx + 1 < rest.length) idx += 1;
              break;
            }
            if (WGET_SHORT_VALUE_CHARS.has(ch)) {
              if (cIdx === w.value.length - 1 && idx + 1 < rest.length) idx += 1;
              break;
            }
          }
          continue;
        }
        urlWords.push(w);
      }
      if (!sawOutputDoc && !sawSpider) {
        if (sawRecursiveOrDynamicDest) {
          targetState.opaqueWrite = true;
        } else if (urlWords.length > 0) {
          let baseDir: string | undefined;
          if (!dirPrefixWord) {
            baseDir = targetState.cwdOpaque ? undefined : targetState.cwd;
          } else if (!dirPrefixWord.built && !dirPrefixWord.hasUnquotedGlob && !targetState.cwdOpaque) {
            const c = classifyShellPath(dirPrefixWord, homeDir);
            if (c.kind !== 'opaque-tilde' && !(c.kind === 'home' && targetState.homeMutated)) {
              baseDir = c.kind === 'home' || c.kind === 'absolute' ? c.resolved : resolve(targetState.cwd, c.value);
            }
          }
          if (!baseDir) {
            targetState.opaqueWrite = true;
          } else {
            for (const uw of urlWords) {
              if (uw.built || uw.hasUnquotedGlob || uw.hasUnquotedBrace || /[*?[{]/.test(uw.value)) {
                targetState.opaqueWrite = true;
                continue;
              }
              let fileName = '';
              try {
                const parsed = new URL(uw.value.includes('://') ? uw.value : `https://${uw.value}`);
                fileName = parsed.pathname.endsWith('/') ? 'index.html' : basename(parsed.pathname);
              } catch {
                fileName = '';
              }
              if (!fileName || fileName === '/' || fileName === '.' || fileName === '..') {
                targetState.opaqueWrite = true;
              } else {
                recordWritePathString(join(baseDir, fileName), targetState);
              }
            }
          }
        }
      }
      return;
    }
    if (prog === 'rsync') {
      const RSYNC_SHORT_VALUE_CHARS = new Set(['B', 'e', 'f', 'M', 'T', '@']);
      const RSYNC_LONG_VALUE_FLAGS = new Set([
        '--rsh', '--rsync-path', '--exclude', '--exclude-from', '--include', '--include-from', '--files-from',
        '--filter', '--compare-dest', '--copy-dest', '--link-dest', '--backup-dir', '--suffix', '--bwlimit',
        '--max-size', '--min-size', '--temp-dir', '--log-file', '--log-file-format', '--out-format',
        '--chmod', '--chown', '--usermap', '--groupmap', '--iconv', '--address', '--port', '--sockopts',
        '--password-file', '--timeout', '--contimeout', '--block-size', '--compress-level', '--skip-compress',
        '--modify-window', '--max-delete', '--partial-dir', '--info', '--debug', '--outbuf', '--remote-option',
        '--stop-after', '--stop-at', '--write-batch', '--only-write-batch', '--read-batch',
      ]);
      let afterDash = false;
      let isDryRun = false;
      let isRecursive = false;
      const positionals: ShellWord[] = [];
      for (let idx = 0; idx < rest.length; idx += 1) {
        const w = rest[idx]!;
        if (!afterDash && w.value === '--') { afterDash = true; continue; }
        if (!afterDash && w.value.startsWith('-') && w.value.length > 1) {
          if (w.built) {
            targetState.opaqueWrite = true;
            continue;
          }
          if (w.value.startsWith('--')) {
            const eq = w.value.indexOf('=');
            const flagName = eq > 0 ? w.value.slice(0, eq) : w.value;
            if (flagName === '--dry-run') {
              isDryRun = true;
            } else if (flagName === '--recursive' || flagName === '--archive' || flagName === '--relative') {
              isRecursive = true;
            } else if (flagName === '--write-batch' || flagName === '--only-write-batch' || flagName === '--log-file') {
              const valWord: ShellWord | undefined = eq > 0
                ? { raw: w.raw.slice(w.raw.indexOf('=') + 1), value: w.value.slice(eq + 1), built: w.built, substitutions: w.substitutions }
                : rest[idx + 1];
              if (eq < 0 && valWord) idx += 1;
              recordWriteWord(valWord, targetState);
            } else if (eq < 0 && RSYNC_LONG_VALUE_FLAGS.has(flagName) && idx + 1 < rest.length) {
              idx += 1;
            }
            continue;
          }
          for (let cIdx = 1; cIdx < w.value.length; cIdx += 1) {
            const ch = w.value[cIdx]!;
            if (ch === 'n') isDryRun = true;
            else if (ch === 'r' || ch === 'a' || ch === 'R') isRecursive = true;
            else if (RSYNC_SHORT_VALUE_CHARS.has(ch)) {
              if (cIdx === w.value.length - 1 && idx + 1 < rest.length) idx += 1;
              break;
            }
          }
          continue;
        }
        positionals.push(w);
      }
      if (!isDryRun && positionals.length >= 2) {
        const dest = positionals[positionals.length - 1]!;
        const isRemoteDest = !dest.built && /^(?:rsync:\/\/|[^/\s]+:)/.test(dest.value);
        if (!isRemoteDest) {
          recordWriteWord(dest, targetState);
          if (isRecursive) {
            targetState.opaqueWrite = true;
          } else if (!dest.built && !dest.hasUnquotedGlob && !targetState.cwdOpaque) {
            const classifiedDest = classifyShellPath(dest, homeDir);
            if (classifiedDest.kind !== 'opaque-tilde' && !(classifiedDest.kind === 'home' && targetState.homeMutated)) {
              const resolvedDest =
                classifiedDest.kind === 'home' || classifiedDest.kind === 'absolute'
                  ? classifiedDest.resolved
                  : resolve(targetState.cwd, classifiedDest.value);
              let destIsDir = dest.value.endsWith('/') || dest.value === '.' || dest.value === '..' || positionals.length > 2;
              if (!destIsDir) {
                try {
                  destIsDir = statSync(resolvedDest).isDirectory();
                } catch {
                  // ignore
                }
              }
              if (destIsDir) {
                for (const src of positionals.slice(0, -1)) {
                  if (src.built || src.hasUnquotedGlob || /[*?[{]/.test(src.value)) {
                    targetState.opaqueWrite = true;
                  } else {
                    const cleanSrc = src.value.replace(/\/+$/, '');
                    const colonAt = cleanSrc.lastIndexOf(':');
                    const srcPath = colonAt >= 0 && !cleanSrc.slice(0, colonAt).includes('/') ? cleanSrc.slice(colonAt + 1) : cleanSrc;
                    const base = basename(srcPath);
                    if (base && base !== '.' && base !== '..') {
                      recordWritePathString(join(resolvedDest, base), targetState);
                    } else {
                      targetState.opaqueWrite = true;
                    }
                  }
                }
              }
            }
          }
        }
      }
      return;
    }
    if (prog === 'sed' || prog === 'gsed') {
      let isInPlace = false;
      let sawScriptOpt = false;
      let afterDash = false;
      const scriptBodies: string[] = [];
      const positionals: ShellWord[] = [];
      for (let idx = 0; idx < rest.length; idx += 1) {
        const w = rest[idx]!;
        if (!afterDash && w.value === '--') { afterDash = true; continue; }
        if (!afterDash && w.value.startsWith('-') && w.value.length > 1) {
          if (w.built) {
            targetState.opaqueWrite = true;
            continue;
          }
          if (w.value === '--in-place' || w.value.startsWith('--in-place=')) {
            isInPlace = true;
            continue;
          }
          if (w.value.startsWith('--')) {
            const eq = w.value.indexOf('=');
            const flag = eq > 0 ? w.value.slice(0, eq) : w.value;
            const isExpOpt = flag.length >= 3 && '--expression'.startsWith(flag);
            const isFileOpt = flag.length >= 3 && '--file'.startsWith(flag);
            const isInPlaceOpt = flag.length >= 4 && '--in-place'.startsWith(flag);
            if (isInPlaceOpt) {
              isInPlace = true;
              continue;
            }
            if (isExpOpt || isFileOpt) {
              sawScriptOpt = true;
              if (isFileOpt) {
                targetState.opaqueWrite = true;
                if (eq < 0 && idx + 1 < rest.length) idx += 1;
              } else if (eq > 0) {
                scriptBodies.push(w.value.slice(eq + 1));
              } else {
                const nextWord = rest[idx + 1];
                if (nextWord) scriptBodies.push(nextWord.value);
                if (idx + 1 < rest.length) idx += 1;
              }
              continue;
            }
            continue;
          }
          if (!w.value.startsWith('--')) {
            for (let j = 1; j < w.value.length; j += 1) {
              const ch = w.value[j]!;
              if (ch === 'i') {
                isInPlace = true;
                break;
              }
              if (ch === 'e' || ch === 'f') {
                sawScriptOpt = true;
                const attached = w.value.slice(j + 1);
                if (ch === 'f') {
                  targetState.opaqueWrite = true;
                } else if (attached.length > 0) {
                  scriptBodies.push(attached);
                } else if (idx + 1 < rest.length) {
                  scriptBodies.push(rest[idx + 1]!.value);
                }
                if (j === w.value.length - 1 && idx + 1 < rest.length) idx += 1;
                break;
              }
            }
          }
          continue;
        }
        positionals.push(w);
      }
      if (!sawScriptOpt && positionals.length > 0) {
        scriptBodies.push(positionals[0]!.value);
      }
      // GNU sed `e` / `s///e` executes arbitrary shell commands and `w`/`W` writes arbitrary files.
      // Join `-e` fragments with `\n` (matching GNU sed) so multi-`-e` backslash continuations are caught.
      if (scriptBodies.length > 0 && hasSedExecOrWriteCommand(scriptBodies.join('\n'))) {
        targetState.opaqueWrite = true;
      }
      if (isInPlace) {
        const fileOperands = sawScriptOpt ? positionals : positionals.slice(1);
        for (const f of fileOperands) {
          recordWriteWord(f, targetState);
        }
      }
      return;
    }
    if (prog === 'sort') {
      const SORT_SHORT_VALUE_CHARS = new Set(['k', 't', 'T', 'S', 'o']);
      const SORT_LONG_VALUE_FLAGS = new Set([
        '--key', '--field-separator', '--temporary-directory', '--buffer-size', '--output',
        '--batch-size', '--compress-program', '--files0-from', '--parallel', '--random-source', '--sort',
      ]);
      let afterDash = false;
      for (let idx = 0; idx < rest.length; idx += 1) {
        const w = rest[idx]!;
        if (!afterDash && w.value === '--') { afterDash = true; continue; }
        if (!afterDash && w.value.startsWith('-') && w.value.length > 1) {
          if (w.built) {
            targetState.opaqueWrite = true;
            continue;
          }
          if (w.value === '-o' || w.value === '--output') {
            recordWriteWord(rest[idx + 1], targetState);
            if (idx + 1 < rest.length) idx += 1;
            continue;
          }
          if (w.value.startsWith('--output=')) {
            const rawEq = w.raw.indexOf('=');
            recordWriteWord(
              {
                raw: rawEq >= 0 ? w.raw.slice(rawEq + 1) : w.value.slice('--output='.length),
                value: w.value.slice('--output='.length),
                built: w.built,
                substitutions: w.substitutions,
              },
              targetState,
            );
            continue;
          }
          if (w.value.startsWith('--')) {
            if (!w.value.includes('=') && SORT_LONG_VALUE_FLAGS.has(w.value) && idx + 1 < rest.length) {
              idx += 1;
            }
            continue;
          }
          for (let cIdx = 1; cIdx < w.value.length; cIdx += 1) {
            const ch = w.value[cIdx]!;
            if (ch === 'o') {
              const attached = w.value.slice(cIdx + 1);
              if (attached.length > 0) {
                recordWriteWord(
                  { raw: w.raw.slice(cIdx + 1), value: attached, built: w.built, substitutions: w.substitutions },
                  targetState,
                );
              } else {
                recordWriteWord(rest[idx + 1], targetState);
                if (idx + 1 < rest.length) idx += 1;
              }
              break;
            }
            if (SORT_SHORT_VALUE_CHARS.has(ch)) {
              if (cIdx === w.value.length - 1 && idx + 1 < rest.length) idx += 1;
              break;
            }
          }
        }
      }
      return;
    }
    if (prog === 'sponge') {
      let afterDash = false;
      for (const w of rest) {
        if (!afterDash && w.value === '--') { afterDash = true; continue; }
        if (!afterDash && w.value.startsWith('-') && w.value.length > 1) {
          if (w.built) targetState.opaqueWrite = true;
          continue;
        }
        recordWriteWord(w, targetState);
      }
      return;
    }
    if (prog === 'tar' || prog === 'gtar' || prog === 'bsdtar') {
      const first = rest[0];
      if (
        rest.some((w) => w.built)
        || (first && !first.value.startsWith('-') && first.value.includes('x'))
        || rest.some((w) => w.value === '--extract' || w.value === '--get' || (w.value.startsWith('-') && !w.value.startsWith('--') && w.value.includes('x')))
      ) {
        targetState.opaqueWrite = true;
      }
      return;
    }
    if (prog === 'unzip') {
      const UNZIP_VALUE_FLAGS = new Set(['-d', '-P', '-O', '-I']);
      let isReadOnlyUnzip = false;
      for (let idx = 0; idx < rest.length; idx += 1) {
        const w = rest[idx]!;
        if (w.built) {
          isReadOnlyUnzip = false;
          break;
        }
        if (w.value === '--' || !w.value.startsWith('-') || w.value === '-') {
          // Options after the archive operand (e.g. `-x -l`) are exclusion/member specs, NOT unzip mode flags.
          break;
        }
        if (UNZIP_VALUE_FLAGS.has(w.value)) {
          idx += 1;
          continue;
        }
        if (w.value === '-l' || w.value === '-t' || w.value === '-v' || w.value === '-p' || w.value === '-Z') {
          isReadOnlyUnzip = true;
        } else if (!w.value.startsWith('--') && w.value.length > 2) {
          for (let cIdx = 1; cIdx < w.value.length; cIdx += 1) {
            const ch = w.value[cIdx]!;
            if (ch === 'd' || ch === 'P' || ch === 'O' || ch === 'I') {
              if (cIdx === w.value.length - 1) idx += 1;
              break;
            }
            if (ch === 'l' || ch === 't' || ch === 'v' || ch === 'p' || ch === 'Z') {
              isReadOnlyUnzip = true;
            }
          }
        }
      }
      if (!isReadOnlyUnzip) {
        targetState.opaqueWrite = true;
      }
      return;
    }
    if (prog === 'patch') {
      const PATCH_SHORT_VALUE_CHARS = new Set(['p', 'F', 'i', 'o', 'r', 'D', 'B', 'Y', 'z', 'V', 'd', 'g']);
      const PATCH_LONG_VALUE_FLAGS = new Set([
        '--strip', '--fuzz', '--input', '--output', '--reject-file', '--ifdef', '--prefix',
        '--basename-prefix', '--suffix', '--version-control', '--directory', '--get',
        '--reject-format', '--quoting-style', '--read-only',
      ]);
      let isDryRun = false;
      for (let idx = 0; idx < rest.length; idx += 1) {
        const w = rest[idx]!;
        if (w.value === '--') break;
        if (w.built) {
          isDryRun = false;
          break;
        }
        if (!w.value.startsWith('-') || w.value === '-') continue;
        if (w.value === '--dry-run' || w.value === '-C') {
          isDryRun = true;
          continue;
        }
        if (w.value.startsWith('--')) {
          if (!w.value.includes('=') && PATCH_LONG_VALUE_FLAGS.has(w.value)) {
            idx += 1;
          }
          continue;
        }
        for (let cIdx = 1; cIdx < w.value.length; cIdx += 1) {
          const ch = w.value[cIdx]!;
          if (ch === 'C') {
            isDryRun = true;
            continue;
          }
          if (PATCH_SHORT_VALUE_CHARS.has(ch)) {
            if (cIdx === w.value.length - 1) idx += 1;
            break;
          }
        }
      }
      if (!isDryRun) {
        targetState.opaqueWrite = true;
      }
      return;
    }
    if (prog === 'socat') {
      const { addresses, writeFiles } = parseSocatCliArgs(rest);
      for (const wf of writeFiles) {
        recordWriteWord(
          {
            raw: wf.path,
            value: wf.path,
            built: wf.source.built,
            substitutions: wf.source.substitutions,
          },
          targetState,
        );
      }
      for (const w of addresses) {
        if (w.built) {
          targetState.opaqueWrite = true;
          continue;
        }
        for (const segment of splitSocatDualAddresses(w.value)) {
          const parsed = splitSocatAddressKeywordAndRest(segment);
          if (
            parsed
            && (parsed.keyword === 'OPEN' || parsed.keyword === 'CREATE' || parsed.keyword === 'GOPEN' || parsed.keyword === 'FILE')
          ) {
            const { param } = splitSocatAddressParamAndOptions(parsed.rest);
            const unquotedPath = unquoteSocatArg(param);
            if (unquotedPath.length > 0) {
              recordWriteWord(
                { raw: unquotedPath, value: unquotedPath, built: w.built, substitutions: w.substitutions },
                targetState,
              );
            }
          }
        }
      }
      return;
    }
    if (prog === 'git') {
      const GIT_GLOBAL_VALS = new Set([
        '-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--attr-source', '--super-prefix',
      ]);
      const GIT_WRITE_SUBCMDS = new Set([
        'apply', 'checkout', 'restore', 'reset', 'switch', 'merge', 'rebase', 'cherry-pick',
        'stash', 'pull', 'am', 'revert', 'clean', 'rm', 'mv', 'submodule',
      ]);
      let gi = 0;
      while (gi < rest.length) {
        const w = rest[gi]!;
        if (w.built) {
          targetState.opaqueWrite = true;
          return;
        }
        if (w.value === '--') { gi += 1; break; }
        if (!w.value.startsWith('-') || w.value === '-') break;
        if (!w.value.includes('=') && GIT_GLOBAL_VALS.has(w.value)) {
          gi += 2;
          continue;
        }
        gi += 1;
      }
      const sub = rest[gi];
      if (sub && (sub.built || GIT_WRITE_SUBCMDS.has(sub.value))) {
        targetState.opaqueWrite = true;
      }
      return;
    }
    if (prog === 'link') {
      const positionals = rest.filter((w) => !w.value.startsWith('-'));
      if (positionals.length >= 2) {
        recordWriteWord(positionals[1], targetState);
      } else {
        targetState.opaqueWrite = true;
      }
      return;
    }
    if (prog === 'gawk' || prog === 'awk' || prog === 'mawk' || prog === 'nawk') {
      const AWK_OTHER_VAL_SHORTS = new Set(['F', 'v', 'W']);
      const AWK_OTHER_VAL_LONGS = new Set(['--field-separator', '--assign', '--debug', '--dump-variables', '--pretty-print', '--profile']);
      let sawMainSourceFlag = false;
      const inlinePrograms: string[] = [];
      let afterDash = false;
      for (let idx = 0; idx < rest.length; idx += 1) {
        const w = rest[idx]!;
        if (!afterDash && w.value === '--') { afterDash = true; continue; }
        if (w.built) {
          targetState.opaqueWrite = true;
          return;
        }
        if (!afterDash && w.value.startsWith('-') && w.value.length > 1) {
          if (w.value.startsWith('--')) {
            const eq = w.value.indexOf('=');
            const flag = eq > 0 ? w.value.slice(0, eq) : w.value;
            if (
              (flag.length >= 3 && '--include'.startsWith(flag))
              || (flag.length >= 3 && '--file'.startsWith(flag))
              || (flag.length >= 3 && '--exec'.startsWith(flag))
              || (flag.length >= 3 && '--load'.startsWith(flag))
            ) {
              targetState.opaqueWrite = true;
              return;
            }
            if (flag.length >= 3 && '--source'.startsWith(flag)) {
              sawMainSourceFlag = true;
              if (eq > 0) inlinePrograms.push(w.value.slice(eq + 1));
              else if (idx + 1 < rest.length) {
                inlinePrograms.push(rest[idx + 1]!.value);
                idx += 1;
              }
              continue;
            }
            if (eq < 0 && AWK_OTHER_VAL_LONGS.has(flag) && idx + 1 < rest.length) {
              idx += 1;
            }
            continue;
          }
          for (let cIdx = 1; cIdx < w.value.length; cIdx += 1) {
            const ch = w.value[cIdx]!;
            if (ch === 'i' || ch === 'f' || ch === 'E' || ch === 'l') {
              targetState.opaqueWrite = true;
              return;
            }
            if (ch === 'e') {
              sawMainSourceFlag = true;
              const rem = w.value.slice(cIdx + 1);
              if (rem.length > 0) inlinePrograms.push(rem);
              else if (idx + 1 < rest.length) {
                inlinePrograms.push(rest[idx + 1]!.value);
                idx += 1;
              }
              break;
            }
            if (AWK_OTHER_VAL_SHORTS.has(ch)) {
              if (cIdx === w.value.length - 1 && idx + 1 < rest.length) idx += 1;
              break;
            }
          }
          continue;
        }
        if (!sawMainSourceFlag) {
          sawMainSourceFlag = true;
          inlinePrograms.push(w.value);
        }
      }
      for (const snippet of inlinePrograms) {
        if (snippet.includes('>') || snippet.includes('|') || /\bsystem\s*\(/.test(snippet)) {
          targetState.opaqueWrite = true;
          return;
        }
      }
      return;
    }
    if (prog === '7z' || prog === '7za' || prog === '7zr' || prog === 'unrar' || prog === 'rar') {
      const first = rest[0];
      if (!first || first.built || (first.value !== 'l' && first.value !== 't')) {
        targetState.opaqueWrite = true;
      }
      return;
    }
    if (
      prog === 'gunzip'
      || prog === 'bunzip2'
      || prog === 'unxz'
      || prog === 'unzstd'
      || prog === 'unlz4'
      || prog === 'cpio'
      || prog === 'ar'
      || prog === 'pax'
      || prog === 'shar'
      || prog === 'split'
      || prog === 'csplit'
      || prog === 'ed'
      || prog === 'ex'
      || prog === 'red'
    ) {
      targetState.opaqueWrite = true;
      return;
    }
    if (prog === 'gzip' || prog === 'bzip2' || prog === 'xz' || prog === 'zstd' || prog === 'lz4') {
      const isReadOnly = rest.some(
        (w) => !w.built && (w.value === '-c' || w.value === '--stdout' || w.value === '--to-stdout' || w.value === '-t' || w.value === '--test' || w.value === '-l' || w.value === '--list'),
      );
      if (!isReadOnly) {
        targetState.opaqueWrite = true;
      }
      return;
    }
    if (prog === 'truncate') {
      let afterDash = false;
      for (let idx = 0; idx < rest.length; idx += 1) {
        const w = rest[idx]!;
        if (!afterDash && w.value === '--') { afterDash = true; continue; }
        if (!afterDash && w.value.startsWith('-') && w.value.length > 1) {
          if (w.built) { targetState.opaqueWrite = true; continue; }
          if (w.value === '-s' || w.value === '--size' || w.value === '-r' || w.value === '--reference') {
            idx += 1;
          }
          continue;
        }
        recordWriteWord(w, targetState);
      }
      return;
    }
  };

  const applyEnvAssignments = (
    assignments: readonly ShellWord[],
    targetState: WalkState,
    depth = 0,
    exportAssigned = false,
    isNamerefDeclaration = false,
  ): void => {
    for (const a of assignments) {
      const eq = findAssignmentEquals(a.value);
      const rawEq = findAssignmentEquals(a.raw);
      if (eq <= 0) {
        scanArraySubscripts(a.value, a.raw, targetState, depth);
        // Dynamic `export "$X"` / `declare "$X"` could assign `CDPATH`, `HOME`, `DIRSTACK`, `PATH`, or `BASH_ENV`.
        if (a.built) {
          markDynamicVarMutation(targetState);
        }
        continue;
      }
      // Support `VAR=val`, `VAR+=val`, and array-element `VAR[idx]=val` / `VAR[idx]+=val`.
      const rawName = a.value.slice(0, eq).replace(/\+$/, '');
      const rawLhs = rawEq >= 0 ? a.raw.slice(0, rawEq).replace(/\+$/, '') : a.raw;
      const val = a.value.slice(eq + 1);
      // Bash exported function via environment (`env 'BASH_FUNC_ls%%=() { ... }' bash -c ls`):
      // mark child cwd/functions opaque and walk the injected function body.
      if (/^BASH_FUNC_.+%%$/.test(rawName) || rawName.startsWith('BASH_FUNC_')) {
        targetState.exportedFunctions = true;
        targetState.cwdOpaque = true;
        targetState.cwdBuiltinsOpaque = true;
        targetState.mutations += 1;
        const fnBody = val.replace(/^\(\)\s*/, '').trim();
        if (fnBody) {
          const fnState = cloneWalkState(targetState);
          walkText(fnBody, fnState, depth + 1);
          mergeFilesystemWrites(targetState, fnState);
        }
        continue;
      }
      scanArraySubscripts(rawName, rawLhs, targetState, depth);
      // Compound array literal `a=([expr]=val)` / `a+=([expr]=val)`: Bash evaluates `[expr]` in arithmetic
      // context after quote removal (single quotes do not suppress `$(...)` or variable indirection).
      const rawRhs = rawEq >= 0 ? a.raw.slice(rawEq + 1) : val;
      if (rawRhs.trim().startsWith('(')) {
        for (const sub of extractCompoundArraySubscripts(rawRhs)) {
          inspectArithmeticExpr(sub, targetState, depth);
          if (sub.includes('$') || sub.includes('`')) {
            markDynamicVarMutation(targetState);
            noteUnread(`Dynamic compound array subscript in "${a.value.slice(0, 80)}"`);
          }
        }
      }
      const name = stripArraySubscript(rawName);
      // Dynamic LHS (`export "$V=$ws"`, `export "$V=1"`) cannot be statically identified -> mark conservatively.
      if (a.built && !name) {
        markDynamicVarMutation(targetState);
        continue;
      }
      if (!isNamerefDeclaration && name && targetState.namerefs.has(name)) {
        scanArraySubscripts(val, rawRhs, targetState, depth);
        markDynamicVarMutation(targetState);
        noteUnread(`Assignment to nameref variable "${name}"`);
      }
      if (name) {
        targetState.envRevision += 1;
        if (exportAssigned || targetState.allexport) {
          targetState.exportedVars.add(name);
        }
        if (isNamerefDeclaration) {
          // A `declare -n ref=TARGET` binding points `ref` at `TARGET` rather than storing a scalar value;
          // keep `ref` opaque so subsequent `$ref` / `(( ref ))` / `${!ref}` never treat `TARGET` as its value.
          targetState.varValues.delete(name);
          targetState.opaqueVars.add(name);
        } else {
        const isArrayElement = rawName.includes('[');
        const isCompoundArrayLiteral = rawRhs.trim().startsWith('(');
        const isAppend = a.value.slice(0, eq).endsWith('+');
        let trackedVal = val;
        let builtRemainsOpaque = isCompoundArrayLiteral;
        if (a.built) {
          if (a.substitutions.length > 0 || (a.currentShellSubstitutions?.length ?? 0) > 0) {
            builtRemainsOpaque = true;
          }
          trackedVal = val.replace(/\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g, (match, bVar?: string, sVar?: string) => {
            const ref = bVar ?? sVar ?? '';
            if (targetState.opaqueVars.has(ref)) {
              builtRemainsOpaque = true;
            }
            const resolvedRef = targetState.varValues.get(ref);
            if (resolvedRef === undefined) {
              builtRemainsOpaque = true;
              return match;
            }
            return resolvedRef;
          });
          if (trackedVal.includes('$') || trackedVal.includes('`')) {
            builtRemainsOpaque = true;
          }
        }
        const caseAttr = !isCompoundArrayLiteral ? targetState.varCaseAttrs.get(name) : undefined;
        if (caseAttr) {
          trackedVal = applyShellCaseAttr(trackedVal, caseAttr)[0] ?? trackedVal;
        }
        if (isArrayElement || isAppend) {
          const prev = targetState.varValues.get(name) ?? '';
          if (isArrayElement) {
            trackedVal = prev ? `${prev}\n${trackedVal}` : trackedVal;
          } else {
            trackedVal = `${prev}${trackedVal}`;
          }
        }
        if (trackedVal.length > MAX_TRACKED_VAR_VALUE_CHARS) {
          targetState.opaqueVars.add(name);
          if (targetState.varValues.size < MAX_TRACKED_VARS || targetState.varValues.has(name)) {
            targetState.varValues.set(name, trackedVal.slice(0, MAX_TRACKED_VAR_VALUE_CHARS));
          } else {
            targetState.varTrackingOverflowed = true;
          }
        } else if (targetState.varValues.size < MAX_TRACKED_VARS || targetState.varValues.has(name)) {
          targetState.varValues.set(name, trackedVal);
          if (builtRemainsOpaque) {
            targetState.opaqueVars.add(name);
          } else if (!isArrayElement && !isAppend) {
            // Only a full scalar overwrite with a known literal clears prior `opaqueVars` taint;
            // array-element (`arr[1]=0`) and append (`x+=0`) assignments preserve prior taint!
            targetState.opaqueVars.delete(name);
          }
        } else {
          targetState.varTrackingOverflowed = true;
          targetState.opaqueVars.add(name);
        }
        }
      }
      if (name && targetState.integers.has(name)) {
        inspectArithmeticExpr(val, targetState, depth);
        if (a.built && (rawEq < 0 || rawRhs.includes('$') || rawRhs.includes('`') || a.substitutions.length > 0)) {
          markDynamicVarMutation(targetState);
          noteUnread(`Dynamic arithmetic assignment to integer variable "${name}"`);
        }
      }
      if (name === 'CDPATH') {
        const isEmptyArray = val.trim() === '()' && !a.built && !a.value.slice(0, eq).endsWith('+');
        targetState.cdpathSet = !isEmptyArray && (val.length > 0 || a.built || a.value.slice(0, eq).endsWith('+'));
        targetState.mutations += 1;
      } else if (name === 'HOME') {
        targetState.homeMutated = true;
        targetState.mutations += 1;
      } else if (name === 'DIRSTACK') {
        markOpaqueControlFlow(targetState);
        targetState.mutations += 1;
      } else if (name === 'PATH') {
        targetState.pathMutated = true;
        targetState.mutations += 1;
      } else if (name === 'BASH_ENV' || name === 'ENV') {
        if (val.length > 0 || a.built) {
          targetState.bashEnvWords.push({
            raw: rawEq >= 0 ? a.raw.slice(rawEq + 1) : val,
            value: val,
            built: a.built,
            substitutions: a.substitutions,
          });
          targetState.mutations += 1;
        }
      } else if (name === 'ZDOTDIR') {
        if (val.length > 0 || a.built) {
          targetState.zdotdirWords.push({
            raw: rawEq >= 0 ? a.raw.slice(rawEq + 1) : val,
            value: val,
            built: a.built,
            substitutions: a.substitutions,
          });
          targetState.mutations += 1;
        }
      } else if (name === 'SHELLOPTS') {
        if (a.built || /(?:^|:)xtrace(?::|$)/.test(val)) {
          targetState.xtraceEnabled = true;
          targetState.mutations += 1;
          ctx.inspectPs4IfXtrace(targetState, depth);
        }
      } else if (name === 'PS4') {
        ctx.inspectPs4IfXtrace(targetState, depth);
      }
    }
  };

  const applyDirectoryChange = (
    state: WalkState,
    target: ShellWord,
    isInlineFlagValue = false,
    honorCdpath = false,
    physical = true,
  ): void => {
    state.mutations += 1;
    if (state.exitedEarly || state.cwdBuiltinsOpaque) {
      // Unreachable/conditional `cd` after `return`/`break`/`continue`/`exit` or uncertain `cd()` override
      // must NEVER overwrite `state.cwd` or clear `state.cwdOpaque`.
      state.cwdOpaque = true;
      return;
    }
    if (
      target.built
      || target.hasUnquotedGlob
      || target.hasUnquotedBrace
      || target.value === '-'
      || target.value.length === 0
    ) {
      state.cwdOpaque = true;
      return;
    }
    if (isInlineFlagValue && target.raw.startsWith('~')) {
      // `--chdir=~...` / `-C~...` tilde behavior varies by shell/tool; treat conservatively as opaque.
      state.cwdOpaque = true;
      return;
    }
    const classified = classifyShellPath(target, homeDir);
    if (classified.kind === 'opaque-tilde') {
      state.cwdOpaque = true;
      return;
    }
    if (classified.kind === 'home') {
      if (state.homeMutated) {
        state.cwdOpaque = true;
        return;
      }
      const logicalDest = target.raw === '~' ? homeDir : resolve(homeDir, target.value.slice(2));
      const physicalDest = classified.resolved;
      if (!physical) {
        const physicalOfLogical = resolvePathFollowSymlinks('/', logicalDest);
        if (physicalOfLogical !== physicalDest) {
          state.cwd = physicalOfLogical;
          state.logicalCwd = logicalDest;
          state.cwdOpaque = true;
          return;
        }
        state.cwd = physicalDest;
        state.logicalCwd = logicalDest;
        state.cwdOpaque = false;
        return;
      }
      state.cwd = physicalDest;
      state.logicalCwd = physicalDest;
      state.cwdOpaque = false;
      return;
    }
    if (classified.kind === 'absolute') {
      const logicalDest = resolve('/', target.value);
      const physicalDest = classified.resolved;
      if (!physical) {
        const physicalOfLogical = resolvePathFollowSymlinks('/', logicalDest);
        if (physicalOfLogical !== physicalDest) {
          state.cwd = physicalOfLogical;
          state.logicalCwd = logicalDest;
          state.cwdOpaque = true;
          return;
        }
        state.cwd = physicalDest;
        state.logicalCwd = logicalDest;
        state.cwdOpaque = false;
        return;
      }
      state.cwd = physicalDest;
      state.logicalCwd = physicalDest;
      state.cwdOpaque = false;
      return;
    }
    // Relative target: when `CDPATH` is set, non-dot relative `cd` targets search `CDPATH` first!
    if (
      honorCdpath
      && state.cdpathSet
      && classified.value !== '.'
      && classified.value !== '..'
      && !classified.value.startsWith('./')
      && !classified.value.startsWith('../')
    ) {
      state.cwdOpaque = true;
      return;
    }
    // Only advance concrete `cwd` if `cwd` is known; never clear `cwdOpaque`.
    if (!state.cwdOpaque) {
      const physicalDest = resolvePathFollowSymlinks(state.cwd, classified.value);
      if (!physical) {
        const logicalDest = resolve(state.logicalCwd, classified.value);
        const physicalOfLogical = resolvePathFollowSymlinks('/', logicalDest);
        if (physicalOfLogical !== physicalDest) {
          state.cwd = physicalOfLogical;
          state.logicalCwd = logicalDest;
          state.cwdOpaque = true;
          return;
        }
        state.cwd = physicalDest;
        state.logicalCwd = logicalDest;
      } else {
        state.cwd = physicalDest;
        state.logicalCwd = physicalDest;
      }
    }
  };

  const inspectScriptFile = (
    word: ShellWord,
    state: WalkState,
    depth: number,
    propagateCwd = false,
    pipedStdin = false,
    forceShell = false,
    forcedLanguage?: string,
  ): void => {
    if (word.built || word.hasUnquotedGlob || word.hasUnquotedBrace) {
      noteUnread(`Dynamic shell script path "${word.value}" is built at runtime`);
      if (propagateCwd) { markOpaqueControlFlow(state); state.mutations += 1; }
      return;
    }
    if (!readScripts) {
      if (propagateCwd) { markOpaqueControlFlow(state); state.mutations += 1; }
      return;
    }
    const classified = classifyShellPath(word, homeDir);
    if (classified.kind === 'opaque-tilde') {
      noteUnread(`Opaque tilde script path "${classified.raw}" cannot be statically resolved`);
      if (propagateCwd) { markOpaqueControlFlow(state); state.mutations += 1; }
      return;
    }
    if (classified.kind === 'home' && state.homeMutated) {
      noteUnread(`Tilde script path "${word.value}" after HOME mutation`);
      if (propagateCwd) { markOpaqueControlFlow(state); state.mutations += 1; }
      return;
    }
    if (classified.kind === 'relative' && state.cwdOpaque) {
      noteUnread(`Relative script "${word.value}" after opaque directory change`);
      if (propagateCwd) { markOpaqueControlFlow(state); state.mutations += 1; }
      return;
    }
    const resolved =
      classified.kind === 'home' || classified.kind === 'absolute'
        ? classified.resolved
        : resolvePathFollowSymlinks(state.cwd, classified.value);
    if (state.opaqueWrite) {
      noteUnread(`Script "${word.value}" executed after opaque file write in the same command`);
      if (propagateCwd) { markOpaqueControlFlow(state); state.mutations += 1; }
      return;
    }
    let realResolved = resolved;
    try {
      realResolved = resolvePathThroughSymlinks(resolved);
    } catch {
      // keep lexical path if not yet resolvable
    }
    if (state.writtenPaths.has(resolved) || state.writtenPaths.has(realResolved)) {
      noteUnread(`Script "${word.value}" was modified earlier in the same command`);
      if (propagateCwd) { markOpaqueControlFlow(state); state.mutations += 1; }
      return;
    }
    if (ctx.totalScriptReads >= 64) {
      if (propagateCwd) { markOpaqueControlFlow(state); state.mutations += 1; }
      noteTooDeep(`Local script inspection cap (64) reached at "${resolved}"`);
      return;
    }
    if (propagateCwd) {
      // Sourced files (`.` / `source`) MUST re-execute on every sequential invocation (e.g. after a subshell)
      // to propagate `cwd` changes; guard only against active cyclic recursion!
      if (activeScripts.has(resolved)) {
        markOpaqueControlFlow(state);
        state.mutations += 1;
        return;
      }
    } else {
      const visitKey = `${resolved}\0${state.cwd}\0${state.cwdOpaque ? '1' : '0'}\0${pipedStdin ? '1' : '0'}\0${state.mutations}\0${state.envRevision}\0${forceShell ? '1' : '0'}\0${forcedLanguage ?? ''}`;
      if (visitedScripts.has(visitKey)) return;
      visitedScripts.add(visitKey);
    }
    ctx.totalScriptReads += 1;
    const readRes = readLocalScriptBounded(resolved, maxScriptBytes);
    if (!readRes.ok) {
      if (propagateCwd) { markOpaqueControlFlow(state); state.mutations += 1; }
      if (readRes.tooLarge !== undefined) {
        ctx.scriptTooLarge = true;
        visitor?.onScriptTooLarge?.(resolved, readRes.tooLarge);
      } else if (readRes.isBinary) {
        if (propagateCwd || forceShell || forcedLanguage !== undefined) {
          noteUnread(readRes.reason);
        } else if (!binaryExecutables.includes(resolved)) {
          binaryExecutables.push(resolved);
        }
      } else {
        noteUnread(readRes.reason);
      }
      return;
    }
    // `source`/`.` and shell interpreter invocations (`sh`/`bash`/`--rcfile`) ALWAYS execute the file as shell commands regardless of extension (`.py`, `.js`, `.ts`, etc.).
    const lang = propagateCwd || forceShell
      ? 'shell'
      : (forcedLanguage ?? detectScriptLanguage(resolved, readRes.content));
    if (lang === 'shell') {
      activeScripts.add(resolved);
      try {
        const prevExited = state.exitedEarly;
        const scriptChild = propagateCwd ? state : cloneChildProcessState(state);
        walkText(readRes.content, scriptChild, depth + 1, pipedStdin);
        if (!propagateCwd) {
          mergeFilesystemWrites(state, scriptChild);
        } else {
          state.exitedEarly = prevExited;
        }
      } finally {
        activeScripts.delete(resolved);
      }
    } else {
      visitor?.onCode?.({ language: lang, code: readRes.content, path: resolved });
    }
  };

  return {
    hasDynamicArithmeticAssignment,
    recordArithmeticAssignments,
    inspectArithmeticExpr,
    collectAllNodeWords,
    scanArraySubscripts,
    recordWriteWord,
    recordWriteRedirects,
    recordFileWritingProgram,
    applyEnvAssignments,
    applyDirectoryChange,
    inspectScriptFile,
  };
}
