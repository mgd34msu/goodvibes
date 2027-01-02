import { accessSync, closeSync, constants, existsSync, lstatSync, openSync, readlinkSync, readSync, statSync } from 'node:fs';
import { firstChars } from '@goodvibes/contracts';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { isCaseInsensitivePlatform, resolvePathThroughSymlinks as throughSymlinks, withSlashes } from '@goodvibes/sandbox';
import {
  DOES_TOO_MUCH,
  fileChangedBefore,
  fileMayChangeBefore,
  fileUnchecked,
  folderUnknown,
  isNotClosed,
  isTooBig,
  isTooMuch,
  leadsNowhereKnown,
  NESTED_TOO_DEEP,
  onlyWhenRun,
} from '../command-reasons.ts';
import {
  collectFetchSameCommandWrites,
  matchesBoolLongOpt,
  matchesLongOpt,
  matchLongOpt,
  type FetchArgWordLike,
  type FetchWriteSink,
} from './fetch-write-flags.ts';
import {
  canDynamicWordBeFlag,
  GIT_READONLY_SAFE_BOOL_LONG_FLAGS,
  GIT_READONLY_SAFE_BOOL_SHORT_CHARS,
  PATCH_ALL_SHORT_VALUE_CHARS,
  PATCH_LONG_VALUE_SPECS,
  PATCH_SAFE_BOOL_LONG_FLAGS,
  PATCH_SAFE_BOOL_SHORT_CHARS,
  SORT_LONG_VALUE_FLAGS,
  SORT_SAFE_BOOL_LONG_FLAGS,
  SORT_SAFE_BOOL_SHORT_CHARS,
  SORT_SHORT_VALUE_CHARS,
} from './option-flag-specs.ts';
import type { ShellNode, ShellRedirect } from './parser.ts';
import { isThere, lookAtDisk } from './disk-lookups.ts';
import { remembered } from './judgment-cache.ts';
import { withTemporaryFolders } from './temporary-folder.ts';
import {
  extractCompoundArraySubscripts,
  extractEmbeddedSubstitutions,
  REDIRECT_FD_PREFIX_RE,
  stripRedirectFdPrefix,
  type ShellWord,
} from './tokenizer.ts';
import { CONTAINER_BUILD_RUNTIMES, extractContainerBuildWriteTargets } from './container-build-flags.ts';
import { extractNetworkExecWriteTargets } from './walk-network-exec.ts';
import {
  applyShellCaseAttr,
  cloneChildProcessState,
  cloneForSubshell,
  cloneWalkState,
  FIND_TWO_ARG_PREDICATES,
  findAssignmentEquals,
  isFindOneArgPredicate,
  markDynamicVarMutation,
  markOpaqueControlFlow,
  MAX_TRACKED_VAR_VALUE_CHARS,
  MAX_TRACKED_VARS,
  mergeFilesystemWrites,
  stripArraySubscript,
  untilLeft,
  type WalkContext,
  type WalkState,
} from './walk-types.ts';

/** To parse so many characters of a script takes about as long as one step through it. */
const CHARS_A_STEP = 25;

const MAX_SYMLINK_HOPS = 40;
/** Nothing with a longer path or name can be there. */
const MAX_PATH_CHARS = 4096;
const MAX_NAME_CHARS = 255;

/**
 * Resolve `rawPath` relative to `baseDir` by following symlinks component-by-component
 * BEFORE applying `..` (matching POSIX kernel path resolution), so `/workspace/link/..`
 * where `link -> /home/user/docs` resolves to `/home/user` instead of lexically collapsing
 * to `/workspace`. Also follows dangling symlinks via `readlinkSync`.
 */
export function resolvePathFollowSymlinks(baseDir: string, rawPath: string): string {
  return remembered(`followed from ${baseDir}`, rawPath, () => followSymlinks(baseDir, rawPath));
}

const lookForLink = lookAtDisk('link at', (path) => {
  try {
    const found = lstatSync(path, { throwIfNoEntry: false });
    return !found ? null : found.isSymbolicLink() ? withSlashes(readlinkSync(path)) : false;
  } catch {
    return null;
  }
});

/** Where the link leads that stands there. False: something else does. Null: nothing, or it can't be looked at, and then nothing below it can. */
function linkAt(path: string): string | false | null {
  if (path.length > MAX_PATH_CHARS || path.length - path.lastIndexOf('/') > MAX_NAME_CHARS + 1) return null;
  return lookForLink(path);
}

function followSymlinks(baseDir: string, rawPath: string): string {
  const cleaned = withSlashes(rawPath);
  const isAbs = cleaned.startsWith('/');
  let current: string;
  if (isAbs) {
    current = '/';
  } else if (baseDir.startsWith('/')) {
    current = resolvePathFollowSymlinks('/', baseDir);
  } else {
    current = resolvePathFollowSymlinks('/', resolve(baseDir));
  }
  // The next one stands at the end.
  const queue = segmentsFromTheEnd(cleaned);
  let upsLeft = queue.filter((seg) => seg === '..').length;
  let symlinksFollowed = 0;
  let isMissing = false;
  while (queue.length > 0) {
    const seg = queue.pop()!;
    if (seg === '..') {
      current = dirname(current);
      isMissing = false;
      upsLeft -= 1;
      continue;
    }
    const next = current === '/' ? `/${seg}` : `${current}/${seg}`;
    const target: ReturnType<typeof linkAt> = isMissing ? null : linkAt(next);
    isMissing = target === null;
    // Below something that isn't there no link can stand.
    if (isMissing && upsLeft === 0) return [next, ...queue.reverse()].join('/');
    if (typeof target === 'string' && symlinksFollowed < MAX_SYMLINK_HOPS) {
      symlinksFollowed += 1;
      if (target.startsWith('/')) {
        current = '/';
      }
      const segments = segmentsFromTheEnd(target);
      upsLeft += segments.filter((each) => each === '..').length;
      queue.push(...segments);
      continue;
    }
    current = next;
  }
  return current;
}

const segmentsFromTheEnd = (path: string): string[] => path.split('/').filter((seg) => seg.length > 0 && seg !== '.').reverse();

/** The same path with every link in it followed, as the system does it. */
export const realPathOf: (path: string) => string = lookAtDisk('real path of', (path) => realPathInFolder(path) ?? throughSymlinks(path));

/** From what is known of its folder, which most names of a command share. Nothing where the system has to be asked for the whole path. */
function realPathInFolder(path: string): string | undefined {
  const at = path.lastIndexOf('/');
  // Where `A` and `a` are the same, only the system can tell how it is spelt there.
  if (at < 1 || !path.startsWith('/') || isCaseInsensitivePlatform() || /\/\.{0,2}(?:\/|$)/.test(path)) return undefined;
  if (path.length > MAX_PATH_CHARS || path.length - at > MAX_NAME_CHARS + 1) return undefined;
  const folder = realPathOf(path.slice(0, at));
  const real = `${folder === '/' ? '' : folder}${path.slice(at)}`;
  return canBeGoneInto(folder) && real.startsWith('/') && typeof linkAt(real) !== 'string' ? real : undefined;
}

const canBeGoneInto = lookAtDisk('can be gone into', (folder) => {
  try { accessSync(folder, constants.X_OK); return true; } catch { return !existsSync(folder); }
});

export const isFolder: (path: string) => boolean = lookAtDisk('is a folder', (path) => {
  try { return statSync(path).isDirectory(); } catch { return false; }
});

/**
 * Whether that is one of the programs that the computer came with, or that its packages brought: one that only its administrator can
 * change. What is in `/usr/local` is put there by hand.
 */
export const isOfTheSystem: (path: string) => boolean = lookAtDisk('is of the system', (path) => {
  // What is taken for a path here can be any text.
  const real = isThere(path) ? realPathOf(path) : '';
  if (!/^\/usr\/(?!local\/)/.test(real)) return false;
  for (let at = real; ; at = dirname(at)) {
    if (canBeChanged(at)) return false;
    if (at === '/') return true;
  }
});

function canBeChanged(path: string): boolean {
  try {
    accessSync(path, constants.W_OK);
    return true;
  } catch (err) {
    return !(err instanceof Error && 'code' in err && (err.code === 'EACCES' || err.code === 'EROFS'));
  }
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

/** In so many bytes at its beginning a program says what it is. */
const MAGIC_BYTES = 4_096;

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
    if (!st.isFile()) return { ok: false, reason: `"${filePath}" isn't an ordinary file.` };
    if (st.size > maxBytes) return { ok: false, tooLarge: st.size, reason: isTooBig(filePath) };
    const fd = openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(Math.min(st.size, maxBytes + 1));
      const n = readSync(fd, buf, 0, buf.length, 0);
      if (n > maxBytes) return { ok: false, tooLarge: n, reason: isTooBig(filePath) };
      const slice = buf.subarray(0, n);
      // Detect NUL bytes anywhere in the bounded script: genuine ELF/Mach-O/PE binaries are classified
      // as `isBinary: true`, while arbitrary NUL-byte scripts (which bash still executes by ignoring NUL)
      // fail closed as unreadable scripts.
      if (slice.includes(0)) {
        if (hasNativeBinaryMagic(buf, n)) {
          return { ok: false, isBinary: true, reason: `"${filePath}" is a compiled program, and what it does can't be checked.` };
        }
        return { ok: false, reason: fileUnchecked(filePath) };
      }
      return { ok: true, content: slice.toString('utf8') };
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    const code = err instanceof Error && 'code' in err ? err.code : undefined;
    return {
      ok: false,
      reason: code === 'ENOENT' || code === 'ENOTDIR'
        ? `There is no file "${filePath}".`
        : code === 'EACCES' || code === 'EPERM'
          ? `GoodVibes may not open "${filePath}".`
          : `"${filePath}" can't be opened: ${err instanceof Error ? err.message : String(err)}.`,
    };
  }
}

/** `at` is the most bytes that it may have, a space, and its path. */
const lookAtScript = lookAtDisk('script', (at) => readLocalScriptBounded(at.slice(at.indexOf(' ') + 1), Number.parseInt(at, 10)));

/** So many bytes of a script are read for what is never run. Those that programs come with have up to about one million. */
export const LONGEST_SCRIPT = 4 * 1024 * 1024;

/** A script as a shell carries it out, which passes over zero bytes: up to so many bytes of it. Nothing for a program of the machine. */
export function readScriptAsRun(filePath: string, maxBytes: number): Buffer | undefined {
  try {
    const found = statSync(filePath);
    if (!found.isFile()) return undefined;
    const file = openSync(filePath, 'r');
    try {
      const buffer = Buffer.alloc(Math.min(found.size, maxBytes));
      const beginning = buffer.subarray(0, readSync(file, buffer, 0, Math.min(MAGIC_BYTES, buffer.length), 0));
      if (beginning.includes(0) && hasNativeBinaryMagic(beginning, beginning.length)) return undefined;
      const bytes = buffer.length > beginning.length ? buffer.subarray(0, readSync(file, buffer, 0, buffer.length, 0)) : beginning;
      if (!bytes.includes(0)) return bytes;
      if (hasNativeBinaryMagic(bytes, bytes.length)) return undefined;
      let length = 0;
      for (let i = 0; i < bytes.length; i += 1) {
        const byte = bytes[i]!;
        if (byte === 0) continue;
        bytes[length] = byte;
        length += 1;
      }
      return bytes.subarray(0, length);
    } finally {
      closeSync(file);
    }
  } catch {
    return undefined;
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

/** Linear-time scanner for GNU/POSIX sed `e` / `w` / `W` and `s<d>...<d>...<d><flags>[ewW]` (no regex backtracking). */
export function hasSedExecOrWriteCommand(script: string): boolean {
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
}

function makeSubWord<TWord extends FetchArgWordLike>(base: TWord, value: string, raw: string): TWord {
  return { ...base, raw, value };
}

/**
 * Single canonical same-command file-write tracker shared by `walk-paths.ts`
 * (`recordFileWritingProgram`) and `product-reach-paths.ts` (`recordProgramWritesForScriptCheck`).
 */
export function collectProgramSameCommandWrites<TWord extends FetchArgWordLike>(
  prog: string,
  rest: readonly TWord[],
  sink: FetchWriteSink<TWord>,
): void {
  if (prog === 'tee' || prog === 'sponge' || prog === 'touch' || prog === 'truncate') {
    const TOUCH_VAL_SHORTS = new Set(['d', 'r', 't']);
    const TOUCH_BOOL_SHORTS = new Set(['a', 'c', 'f', 'h', 'm']);
    const TRUNCATE_VAL_SHORTS = new Set(['r', 's']);
    const TRUNCATE_BOOL_SHORTS = new Set(['c', 'o']);
    let afterDash = false;
    let prevFlagCouldTakeValue = false;
    for (let idx = 0; idx < rest.length; idx += 1) {
      const w = rest[idx]!;
      if (!afterDash && w.value === '--') {
        if (prevFlagCouldTakeValue) {
          prevFlagCouldTakeValue = false;
          continue;
        }
        afterDash = true;
        continue;
      }
      prevFlagCouldTakeValue = false;
      if (!afterDash && canDynamicWordBeFlag(w.value, Boolean(w.built), w.hasUnquotedGlob ? w.raw : false)) { sink.markOpaque(); continue; }
      if (!afterDash && w.value.startsWith('-') && w.value.length > 1) {
        if (prog === 'touch' || prog === 'truncate') {
          if (w.value.startsWith('--')) {
            if (!w.value.includes('=')) {
              const isVal = prog === 'touch'
                ? (matchesBoolLongOpt(w.value, '--date', 3) || matchesBoolLongOpt(w.value, '--reference', 3) || matchesBoolLongOpt(w.value, '--time', 3))
                : (matchesBoolLongOpt(w.value, '--reference', 3) || matchesBoolLongOpt(w.value, '--size', 3));
              if (isVal) {
                if (idx + 1 < rest.length) idx += 1;
              } else if (w.value !== '--no-create' && w.value !== '--no-dereference' && w.value !== '--io-blocks' && w.value !== '--help' && w.value !== '--version') {
                prevFlagCouldTakeValue = true;
              }
            }
          } else {
            const valSet = prog === 'touch' ? TOUCH_VAL_SHORTS : TRUNCATE_VAL_SHORTS;
            const boolSet = prog === 'touch' ? TOUCH_BOOL_SHORTS : TRUNCATE_BOOL_SHORTS;
            for (let cIdx = 1; cIdx < w.value.length; cIdx += 1) {
              const ch = w.value[cIdx]!;
              if (valSet.has(ch)) {
                if (cIdx === w.value.length - 1 && idx + 1 < rest.length) idx += 1;
                break;
              }
              if (!boolSet.has(ch)) {
                if (cIdx === w.value.length - 1) prevFlagCouldTakeValue = true;
                continue;
              }
            }
          }
        }
        continue;
      }
      if (prog === 'tee' && w.value === '-') continue;
      sink.recordWord(w);
    }
    return;
  }

  if (prog === 'dd') {
    for (const w of rest) {
      if (w.built) {
        sink.markOpaque();
        continue;
      }
      if (w.value.startsWith('of=')) {
        const rawEq = w.raw.indexOf('=');
        sink.recordWord(makeSubWord(w, w.value.slice(3), rawEq >= 0 ? w.raw.slice(rawEq + 1) : w.value.slice(3)));
      }
    }
    return;
  }

  if (prog === 'cp' || prog === 'mv' || prog === 'install' || prog === 'ln') {
    const CP_VALUE_FLAGS = new Set(['-t', '--target-directory', '-S', '--suffix', '-m', '--mode', '-o', '--owner', '-g', '--group']);
    const CP_SHORT_VALUE_CHARS = new Set(['t', 'S', 'm', 'o', 'g']);
    const CP_BOOL_LONG_FLAGS = new Set([
      '--archive', '--recursive', '--parents', '--force', '--interactive', '--no-clobber',
      '--update', '--verbose', '--dereference', '--no-dereference', '--link', '--symbolic-link',
      '--no-target-directory', '--strip-trailing-slashes', '--one-file-system', '--remove-destination',
      '--preserve', '--attributes-only', '--copy-contents', '--relative', '--directory', '--help', '--version',
    ]);
    const CP_BOOL_SHORT_CHARS = new Set(['a', 'b', 'd', 'f', 'H', 'i', 'l', 'L', 'n', 'P', 'p', 'r', 'R', 's', 'T', 'u', 'v', 'x', 'D', 'C', 'c']);
    let afterDash = false;
    let prevFlagCouldTakeValue = false;
    let isRecursiveCp = false;
    let targetDirWord: TWord | undefined;
    const positionals: TWord[] = [];
    for (let idx = 0; idx < rest.length; idx += 1) {
      const w = rest[idx]!;
      if (!afterDash && w.value === '--') {
        if (prevFlagCouldTakeValue) {
          prevFlagCouldTakeValue = false;
          continue;
        }
        afterDash = true;
        continue;
      }
      prevFlagCouldTakeValue = false;
      if (!afterDash && canDynamicWordBeFlag(w.value, Boolean(w.built), w.hasUnquotedGlob ? w.raw : false)) { sink.markOpaque(); continue; }
      if (!afterDash && w.value.startsWith('-') && w.value.length > 1) {
        if (prog === 'cp' && (w.value === '-r' || w.value === '-R' || w.value === '-a' || matchesBoolLongOpt(w.value, '--recursive', 4) || matchesBoolLongOpt(w.value, '--archive', 4) || matchesBoolLongOpt(w.value, '--parents', 4))) {
          isRecursiveCp = true;
          continue;
        }
        const targetDirOpt = matchLongOpt(w.value, '--target-directory', 4);
        if (w.value === '-t' || (targetDirOpt !== null && !targetDirOpt.hasEq)) {
          targetDirWord = rest[idx + 1];
          if (targetDirWord) idx += 1;
          else sink.markOpaque();
          continue;
        }
        if (targetDirOpt !== null && targetDirOpt.hasEq) {
          const rawEq = w.raw.indexOf('=');
          targetDirWord = makeSubWord(w, targetDirOpt.eqValue ?? '', rawEq >= 0 ? w.raw.slice(rawEq + 1) : (targetDirOpt.eqValue ?? ''));
          continue;
        }
        if (w.value.startsWith('--')) {
          if (!w.value.includes('=')) {
            if (CP_VALUE_FLAGS.has(w.value)) {
              if (idx + 1 < rest.length) idx += 1;
            } else if (!CP_BOOL_LONG_FLAGS.has(w.value)) {
              prevFlagCouldTakeValue = true;
            }
          }
          continue;
        }
        for (let cIdx = 1; cIdx < w.value.length; cIdx += 1) {
          const ch = w.value[cIdx]!;
          if (prog === 'cp' && (ch === 'r' || ch === 'R' || ch === 'a')) {
            isRecursiveCp = true;
            continue;
          }
          if (ch === 't') {
            const rem = w.value.slice(cIdx + 1);
            if (rem.length > 0) {
              targetDirWord = makeSubWord(w, rem, w.raw.slice(cIdx + 1));
            } else {
              targetDirWord = rest[idx + 1];
              if (targetDirWord) idx += 1;
              else sink.markOpaque();
            }
            break;
          }
          if (CP_SHORT_VALUE_CHARS.has(ch)) {
            if (cIdx === w.value.length - 1 && idx + 1 < rest.length) idx += 1;
            break;
          }
          if (!CP_BOOL_SHORT_CHARS.has(ch)) {
            if (cIdx === w.value.length - 1) prevFlagCouldTakeValue = true;
            continue;
          }
        }
        continue;
      }
      positionals.push(w);
    }
    if (isRecursiveCp) sink.markOpaque();
    if (prog === 'mv') {
      const sources = targetDirWord ? positionals : positionals.slice(0, -1);
      for (const src of sources) {
        if (src.value.endsWith('/')) { sink.markOpaque(); break; }
        const resolvedSrc = sink.resolveDirWord(src);
        if (resolvedSrc !== undefined && sink.isExistingDir?.(resolvedSrc) === true) {
          sink.markOpaque();
          break;
        }
      }
    }
    if (targetDirWord) {
      const resolvedDir = sink.resolveDirWord(targetDirWord);
      if (!resolvedDir) { sink.markOpaque(); return; }
      for (const src of positionals) {
        if (src.built || src.hasUnquotedGlob || /[*?[{]/.test(src.value)) sink.markOpaque();
        else sink.recordPath(join(resolvedDir, basename(src.value)), false);
      }
    } else if (prog === 'ln' && positionals.length === 1) {
      const src = positionals[0]!;
      const baseCwd = sink.resolveDirWord(undefined);
      if (!baseCwd || src.built || src.hasUnquotedGlob || /[*?[{]/.test(src.value)) sink.markOpaque();
      else sink.recordPath(join(baseCwd, basename(src.value)), false);
    } else if (positionals.length >= 2) {
      const dest = positionals[positionals.length - 1]!;
      sink.recordWord(dest);
      const resolvedDest = sink.resolveDirWord(dest);
      if (resolvedDest) {
        const destIsDir = dest.value.endsWith('/') || dest.value === '.' || dest.value === '..' || positionals.length > 2
          || sink.isExistingDir?.(resolvedDest) === true;
        if (destIsDir) {
          for (const src of positionals.slice(0, -1)) {
            if (src.built || src.hasUnquotedGlob || /[*?[{]/.test(src.value)) sink.markOpaque();
            else sink.recordPath(join(resolvedDest, basename(src.value)), false);
          }
        }
      }
    }
    return;
  }

  if (prog === 'find') {
    for (let idx = 0; idx < rest.length; idx += 1) {
      const w = rest[idx]!;
      if (w.built) { sink.markOpaque(); continue; }
      if (w.value === '-fprint' || w.value === '-fprint0' || w.value === '-fls' || w.value === '-fprintf') {
        const target = rest[idx + 1];
        if (target) {
          sink.recordWord(target);
          idx += w.value === '-fprintf' ? 2 : 1;
        } else {
          sink.markOpaque();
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
      if (FIND_TWO_ARG_PREDICATES.has(w.value)) { idx += 2; continue; }
      if (isFindOneArgPredicate(w.value)) { idx += 1; continue; }
    }
    return;
  }

  if (collectFetchSameCommandWrites(prog, rest, sink)) {
    return;
  }

  if (prog === 'rsync') {
    const RSYNC_SHORT_VALUE_CHARS = new Set(['B', 'e', 'f', 'M', 'T', '@']);
    const RSYNC_BOOL_SHORT_CHARS = new Set(['a', 'v', 'q', 'c', 'r', 'R', 'b', 'u', 'd', 'l', 'L', 'k', 'K', 'H', 'p', 'E', 'A', 'X', 'o', 'g', 't', 'O', 'J', 'D', 'S', 'n', 'W', 'x', 'z', 'C', 'F', 'i', 's', '0', '4', '6', '8', 'h', 'P', 'I', 'm', 'U', 'y', 'V']);
    const RSYNC_LONG_VALUE_FLAGS = new Set([
      '--rsh', '--rsync-path', '--exclude', '--exclude-from', '--include', '--include-from', '--files-from',
      '--filter', '--compare-dest', '--copy-dest', '--link-dest', '--backup-dir', '--suffix', '--bwlimit',
      '--max-size', '--min-size', '--temp-dir', '--log-file', '--log-file-format', '--out-format',
      '--chmod', '--chown', '--usermap', '--groupmap', '--iconv', '--address', '--port', '--sockopts',
      '--password-file', '--timeout', '--contimeout', '--block-size', '--compress-level', '--skip-compress',
      '--modify-window', '--max-delete', '--partial-dir', '--info', '--debug', '--outbuf', '--remote-option',
      '--stop-after', '--stop-at', '--write-batch', '--only-write-batch', '--read-batch',
    ]);
    const RSYNC_BOOL_LONG_FLAGS = new Set([
      '--archive', '--verbose', '--quiet', '--checksum', '--recursive', '--relative', '--dry-run',
      '--delete', '--force', '--partial', '--compress', '--progress', '--stats', '--help', '--version',
    ]);
    let afterDash = false;
    let prevFlagCouldTakeValue = false;
    let isDryRun = false;
    let isRecursive = false;
    const positionals: TWord[] = [];
    for (let idx = 0; idx < rest.length; idx += 1) {
      const w = rest[idx]!;
      if (!afterDash && w.value === '--') {
        if (prevFlagCouldTakeValue) { prevFlagCouldTakeValue = false; continue; }
        afterDash = true;
        continue;
      }
      prevFlagCouldTakeValue = false;
      if (!afterDash && canDynamicWordBeFlag(w.value, Boolean(w.built), w.hasUnquotedGlob ? w.raw : false)) { sink.markOpaque(); continue; }
      if (!afterDash && w.value.startsWith('-') && w.value.length > 1) {
        if (w.value.startsWith('--')) {
          const eq = w.value.indexOf('=');
          const flagName = eq > 0 ? w.value.slice(0, eq) : w.value;
          if (flagName === '--dry-run') isDryRun = true;
          else if (flagName === '--recursive' || flagName === '--archive' || flagName === '--relative') isRecursive = true;
          else if (flagName === '--write-batch' || flagName === '--only-write-batch' || flagName === '--log-file') {
            const valWord: TWord | undefined = eq > 0
              ? makeSubWord(w, w.value.slice(eq + 1), w.raw.indexOf('=') >= 0 ? w.raw.slice(w.raw.indexOf('=') + 1) : w.value.slice(eq + 1))
              : rest[idx + 1];
            if (eq < 0 && valWord) idx += 1;
            sink.recordWord(valWord);
          } else if (eq < 0) {
            if (RSYNC_LONG_VALUE_FLAGS.has(flagName) && idx + 1 < rest.length) idx += 1;
            else if (!RSYNC_BOOL_LONG_FLAGS.has(flagName)) prevFlagCouldTakeValue = true;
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
          } else if (!RSYNC_BOOL_SHORT_CHARS.has(ch)) {
            if (cIdx === w.value.length - 1) prevFlagCouldTakeValue = true;
            continue;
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
        sink.recordWord(dest);
        if (isRecursive) {
          sink.markOpaque();
        } else {
          const resolvedDest = sink.resolveDirWord(dest);
          if (resolvedDest) {
            const destIsDir = dest.value.endsWith('/') || dest.value === '.' || dest.value === '..' || positionals.length > 2
              || sink.isExistingDir?.(resolvedDest) === true;
            if (destIsDir) {
              for (const src of positionals.slice(0, -1)) {
                if (src.built || src.hasUnquotedGlob || /[*?[{]/.test(src.value)) {
                  sink.markOpaque();
                } else {
                  const cleanSrc = src.value.replace(/\/+$/, '');
                  const colonAt = cleanSrc.lastIndexOf(':');
                  const srcPath = colonAt >= 0 && !cleanSrc.slice(0, colonAt).includes('/') ? cleanSrc.slice(colonAt + 1) : cleanSrc;
                  const base = basename(srcPath);
                  if (base && base !== '.' && base !== '..') sink.recordPath(join(resolvedDest, base), false);
                  else sink.markOpaque();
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
    const SED_BOOL_LONG_FLAGS = new Set([
      '--quiet', '--silent', '--regexp-extended', '--posix', '--separate', '--unbuffered',
      '--null-data', '--zero-terminated', '--sandbox', '--follow-symlinks', '--debug',
      '--binary', '--help', '--version',
    ]);
    const SED_BOOL_SHORT_CHARS = new Set(['n', 'E', 'r', 's', 'u', 'z', 'b', 'c', 'h', 'V']);
    let isInPlace = false;
    let sawBareShortInPlace = false;
    let sawScriptOpt = false;
    let afterDash = false;
    let prevFlagCouldTakeValue = false;
    const scriptBodies: string[] = [];
    const positionals: TWord[] = [];
    for (let idx = 0; idx < rest.length; idx += 1) {
      const w = rest[idx]!;
      if (!afterDash && w.value === '--') {
        if (prevFlagCouldTakeValue) { prevFlagCouldTakeValue = false; continue; }
        afterDash = true;
        continue;
      }
      prevFlagCouldTakeValue = false;
      if (!afterDash && canDynamicWordBeFlag(w.value, Boolean(w.built), w.hasUnquotedGlob ? w.raw : false)) { sink.markOpaque(); continue; }
      if (!afterDash && w.value.startsWith('-') && w.value.length > 1) {
        if (w.value.startsWith('--')) {
          const eq = w.value.indexOf('=');
          const flag = eq > 0 ? w.value.slice(0, eq) : w.value;
          if (matchesLongOpt(w.value, '--in-place', 3)) {
            isInPlace = true;
            continue;
          }
          const expOpt = matchLongOpt(w.value, '--expression', 3);
          const fileOpt = matchLongOpt(w.value, '--file', 4);
          if (expOpt || fileOpt) {
            sawScriptOpt = true;
            if (fileOpt) {
              sink.markOpaque();
              if (!fileOpt.hasEq && idx + 1 < rest.length) idx += 1;
            } else if (expOpt!.hasEq) {
              scriptBodies.push(expOpt!.eqValue ?? '');
            } else {
              const nextWord = rest[idx + 1];
              if (nextWord) {
                if (nextWord.built) sink.markOpaque();
                else scriptBodies.push(nextWord.value);
              }
              if (idx + 1 < rest.length) idx += 1;
            }
            continue;
          }
          const lineLenOpt = matchLongOpt(w.value, '--line-length', 4);
          if (lineLenOpt) {
            if (!lineLenOpt.hasEq && idx + 1 < rest.length) idx += 1;
            continue;
          }
          if (eq < 0 && !SED_BOOL_LONG_FLAGS.has(flag)) {
            prevFlagCouldTakeValue = true;
          }
          continue;
        }
        for (let j = 1; j < w.value.length; j += 1) {
          const ch = w.value[j]!;
          if (ch === 'i') {
            isInPlace = true;
            if (j === w.value.length - 1) sawBareShortInPlace = true;
            break;
          }
          if (ch === 'e' || ch === 'f') {
            sawScriptOpt = true;
            const attached = w.value.slice(j + 1);
            if (ch === 'f') {
              sink.markOpaque();
            } else if (attached.length > 0) {
              scriptBodies.push(attached);
            } else if (idx + 1 < rest.length) {
              const nextWord = rest[idx + 1]!;
              if (nextWord.built) sink.markOpaque();
              else scriptBodies.push(nextWord.value);
            }
            if (j === w.value.length - 1 && idx + 1 < rest.length) idx += 1;
            break;
          }
          if (ch === 'l') {
            if (j === w.value.length - 1 && idx + 1 < rest.length) idx += 1;
            break;
          }
          if (!SED_BOOL_SHORT_CHARS.has(ch)) {
            if (j === w.value.length - 1) prevFlagCouldTakeValue = true;
            continue;
          }
        }
        continue;
      }
      positionals.push(w);
    }
    if (!sawScriptOpt && positionals.length > 0) {
      if (positionals[0]!.built) sink.markOpaque();
      else scriptBodies.push(positionals[0]!.value);
      if (sawBareShortInPlace && positionals.length >= 2) {
        if (positionals[1]!.built) sink.markOpaque();
        else scriptBodies.push(positionals[1]!.value);
      }
    }
    if (scriptBodies.length > 0 && hasSedExecOrWriteCommand(scriptBodies.join('\n'))) {
      sink.markOpaque();
    }
    if (isInPlace) {
      const fileOperands = sawScriptOpt ? positionals : positionals.slice(1);
      for (const f of fileOperands) sink.recordWord(f);
    }
    return;
  }

  if (prog === 'sort') {
    let afterDash = false;
    let prevFlagCouldTakeValue = false;
    for (let idx = 0; idx < rest.length; idx += 1) {
      const w = rest[idx]!;
      if (!afterDash && w.value === '--') {
        if (prevFlagCouldTakeValue) { prevFlagCouldTakeValue = false; continue; }
        afterDash = true;
        continue;
      }
      prevFlagCouldTakeValue = false;
      if (!afterDash && canDynamicWordBeFlag(w.value, Boolean(w.built), w.hasUnquotedGlob ? w.raw : false)) { sink.markOpaque(); continue; }
      if (!afterDash && w.value.startsWith('-') && w.value.length > 1) {
        const sortOutOpt = matchLongOpt(w.value, '--output', 3);
        if (w.value === '-o' || (sortOutOpt !== null && !sortOutOpt.hasEq)) {
          sink.recordWord(rest[idx + 1]);
          if (idx + 1 < rest.length) idx += 1;
          continue;
        }
        if (sortOutOpt !== null && sortOutOpt.hasEq) {
          const rawEq = w.raw.indexOf('=');
          const eqVal = sortOutOpt.eqValue ?? '';
          sink.recordWord(makeSubWord(w, eqVal, rawEq >= 0 ? w.raw.slice(rawEq + 1) : eqVal));
          continue;
        }
        if (w.value.startsWith('--')) {
          if (!w.value.includes('=')) {
            if (SORT_LONG_VALUE_FLAGS.has(w.value) && idx + 1 < rest.length) idx += 1;
            else if (!SORT_SAFE_BOOL_LONG_FLAGS.has(w.value)) prevFlagCouldTakeValue = true;
          }
          continue;
        }
        for (let cIdx = 1; cIdx < w.value.length; cIdx += 1) {
          const ch = w.value[cIdx]!;
          if (ch === 'o') {
            const attached = w.value.slice(cIdx + 1);
            if (attached.length > 0) {
              sink.recordWord(makeSubWord(w, attached, w.raw.slice(cIdx + 1)));
            } else {
              sink.recordWord(rest[idx + 1]);
              if (idx + 1 < rest.length) idx += 1;
            }
            break;
          }
          if (SORT_SHORT_VALUE_CHARS.has(ch)) {
            if (cIdx === w.value.length - 1 && idx + 1 < rest.length) idx += 1;
            break;
          }
          if (!SORT_SAFE_BOOL_SHORT_CHARS.has(ch)) {
            if (cIdx === w.value.length - 1) prevFlagCouldTakeValue = true;
            continue;
          }
        }
      }
    }
    return;
  }

  if (prog === 'tar' || prog === 'gtar' || prog === 'bsdtar') {
    const TAR_SHORT_VALUE_CHARS = new Set(['f', 'C', 'T', 'X', 'b', 'V', 'L', 'F', 'K', 'N', 'H', 'g', 'I']);
    const TAR_BOOL_LONG_FLAGS = new Set([
      '--list', '--create', '--append', '--update', '--extract', '--get',
      '--gzip', '--gunzip', '--ungzip', '--bzip2', '--xz', '--lzip', '--lzma', '--lzop', '--zstd',
      '--auto-compress', '--no-auto-compress', '--compress', '--uncompress', '--verbose',
      '--preserve-permissions', '--same-permissions', '--same-owner', '--no-same-owner',
      '--no-same-permissions', '--numeric-owner', '--keep-old-files', '--skip-old-files',
      '--overwrite', '--unlink-first', '--recursive-unlink', '--remove-files', '--dereference',
      '--hard-dereference', '--one-file-system', '--sparse', '--to-stdout', '--force-local',
      '--help', '--version',
    ]);
    let isExtract = false;
    let isCreate = false;
    const archiveWords: TWord[] = [];
    let startIdx = 0;
    const first = rest[0];
    if (first && first.built) {
      sink.markOpaque();
    } else if (first && !first.value.startsWith('-') && /^[A-Za-z]+$/.test(first.value)) {
      let cursor = 1;
      for (let j = 0; j < first.value.length; j += 1) {
        const ch = first.value[j]!;
        if (ch === 'x') isExtract = true;
        else if (ch === 'c' || ch === 'r' || ch === 'u') isCreate = true;
        else if (ch === 'f') {
          const arch = rest[cursor];
          if (arch && arch.value !== '-') archiveWords.push(arch);
          cursor += 1;
        } else if (TAR_SHORT_VALUE_CHARS.has(ch)) {
          cursor += 1;
        }
      }
      startIdx = cursor;
    }
    let afterDash = false;
    let prevFlagCouldTakeValue = false;
    for (let idx = startIdx; idx < rest.length; idx += 1) {
      const w = rest[idx]!;
      if (!afterDash && w.value === '--') {
        if (prevFlagCouldTakeValue) { prevFlagCouldTakeValue = false; continue; }
        afterDash = true;
        continue;
      }
      prevFlagCouldTakeValue = false;
      if (!afterDash && canDynamicWordBeFlag(w.value, Boolean(w.built), w.hasUnquotedGlob ? w.raw : false)) {
        sink.markOpaque();
        continue;
      }
      if (afterDash || !w.value.startsWith('-') || w.value === '-') continue;
      if (matchesBoolLongOpt(w.value, '--extract', 4) || matchesBoolLongOpt(w.value, '--get', 4)) {
        isExtract = true;
        continue;
      }
      if (matchesBoolLongOpt(w.value, '--create', 4) || matchesBoolLongOpt(w.value, '--append', 4) || matchesBoolLongOpt(w.value, '--update', 4)) {
        isCreate = true;
        continue;
      }
      const indexOpt = matchLongOpt(w.value, '--index-file', 4);
      if (indexOpt !== null) {
        if (indexOpt.hasEq) {
          const rawEq = w.raw.indexOf('=');
          const eqVal = indexOpt.eqValue ?? '';
          if (eqVal && eqVal !== '-') sink.recordWord(makeSubWord(w, eqVal, rawEq >= 0 ? w.raw.slice(rawEq + 1) : eqVal));
        } else {
          const next = rest[idx + 1];
          if (next) {
            if (next.value !== '-') sink.recordWord(next);
            idx += 1;
          } else {
            sink.markOpaque();
          }
        }
        continue;
      }
      const fileOpt = matchLongOpt(w.value, '--file', 4);
      if (fileOpt !== null) {
        if (fileOpt.hasEq) {
          const rawEq = w.raw.indexOf('=');
          const eqVal = fileOpt.eqValue ?? '';
          if (eqVal && eqVal !== '-') archiveWords.push(makeSubWord(w, eqVal, rawEq >= 0 ? w.raw.slice(rawEq + 1) : eqVal));
        } else {
          const next = rest[idx + 1];
          if (next) {
            if (next.value !== '-') archiveWords.push(next);
            idx += 1;
          } else {
            sink.markOpaque();
          }
        }
        continue;
      }
      if (w.value.startsWith('--')) {
        if (!w.value.includes('=') && !TAR_BOOL_LONG_FLAGS.has(w.value)) {
          prevFlagCouldTakeValue = true;
        }
        continue;
      }
      for (let j = 1; j < w.value.length; j += 1) {
        const ch = w.value[j]!;
        if (ch === 'x') isExtract = true;
        else if (ch === 'c' || ch === 'r' || ch === 'u') isCreate = true;
        else if (ch === 'f') {
          const attached = w.value.slice(j + 1);
          if (attached.length > 0) {
            if (attached !== '-') archiveWords.push(makeSubWord(w, attached, w.raw.slice(j + 1)));
          } else {
            const next = rest[idx + 1];
            if (next) {
              if (next.value !== '-') archiveWords.push(next);
              idx += 1;
            } else {
              sink.markOpaque();
            }
          }
          break;
        } else if (TAR_SHORT_VALUE_CHARS.has(ch)) {
          if (j === w.value.length - 1 && idx + 1 < rest.length) idx += 1;
          break;
        }
      }
    }
    if (isExtract) sink.markOpaque();
    if (isCreate) {
      for (const aw of archiveWords) sink.recordWord(aw);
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
      if (w.value === '--' || w.value === '-x' || !w.value.startsWith('-') || w.value === '-') {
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
      sink.markOpaque();
    }
    return;
  }

  if (prog === 'patch') {
    const PATCH_ALL_LONG_VALUE_SPECS: ReadonlyArray<readonly [string, number]> = [
      ...PATCH_LONG_VALUE_SPECS,
      ['--output', 3],
      ['--reject-file', 11],
      ['--directory', 4],
    ];
    let isDryRun = false;
    let prevFlagCouldTakeValue = false;
    for (let idx = 0; idx < rest.length; idx += 1) {
      const w = rest[idx]!;
      if (w.value === '--') {
        if (prevFlagCouldTakeValue) { prevFlagCouldTakeValue = false; continue; }
        break;
      }
      prevFlagCouldTakeValue = false;
      if (w.built) {
        isDryRun = false;
        break;
      }
      if (!w.value.startsWith('-') || w.value === '-') continue;
      if (matchesBoolLongOpt(w.value, '--dry-run', 4) || w.value === '-C') {
        isDryRun = true;
        continue;
      }
      if (w.value.startsWith('--')) {
        if (!w.value.includes('=')) {
          if (PATCH_ALL_LONG_VALUE_SPECS.some(([full, min]) => matchesBoolLongOpt(w.value, full, min))) {
            idx += 1;
          } else if (!PATCH_SAFE_BOOL_LONG_FLAGS.has(w.value)) {
            prevFlagCouldTakeValue = true;
          }
        }
        continue;
      }
      for (let cIdx = 1; cIdx < w.value.length; cIdx += 1) {
        const ch = w.value[cIdx]!;
        if (ch === 'C') {
          isDryRun = true;
          continue;
        }
        if (PATCH_ALL_SHORT_VALUE_CHARS.has(ch)) {
          if (cIdx === w.value.length - 1) idx += 1;
          break;
        }
        if (!PATCH_SAFE_BOOL_SHORT_CHARS.has(ch)) {
          if (cIdx === w.value.length - 1) prevFlagCouldTakeValue = true;
          continue;
        }
      }
    }
    if (!isDryRun) {
      sink.markOpaque();
    }
    return;
  }

  if (prog === 'socat' || prog === 'ncat' || prog === 'nc' || prog === 'netcat') {
    const netRes = extractNetworkExecWriteTargets(prog, rest);
    for (const t of netRes.targets) {
      sink.recordPath(t.value, t.built);
    }
    if (netRes.opaque) sink.markOpaque();
    return;
  }

  if (CONTAINER_BUILD_RUNTIMES.has(prog)) {
    const buildRes = extractContainerBuildWriteTargets(rest);
    for (const t of buildRes.targets) {
      sink.recordPath(t.value, t.built);
    }
    if (buildRes.opaque || buildRes.hasDirectoryTreeWrite) sink.markOpaque();
    return;
  }

  if (prog === 'git') {
    const GIT_GLOBAL_VALS = new Set([
      '-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--attr-source', '--super-prefix',
    ]);
    const GIT_WRITE_SUBCMDS = new Set([
      'apply', 'checkout', 'restore', 'reset', 'switch', 'merge', 'rebase', 'cherry-pick',
      'stash', 'pull', 'am', 'revert', 'clean', 'rm', 'mv', 'submodule', 'archive',
    ]);
    let gi = 0;
    while (gi < rest.length) {
      const w = rest[gi]!;
      if (w.built) { sink.markOpaque(); return; }
      if (w.value === '--') { gi += 1; break; }
      if (!w.value.startsWith('-') || w.value === '-') break;
      if (!w.value.includes('=') && GIT_GLOBAL_VALS.has(w.value)) {
        gi += 2;
        continue;
      }
      gi += 1;
    }
    const sub = rest[gi];
    if (!sub) return;
    if (sub.built || GIT_WRITE_SUBCMDS.has(sub.value)) {
      sink.markOpaque();
      return;
    }
    const subArgs = rest.slice(gi + 1);
    if (sub.value === 'bundle' && subArgs[0]?.value === 'create') {
      const target = subArgs[1];
      if (target) sink.recordWord(target);
      else sink.markOpaque();
    }
    let afterDash = false;
    let prevFlagCouldTakeValue = false;
    let formatPatchStdout = false;
    for (let si = 0; si < subArgs.length; si += 1) {
      const w = subArgs[si]!;
      if (!afterDash && w.value === '--') {
        if (prevFlagCouldTakeValue) { prevFlagCouldTakeValue = false; continue; }
        afterDash = true;
        continue;
      }
      prevFlagCouldTakeValue = false;
      if (!afterDash && canDynamicWordBeFlag(w.value, Boolean(w.built), w.hasUnquotedGlob ? w.raw : false)) {
        sink.markOpaque();
        continue;
      }
      if (afterDash || !w.value.startsWith('-') || w.value === '-') continue;
      if (sub.value === 'format-patch' && matchesBoolLongOpt(w.value, '--stdout', 5)) {
        formatPatchStdout = true;
        continue;
      }
      const outOpt = matchLongOpt(w.value, '--output', 5);
      if (outOpt !== null) {
        if (outOpt.hasEq) {
          const rawEq = w.raw.indexOf('=');
          const eqVal = outOpt.eqValue ?? '';
          if (eqVal && eqVal !== '-') sink.recordWord(makeSubWord(w, eqVal, rawEq >= 0 ? w.raw.slice(rawEq + 1) : eqVal));
        } else {
          const next = subArgs[si + 1];
          if (next) {
            if (next.value !== '-') sink.recordWord(next);
            si += 1;
          } else {
            sink.markOpaque();
          }
        }
        continue;
      }
      if (sub.value === 'format-patch') {
        const outDirOpt = matchLongOpt(w.value, '--output-directory', 9);
        if (outDirOpt !== null) {
          if (!outDirOpt.hasEq && si + 1 < subArgs.length) si += 1;
          sink.markOpaque();
          continue;
        }
        if (!w.value.startsWith('--') && w.value.includes('o')) {
          if (w.value.endsWith('o') && si + 1 < subArgs.length) si += 1;
          sink.markOpaque();
          continue;
        }
      }
      if (w.value.startsWith('--')) {
        if (!w.value.includes('=') && !GIT_READONLY_SAFE_BOOL_LONG_FLAGS.has(w.value)) {
          prevFlagCouldTakeValue = true;
        }
        continue;
      }
      for (let j = 1; j < w.value.length; j += 1) {
        const ch = w.value[j]!;
        if (!GIT_READONLY_SAFE_BOOL_SHORT_CHARS.has(ch)) {
          if (j === w.value.length - 1) prevFlagCouldTakeValue = true;
          break;
        }
      }
    }
    if (sub.value === 'format-patch' && !formatPatchStdout) {
      sink.markOpaque();
    }
    return;
  }

  if (prog === 'link') {
    const positionals = rest.filter((w) => !w.value.startsWith('-'));
    if (positionals.length >= 2) sink.recordWord(positionals[1]);
    else sink.markOpaque();
    return;
  }

  if (prog === 'gawk' || prog === 'awk' || prog === 'mawk' || prog === 'nawk') {
    const AWK_OTHER_VAL_SHORTS = new Set(['F', 'v', 'W']);
    const AWK_OTHER_VAL_LONGS = new Set(['--field-separator', '--assign']);
    let sawMainSourceFlag = false;
    const inlinePrograms: string[] = [];
    let afterDash = false;
    for (let idx = 0; idx < rest.length; idx += 1) {
      const w = rest[idx]!;
      if (!afterDash && w.value === '--') { afterDash = true; continue; }
      if (w.built) { sink.markOpaque(); return; }
      if (!afterDash && w.value.startsWith('-') && w.value.length > 1) {
        if (w.value.startsWith('--')) {
          const eq = w.value.indexOf('=');
          const flag = eq > 0 ? w.value.slice(0, eq) : w.value;
          if (
            (flag.length >= 3 && '--include'.startsWith(flag))
            || (flag.length >= 3 && '--file'.startsWith(flag))
            || (flag.length >= 3 && '--exec'.startsWith(flag))
            || (flag.length >= 3 && '--load'.startsWith(flag))
            || (flag.length >= 3 && '--dump-variables'.startsWith(flag))
            || (flag.length >= 3 && '--pretty-print'.startsWith(flag))
            || (flag.length >= 3 && '--profile'.startsWith(flag))
          ) {
            sink.markOpaque();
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
          if (eq < 0 && AWK_OTHER_VAL_LONGS.has(flag) && idx + 1 < rest.length) idx += 1;
          continue;
        }
        for (let cIdx = 1; cIdx < w.value.length; cIdx += 1) {
          const ch = w.value[cIdx]!;
          if (ch === 'i' || ch === 'f' || ch === 'E' || ch === 'l') { sink.markOpaque(); return; }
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
        sink.markOpaque();
        return;
      }
    }
    return;
  }

  if (prog === '7z' || prog === '7za' || prog === '7zz' || prog === '7zr' || prog === 'unrar' || prog === 'rar') {
    const first = rest[0];
    if (!first || first.built || (first.value !== 'l' && first.value !== 't')) {
      sink.markOpaque();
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
    sink.markOpaque();
    return;
  }

  if (prog === 'gzip' || prog === 'bzip2' || prog === 'xz' || prog === 'zstd' || prog === 'lz4') {
    let isReadOnly = false;
    for (let idx = 0; idx < rest.length; idx += 1) {
      const w = rest[idx]!;
      if (w.value === '--') break;
      if (w.built) { isReadOnly = false; break; }
      if (!w.value.startsWith('-') || w.value === '-') continue;
      if (w.value === '-S' || w.value === '--suffix' || w.value === '-o') {
        idx += 1;
        continue;
      }
      if (w.value === '-c' || w.value === '--stdout' || w.value === '--to-stdout' || w.value === '-t' || w.value === '--test' || w.value === '-l' || w.value === '--list') {
        isReadOnly = true;
      }
    }
    if (!isReadOnly) {
      sink.markOpaque();
    }
  }
}

type PlainForm = (script: string, cwd: string | undefined) => string;
let plainForm: PlainForm = (script) => script;
/** `command-normalization.ts` makes the plain form. It is built on this folder, so it says so itself. */
export const makesPlainForm = (make: PlainForm): void => { plainForm = make; };
export const inPlainForm: PlainForm = (script, cwd) => plainForm(script, cwd);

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
          noteUnread(isNotClosed(text));
        }
        if (recordArith) {
          inspectArithmeticExpr(inner, targetState, depth);
        }
        if (inner.includes('$') || inner.includes('`')) {
          markDynamicVarMutation(targetState);
          noteUnread(onlyWhenRun(text));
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
      noteTooDeep(NESTED_TOO_DEEP);
      return;
    }
    recordArithmeticAssignments(expr, targetState);
    const subs: string[] = [];
    const currentShellSubs: string[] = [];
    const overflow = { truncated: false };
    extractEmbeddedSubstitutions(expr, subs, 0, false, overflow, currentShellSubs);
    if (overflow.truncated) {
      noteUnread(isTooMuch(firstChars(expr, 80)));
    }
    for (const csub of currentShellSubs) {
      walkText(csub, targetState, depth + 1);
    }
    for (const sub of subs) {
      const subState = cloneForSubshell(targetState);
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
          noteUnread(onlyWhenRun(firstChars(expr, 80)));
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
          noteUnread(onlyWhenRun(ident));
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
            noteUnread(`The command sets too many variables to tell what "${ident}" stands for.`);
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
      targetState.writtenPaths.add(realPathOf(resolved));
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

  const recordFileWritingProgram = (prog: string, rest: readonly ShellWord[], targetState: WalkState): void => {
    const resolveDirWord = (dirWord: ShellWord | undefined): string | undefined => {
      if (!dirWord) return targetState.cwdOpaque ? undefined : targetState.cwd;
      if (dirWord.built || dirWord.hasUnquotedGlob || targetState.cwdOpaque) return undefined;
      const c = classifyShellPath(dirWord, homeDir);
      if (c.kind === 'opaque-tilde' || (c.kind === 'home' && targetState.homeMutated)) return undefined;
      return c.kind === 'home' || c.kind === 'absolute' ? c.resolved : resolve(targetState.cwd, c.value);
    };
    const resolveDirPath = (rawDir: string): string | undefined =>
      resolveDirWord({ raw: rawDir, value: rawDir, built: false, substitutions: [] });
    collectProgramSameCommandWrites(prog, rest, {
      recordWord: (w) => recordWriteWord(w, targetState),
      recordPath: (rawPath, built) => {
        if (built) targetState.opaqueWrite = true;
        else recordWritePathString(rawPath, targetState);
      },
      markOpaque: () => { targetState.opaqueWrite = true; },
      resolveDirWord,
      resolveDirPath,
      isExistingDir: isFolder,
    });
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
            noteUnread(onlyWhenRun(firstChars(a.value, 80)));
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
        noteUnread(onlyWhenRun(name));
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
          noteUnread(onlyWhenRun(name));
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
    if (state.cwdBuiltinsOpaque) {
      // An uncertain `cd()` override must NEVER overwrite `state.cwd` or clear `state.cwdOpaque`.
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
    const { knownFolders } = ctx;
    if (word.built || word.hasUnquotedGlob || word.hasUnquotedBrace) {
      noteUnread(onlyWhenRun(word.value));
      if (propagateCwd) { markOpaqueControlFlow(state); state.mutations += 1; }
      return;
    }
    ctx.isAboutScripts = true;
    if (!readScripts) {
      if (propagateCwd) { markOpaqueControlFlow(state); state.mutations += 1; }
      return;
    }
    const classified = classifyShellPath(word, homeDir);
    if (classified.kind === 'opaque-tilde') {
      noteUnread(leadsNowhereKnown(classified.raw));
      if (propagateCwd) { markOpaqueControlFlow(state); state.mutations += 1; }
      return;
    }
    if (classified.kind === 'home' && state.homeMutated) {
      noteUnread(folderUnknown(word.value));
      if (propagateCwd) { markOpaqueControlFlow(state); state.mutations += 1; }
      return;
    }
    if (classified.kind === 'relative' && state.cwdOpaque) {
      noteUnread(folderUnknown(word.value));
      if (propagateCwd) { markOpaqueControlFlow(state); state.mutations += 1; }
      return;
    }
    const resolved =
      classified.kind === 'home' || classified.kind === 'absolute'
        ? classified.resolved
        : resolvePathFollowSymlinks(state.cwd, classified.value);
    if (state.opaqueWrite) {
      noteUnread(fileMayChangeBefore(word.value));
      if (propagateCwd) { markOpaqueControlFlow(state); state.mutations += 1; }
      return;
    }
    let realResolved = resolved;
    try {
      realResolved = realPathOf(resolved);
    } catch {
      // keep lexical path if not yet resolvable
    }
    if (state.writtenPaths.has(resolved) || state.writtenPaths.has(realResolved)) {
      noteUnread(fileChangedBefore(word.value));
      if (propagateCwd) { markOpaqueControlFlow(state); state.mutations += 1; }
      return;
    }
    if (ctx.totalScriptReads >= 64) {
      if (propagateCwd) { markOpaqueControlFlow(state); state.mutations += 1; }
      noteTooDeep(DOES_TOO_MUCH);
      return;
    }
    // One that is read into this shell finds the functions and aliases of what stands before it. Exported functions, start files and
    // programs from other folders can do something else with a text, and so can what takes the output.
    const isInPlainForm = ctx.options.scriptsInPlainForm === true && !propagateCwd
      && !state.outputTaken && !state.exportedFunctions && state.bashEnvWords.length === 0 && !state.pathMutated;
    if (propagateCwd) {
      // Sourced files (`.` / `source`) MUST re-execute on every sequential invocation (e.g. after a subshell)
      // to propagate `cwd` changes; guard only against active cyclic recursion!
      if (activeScripts.has(resolved)) {
        markOpaqueControlFlow(state);
        state.mutations += 1;
        return;
      }
    } else {
      const visitKey = `${resolved}\0${state.cwd}\0${state.cwdOpaque ? '1' : '0'}\0${pipedStdin ? '1' : '0'}\0${state.mutations}\0${state.envRevision}\0${forceShell ? '1' : '0'}\0${isInPlainForm ? '1' : '0'}\0${forcedLanguage ?? ''}`;
      const isVisited = visitedScripts.has(visitKey);
      // Where it finds another folder for temporary files than the time before, it is looked at again.
      if (isVisited && Boolean(visitedScripts.get(visitKey)?.()) === Boolean(knownFolders?.())) return;
      visitedScripts.set(visitKey, knownFolders);
    }
    ctx.totalScriptReads += 1;
    const readRes = lookAtScript(`${maxScriptBytes} ${resolved}`);
    if (!readRes.ok) {
      visitor?.onScript?.(resolved);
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
      visitor?.onScript?.(resolved);
      ctx.noteWork(readRes.content.length / CHARS_A_STEP);
      activeScripts.add(resolved);
      try {
        const script = knownFolders && withTemporaryFolders(readRes.content, knownFolders);
        ctx.knownFolders = script?.known;
        const text = script?.text ?? readRes.content;
        if (propagateCwd) {
          untilLeft(state, () => walkText(text, state, depth + 1, pipedStdin));
        } else {
          const scriptChild = cloneChildProcessState(state);
          walkText(isInPlainForm ? plainForm(text, state.cwdOpaque ? undefined : state.cwd) : text, scriptChild, depth + 1, pipedStdin);
          mergeFilesystemWrites(state, scriptChild);
        }
      } finally {
        activeScripts.delete(resolved);
        ctx.knownFolders = knownFolders;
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
