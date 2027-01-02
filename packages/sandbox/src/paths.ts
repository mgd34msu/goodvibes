import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readlinkSync, realpathSync, statSync, symlinkSync, watch, type FSWatcher, type Stats,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { RefusedError } from '@goodvibes/contracts/chunked-rpc';
import { removeTreeSync } from './fs-safety.ts';
import { assertLeadsWhereAdded } from './project-path-guard.ts';
import { parseIpv4AnyForm, parseIpv6Hextets } from './ssrf.ts';

function joinRawPath(base: string, tail: string): string {
  if (!tail) return base;
  if (isAbsolute(tail)) return tail;
  if (base.endsWith('/') || (process.platform === 'win32' && base.endsWith('\\'))) {
    return `${base}${tail}`;
  }
  return `${base}/${tail}`;
}

function splitPathForWalk(rawAbs: string): { readonly root: string; readonly segments: string[] } {
  if (process.platform === 'win32') {
    const driveMatch = /^([A-Za-z]:[\\/])(.*)$/.exec(rawAbs);
    if (driveMatch?.[1]) {
      return { root: driveMatch[1], segments: (driveMatch[2] ?? '').split(/[\\/]+/).filter(Boolean) };
    }
    const uncMatch = /^(\\\\[^\\/]+[\\/][^\\/]+)(?:[\\/](.*))?$/.exec(rawAbs);
    if (uncMatch?.[1]) {
      return { root: uncMatch[1], segments: (uncMatch[2] ?? '').split(/[\\/]+/).filter(Boolean) };
    }
  }
  const rest = rawAbs.startsWith('/') ? rawAbs.slice(1) : rawAbs;
  return { root: '/', segments: rest.split('/').filter(Boolean) };
}

/** With the code the system itself gives for it. */
export const tooManyLinks = (path: string): Error =>
  Object.assign(new Error(`Too many symlink hops while resolving "${path}"`), { code: 'ELOOP' });

/** A path with slashes only, to compare or to show. Everywhere but on Windows a backslash is part of a name and stays. */
export const withSlashes = (path: string): string => (process.platform === 'win32' ? path.replaceAll('\\', '/') : path);

/** Everywhere but on Windows a name can hold a backslash. Bun's `realpathSync` takes it for a slash all the same, and finds another file or none. */
const isReadRightByBun = (path: string): boolean => process.platform === 'win32' || !path.includes('\\');

/**
 * On macOS, Bun's `realpathSync` opens what is there, and so does its `native`. So this can mean only that the user may not read it, and
 * not that it can't be found.
 */
const mayBeFound = (err: unknown): boolean => process.platform === 'darwin' && (err as NodeJS.ErrnoException).code === 'EACCES';

/** The real path of what is there, whatever its name is. Fails like `realpathSync` where nothing is. */
export function realPath(path: string): string {
  if (isReadRightByBun(path)) {
    try {
      return realpathSync(path);
    } catch (err) {
      if (!mayBeFound(err)) throw err;
    }
  }
  statSync(path);
  return resolveRealOrParent(path);
}

/** `watch` of `node:fs` for a folder with any name. Of a link, Bun takes what the link says as it is, so the link is only needed for a moment. */
export function watchFolder(folder: string, options: { readonly recursive?: boolean }, heard: (event: string, name: string | null) => void): FSWatcher {
  if (isReadRightByBun(folder)) return watch(folder, { persistent: false, ...options }, heard);
  const place = mkdtempSync(join(tmpdir(), 'gv-watch-'));
  const link = join(place, 'folder');
  try {
    symlinkSync(resolve(folder), link);
    return watch(link, { persistent: false, ...options }, heard);
  } finally {
    removeTreeSync(place);
  }
}

export function resolveRealOrParent(p: string, hops = 0): string {
  if (hops > 32) {
    throw tooManyLinks(p);
  }
  // Prepare raw absolute path WITHOUT lexically collapsing `..` before OS symlink resolution.
  let rawAbs: string;
  if (isAbsolute(p)) {
    rawAbs = p;
  } else {
    let baseCwd: string;
    try {
      baseCwd = realPath(process.cwd());
    } catch {
      baseCwd = process.cwd();
    }
    rawAbs = joinRawPath(baseCwd, p);
  }

  // Only use the `realpathSync` fast path when the path contains NO `..` segments:
  // Bun 1.3.14 on Linux lexically collapses `<symlink>/..` before calling OS `realpath`
  // when the lexically-collapsed path exists, diverging from POSIX kernel resolution.
  if (!/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(rawAbs) && isReadRightByBun(rawAbs)) {
    try {
      return realpathSync(rawAbs);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR' && !mayBeFound(err)) {
        throw err;
      }
    }
  }

  // Component-by-component resolution so every live or dangling symlink is expanded BEFORE `..` collapses it.
  const initial = splitPathForWalk(rawAbs);
  let current = initial.root;
  const remaining = [...initial.segments];
  let hopCount = hops;
  let head = 0;

  while (head < remaining.length) {
    const seg = remaining[head]!;
    head += 1;
    if (seg === '' || seg === '.') {
      continue;
    }
    if (seg === '..') {
      current = dirname(current);
      continue;
    }
    const nextCandidate = join(current, seg);
    let st: Stats | null = null;
    try {
      st = lstatSync(nextCandidate);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        throw err;
      }
    }
    if (st && st.isSymbolicLink()) {
      hopCount += 1;
      if (hopCount > 32) {
        throw tooManyLinks(p);
      }
      const linkTarget = readlinkSync(nextCandidate);
      const tail = remaining.slice(head);
      if (isAbsolute(linkTarget)) {
        const parsedTarget = splitPathForWalk(linkTarget);
        current = parsedTarget.root;
        remaining.length = 0;
        remaining.push(...parsedTarget.segments, ...tail);
        head = 0;
      } else {
        const targetSegs = process.platform === 'win32'
          ? linkTarget.split(/[\\/]+/).filter(Boolean)
          : linkTarget.split('/').filter(Boolean);
        remaining.length = 0;
        remaining.push(...targetSegs, ...tail);
        head = 0;
      }
      continue;
    }
    current = nextCandidate;
  }

  // Canonicalize the deepest existing prefix via `realpathSync` so OS-level canonical casing
  // (e.g. macOS APFS `/ETC` -> `/private/etc`, `/Users/alice/.GoodVibes` -> `/Users/alice/.goodvibes`)
  // and firmlink/mount targets are applied even after `..` traversal or when trailing segments do not exist yet.
  const missingTail: string[] = [];
  let probe = current;
  while (true) {
    if (isReadRightByBun(probe)) {
      try {
        const canonicalPrefix = realpathSync(probe);
        return missingTail.length > 0 ? join(canonicalPrefix, ...missingTail) : canonicalPrefix;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR' && !mayBeFound(err)) {
          return current;
        }
      }
    }
    const parent = dirname(probe);
    if (parent === probe) {
      return current;
    }
    const base = probe.slice(parent.endsWith('/') || parent.endsWith('\\') ? parent.length : parent.length + 1);
    if (base) missingTail.unshift(base);
    probe = parent;
  }
}

/** The system follows no more links than that for one path. */
const MOST_LINKS = 40;

/**
 * `resolveRealOrParent`, but a link that leads to itself, or in a circle with others, is a place like a name where nothing is yet:
 * nobody can open it, and it can be replaced.
 */
export function realPlaceOf(path: string): string {
  try {
    return resolveRealOrParent(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ELOOP') throw err;
  }
  const { root, segments } = splitPathForWalk(isAbsolute(path) ? path : joinRawPath(process.cwd(), path));
  let at = root;
  let left = [...segments];
  /** The links it is within, and how many names come after each. */
  let following: { readonly link: string; readonly after: number }[] = [];
  for (let links = 0; left.length > 0;) {
    following = following.filter(({ after }) => left.length > after);
    const [name = '', ...rest] = left;
    left = rest;
    if (name === '' || name === '.') continue;
    if (name === '..') {
      at = dirname(at);
      continue;
    }
    const next = join(at, name);
    const target = linkTargetOf(next);
    if (target === undefined) {
      at = next;
      continue;
    }
    if (links === MOST_LINKS || following.some(({ link }) => link === next)) {
      return join(next, ...left.slice(left.length - (following[0]?.after ?? left.length)));
    }
    links += 1;
    following.push({ link: next, after: left.length });
    const onward = isAbsolute(target) ? splitPathForWalk(target) : undefined;
    if (onward) at = onward.root;
    left = [...(onward?.segments ?? withSlashes(target).split('/')), ...left];
  }
  return at;
}

function linkTargetOf(path: string): string | undefined {
  try {
    return readlinkSync(path);
  } catch {
    return undefined; // It is no link.
  }
}

export function isCaseInsensitivePlatform(): boolean {
  return process.platform === 'darwin' || process.platform === 'win32';
}

/** Signs that can't be seen. Older disks of a Mac leave them out of a name. */
const UNSEEN = '\\u200c-\\u200f\\u202a-\\u202e\\u206a-\\u206f\\ufeff';
/** Those, and what the disk of a Mac takes for plain letters: `ß` for `ss`, `ſ` for `s`, the sign for kelvin for `k`, `ﬁ` for `fi`. */
const FOR_LETTERS = new RegExp(`[${UNSEEN}\\u00df\\u017f\\u1e9e\\u212a\\ufb00-\\ufb06]`, 'g');
const ASCII = /^[\x00-\x7f]*$/;

const withoutUnseen = (text: string): string => text.replace(new RegExp(`[${UNSEEN}]`, 'g'), '');
/** Some letters only have the same small ones once they were made large. */
const inSmallLetters = (text: string): string => withoutUnseen(text).toLowerCase().toUpperCase().toLowerCase();

/** A path as it is compared by a disk that takes `A` and `a` for the same, and an `é` whether it is one sign or two. */
const inOneSpelling = (path: string): string => (ASCII.test(path) ? path.toLowerCase() : inSmallLetters(path.normalize('NFD')));

/** In lower case, and where the disk may take more letters for the same, all of these in one spelling. */
export const foldCase = (text: string): string => (isCaseInsensitivePlatform() ? inOneSpelling(text) : text.toLowerCase());

/** A text in which names of files are looked for: with the plain letters for which the disk may take other signs. */
export const inPlainLetters = (text: string): string =>
  (!isCaseInsensitivePlatform() || ASCII.test(text) ? text : text.replace(FOR_LETTERS, (sign) => inSmallLetters(sign)));

function stripTrailingSeparators(p: string): string {
  if (p.length <= 1 || !(p.endsWith('/') || p.endsWith('\\'))) return p;
  if (/^[a-zA-Z]:[\\/]+$/.test(p)) {
    return `${p.slice(0, 2)}/`;
  }
  // Everywhere but on Windows a name can end in a backslash.
  return p.replace(process.platform === 'win32' || isWindowsStylePath(p) ? /[\\/]+$/ : /\/+$/, '');
}

export function normalizePathForCompare(p: string, caseInsensitive = isCaseInsensitivePlatform()): string {
  const norm = stripTrailingSeparators(p);
  return caseInsensitive ? inOneSpelling(norm) : norm;
}

export function isPathEqual(a: string, b: string, caseInsensitive = isCaseInsensitivePlatform()): boolean {
  return normalizePathForCompare(a, caseInsensitive) === normalizePathForCompare(b, caseInsensitive);
}

/** From the root, without `.`, `..` or double slashes: then a path is inside another if it begins with it. */
const isPlainPath = (path: string): boolean => path.startsWith('/') && !/\/(?:\.{0,2}\/|\.{1,2}$)/.test(path);

export function isPathAtOrInside(candidate: string, ancestor: string, caseInsensitive = isCaseInsensitivePlatform()): boolean {
  const candNorm = normalizePathForCompare(candidate, caseInsensitive);
  const ancNorm = normalizePathForCompare(ancestor, caseInsensitive);
  if (candNorm === ancNorm) return true;
  // The sandbox compares thousands of pairs for each command, and `relative` is slow.
  if (isPlainPath(candNorm) && isPlainPath(ancNorm)) return candNorm.startsWith(ancNorm === '/' ? '/' : `${ancNorm}/`);
  return !escapesRelative(relative(ancNorm, candNorm));
}

export function isPathStrictlyInside(candidate: string, ancestor: string, caseInsensitive = isCaseInsensitivePlatform()): boolean {
  const candNorm = normalizePathForCompare(candidate, caseInsensitive);
  const ancNorm = normalizePathForCompare(ancestor, caseInsensitive);
  if (candNorm === ancNorm) return false;
  if (isPlainPath(candNorm) && isPlainPath(ancNorm)) return candNorm.startsWith(ancNorm === '/' ? '/' : `${ancNorm}/`);
  const rel = relative(ancNorm, candNorm);
  return rel !== '' && !escapesRelative(rel);
}

const aboveIt = (path: string): string => path.slice(0, path.lastIndexOf('/')) || '/';

function isAtOrBelow(path: string, folders: ReadonlySet<string>): boolean {
  if (folders.size === 0) return false;
  for (let at = path; ; at = aboveIt(at)) {
    if (folders.has(at)) return true;
    if (at === '/') return false;
  }
}

/** Whether a path is one of these folders or lies in one. Goes up from the path, so the number of folders costs nothing. */
export const isInOneOf = (path: string, folders: ReadonlySet<string>): boolean => isAtOrBelow(isPlainPath(path) ? path : resolve(path), folders);

/** Whether it lies in one of them. */
export const isStrictlyInOneOf = (path: string, folders: ReadonlySet<string>): boolean =>
  isAtOrBelow(aboveIt(isPlainPath(path) && !path.endsWith('/') ? path : resolve(path)), folders);

/** Asks only once about each path. */
export function remembered<T>(ask: (path: string) => T): (path: string) => T {
  const answers = new Map<string, T>();
  return (path) => {
    const known = answers.get(path);
    if (known !== undefined || answers.has(path)) return known as T;
    const answer = ask(path);
    answers.set(path, answer);
    return answer;
  };
}

/** `pathEntryLstat` for the many paths that are asked for while one command is prepared. In a folder that isn't there, nothing is. */
export function rememberedEntries(): typeof pathEntryLstat {
  const entries = new Map<string, ReturnType<typeof pathEntryLstat>>();
  return (path) => {
    let entry = entries.get(path);
    if (entry === undefined) entries.set(path, entry = entries.get(aboveIt(path)) === null ? null : pathEntryLstat(path));
    return entry;
  };
}

/**
 * `realPlaceOf` for as many. Not for macOS: of an entry that is no link, only the folder it lies in can have another
 * real path, but there also its case.
 */
export function rememberedRealPaths(lstat = rememberedEntries()): (path: string) => string {
  const realOf = remembered((path): string => {
    const name = path.slice(path.lastIndexOf('/') + 1);
    if (!isAbsolute(path) || name === '' || name === '.' || name === '..') return realPlaceOf(path);
    const folder = aboveIt(path);
    const real = folder === '/' ? folder : realOf(folder);
    if (lstat(path)?.isSymbolicLink()) return realPlaceOf(path);
    return real === '/' ? `/${name}` : `${real}/${name}`;
  });
  return realOf;
}

/** Folders to compare many paths with. Only for real paths on Linux, where capital letters matter. */
export class FolderSet {
  private readonly folders: ReadonlySet<string>;
  private readonly above = new Set<string>();

  constructor(folders: readonly string[]) {
    this.folders = new Set(folders.map((folder) => resolve(folder)));
    for (const folder of this.folders) {
      for (let at = dirname(folder); !this.above.has(at); at = dirname(at)) this.above.add(at);
    }
  }

  /** Whether a path is one of them or lies in one. */
  holds(path: string): boolean {
    return isInOneOf(path, this.folders);
  }

  /** Whether one of them lies in this folder. */
  hasOneIn(folder: string): boolean {
    return this.above.has(folder);
  }
}

/** Whether a path that `relative` gave leads out of its folder. The name of a file in it may begin with two dots too. */
export function escapesRelative(rel: string): boolean {
  return rel === '..' || withSlashes(rel).startsWith('../') || isAbsolute(rel);
}

/** Resolve a path through live and dangling symlinks up to 32 hops. */
export function resolvePathThroughSymlinks(p: string): string {
  return resolveRealOrParent(p);
}

/** Canonical set of system root directories forbidden as workspace or PTY roots. */
const FORBIDDEN_SYSTEM_ROOTS: ReadonlySet<string> = new Set([
  '/',
  '/etc',
  '/var',
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/proc',
  '/sys',
  '/dev',
  '/dev/shm',
  '/boot',
  '/root',
  '/home',
  '/Users',
  '/tmp',
  '/private/tmp',
  '/var/tmp',
  '/private/var/tmp',
  '/run',
  '/var/run',
  '/var/log',
  '/var/lib',
  '/var/spool',
  '/var/db',
  '/System',
  '/Library',
  '/Applications',
  '/private',
  '/private/etc',
  '/private/var',
  '/private/var/run',
  '/private/var/log',
  '/private/var/db',
  '/var/root',
  '/private/var/root',
]);

const FORBIDDEN_SYSTEM_PREFIXES: readonly string[] = [
  '/etc/',
  '/usr/',
  '/bin/',
  '/sbin/',
  '/lib/',
  '/lib64/',
  '/proc/',
  '/sys/',
  '/dev/',
  '/boot/',
  '/root/',
  '/run/',
  '/var/run/',
  '/var/log/',
  '/var/lib/',
  '/var/spool/',
  '/var/db/',
  '/System/',
  '/Library/',
  '/Applications/',
  '/private/etc/',
  '/private/var/run/',
  '/private/var/log/',
  '/private/var/db/',
  '/var/root/',
  '/private/var/root/',
];

const FORBIDDEN_SYSTEM_ROOTS_LOWER: ReadonlySet<string> = new Set(
  [...FORBIDDEN_SYSTEM_ROOTS].map((p) => p.toLowerCase()),
);

const FORBIDDEN_SYSTEM_PREFIXES_LOWER: readonly string[] = FORBIDDEN_SYSTEM_PREFIXES.map((p) => p.toLowerCase());

/** The home folders of root on Linux and macOS. */
const HOMES_OF_ROOT: ReadonlySet<string> = new Set(['/root', '/var/root', '/private/var/root']);
/** Where the desktop puts drives (`/run/media/<name>/<drive>`) and the folders of network drives. */
const DRIVE_IN_RUN = /^(?:\/var)?\/run\/(?:media|user\/\d+\/gvfs)\/./i;

/** The home folder of the account that GoodVibes runs as, by its name and where it really is, unless it is a folder of the system itself. */
function ownHomes(): readonly string[] {
  const home = process.env['HOME']?.trim() || homedir();
  return [...new Set([home, resolveRealOrParent(home)])].filter((path) => path.startsWith('/') && (HOMES_OF_ROOT.has(path) || !FORBIDDEN_SYSTEM_ROOTS.has(path)));
}

/**
 * Whether something is the person's although it may lie in a folder of the system: a drive, or the own home folder. That one is
 * `/root` on many servers, and below `/var/lib` for a service with an account of its own.
 */
export function isOfPersonInSystem(path: string, caseInsensitive = isCaseInsensitivePlatform()): boolean {
  return isPlainPath(path) && (DRIVE_IN_RUN.test(path) || ownHomes().some((home) => isPathAtOrInside(path, home, caseInsensitive)));
}

const WINDOWS_FORBIDDEN_ROOT_RE = /^(?:[a-z]:\/?|[a-z]:\/users|(?:\\\\|\/\/)[?.][\\/].*|(?:\\\\|\/\/)[^\\/]+(?:[\\/][^\\/]+)?[\\/]?)$/i;
const WINDOWS_FORBIDDEN_SUBTREE_RE = /^[a-z]:\/(?:windows|program files(?: \(x86\))?|programdata|system volume information|recovery|\$recycle\.bin)(?:\/|$)/i;

function isLoopbackOrUnspecifiedIpv6Hextets(h: readonly number[]): boolean {
  if (h.length !== 8) return true;
  const firstFiveZero = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0;
  // Unspecified `::` or loopback `::1`
  if (firstFiveZero && h[5] === 0 && h[6] === 0 && (h[7] === 0 || h[7] === 1)) {
    return true;
  }
  // IPv4-mapped `::ffff:a.b.c.d`, IPv4-compatible `::a.b.c.d`, or IPv4-translated `::ffff:0:a.b.c.d`
  const isEmbeddedIpv4 =
    (firstFiveZero && (h[5] === 0xffff || h[5] === 0))
    || (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0);
  if (isEmbeddedIpv4) {
    const firstOctet = (h[6]! >> 8) & 0xff;
    if (firstOctet === 127 || firstOctet === 0) return true;
  }
  return false;
}

function isLoopbackOrUnspecifiedIpv6String(rawHost: string): boolean {
  const withoutZone = rawHost.replace(/%.*$/, '');
  const hextets = parseIpv6Hextets(withoutZone);
  if (hextets === null) return true; // fail closed on malformed IPv6 literal
  return isLoopbackOrUnspecifiedIpv6Hextets(hextets);
}

/**
 * Return true when a Windows UNC server is a local/loopback/unspecified alias (`localhost`,
 * `*.localhost`, any IPv4 octal/hex/decimal/shorthand/mixed-radix form in `127.0.0.0/8` or
 * `0.0.0.0/8`, any IPv6 loopback/unspecified/embedded-IPv4 form including `*.ipv6-literal.net`,
 * `.`, `..`) OR the share is a Windows hidden / administrative share ending in `$` (`C$`, `ADMIN$`,
 * `IPC$`, `PRINT$`, etc.).
 */
export function isDisallowedWindowsUncHostOrShare(server: string, share: string): boolean {
  const serverTrimmed = server.trim();
  const shareTrimmed = share.trim();
  // Fail closed on Windows WebClient/WebDAV UNC server qualifiers (`\\host@80\...`, `\\host@SSL\...`).
  if (serverTrimmed.includes('@')) return true;
  const serverNoTrail = serverTrimmed.replace(/[. ]+$/, '').toLowerCase();
  const host = serverNoTrail.startsWith('[') && serverNoTrail.endsWith(']')
    ? serverNoTrail.slice(1, -1)
    : serverNoTrail;
  if (!host || host === '.' || host === '..') return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.includes(':')) {
    if (isLoopbackOrUnspecifiedIpv6String(host)) return true;
  } else if (host.endsWith('.ipv6-literal.net')) {
    const prefix = host.slice(0, -'.ipv6-literal.net'.length).replace(/s.*$/i, '');
    const decodedIpv6 = prefix.replace(/-/g, ':');
    if (isLoopbackOrUnspecifiedIpv6String(decodedIpv6)) return true;
  } else {
    const v4 = parseIpv4AnyForm(host);
    if (v4 !== null && (v4[0] === 127 || v4[0] === 0)) {
      return true;
    }
  }

  const shareNorm = shareTrimmed.replace(/:.*$/, '').replace(/[. ]+$/, '').toLowerCase();
  if (!shareNorm || shareNorm === '.' || shareNorm === '..') return true;
  if (shareNorm.endsWith('$')) return true;
  return false;
}

function normalizeWindowsUncSubpathSegments(rawSegments: readonly string[]): {
  readonly segments: readonly string[];
  readonly escapedShareRoot: boolean;
} {
  const segs: string[] = [];
  let escapedShareRoot = false;
  for (const rawSeg of rawSegments) {
    if (!rawSeg || rawSeg === '.') continue;
    if (rawSeg === '..') {
      if (segs.length === 0) escapedShareRoot = true;
      else segs.pop();
      continue;
    }
    const cleaned = rawSeg.replace(/:.*$/, '').replace(/[. ]+$/, '');
    if (!cleaned || cleaned === '.') continue;
    if (cleaned === '..') {
      if (segs.length === 0) escapedShareRoot = true;
      else segs.pop();
      continue;
    }
    segs.push(cleaned);
  }
  return { segments: segs, escapedShareRoot };
}

export function parseWindowsUncComponents(rawPath: string): {
  readonly isDeviceUnc: boolean;
  readonly server: string;
  readonly share: string;
  readonly subpathSegments: readonly string[];
  readonly escapedShareRoot: boolean;
} | null {
  const slashNorm = rawPath.trim().replaceAll('/', '\\');
  let rest: string;
  let isDeviceUnc = false;
  if (/^\\\\[?.]\\unc\\/i.test(slashNorm)) {
    isDeviceUnc = true;
    rest = slashNorm.slice(8);
  } else if (/^\\\\[?.]\\/.test(slashNorm)) {
    return null;
  } else if (slashNorm.startsWith('\\\\')) {
    rest = slashNorm.slice(2);
  } else {
    return null;
  }
  const parts = rest.split('\\').filter(Boolean);
  const normalized = normalizeWindowsUncSubpathSegments(parts.slice(2));
  return {
    isDeviceUnc,
    server: parts[0] ?? '',
    share: parts[1] ?? '',
    subpathSegments: normalized.segments,
    escapedShareRoot: normalized.escapedShareRoot,
  };
}

export function isWindowsStylePath(candidate: string): boolean {
  return (
    /^[a-zA-Z]:(?:[\\/]|$)/.test(candidate)
    || /^\\\\/.test(candidate)
    || /^\/\/[?.][\\/]/.test(candidate)
    || /^\/\/[^\\/]+[\\/][^\\/]/.test(candidate)
  );
}

function normalizeWindowsDrivePathForForbiddenCheck(rawPath: string): string {
  const drive = rawPath.slice(0, 2);
  const rest = rawPath.slice(2);
  const segs: string[] = [];
  for (const rawSeg of rest.split(/[\\/]+/)) {
    if (!rawSeg || rawSeg === '.') continue;
    if (rawSeg === '..') {
      segs.pop();
      continue;
    }
    const cleaned = rawSeg.replace(/:.*$/, '').replace(/[. ]+$/, '');
    if (!cleaned || cleaned === '.') continue;
    if (cleaned === '..') {
      segs.pop();
      continue;
    }
    segs.push(cleaned);
  }
  return segs.length === 0 ? `${drive}/` : `${drive}/${segs.join('/')}`;
}

export function matchesForbiddenSystemPath(candidate: string, caseInsensitive = isCaseInsensitivePlatform()): boolean {
  const trimmed = candidate.trim();
  if (isWindowsStylePath(trimmed)) {
    const unc = parseWindowsUncComponents(trimmed);
    if (unc !== null) {
      if (unc.escapedShareRoot || unc.subpathSegments.length === 0 || isDisallowedWindowsUncHostOrShare(unc.server, unc.share)) {
        return true;
      }
    }
    const isUncOrDevice = trimmed.startsWith('\\\\') || trimmed.startsWith('//');
    const winForward = isUncOrDevice
      ? trimmed.replace(/[\\/]+$/, '')
      : stripTrailingSeparators(trimmed).replace(/\\/g, '/');
    if (WINDOWS_FORBIDDEN_ROOT_RE.test(winForward) || WINDOWS_FORBIDDEN_SUBTREE_RE.test(winForward)) {
      return true;
    }
    if (!isUncOrDevice && /^[a-zA-Z]:/.test(trimmed)) {
      const normalizedDrive = normalizeWindowsDrivePathForForbiddenCheck(trimmed);
      if (WINDOWS_FORBIDDEN_ROOT_RE.test(normalizedDrive) || WINDOWS_FORBIDDEN_SUBTREE_RE.test(normalizedDrive)) {
        return true;
      }
    }
  }
  const norm = normalizePathForCompare(trimmed, caseInsensitive);
  const roots = caseInsensitive ? FORBIDDEN_SYSTEM_ROOTS_LOWER : FORBIDDEN_SYSTEM_ROOTS;
  const prefixes = caseInsensitive ? FORBIDDEN_SYSTEM_PREFIXES_LOWER : FORBIDDEN_SYSTEM_PREFIXES;
  return (roots.has(norm) || prefixes.some((prefix) => norm.startsWith(prefix))) && !isOfPersonInSystem(norm, caseInsensitive);
}

export function macPathVariants(pathStr: string): string[] {
  const variants = new Set<string>([pathStr]);
  if (/^\/private\//i.test(pathStr)) {
    variants.add(pathStr.slice('/private'.length));
  } else if (/^\/(?:tmp|var|etc)(?:\/|$)/i.test(pathStr)) {
    variants.add(`/private${pathStr}`);
  }
  return [...variants];
}

/** `realPlaceOf` for an entry of a folder that is resolved already. It takes one look, also when the entry is missing. */
function resolveEntry(realFolder: string, name: string): string {
  const path = join(realFolder, name);
  if (isCaseInsensitivePlatform()) return realPlaceOf(path);
  try {
    return lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ? realPlaceOf(path) : path;
  } catch {
    return realPlaceOf(path);
  }
}

/** `realPlaceOf` for many paths, most of which are in the same few folders: each folder is looked at once. */
export function realPathsOf(paths: readonly string[]): readonly string[] {
  const known = new Map<string, string>();
  const isMissing = new Map<string, boolean>();
  const look = (path: string): string => {
    let real = known.get(path);
    if (real !== undefined) return real;
    const above = dirname(path);
    if (above === path) return path;
    const folder = look(above);
    const isGone = isMissing.get(above) ?? !existsSync(folder);
    isMissing.set(above, isGone);
    real = isGone ? join(folder, basename(path)) : resolveEntry(folder, basename(path));
    known.set(path, real);
    return real;
  };
  return paths.map(look);
}

/** Return canonical GoodVibes product home roots (`~/.goodvibes`, `~/.goodvibes/v3`, `~/.goodvibes/v4`, `~/.goodvibes/next`, and custom `GOODVIBES_HOME`/`GOODVIBES_DAEMON_HOME`) resolved through symlinks. */
export function listGoodVibesProductHomes(
  homeDir?: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string[] {
  const effectiveHome = homeDir ?? (env['HOME']?.trim() || homedir());
  const set = new Set<string>();
  if (effectiveHome) {
    const lexicalHome = resolve(effectiveHome);
    const realHome = resolveRealOrParent(effectiveHome);
    let realRoot: string | undefined;
    try { realRoot = resolveEntry(realHome, '.goodvibes'); } catch { /* ignore */ }
    const realChildren = ['v3', 'v4', 'next'].map((name) => {
      try { return realRoot === undefined ? undefined : resolveEntry(realRoot, name); } catch { return undefined; }
    });
    for (const baseHome of new Set([lexicalHome, realHome])) {
      const root = join(baseHome, '.goodvibes');
      const lexical = [root, join(root, 'v3'), join(root, 'v4'), join(root, 'next')];
      [realRoot, ...realChildren].forEach((real, i) => {
        set.add(lexical[i]!);
        if (real !== undefined) set.add(real);
      });
    }
  }
  for (const envKey of ['GOODVIBES_HOME', 'GOODVIBES_DAEMON_HOME'] as const) {
    const raw = env[envKey]?.trim();
    if (raw) {
      const abs = resolve(raw);
      set.add(abs);
      try { set.add(resolveRealOrParent(raw)); } catch { /* ignore */ }
    }
  }
  return [...set];
}

/** The folder the assistant works in. Like a worktree it is open to the agent whose folder it is, although GoodVibes' own folder is closed. */
export const assistantFolder = (dataDir: string): string => join(dataDir, 'assistant');

/**
 * List canonical v4-only GoodVibes worktree root directories (`~/.goodvibes/v4/worktrees`
 * plus custom `GOODVIBES_HOME`/`GOODVIBES_DAEMON_HOME` worktrees when NOT resolving to v3 `~/.goodvibes` or `~/.goodvibes/v3`).
 * NEVER includes v3 `~/.goodvibes/worktrees` or `~/.goodvibes/v3/worktrees`.
 */
export function listV4GoodVibesWorktreeRoots(
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const home = homeDir ?? env['HOME'] ?? homedir();
  const isEqualOrInside = (candidate: string, ancestor: string): boolean =>
    isPathAtOrInside(candidate, ancestor);
  const v3Bases = new Set<string>();
  const v4Bases = new Set<string>();
  const roots = new Set<string>();
  if (home) {
    const v3 = resolve(join(home, '.goodvibes'));
    const v4 = resolve(join(home, '.goodvibes', 'v4'));
    for (const variant of macPathVariants(v3)) v3Bases.add(variant);
    try {
      for (const variant of macPathVariants(resolveRealOrParent(v3))) v3Bases.add(variant);
    } catch { /* ignore */ }
    for (const variant of macPathVariants(v4)) v4Bases.add(variant);
    try {
      for (const variant of macPathVariants(resolveRealOrParent(v4))) v4Bases.add(variant);
    } catch { /* ignore */ }
    roots.add(join(v4, 'worktrees'));
    try { roots.add(join(resolveRealOrParent(v4), 'worktrees')); } catch { /* ignore */ }
  }
  const isDisallowedV3Location = (candidate: string): boolean => {
    const variants = macPathVariants(candidate);
    const insideV3 = variants.some((c) => [...v3Bases].some((v3b) => isEqualOrInside(c, v3b)));
    if (!insideV3) return false;
    const insideV4 = variants.some((c) => [...v4Bases].some((v4b) => isEqualOrInside(c, v4b)));
    return !insideV4;
  };
  for (const envKey of ['GOODVIBES_HOME', 'GOODVIBES_DAEMON_HOME'] as const) {
    const raw = env[envKey]?.trim();
    if (!raw) continue;
    const abs = resolve(raw);
    let real = abs;
    try { real = resolveRealOrParent(raw); } catch { /* ignore */ }
    if (isDisallowedV3Location(abs) || isDisallowedV3Location(real)) continue;
    roots.add(join(abs, 'worktrees'));
    roots.add(join(real, 'worktrees'));
  }
  return [...roots];
}

/**
 * Folders that hold the new files of running commands (`new-file-staging.ts`), the one to use first.
 * `GOODVIBES_HOME` comes before `~/.goodvibes/v4`, as for everything else GoodVibes stores.
 */
export function listStandInRoots(
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const home = homeDir ?? (env['HOME']?.trim() || homedir());
  const roots = new Set<string>();
  for (const raw of [env['GOODVIBES_HOME']?.trim(), env['GOODVIBES_DAEMON_HOME']?.trim(), home ? join(home, '.goodvibes', 'v4') : undefined]) {
    if (!raw) continue;
    try {
      roots.add(join(resolveRealOrParent(resolve(raw)), 'new-files'));
    } catch {
      // An unreadable or circular link: not usable.
    }
  }
  return [...roots];
}

/** The `<folder>`s of running commands that lie on another disk (`disk-backed-folders.ts`). */
export const standInsElsewhere = new Set<string>();

/** True for what a running command has made (`new-files/<command>/<folder>/<name>` and below), not for the folders around it. */
export function isStandInContentPath(path: string, homeDir?: string, env: NodeJS.ProcessEnv = process.env): boolean {
  for (const folder of standInsElsewhere) if (path.startsWith(`${folder}/`)) return true;
  return listStandInRoots(homeDir, env).some((root) => {
    const rel = relative(root, path);
    return rel !== '' && !escapesRelative(rel) && rel.split('/').length >= 3;
  });
}

export function isV4GoodVibesWorktreePathImpl(
  rawPath: string,
  homeDir: string | undefined,
  env: NodeJS.ProcessEnv,
  caseInsensitive: boolean,
): boolean {
  const abs = resolve(rawPath);
  const absNorm = stripTrailingSeparators(abs);
  const real = resolveRealOrParent(rawPath);
  const realNorm = stripTrailingSeparators(real);
  const wtRoots = listV4GoodVibesWorktreeRoots(homeDir, env).flatMap((r) => macPathVariants(r));
  const insideAnyRoot = (candidate: string): boolean => wtRoots.some((wtRoot) => (
    isPathStrictlyInside(candidate, wtRoot, caseInsensitive) || isPathAtOrInside(candidate, assistantFolder(dirname(wtRoot)), caseInsensitive)));
  if (insideAnyRoot(absNorm) && insideAnyRoot(realNorm)) return true;
  return isStandInContentPath(absNorm, homeDir, env) && isStandInContentPath(realNorm, homeDir, env);
}

/**
 * Return true ONLY when both the lexical and symlink-resolved forms of `rawPath`
 * sit strictly inside a v4 GoodVibes worktree root (`~/.goodvibes/v4/worktrees/<id>`),
 * at or inside the folder the assistant works in, or inside a folder that a running command has just made in the home folder.
 * Never matches v3 `~/.goodvibes/worktrees/*` or the `worktrees` parent directory itself.
 */
export function isV4GoodVibesWorktreePath(
  rawPath: string,
  homeDir?: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return isV4GoodVibesWorktreePathImpl(rawPath, homeDir, env, isCaseInsensitivePlatform());
}

/**
 * Refuse any path targeting GoodVibes's own product homes (`~/.goodvibes`, `~/.goodvibes/v4`),
 * while carving out legitimate v4 worktrees under `~/.goodvibes/v4/worktrees/<id>`.
 * v3 `~/.goodvibes/worktrees/*` remains strictly refused.
 */
export function assertNotGoodVibesProductHome(resolvedPath: string, label = 'path'): void {
  assertNotInProductHome(resolvedPath, resolveRealOrParent(resolvedPath), label);
}

function assertNotInProductHome(resolvedPath: string, realPath: string, label: string): void {
  const candidates = [...new Set<string>([stripTrailingSeparators(resolvedPath), stripTrailingSeparators(realPath)])];
  const homes = listGoodVibesProductHomes().map(stripTrailingSeparators);
  // Almost every path is somewhere else, and this is asked many times for each reply.
  const inside = candidates.filter((candidate) => homes.some((home) => isPathAtOrInside(candidate, home)));
  if (inside.length === 0 || (isV4GoodVibesWorktreePath(resolvedPath) && isV4GoodVibesWorktreePath(realPath))) return;
  const refused = inside.filter((candidate) => !isStandInContentPath(candidate));
  const home = homes.find((folder) => refused.some((candidate) => isPathAtOrInside(candidate, folder)));
  if (home !== undefined) throw new Error(`Refused access to GoodVibes product home "${home}" via ${label}`);
}

/**
 * Whether a path is one of GoodVibes' own databases, or one of SQLite's files beside it. The service must not open
 * these by itself, not even to read: closing any handle on them drops the locks SQLite holds on them in this process.
 * The next program that opens the database then takes it for unused and deletes the log the service still writes to.
 */
export function isGoodVibesDatabaseFile(path: string): boolean {
  if (!/\.(?:db|sqlite)(?:-wal|-shm|-journal)?$/i.test(path)) return false;
  try {
    assertNotGoodVibesProductHome(path);
    return false;
  } catch {
    return true;
  }
}

/**
 * Resolve `rawPath` through symlinks and reject system root directories, system subtrees,
 * and shared world-writable temp roots (`/tmp`, `/private/tmp`, `/var/tmp`, `/private/var/tmp`, `/dev/shm`)
 * so no sandbox backend can overmount host system or shared temp paths.
 */
export function assertNotForbiddenSystemCwd(rawPath: string, caseInsensitive = isCaseInsensitivePlatform()): string {
  const refused = (path: string): RefusedError =>
    new RefusedError('SYSTEM_FOLDER', `"${path}" is a system folder, and GoodVibes doesn't work in those. Choose a folder of your own.`);
  const trimmed = rawPath.trim();
  if (isWindowsStylePath(trimmed) && matchesForbiddenSystemPath(trimmed, true)) throw refused(trimmed);
  const absNorm = stripTrailingSeparators(resolve(rawPath));
  if (matchesForbiddenSystemPath(absNorm, caseInsensitive)) throw refused(absNorm);
  const realNorm = stripTrailingSeparators(resolveRealOrParent(rawPath));
  if (matchesForbiddenSystemPath(realNorm, caseInsensitive)) throw refused(realNorm);
  return realNorm;
}

/** For a path that was a real one when it was checked. */
export const leadsElsewhere = (path: string): Error =>
  Object.assign(new Error(`"${path}" leads somewhere else by now: there is a link in its way that was not there before`), { code: 'ELOOP' });

/** When the folder to start a program in is missing, the system only says that something is, and names the program. */
export function assertIsFolder(path: string): void {
  let st: Stats | undefined;
  try {
    st = statSync(path);
  } catch (err) {
    const code = err instanceof Error && 'code' in err ? err.code : '';
    if (code !== 'ENOENT' && code !== 'ENOTDIR') return;
  }
  if (st?.isDirectory()) return;
  throw new Error(st ? `"${path}" isn't a folder, so nothing can be started in it.` : `The folder "${path}" isn't there, so nothing can be started in it.`);
}

/** Starts a program in a folder that may have been deleted since it was looked at. */
export function startIn<T>(folder: string, start: () => T): T {
  try {
    return start();
  } catch (err) {
    assertIsFolder(folder);
    throw err;
  }
}

/**
 * Resolve `rawPath` through symlinks and reject system root directories, system subtrees,
 * or GoodVibes's own product homes (`~/.goodvibes`, `~/.goodvibes/v4`).
 * Single canonical home used by daemon, PTY, and policy layers.
 */
export function assertSafeWorkspaceDir(rawPath: string, label = 'workspace path'): string {
  let real: string;
  try {
    real = assertSafeNewWorkspaceDir(rawPath, label);
  } catch (err) {
    // A link that wasn't there before leads to the refused place: that is what the user has to know.
    assertLeadsWhereAdded(rawPath, resolveRealOrParent(rawPath));
    throw err;
  }
  assertLeadsWhereAdded(rawPath, real);
  return real;
}

/** For a folder that the user is adding, wherever it leads: that is where it leads from now on. */
export function assertSafeNewWorkspaceDir(rawPath: string, label = 'workspace path'): string {
  const abs = resolve(rawPath);
  const absNorm = stripTrailingSeparators(abs);
  const realNorm = assertNotForbiddenSystemCwd(rawPath);
  assertNotInProductHome(realNorm, realNorm, label);
  if (absNorm !== realNorm) assertNotGoodVibesProductHome(absNorm, label);
  return realNorm;
}

/** A path leads out of the folders it has to stay in. */
export class OutsideWorkspaceError extends Error {}

/** Ensure `targetPath` resolves cleanly inside `workspaceRoot` AND never targets GoodVibes's own product home. */
export function assertWithinWorkspace(workspaceRoot: string, targetPath: string): string {
  return assertWithin(workspaceRoot, targetPath, assertNotGoodVibesProductHome);
}

/** The same for a folder that GoodVibes keeps for itself in its product home. Not for a path that an agent works with. */
export function assertWithinOwnFolder(ownFolder: string, targetPath: string): string {
  return assertWithin(ownFolder, targetPath, () => {});
}

function assertWithin(workspaceRoot: string, targetPath: string, assertAllowed: (path: string, label: string) => void): string {
  const lexicalRoot = resolve(workspaceRoot);
  const root = resolveRealOrParent(workspaceRoot);
  assertLeadsWhereAdded(lexicalRoot, root);
  const lexicalFull = isAbsolute(targetPath) ? resolve(targetPath) : resolve(root, targetPath);
  const lexEscapesReal = !isPathAtOrInside(lexicalFull, root);
  const lexEscapesLex = !isPathAtOrInside(lexicalFull, lexicalRoot);
  // On macOS, `/var`, `/tmp`, and `/etc` are OS symlinks to `/private/{var,tmp,etc}`.
  // When `workspaceRoot` is already canonical (`/private/var/...`) and an absolute `targetPath`
  // arrives via its lexical alias (`/var/...`), allow the macOS OS-alias variant through lexical
  // screening — the realpath component check below still enforces strict workspace containment.
  const lexMatchesMacAlias =
    process.platform === 'darwin'
    && isAbsolute(targetPath)
    && macPathVariants(lexicalFull).some((v) => isPathAtOrInside(v, root) || isPathAtOrInside(v, lexicalRoot));
  if (lexEscapesReal && lexEscapesLex && !lexMatchesMacAlias) {
    throw new OutsideWorkspaceError(`Path "${targetPath}" escapes workspace root "${root}"`);
  }
  // Resolve symlinks component-by-component BEFORE `..` collapses them!
  const rawFull = isAbsolute(targetPath) ? targetPath : joinRawPath(root, targetPath);
  const realFull = resolveRealOrParent(rawFull);
  if (!isPathAtOrInside(realFull, root)) {
    throw new OutsideWorkspaceError(`Path "${targetPath}" escapes workspace root "${root}" via symlink`);
  }
  if (!isPathEqual(lexicalRoot, root) && !isAbsolute(targetPath)) {
    const rawLexFull = joinRawPath(lexicalRoot, targetPath);
    const realLexFull = resolveRealOrParent(rawLexFull);
    if (!isPathAtOrInside(realLexFull, root)) {
      throw new OutsideWorkspaceError(`Path "${targetPath}" escapes workspace root "${root}" via symlink`);
    }
    assertAllowed(realLexFull, `target "${targetPath}"`);
  }
  assertAllowed(lexicalFull, `target "${targetPath}"`);
  assertAllowed(realFull, `target "${targetPath}"`);
  return realFull;
}

/**
 * Multi-repo fail-closed workspace containment check: validates every root via
 * `assertSafeWorkspaceDir`, resolves `targetPath` through symlinks component-by-component,
 * and requires BOTH lexical and symlink-resolved paths to remain within a single allowed root
 * (never permitting cross-root symlink smuggling or GoodVibes product-home access).
 */
export function assertWithinAnyWorkspace(
  roots: readonly string[],
  targetPath: string,
): { readonly root: string; readonly resolvedPath: string } {
  if (roots.length === 0) {
    throw new Error('Refused workspace containment check: at least one workspace root is required');
  }
  const validatedRoots: Array<{ readonly raw: string; readonly lexical: string; readonly real: string }> = [];
  for (const rawRoot of roots) {
    if (!rawRoot || !rawRoot.trim()) {
      throw new Error('Refused workspace containment check: empty workspace root');
    }
    const real = assertSafeWorkspaceDir(rawRoot, 'workspace root');
    const lexical = resolve(rawRoot);
    validatedRoots.push({ raw: rawRoot, lexical, real });
  }

  const sortedBySpecificity = [...validatedRoots].sort((a, b) => b.real.length - a.real.length);

  if (isAbsolute(targetPath)) {
    for (const candidateRoot of sortedBySpecificity) {
      try {
        const resolvedPath = assertWithinWorkspace(candidateRoot.raw, targetPath);
        return { root: candidateRoot.real, resolvedPath };
      } catch {
        // Try next root
      }
    }
    assertLeadsWhereAdded(targetPath, resolveRealOrParent(targetPath));
    throw new OutsideWorkspaceError(`Path "${targetPath}" escapes all allowed workspace roots`);
  }

  const primary = validatedRoots[0]!;
  try {
    const resolvedInPrimary = assertWithinWorkspace(primary.raw, targetPath);
    for (const candidateRoot of sortedBySpecificity) {
      if (isPathEqual(candidateRoot.real, primary.real)) continue;
      try {
        const nestedResolved = assertWithinWorkspace(candidateRoot.raw, resolvedInPrimary);
        return { root: candidateRoot.real, resolvedPath: nestedResolved };
      } catch {
        // Not inside this nested root
      }
    }
    return { root: primary.real, resolvedPath: resolvedInPrimary };
  } catch {
    const lexicalFromPrimary = resolve(primary.real, targetPath);
    const realFromPrimary = resolveRealOrParent(joinRawPath(primary.real, targetPath));
    for (const candidateRoot of sortedBySpecificity) {
      const lexInside =
        isPathAtOrInside(lexicalFromPrimary, candidateRoot.real)
        || isPathAtOrInside(lexicalFromPrimary, candidateRoot.lexical)
        || (
          process.platform === 'darwin'
          && macPathVariants(lexicalFromPrimary).some(
            (v) => isPathAtOrInside(v, candidateRoot.real) || isPathAtOrInside(v, candidateRoot.lexical),
          )
        );
      if (lexInside && isPathAtOrInside(realFromPrimary, candidateRoot.real)) {
        assertNotGoodVibesProductHome(lexicalFromPrimary, `target "${targetPath}"`);
        assertNotGoodVibesProductHome(realFromPrimary, `target "${targetPath}"`);
        return { root: candidateRoot.real, resolvedPath: realFromPrimary };
      }
    }
    throw new OutsideWorkspaceError(`Path "${targetPath}" escapes all allowed workspace roots`);
  }
}

const SAFE_TMP_CWD_PREFIX_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const privateSafeTmpCwdCache = new Map<string, string>();
const fallbackPrivateTmpDirs = new Set<string>();
let fallbackCleanupRegistered = false;

function registerFallbackPrivateTmpCleanup(dirPath: string): void {
  fallbackPrivateTmpDirs.add(dirPath);
  if (fallbackCleanupRegistered) return;
  fallbackCleanupRegistered = true;
  process.once('exit', () => {
    for (const d of fallbackPrivateTmpDirs) {
      try { removeTreeSync(d); } catch { /* ignore */ }
    }
  });
}

function tryVerifyPrivateSafeTmpDir(candidate: string): string | null {
  let st: Stats;
  try {
    st = lstatSync(candidate);
  } catch {
    return null;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    return null;
  }
  if (process.platform !== 'win32' && typeof process.getuid === 'function') {
    const uid = process.getuid();
    if (st.uid !== uid) {
      return null;
    }
    if ((st.mode & 0o077) !== 0) {
      try {
        chmodSync(candidate, 0o700);
      } catch {
        return null;
      }
      let after: Stats;
      try {
        after = lstatSync(candidate);
      } catch {
        return null;
      }
      if (after.isSymbolicLink() || !after.isDirectory() || after.uid !== uid || (after.mode & 0o077) !== 0) {
        return null;
      }
    }
  }
  try {
    return assertSafeWorkspaceDir(candidate, 'private safe temporary working directory');
  } catch {
    return null;
  }
}

/**
 * Provision and verify a dedicated, private (`0o700`), per-UID subdirectory under `os.tmpdir()`
 * suitable as a safe working directory for `runContained` / `spawnContainedProcess` (never `/`,
 * `/tmp`, another user's directory, a symlink, or GoodVibes's product home).
 *
 * Resilient to local multi-user squatting in shared `/tmp`: if the predictable per-UID path is
 * pre-created by another UID, is a symlink/non-directory, or cannot be tightened to `0o700`,
 * falls back cleanly to a cryptographically randomized `mkdtempSync` private directory.
 */
export function ensurePrivateSafeTmpCwd(prefix: string): string {
  const cleanPrefix = prefix.trim();
  if (!SAFE_TMP_CWD_PREFIX_RE.test(cleanPrefix) || cleanPrefix.includes('..')) {
    throw new Error(`Invalid private safe temp cwd prefix "${prefix}"`);
  }
  const baseTmp = tmpdir();
  const cacheKey = `${baseTmp}\0${cleanPrefix}`;
  const cached = privateSafeTmpCwdCache.get(cacheKey);
  if (cached) {
    const verifiedCached = tryVerifyPrivateSafeTmpDir(cached);
    if (verifiedCached !== null) return verifiedCached;
    privateSafeTmpCwdCache.delete(cacheKey);
  }

  const uidTag = typeof process.getuid === 'function' ? String(process.getuid()) : String(process.pid);
  const candidate = join(baseTmp, `${cleanPrefix}-${uidTag}`);
  try {
    let st: Stats | undefined;
    try {
      st = lstatSync(candidate);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') st = undefined;
    }
    if (!st) {
      mkdirSync(candidate, { recursive: true, mode: 0o700 });
    }
  } catch {
    // Predictable path could not be created (e.g. squatted by another UID); fall back to mkdtempSync below.
  }

  const verifiedPredictable = tryVerifyPrivateSafeTmpDir(candidate);
  if (verifiedPredictable !== null) {
    privateSafeTmpCwdCache.set(cacheKey, verifiedPredictable);
    return verifiedPredictable;
  }

  // Predictable path is squatted or unusable: allocate an exclusive O_CREAT|O_EXCL 0o700 directory.
  const fallbackDir = mkdtempSync(join(baseTmp, `${cleanPrefix}-${uidTag}-`));
  try { chmodSync(fallbackDir, 0o700); } catch { /* verified below */ }
  const verifiedFallback = tryVerifyPrivateSafeTmpDir(fallbackDir);
  if (verifiedFallback === null) {
    let why = 'A folder there can\'t be closed to other users of this computer.';
    try {
      assertSafeWorkspaceDir(fallbackDir);
    } catch (err) {
      why = err instanceof Error ? err.message : String(err);
    }
    try { removeTreeSync(fallbackDir); } catch { /* ignore */ }
    throw new Error(`GoodVibes can't keep temporary files in "${baseTmp}". ${why}`);
  }
  registerFallbackPrivateTmpCleanup(verifiedFallback);
  privateSafeTmpCwdCache.set(cacheKey, verifiedFallback);
  return verifiedFallback;
}

/**
 * What GoodVibes keeps for programs such as Antigravity: their sign-in and settings, and copies of the programs themselves. It
 * starts them outside the sandbox, and what stands there says what they run. Each program has a folder in it, with one in that
 * for every profile, such as `antigravity/default`.
 */
export const HARNESS_PROFILES = '.cache/goodvibes-harness-profiles';

/**
 * For a program that is started in a sandbox: what belongs to it in `HARNESS_PROFILES`, and the program of GoodVibes when it is
 * to start that. The rest stays closed to it as well.
 */
export interface OwnProfile {
  readonly reads: readonly string[];
  readonly writes: readonly string[];
}

/** Everything in the home folder that commands can't read or write, by its path there. */
export const CLOSED_HOME_SUBPATHS: readonly string[] = [
  HARNESS_PROFILES,
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  '.goodvibes',
  '.gitconfig',
  '.npmrc',
  '.netrc',
  '.git-credentials',
  '.pypirc',
  '.yarnrc',
  '.yarnrc.yml',
  '.gem/credentials',
  '.cargo/credentials',
  '.cargo/credentials.toml',
  '.config/gh',
  '.config/hub',
  '.config/git/config',
  '.config/git/credentials',
  '.config/gcloud',
  '.azure',
  '.config/op',
  '.password-store',
  '.local/share/keyrings',
  '.mozilla',
  '.cache/mozilla',
  '.config/google-chrome',
  '.config/chromium',
  '.config/BraveSoftware',
  '.config/microsoft-edge',
  '.cache/google-chrome',
  '.cache/chromium',
  '.cache/BraveSoftware',
  '.cache/microsoft-edge',
  '.bash_history',
  '.zsh_history',
  '.local/share/fish/fish_history',
  '.python_history',
  '.node_repl_history',
  '.psql_history',
  '.mysql_history',
  'Library/Keychains',
  'Library/Cookies',
  'Library/Messages',
  'Library/Mail',
  'Library/Safari',
  'Library/Application Support/Firefox',
  'Library/Application Support/Google/Chrome',
  'Library/Application Support/Chromium',
  'Library/Application Support/BraveSoftware',
];

export interface MovedProfile {
  /** The link, by the real path of the folder it is in. */
  readonly link: string;
  /** Where it leads, by its real path. */
  readonly path: string;
  readonly kind: 'dir';
  /** How many names of `HARNESS_PROFILES` still follow there: one after the folder of a program, none after a profile. */
  readonly names: 0 | 1;
}

/** The real path of `HARNESS_PROFILES`, which need not be there. `undefined` where a link leads to itself. */
function profilesIn(home: string): string | undefined {
  try {
    return resolveRealOrParent(join(home, HARNESS_PROFILES));
  } catch {
    return undefined;
  }
}

/** What the person has moved out of `HARNESS_PROFILES` and put a link there for, such as to another drive. `home` is a real path. */
export function movedProfiles(home: string): readonly MovedProfile[] {
  const top = home !== '' && existsSync(join(home, HARNESS_PROFILES)) ? profilesIn(home) : undefined;
  if (top === undefined) return [];
  const entriesOf = (folder: string): readonly { readonly link: string; readonly path: string }[] => {
    let names: string[];
    try {
      names = readdirSync(folder);
    } catch {
      return [];
    }
    return names.flatMap((name) => {
      try {
        return [{ link: join(folder, name), path: resolveEntry(folder, name) }];
      } catch {
        // GoodVibes may not look into the folder that it leads to.
        return [];
      }
    });
  };
  const programs = entriesOf(top);
  const moved = (entries: typeof programs, names: 0 | 1): readonly MovedProfile[] => entries.flatMap(({ link, path }) =>
    (link === path || isPathAtOrInside(path, top) || isProtectedCoverRoot(path) || isPathAtOrInside(home, path) ? [] : [{ link, path, kind: 'dir', names }]));
  return [...moved(programs.flatMap(({ path }) => entriesOf(path)), 0), ...moved(programs, 1)];
}

/** Every path that leads to something in `HARNESS_PROFILES` by the links of the person, the real one first. */
export function pathsOfProfile(path: string, home: string): readonly string[] {
  const usual = join(home, HARNESS_PROFILES);
  const paths = [realPlaceOf(path)];
  // From the inside out: what lies behind one link can be reached through another one above that.
  for (const { link, path: folder } of [...movedProfiles(home), { link: usual, path: realPlaceOf(usual) }]) {
    paths.push(...paths.filter((one) => isPathAtOrInside(one, folder)).map((one) => join(link, relative(folder, one))));
  }
  return [...new Set(paths)];
}

/** The folder of the profile in `HARNESS_PROFILES` that a path names. Its program can put links in there, also from a sandbox. */
export function harnessProfileOf(path: string, home = process.env['HOME']?.trim() || homedir()): string | undefined {
  const top = join(home, HARNESS_PROFILES);
  const [program, profile] = isPathAtOrInside(path, top) ? relative(top, path).split(/[\\/]/) : [];
  return program && profile ? join(top, program, profile) : undefined;
}

/** Whether this really is, or lies in, the folder of one profile in `HARNESS_PROFILES`. */
export function isInHarnessProfile(path: string): boolean {
  const home = resolveRealOrParent(process.env['HOME']?.trim() || homedir());
  const real = resolveRealOrParent(path);
  const top = profilesIn(home);
  return [...(top === undefined ? [] : [{ path: top, names: 2 }]), ...movedProfiles(home)].some(({ path: folder, names }) =>
    isPathAtOrInside(real, folder) && relative(folder, real).split('/').filter(Boolean).length >= names);
}

export const SEATBELT_ALLOWED_HOME_TOOLCHAINS: readonly string[] = [
  '.bun',
  '.cargo/bin',
  '.cargo/config.toml',
  '.cargo/config',
  '.rustup',
  '.nvm',
  '.fnm',
  '.volta',
  '.asdf',
  '.local/share/mise',
  '.local/bin',
  '.pyenv',
  '.rbenv',
];

const PROTECTED_COVER_ROOTS: ReadonlySet<string> = new Set([
  '/',
  '/dev',
  '/dev/null',
  '/dev/tty',
  '/dev/shm',
  '/proc',
  '/sys',
  '/run',
  '/var/run',
  '/tmp',
  '/private/tmp',
  '/var/tmp',
  '/private/var/tmp',
  '/boot',
  '/root',
  '/home',
  '/Users',
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/System',
  '/Library',
  '/etc',
  '/private',
  '/private/etc',
  '/var',
  '/private/var',
]);

const PROTECTED_COVER_ROOTS_LOWER: ReadonlySet<string> = new Set(
  [...PROTECTED_COVER_ROOTS].map((p) => p.toLowerCase()),
);

export function isProtectedCoverRoot(candidate: string, caseInsensitive = isCaseInsensitivePlatform()): boolean {
  const norm = normalizePathForCompare(candidate, caseInsensitive);
  return (caseInsensitive ? PROTECTED_COVER_ROOTS_LOWER : PROTECTED_COVER_ROOTS).has(norm) && !(HOMES_OF_ROOT.has(norm) && ownHomes().includes(norm));
}

export function pathEntryLstat(p: string): ReturnType<typeof lstatSync> | null {
  try {
    // An exception takes far longer than the look itself, and most of what is asked for isn't there.
    return lstatSync(p, { throwIfNoEntry: false }) ?? null;
  } catch {
    return null;
  }
}

export interface RelocatedSensitiveEntry {
  readonly path: string;
  readonly kind: 'file' | 'dir';
}

const XDG_CONFIG_SENSITIVE_SUBPATHS: ReadonlyArray<{ readonly sub: string; readonly kind: 'file' | 'dir' }> = [
  { sub: 'gcloud', kind: 'dir' },
  { sub: 'gh', kind: 'dir' },
  { sub: 'hub', kind: 'file' },
  { sub: 'op', kind: 'dir' },
  { sub: 'google-chrome', kind: 'dir' },
  { sub: 'chromium', kind: 'dir' },
  { sub: 'BraveSoftware', kind: 'dir' },
  { sub: 'microsoft-edge', kind: 'dir' },
  { sub: 'git/config', kind: 'file' },
  { sub: 'git/credentials', kind: 'file' },
];

const XDG_DATA_SENSITIVE_SUBPATHS: ReadonlyArray<{ readonly sub: string; readonly kind: 'file' | 'dir' }> = [
  { sub: 'keyrings', kind: 'dir' },
  { sub: 'fish/fish_history', kind: 'file' },
];

const XDG_CACHE_SENSITIVE_FOLDERS = ['google-chrome', 'chromium', 'mozilla', 'BraveSoftware', 'microsoft-edge'] as const;

/**
 * Collect relocated sensitive credential/state/dotfile paths configured via environment
 * variables (`GNUPGHOME`, `KUBECONFIG`, `DOCKER_CONFIG`, `AWS_SHARED_CREDENTIALS_FILE`,
 * `AWS_CONFIG_FILE`, `NPM_CONFIG_USERCONFIG`, `GH_CONFIG_DIR`, `CLOUDSDK_CONFIG`,
 * `AZURE_CONFIG_DIR`, `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME`, `CARGO_HOME`, `HISTFILE`)
 * so both Linux `bwrap` and macOS Seatbelt deny them.
 */
export function collectRelocatedSensitiveEnvPaths(
  homeDir: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): RelocatedSensitiveEntry[] {
  const realHome = homeDir ? resolveRealOrParent(homeDir) : '';
  const lexHome = homeDir ? resolve(homeDir) : '';
  const homeAndAbove = new FolderSet([lexHome, realHome].filter((home) => home !== ''));
  const isHomeOrAncestor = (candidate: string): boolean => candidate === lexHome || candidate === realHome || homeAndAbove.hasOneIn(candidate);
  const resolveEnvTarget = (raw: string | undefined): string | null => {
    const trimmed = raw?.trim();
    if (!trimmed) return null;
    let expanded = trimmed;
    if (trimmed === '~' && homeDir) {
      expanded = homeDir;
    } else if (trimmed.startsWith('~/') && homeDir) {
      expanded = join(homeDir, trimmed.slice(2));
    }
    if (!isAbsolute(expanded)) return null;
    const abs = resolve(expanded);
    const norm = abs.length > 1 ? abs.replace(/\/+$/, '') : abs;
    if (isProtectedCoverRoot(norm) || isHomeOrAncestor(norm)) return null;
    return norm;
  };

  const map = new Map<string, 'file' | 'dir'>();
  const add = (target: string | null, kind: 'file' | 'dir'): void => {
    if (!target) return;
    if (isProtectedCoverRoot(target) || isHomeOrAncestor(target)) return;
    const prev = map.get(target);
    if (!prev || (prev === 'file' && kind === 'dir')) {
      map.set(target, kind);
    }
  };

  for (const dirVar of ['GNUPGHOME', 'DOCKER_CONFIG', 'GH_CONFIG_DIR', 'CLOUDSDK_CONFIG', 'AZURE_CONFIG_DIR'] as const) {
    add(resolveEnvTarget(env[dirVar]), 'dir');
  }
  for (const fileVar of ['AWS_SHARED_CREDENTIALS_FILE', 'AWS_CONFIG_FILE', 'NPM_CONFIG_USERCONFIG', 'HISTFILE', 'GIT_CONFIG_GLOBAL'] as const) {
    add(resolveEnvTarget(env[fileVar]), 'file');
  }
  const rawKube = env['KUBECONFIG']?.trim();
  if (rawKube) {
    for (const part of rawKube.split(delimiter)) {
      add(resolveEnvTarget(part), 'file');
    }
  }
  const xdgConfig = resolveEnvTarget(env['XDG_CONFIG_HOME']);
  if (xdgConfig) {
    for (const item of XDG_CONFIG_SENSITIVE_SUBPATHS) {
      add(join(xdgConfig, item.sub), item.kind);
    }
  }
  const xdgData = resolveEnvTarget(env['XDG_DATA_HOME']);
  if (xdgData) {
    for (const item of XDG_DATA_SENSITIVE_SUBPATHS) {
      add(join(xdgData, item.sub), item.kind);
    }
  }
  const xdgCache = resolveEnvTarget(env['XDG_CACHE_HOME']);
  if (xdgCache) for (const browser of XDG_CACHE_SENSITIVE_FOLDERS) add(join(xdgCache, browser), 'dir');
  const cargoHome = resolveEnvTarget(env['CARGO_HOME']);
  if (cargoHome) {
    add(join(cargoHome, 'credentials'), 'file');
    add(join(cargoHome, 'credentials.toml'), 'file');
  }

  return [...map.entries()].map(([path, kind]) => ({ path, kind }));
}

/**
 * Where the person's variables have moved their programs and what tool managers start them with (`$CARGO_HOME/config.toml`,
 * `$CARGO_HOME/config`, `$CARGO_HOME/bin`, `$RUSTUP_HOME`, `$BUN_INSTALL`, `$GOBIN`, `$NVM_DIR`, `$VOLTA_HOME`, `$PYENV_ROOT`,
 * `$RBENV_ROOT` and others).
 */
export function collectRelocatedToolPaths(homeDir: string | undefined, env: NodeJS.ProcessEnv = process.env): readonly string[] {
  const realHome = homeDir ? resolveRealOrParent(homeDir) : '';
  const lexHome = homeDir ? resolve(homeDir) : '';
  const isHomeOrAncestor = (candidate: string): boolean => {
    for (const h of [lexHome, realHome]) {
      if (!h) continue;
      if (isPathAtOrInside(h, candidate)) return true;
    }
    return false;
  };
  const resolveEnvTarget = (raw: string | undefined): string | null => {
    const trimmed = raw?.trim();
    if (!trimmed) return null;
    let expanded = trimmed;
    if (trimmed === '~' && homeDir) {
      expanded = homeDir;
    } else if (trimmed.startsWith('~/') && homeDir) {
      expanded = join(homeDir, trimmed.slice(2));
    }
    if (!isAbsolute(expanded)) return null;
    const abs = resolve(expanded);
    const norm = abs.length > 1 ? abs.replace(/\/+$/, '') : abs;
    if (isProtectedCoverRoot(norm) || isHomeOrAncestor(norm)) return null;
    return norm;
  };

  const found = new Set<string>();
  const add = (target: string | null): void => {
    if (target && !isProtectedCoverRoot(target) && !isHomeOrAncestor(target)) found.add(target);
  };

  const cargoHome = resolveEnvTarget(env['CARGO_HOME']);
  if (cargoHome) for (const name of ['config.toml', 'config', 'bin']) add(join(cargoHome, name));
  for (const dirVar of [
    'RUSTUP_HOME',
    'BUN_INSTALL',
    'GOBIN',
    'NVM_DIR',
    'FNM_DIR',
    'VOLTA_HOME',
    'ASDF_DATA_DIR',
    'MISE_DATA_DIR',
    'PYENV_ROOT',
    'RBENV_ROOT',
  ] as const) {
    add(resolveEnvTarget(env[dirVar]));
  }
  return [...found];
}
