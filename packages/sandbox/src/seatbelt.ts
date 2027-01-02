import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { isClosedInOtherHome } from './account-homes.ts';
import { HEADLESS_PROFILES } from './browser-home.ts';
import { ancestorChain } from './fs-safety.ts';
import type { ForGit } from './git-sandbox.ts';
import type { GitCommand } from './git-command.ts';
import { sandboxNameOf } from './mac-process-tree.ts';
import { ofGoodVibes } from './mac-tmp.ts';
import {
  assertNotForbiddenSystemCwd,
  CLOSED_HOME_SUBPATHS,
  collectRelocatedSensitiveEnvPaths,
  ensurePrivateSafeTmpCwd,
  isPathAtOrInside,
  isPathEqual,
  isPathStrictlyInside,
  isProtectedCoverRoot,
  isV4GoodVibesWorktreePathImpl,
  listGoodVibesProductHomes,
  listV4GoodVibesWorktreeRoots,
  macPathVariants,
  matchesForbiddenSystemPath,
  movedProfiles,
  normalizePathForCompare,
  type OwnProfile,
  pathsOfProfile,
  pathEntryLstat,
  remembered,
  realPath,
  realPlaceOf,
  SEATBELT_ALLOWED_HOME_TOOLCHAINS,
} from './paths.ts';
import { serviceName } from './process-start.ts';
import type { KnownWorktree } from './worktree-check.ts';
import { closedNamesIn, oncePerList, type Submodule, thoseIn } from './worktree-git.ts';

export function escapeSbplString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/** So many bytes a text in the rules can have. With a longer one, macOS reads none of them, and no command runs. */
const LONGEST_TEXT = 1_023;

/** The same rules, with each text that is too long put together from parts. */
export const withReadableTexts = (rules: string): string =>
  rules.replace(/(#?)"((?:[^"\\]|\\[^])*)"/g, (whole, mark: string, text: string) => {
    if (Buffer.byteLength(text) <= LONGEST_TEXT) return whole;
    return `(string-append ${(text.match(/(?:[^\\]|\\[^]){1,200}/gu) ?? []).map((part) => `${mark}"${part}"`).join(' ')})`;
  });

/** What programs are and need on macOS. */
export const MAC_SYSTEM_FOLDERS: readonly string[] = [
  '/usr', '/bin', '/sbin', '/lib', '/System', '/Library', '/opt', '/nix', '/etc', '/private/etc', '/dev', '/var/run', '/private/var/run',
  '/var/db', '/private/var/db', '/var/select', '/private/var/select', '/private/preboot', '/Applications/Xcode.app',
];

/** As it is in a pattern. A pattern can't hold a quotation mark, so there any sign may stand for one. */
const inPattern = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replaceAll('"', '.');

/** One byte of a sign that isn't ASCII. */
const OTHER = '[^ -~]';
/** One of these letters, large or small. */
const oneOf = (letters: string): string => `[${[...new Set(letters.toLowerCase())].map((letter) => `${letter}${letter.toUpperCase()}`).join('')}]`;
const inEitherCase = (sign: string): string => (/[a-z]/i.test(sign) ? oneOf(sign) : inPattern(sign));

/**
 * A name as a pattern that fits however it is spelled. For the disk of a Mac `.ZPROFILE` and `.zproﬁle` are `.zprofile`, `ſ` is
 * `s` and the sign for kelvin `k`, and an `é` is the same as one sign or as two. Some disks leave out signs that can't be seen.
 */
const patternOf = (name: string): string => `${OTHER}*${name.normalize('NFD').replace(/([ -~]?)[^ -~]+|[fiklst]*(?:[ks]|f[fil])[fiklst]*|[ -~]/gi, (part: string, base: string | undefined) => {
  if (base !== undefined) return `${inEitherCase(base)}${/[a-z]/i.test(base) ? '?' : ''}${OTHER}+`;
  const plain = [...part].map((sign) => `${inEitherCase(sign)}${OTHER}*`).join('');
  return /[ks]|f[fil]/i.test(part) ? `(${plain}|${oneOf(part)}*${OTHER}(${oneOf(part)}|${OTHER})*)` : plain;
})}`;

/** Answers that stay the same while the rules for one command are made, or for longer. */
function remembering(known: Map<string, string>, ask: (text: string) => string): (text: string) => string {
  return (text) => {
    let answer = known.get(text);
    if (answer === undefined) known.set(text, answer = ask(text));
    return answer;
  };
}

/** Nearly all closed places have the same names for every command. */
const patterns = new Map<string, string>();
const MOST_PATTERNS = 2_000;
const inAnySpelling = remembering(patterns, patternOf);

/** Where something is, or would be made, in the words of the disk: with every name as it is spelled there. */
function onDisk(path: string, known: Map<string, string>): string {
  return remembering(known, (asked) => {
    try {
      return asked.includes('\\') ? realPath(asked) : realpathSync.native(asked);
    } catch {
      return dirname(asked) === asked ? asked : join(onDisk(dirname(asked), known), basename(asked));
    }
  })(path);
}

/**
 * Closes places against writing under every spelling of their names. The other rules hold for a name as it is written, and what
 * isn't there yet would be made under the name that a command gives it. All those in one folder share a pattern.
 */
export function denyInAnySpelling(places: Iterable<string>, what = 'file-write*', known = new Map<string, string>()): readonly string[] {
  if (patterns.size > MOST_PATTERNS) patterns.clear();
  const byFolder = new Map<string, Set<string>>();
  for (const place of places) {
    const folder = onDisk(dirname(place), known);
    byFolder.set(folder, (byFolder.get(folder) ?? new Set()).add(inAnySpelling(basename(place))));
  }
  return [...byFolder].map(([folder, names]) => `(deny ${what} (regex #"^${inPattern(folder === '/' ? '' : folder)}/(${[...names].join('|')})(/|$)"))`);
}

/**
 * Sets the scene for a command, in its sandbox. A shell gives up at a program that it finds in a closed folder on `PATH`, and
 * doesn't go on to the next folder, so such folders are left out. Opening one is what tells: its rights say nothing here.
 *
 * It is started in its folder by the name of that, which may have led to another one. The same folder can be spelled in more
 * than one way, but never with a link in its path.
 */
const SEATBELT_START = `gv_cwd=$1 gv_git=$2 gv_programs=$3 gv_vars=$4 gv_path= gv_less=
shift 4
gv_has_link() {
  gv_at=$gv_cwd
  while [ "$gv_at" ]; do
    if [ -L "$gv_at" ]; then return 0; fi
    gv_at=\${gv_at%/*}
  done
  return 1
}
if [ "$gv_cwd" ] && { gv_has_link || [ ! . -ef "$gv_cwd" ] || gv_has_link; }; then
  printf 'goodvibes: "%s" leads somewhere else by now: there is a link in its way that was not there before\\n' "$gv_cwd" >&2
  exit 126
fi
while [ "$gv_vars" -gt 0 ]; do
  gv_name=\${1%%=*}
  case $gv_name in GIT_TRACE2*) eval "gv_own=\\\${$gv_name+1}" ;; *) gv_own= ;; esac
  [ "$gv_own" ] || export "$1"
  shift
  gv_vars=$((gv_vars - 1))
done
IFS=:
set -f
gv_opens() { { true < "$1"; } 2> /dev/null; }
gv_is_of_use() {
  case $1 in /*) ;; *) return 0 ;; esac
  if [ ! -d "$1" ] || gv_opens "$1"; then return 0; fi
  for gv_program in $gv_programs; do
    if [ "\${gv_program%/*}" = "\${1%/}" ] && gv_opens "$gv_program"; then return 0; fi
  done
  return 1
}
for gv_folder in $PATH; do
  if gv_is_of_use "$gv_folder"; then gv_path=$gv_path:$gv_folder; else gv_less=1; fi
done
if [ "$gv_less" ]; then PATH=\${gv_path#:}; fi
if [ "$gv_git" ]; then PATH=$gv_git:$PATH; fi
export PATH
exec "$@"`;

/**
 * What stands before a command in its sandbox: the folder it has to be in, if that was checked, variables it gets, the
 * folder of its `git`, and the programs that are shown without the folder they lie in. Bubblewrap uses it for a `git` of the command too.
 */
export const seatbeltStart = (cwd: string | undefined, variables: Readonly<Record<string, string>>, gitFolder: string | undefined, programs: readonly string[]): readonly string[] => {
  const vars = Object.entries(variables).map(([name, value]) => `${name}=${value}`);
  return ['/bin/sh', '-c', SEATBELT_START, 'sh', cwd ?? '', gitFolder ?? '', programs.join(':'), String(vars.length), ...vars];
};

/** The sockets below some folders: what a command without a network can still use, between its own programs. */
const socketRules = (what: 'allow' | 'deny', folders: readonly string[]): readonly string[] =>
  folders.map((path) => `(${what} network-outbound (remote unix-socket (subpath "${path}")))\n(${what} network-bind (local unix-socket (subpath "${path}")))`);

/**
 * What can be closed of the worktrees of a repository, apart from the command's own one, before it is known what the command
 * does with them (see `worktree-check.ts` for the rest). Of one whose files the command can't change, only what Git writes
 * there from another worktree is open: when a branch gets another name, old history is cleared, or it is locked. `HEAD` can't
 * be closed for that, so `KeptWorktree` looks after what is in it. Of the others, `commondir` stays as it is, but can be
 * deleted together with the worktree.
 */
function worktreeRules(worktrees: readonly KnownWorktree[]): readonly string[] {
  const others = worktrees.filter(({ isOwn }) => !isOwn);
  return [
    ...others.flatMap(({ folder, isOfAnother }) => macPathVariants(folder).map(escapeSbplString).flatMap((path) => (isOfAnother
      ? [
          `(deny file-write* (subpath "${path}"))`,
          `(allow file-write* (literal "${path}/HEAD") (literal "${path}/HEAD.lock") (literal "${path}/locked") (subpath "${path}/logs") (subpath "${path}/refs") (subpath "${path}/reftable"))`,
          `(deny file-write-unlink (literal "${path}/logs") (literal "${path}/refs") (literal "${path}/reftable"))`,
        ]
      : ['create', 'data'].map((what) => `(deny file-write-${what} (literal "${path}/commondir"))`)))),
    ...denyInAnySpelling(others.flatMap(({ folder, isOfAnother }) => (isOfAnother ? [] : [join(folder, 'commondir')])), 'file-write-create'),
  ];
}

/** So many names stand in one pattern at the most. */
const NAMES_IN_PATTERN = 100;

/** A pattern for each part of these names, that each of them fits, with a slash after it. */
const anyOf = (names: readonly string[], end = '/'): readonly string[] =>
  Array.from({ length: Math.ceil(names.length / NAMES_IN_PATTERN) }, (_, i) => `(${names.slice(i * NAMES_IN_PATTERN, (i + 1) * NAMES_IN_PATTERN).map(inPattern).join('|')})${end}`);

/**
 * Opens the `/tmp` of the computer, except for these names and what is GoodVibes' own. They can still be seen, and connected to:
 * programs look at a socket before that.
 */
const tmpRules = (closed: ReadonlySet<string>): readonly string[] => [
  '(allow file-read* file-write* (subpath "/private/tmp"))',
  ...[`${ofGoodVibes()}(/|$)`, ...anyOf([...closed], '(/|$)')].map((names) => `(deny file-read-data file-read-xattr file-write* (regex #"^/private/tmp/${names}"))`),
];

/**
 * By the folder that the Git folders of submodules lie in, the shortest first: their names there, and which of them have something
 * closed by which name.
 */
const submodulesByFolder = oncePerList((submodules) => {
  const byFolder = new Map<string, { readonly names: Set<string>; readonly closed: Map<string, string[]> }>();
  for (const git of submodules) {
    const [folder, own] = [dirname(git.path), basename(git.path)];
    let all = byFolder.get(folder);
    if (!all) byFolder.set(folder, all = { names: new Set(), closed: new Map() });
    all.names.add(own);
    for (const name of closedNamesIn(git)) {
      const having = all.closed.get(name);
      if (having) having.push(own);
      else all.closed.set(name, [own]);
    }
  }
  return [...byFolder].sort(([a], [b]) => a.length - b.length);
});

/**
 * Opens what is in the Git folders of submodules, except for what is closed there. The folders themselves stay as they are. There
 * can be thousands of them, and macOS reads each rule before each command, so it is a few for all that lie in the same folder.
 */
function submoduleRules(submodules: readonly Submodule[], known: Map<string, string>): readonly string[] {
  // The later rule counts, and one that is further down is about a submodule in one of the others.
  return submodulesByFolder(submodules).flatMap(([folder, { names, closed }]) => {
    let others: readonly string[] | null = null;
    try {
      others = readdirSync(folder, { withFileTypes: true }).flatMap((entry) => (entry.isFile() || names.has(entry.name) ? [] : [entry.name]));
    } catch {
      // It can't be listed, but what is in it can be opened.
    }
    const isShort = others !== null && others.length <= names.size;
    const inAll = [...closed].filter(([, having]) => having.length === names.size).map(([name]) => name);
    const inSome = [...closed].filter(([, having]) => having.length < names.size);
    return [...new Set([folder, onDisk(folder, known)].flatMap(macPathVariants))].flatMap((path) => {
      const start = `^${inPattern(path)}/`;
      const deny = (where: string, name: readonly string[]): string => `(deny file-write* (regex #"${start}${where}(${name.flatMap((one) => [inPattern(one), inAnySpelling(one)]).join('|')})(/|$)"))`;
      return [
        ...(isShort ? ['[^/]+/'] : anyOf([...names])).map((where) => `(allow file-write* (regex #"${start}${where}"))`),
        ...(isShort ? others ?? [] : []).map((name) => `(deny file-write* (subpath "${escapeSbplString(join(path, name))}"))`),
        ...(inAll.length > 0 ? [deny('[^/]+/', inAll)] : []),
        ...inSome.flatMap(([name, having]) => anyOf(having).map((where) => deny(where, [name]))),
      ];
    });
  });
}

/**
 * Build a strict `(deny default)` macOS Seatbelt SBPL allowlist profile that:
 * - denies reading `$HOME` broadly (only allowing explicit toolchain subpaths + `cwd`)
 * - restricts writes strictly to `cwd` (lexical + canonical `/private/*`), a dedicated
 *   private per-UID temp dir (`privateTmpDir` or auto-provisioned private subdir), and `/dev/null`; in the shared host `/tmp`
 *   only to what is not in `closedInTmp`, and nowhere without that
 * - explicitly denies reading or writing sensitive credential/keychain/browser/GoodVibes paths
 * - optionally denies all network access.
 */
export const buildSeatbeltProfile = (...how: Parameters<typeof buildSeatbeltRules>): string => buildSeatbeltRules(...how).rules;

export interface SeatbeltRules {
  readonly rules: string;
  /** Folders that aren't there, but would hold a closed place and lie where the command may write. The rules only hold with them. */
  readonly missingAbove: readonly string[];
}

export function buildSeatbeltRules(
  cwd: string,
  isolateNetwork: boolean,
  homeDir: string = homedir(),
  privateTmpDir?: string | undefined,
  extra?: {
    readonly extraRoBinds?: readonly string[] | undefined;
    /** Links in real folders that stay as they are, whatever is done with what they lead to. */
    readonly closedLinks?: readonly string[] | undefined;
    readonly extraRwBinds?: readonly string[] | undefined;
    /** Their Git folders are open to the command, except for what is closed in them, although they lie in one of `extraRoBinds`. */
    readonly submodules?: readonly Submodule[] | undefined;
    /** The worktrees of the repositories that the command may write to. What can be closed of them, is. */
    readonly worktrees?: readonly KnownWorktree[] | undefined;
    /** Folders in which GoodVibes puts something right after the command, so nothing in there may be locked. */
    readonly neverLocked?: readonly string[] | undefined;
    readonly extraRoFiles?: readonly string[] | undefined;
    /** Folders of the programs on `PATH`: readable, and no more writable than without them. */
    readonly programFolders?: readonly string[] | undefined;
    /** Repositories around the shown folders (`gitAccessFor`): readable, and no more writable than without them. */
    readonly around?: readonly string[] | undefined;
    /** The file of GoodVibes itself, for a command that it runs as Bun: it can lie in GoodVibes' own folder, which stays closed otherwise. */
    readonly ownProgram?: string | undefined;
    /** The folder of `gitIdentityFolder` and others with settings: they lie in there as well. */
    readonly settingsFolders?: ReadonlyArray<string | undefined> | undefined;
    /** The folder of `globalSettings`, which the command can change. */
    readonly globalSettings?: string | undefined;
    /** Files with settings of the person that are closed for writing alone. */
    readonly openSettings?: ReadonlySet<string> | undefined;
    readonly forGit?: ForGit | undefined;
    /** The `git` of the command with its folders, which lie in GoodVibes' own folder as well. */
    readonly gitCommand?: Pick<GitCommand, 'readable' | 'writable' | 'later' | 'socket'> | null | undefined;
    /** The home folder and other folders of the person that a command may read and write, except for what is denied in them. */
    readonly ownFolders?: readonly string[] | undefined;
    /** The home folder a program has for itself. It lies in GoodVibes' own folder as well. */
    readonly ownHome?: string | undefined;
    /** See `wrapContainedCommand`. */
    readonly ownProfile?: OwnProfile | undefined;
    /** `privateTmpDir` lies in GoodVibes' own folder, which stays closed otherwise. */
    readonly isSessionTmp?: boolean | undefined;
    /** The names in `/tmp` that belong to others (see "mac-tmp.ts"). Without this, all of it is closed. */
    readonly closedInTmp?: ReadonlySet<string> | undefined;
    readonly readOnlyCwd?: boolean | undefined;
    readonly ownExecPathOverride?: string | undefined;
    /** What the command is known by (see "mac-process-tree.ts"). */
    readonly id?: string | undefined;
  },
): SeatbeltRules {
  const realCwd = assertNotForbiddenSystemCwd(cwd, true);
  const lexicalCwd = resolve(cwd);
  const cwdVariants = [...new Set([...macPathVariants(lexicalCwd), ...macPathVariants(realCwd)])];
  const lexicalHome = homeDir ? resolve(homeDir) : '';
  // The same places come up again and again below.
  const realOf = remembering(new Map(), (path) => realPlaceOf(path));
  const knownOnDisk = new Map<string, string>();
  const realHome = homeDir ? realOf(homeDir) : '';
  const homeRoots = [...new Set([lexicalHome, realHome].filter(Boolean))];
  const effectivePrivateTmpDir = privateTmpDir?.trim()
    ? privateTmpDir.trim()
    : ensurePrivateSafeTmpCwd('goodvibes-sandbox-tmp');
  const safePrivateTmpReal = assertNotForbiddenSystemCwd(effectivePrivateTmpDir, true);
  const tmpVariants = [...new Set([
    ...macPathVariants(resolve(effectivePrivateTmpDir)),
    ...macPathVariants(safePrivateTmpReal),
  ])];

  const productHomeTargets = [
    ...homeRoots.map((h) => join(h, '.goodvibes')),
    ...listGoodVibesProductHomes(homeDir),
  ];
  const relocatedEnvTargets = [
    ...collectRelocatedSensitiveEnvPaths(realHome || homeDir),
    ...movedProfiles(realHome),
  ].map((e) => e.path);
  const nonProductDeniedTargets = [
    ...homeRoots.flatMap((h) => CLOSED_HOME_SUBPATHS.filter((s) => s !== '.goodvibes').map((s) => join(h, s))),
    // RubyGems puts everything into `~/.gem` as soon as that is there, and no longer where it has it so far. So that one can't
    // be made for the sake of the closed file in it.
    ...homeRoots.filter((h) => existsSync(join(h, '.local/share/gem')) && !existsSync(join(h, '.gem'))).map((h) => join(h, '.gem')),
    ...relocatedEnvTargets,
  ];
  const deniedHomeTargets = [
    ...productHomeTargets,
    ...nonProductDeniedTargets,
  ];
  // macOS APFS/HFS+ is case-insensitive by default; enforce case-insensitive path checks in Seatbelt.
  const isSystemRoAllowable = (candidate: string): boolean => {
    const norm = normalizePathForCompare(candidate, true);
    return (
      norm === '/opt'
      || norm.startsWith('/opt/')
      || norm === '/nix'
      || norm.startsWith('/nix/')
      || norm === '/applications'
      || norm.startsWith('/applications/')
    );
  };
  const isForbiddenSystemTarget = (candidate: string, allowSystemRo: boolean): boolean => {
    const norm = normalizePathForCompare(candidate, true);
    if (
      norm === '/'
      || norm === '/tmp'
      || norm === '/private/tmp'
      || norm === '/var/tmp'
      || norm.startsWith('/var/tmp/')
      || norm === '/private/var/tmp'
      || norm.startsWith('/private/var/tmp/')
      || norm === '/dev/shm'
      || norm.startsWith('/dev/shm/')
      || isClosedInOtherHome(candidate, realHome, true)
    ) {
      return true;
    }
    if (isSystemRoAllowable(norm)) {
      return !allowSystemRo;
    }
    return matchesForbiddenSystemPath(candidate, true);
  };
  const expandSeatbeltTargets = (targets: readonly string[]): string[] =>
    targets.flatMap((d) => {
      const list = [d];
      try {
        const resolved = realOf(d);
        if (resolved !== d) list.push(resolved);
      } catch {
        // ignore
      }
      return list;
    });
  const expandedProductHomeTargets = expandSeatbeltTargets(productHomeTargets);
  const filterExtraBind = (rawPath: string, allowSystemRo: boolean): string[] => {
    const abs = resolve(rawPath);
    const real = realOf(rawPath);
    if (real === '/' || (realHome && isPathAtOrInside(realHome, real, true))) return [];
    if (isForbiddenSystemTarget(abs, allowSystemRo) || isForbiddenSystemTarget(real, allowSystemRo)) return [];
    const isV4WorktreeRo =
      allowSystemRo
      && isV4GoodVibesWorktreePathImpl(abs, homeDir, process.env, true)
      && isV4GoodVibesWorktreePathImpl(real, homeDir, process.env, true);
    const expandedDeniedTargets = expandSeatbeltTargets(deniedHomeTargets);
    const overlapsTarget = (cand: string, d: string): boolean => {
      if (
        isV4WorktreeRo
        && expandedProductHomeTargets.some((ph) => isPathEqual(d, ph, true))
        && isPathStrictlyInside(cand, d, true)
      ) {
        return false;
      }
      return isPathAtOrInside(cand, d, true) || isPathAtOrInside(d, cand, true);
    };
    if (expandedDeniedTargets.some((d) => overlapsTarget(real, d) || overlapsTarget(abs, d))) {
      return [];
    }
    return [...new Set([...macPathVariants(abs), ...macPathVariants(real)])];
  };
  const extraRoVariants = (extra?.extraRoBinds ?? []).flatMap((p) => filterExtraBind(p, true));
  const extraRoWorktreeVariants = extraRoVariants.filter((p) =>
    isV4GoodVibesWorktreePathImpl(p, homeDir, process.env, true),
  );
  const cwdIsReadOnly =
    Boolean(extra?.readOnlyCwd)
    || extraRoVariants.some((ro) => cwdVariants.some((cv) => isPathAtOrInside(cv, ro, true)));
  const extraRwVariants = (extra?.extraRwBinds ?? [])
    .flatMap((p) => filterExtraBind(p, false))
    .filter((rw) =>
      !extraRoVariants.some((ro) => isPathAtOrInside(rw, ro, true))
      && !(cwdIsReadOnly && cwdVariants.some((cv) => isPathAtOrInside(rw, cv, true))),
    );
  const rawOwnExecPath = extra?.ownExecPathOverride !== undefined ? extra.ownExecPathOverride : process.execPath;
  const ownExecPath = rawOwnExecPath ? resolve(rawOwnExecPath) : '';
  const ownExecReal = ownExecPath ? realOf(ownExecPath) : '';
  const expandedDeniedForFiles = deniedHomeTargets.flatMap((d) => {
    const list = [d];
    try {
      const resolved = realOf(d);
      if (resolved !== d) list.push(resolved);
    } catch {
      // ignore
    }
    return list;
  });
  const ownExecOverlapsDenied = (candidate: string): boolean =>
    expandedDeniedForFiles.some((d) =>
      isPathAtOrInside(candidate, d, true)
      || isPathAtOrInside(d, candidate, true),
    );
  const filterOwnExecDir = (rawDir: string): string[] => {
    const abs = resolve(rawDir);
    const real = realOf(rawDir);
    if (
      real === '/'
      || abs === '/'
      || (realHome && (isPathAtOrInside(realHome, abs, true) || isPathAtOrInside(realHome, real, true)))
      || isForbiddenSystemTarget(abs, true)
      || isForbiddenSystemTarget(real, true)
      || ownExecOverlapsDenied(abs)
      || ownExecOverlapsDenied(real)
    ) {
      return [];
    }
    return [...new Set([...macPathVariants(abs), ...macPathVariants(real)])];
  };
  const ownExecDirVariants = ownExecPath
    ? [...new Set([...filterOwnExecDir(dirname(ownExecPath)), ...(ownExecReal ? filterOwnExecDir(dirname(ownExecReal)) : [])])]
    : [];
  const ownExecFallbackFiles =
    ownExecPath && ownExecDirVariants.length === 0 && !ownExecOverlapsDenied(ownExecPath) && !ownExecOverlapsDenied(ownExecReal)
      ? [...new Set([ownExecPath, ...(ownExecReal ? [ownExecReal] : [])])]
      : [];
  const extraRoFileLiterals = [
    ...new Set(
      [...(extra?.extraRoFiles ?? []), ...ownExecFallbackFiles].flatMap((rawPath) => {
        const abs = resolve(rawPath);
        const real = realOf(rawPath);
        const isOwnRuntime = Boolean(ownExecPath && (isPathEqual(abs, ownExecPath, true) || isPathEqual(real, ownExecReal, true)));
        if (!isOwnRuntime && (isForbiddenSystemTarget(abs, true) || isForbiddenSystemTarget(real, true))) {
          return [];
        }
        if (ownExecOverlapsDenied(abs) || ownExecOverlapsDenied(real)) {
          return [];
        }
        return [...macPathVariants(abs), ...macPathVariants(real)];
      }),
    ),
  ];

  // What is denied in them stays denied: those rules come later.
  const aroundVariants = (extra?.around ?? []).flatMap((p) => macPathVariants(p));
  const ownFolderVariants = (extra?.ownFolders ?? []).flatMap((p) => macPathVariants(p));
  const readAllowSubpaths = [
    ...new Set([
      ...MAC_SYSTEM_FOLDERS,
      ...ownExecDirVariants,
      ...cwdVariants,
      ...tmpVariants,
      ...extraRoVariants,
      ...extraRwVariants,
      ...(extra?.programFolders ?? []).flatMap((p) => filterExtraBind(p, true)),
      ...aroundVariants,
      ...ownFolderVariants,
    ]),
  ];
  if (homeRoots.length > 0) {
    const toolchainSeen = new Set<string>(readAllowSubpaths);
    for (const h of homeRoots) {
      for (const rel of SEATBELT_ALLOWED_HOME_TOOLCHAINS) {
        for (const variant of macPathVariants(join(h, rel))) {
          if (!toolchainSeen.has(variant)) {
            toolchainSeen.add(variant);
            readAllowSubpaths.push(variant);
          }
        }
      }
    }
  }

  const homeVariants = realHome
    ? [...new Set([...macPathVariants(resolve(homeDir)), ...macPathVariants(realHome)])]
    : [];
  const isHomeAncestor = (candidate: string): boolean =>
    homeVariants.some((hv) => isPathAtOrInside(hv, candidate, true));
  const isGoodVibesWorktree = isV4GoodVibesWorktreePathImpl(cwd, homeDir, process.env, true);

  const expandDenyTargets = (rawTargets: readonly string[]): string[] => {
    const out: string[] = [];
    for (const rawTarget of rawTargets) {
      const lexicalVariants = macPathVariants(rawTarget);
      let resolvedVariants: string[] = [];
      try {
        resolvedVariants = [realOf(rawTarget), onDisk(rawTarget, knownOnDisk)].flatMap(macPathVariants).filter(
          (t) => !isProtectedCoverRoot(t, true) && !isHomeAncestor(t),
        );
      } catch {
        // Keep lexical variants only
      }
      for (const target of new Set([...lexicalVariants, ...resolvedVariants])) {
        if (isProtectedCoverRoot(target, true) || isHomeAncestor(target)) continue;
        out.push(target);
      }
    }
    return out;
  };

  // Apple SBPL is last-matching-rule-wins:
  // 1) Deny GoodVibes product homes (`~/.goodvibes`, `~/.goodvibes/v4`, `GOODVIBES_HOME`, `GOODVIBES_DAEMON_HOME`)
  // 2) Carve out ONLY legitimate v4 worktrees (`~/.goodvibes/v4/worktrees/<id>`, NEVER v3 `~/.goodvibes/worktrees/*`)
  // 3) Deny all non-product-home credentials/state/dotfiles/relocated env-var paths LAST so they ALWAYS win.
  const productHomeDenyReadRules: string[] = [];
  const productHomeDenyWriteRules: string[] = [];
  const emittedProductTargets = new Set<string>();
  for (const target of expandDenyTargets(productHomeTargets)) {
    if (emittedProductTargets.has(target)) continue;
    emittedProductTargets.add(target);
    const escaped = escapeSbplString(target);
    productHomeDenyReadRules.push(`(deny file-read* (subpath "${escaped}") (literal "${escaped}"))`);
    productHomeDenyWriteRules.push(`(deny file-write* (subpath "${escaped}") (literal "${escaped}"))`);
  }

  const otherDenyReadRules: string[] = [
    '(deny file-read* (literal "/etc/shadow") (literal "/etc/master.passwd") (literal "/private/etc/master.passwd"))',
    '(deny file-read* (literal "/etc/sudoers") (literal "/private/etc/sudoers") (literal "/etc/sudoers.d") (subpath "/etc/sudoers.d") (literal "/private/etc/sudoers.d") (subpath "/private/etc/sudoers.d"))',
    ...(homeRoots.some((home) => isPathAtOrInside(home, '/private/var/root', true))
      ? []
      : ['(deny file-read* (subpath "/var/root") (literal "/var/root") (subpath "/private/var/root") (literal "/private/var/root"))']),
  ];
  const otherDenyWriteRules: string[] = [];
  const emittedOtherTargets = new Set<string>();
  for (const target of expandDenyTargets(nonProductDeniedTargets)) {
    if (emittedProductTargets.has(target) || emittedOtherTargets.has(target)) continue;
    emittedOtherTargets.add(target);
    const escaped = escapeSbplString(target);
    otherDenyReadRules.push(`(deny file-read* (subpath "${escaped}") (literal "${escaped}"))`);
    otherDenyWriteRules.push(`(deny file-write* (subpath "${escaped}") (literal "${escaped}"))`);
  }

  const readAllowExpr = [
    '(literal "/")',
    ...readAllowSubpaths.map((p) => `(subpath "${escapeSbplString(p)}")`),
    ...extraRoFileLiterals.map((p) => `(literal "${escapeSbplString(p)}")`),
  ].join(' ');
  const writeAllowExpr = [
    ...(cwdIsReadOnly ? [] : cwdVariants.map((p) => `(subpath "${escapeSbplString(p)}")`)),
    ...tmpVariants.map((p) => `(subpath "${escapeSbplString(p)}")`),
    ...[...extraRwVariants, ...ownFolderVariants].map((p) => `(subpath "${escapeSbplString(p)}")`),
    '(literal "/dev/null")',
    '(literal "/dev/zero")',
    '(literal "/dev/dtracehelper")',
    '(literal "/dev/tty")',
  ].join(' ');
  const worktreeReadTargets = [
    ...new Set([
      ...(isGoodVibesWorktree ? cwdVariants : []),
      ...extraRoWorktreeVariants,
      ...aroundVariants.filter((p) => isV4GoodVibesWorktreePathImpl(p, homeDir, process.env, true)),
    ]),
  ];
  const worktreeAllowExpr = cwdVariants.map((p) => `(subpath "${escapeSbplString(p)}")`).join(' ');
  const worktreeReadCarveOut = worktreeReadTargets.length > 0
    ? [`(allow file-read* ${worktreeReadTargets.map((p) => `(subpath "${escapeSbplString(p)}")`).join(' ')})`]
    : [];
  const worktreeWriteCarveOut = isGoodVibesWorktree && !cwdIsReadOnly ? [`(allow file-write* ${worktreeAllowExpr})`] : [];
  // What a command may use in GoodVibes' own folder. The folders themselves stay.
  const variantsOf = (paths: readonly string[]): string[] => paths.flatMap((path) => macPathVariants(path)).map(escapeSbplString);
  const ownWritable = [
    ...(extra?.isSessionTmp ? tmpVariants.map(escapeSbplString) : []),
    ...variantsOf([extra?.ownHome ?? [], extra?.globalSettings ?? [], extra?.gitCommand?.writable ?? [], extra?.forGit?.writes ?? []].flat()),
  ];
  const ownReadable = [
    ...ownWritable,
    ...variantsOf([...(extra?.ownProgram ? [extra.ownProgram] : []), ...(extra?.gitCommand?.readable ?? []), ...(extra?.forGit?.reads ?? [])]),
  ];
  const ownPipes = variantsOf(extra?.forGit?.pipes ?? []);
  const profileVariants = (paths: readonly string[] = []): readonly string[] => variantsOf(paths.flatMap((path) => pathsOfProfile(path, realHome)));
  const profileWritable = profileVariants(extra?.ownProfile?.writes);
  const profileReadable = [...profileWritable, ...profileVariants(extra?.ownProfile?.reads)];
  const headlessProfiles = extra?.ownHome ? [] : variantsOf(homeRoots.flatMap((h) => HEADLESS_PROFILES.map((path) => join(h, path))));
  // They come while the command runs. It can't make one itself, or put another one in its place.
  const secondFolders = macPathVariants(extra?.gitCommand?.later?.dir ?? '').filter(Boolean).map((dir) => `^${inPattern(dir)}/git-[0-9]+`);

  // Explicitly deny writes to every read-only bind (and to cwd when cwdIsReadOnly) AFTER
  // `(allow file-write* ...)` so nested read-only roots inside writable roots are never writable
  // under Apple SBPL's last-matching-rule-wins semantics.
  const roWriteDenyTargets = new Set<string>([...extraRoVariants, ...(extra?.closedLinks ?? []).flatMap((link) => macPathVariants(link))]);
  // In a folder that the command sees anyway, something closed may lie in one of them. The rest of it has to stay read-only all
  // the same.
  const closedToRead = expandSeatbeltTargets(deniedHomeTargets);
  const isInShownFolder = (path: string): boolean =>
    [...cwdVariants, ...ownFolderVariants].some((folder) => isPathStrictlyInside(path, folder, true))
    && !(realHome && isPathAtOrInside(realHome, path, true))
    && !closedToRead.some((closed) => isPathAtOrInside(path, closed, true));
  for (const path of extra?.extraRoBinds ?? []) {
    if (!path.trim() || filterExtraBind(path, true).length > 0) continue;
    const variants = [resolve(path), realOf(path)].flatMap((one) => macPathVariants(one));
    if (variants.every(isInShownFolder)) for (const variant of variants) roWriteDenyTargets.add(variant);
  }
  if (cwdIsReadOnly) {
    for (const cv of cwdVariants) {
      roWriteDenyTargets.add(cv);
    }
  }
  const writableAllowRoots = [
    ...new Set([
      ...(cwdIsReadOnly ? [] : cwdVariants),
      ...tmpVariants,
      ...extraRwVariants,
      ...ownFolderVariants,
    ]),
  ];
  const writableRoots = extra?.closedInTmp ? [...writableAllowRoots, ...macPathVariants('/tmp')] : writableAllowRoots;
  const isStrictlyInsideWritableAllowRoot = (candidate: string): boolean =>
    writableRoots.some((root) => isPathStrictlyInside(candidate, root, true));
  const inAnySpellingToo = (targets: Iterable<string>): readonly string[] => denyInAnySpelling([...targets].filter(isStrictlyInsideWritableAllowRoot), 'file-write*', knownOnDisk);
  productHomeDenyWriteRules.push(...inAnySpellingToo(emittedProductTargets));
  otherDenyWriteRules.push(...inAnySpellingToo(emittedOtherTargets));
  const extraRoDenyWriteRules: string[] = [];
  for (const target of roWriteDenyTargets) {
    if (isProtectedCoverRoot(target, true)) continue;
    const escaped = escapeSbplString(target);
    extraRoDenyWriteRules.push(`(deny file-write* (subpath "${escaped}") (literal "${escaped}"))`);
  }
  extraRoDenyWriteRules.push(...inAnySpellingToo(roWriteDenyTargets));
  if (!cwdIsReadOnly) {
    // What can be written to as a whole has nothing in it that is closed for another reason.
    const isOpen = remembered((path: string): boolean => filterExtraBind(path, false).length > 0);
    extraRoDenyWriteRules.push(...submoduleRules(thoseIn(extra?.submodules ?? [], isOpen), knownOnDisk));
  }

  // Prevent parent-directory rename bypasses (e.g. `mv ~/.config ~/.config.moved` or `mv ~/Library ~/Library.moved`):
  // macOS Sandbox.kext checks `file-write-unlink` only on the renamed directory itself, not on denied descendants.
  // Deny `file-write-unlink` on every intermediate ancestor strictly inside any writable allow root leading to
  // any denied target (including resolved symlink/relocated targets, nested RO binds, and `/var`/`/private/var` aliases).
  const ancestorUnlinkDenyRules: string[] = [];
  const emittedAncestorUnlinkTargets = new Set<string>();
  const allDeniedWriteTargets = [
    ...emittedProductTargets,
    ...emittedOtherTargets,
    ...roWriteDenyTargets,
  ];
  for (const deniedTarget of allDeniedWriteTargets) {
    if (!isStrictlyInsideWritableAllowRoot(deniedTarget)) continue;
    let cur = dirname(deniedTarget);
    while (cur && !isProtectedCoverRoot(cur, true) && isStrictlyInsideWritableAllowRoot(cur)) {
      for (const variant of macPathVariants(cur)) {
        if (isProtectedCoverRoot(variant, true) || emittedAncestorUnlinkTargets.has(variant)) continue;
        emittedAncestorUnlinkTargets.add(variant);
        ancestorUnlinkDenyRules.push(`(deny file-write-unlink (literal "${escapeSbplString(variant)}"))`);
      }
      const next = dirname(cur);
      if (next === cur) break;
      cur = next;
    }
  }

  const homeIsShown = homeVariants.length > 0 && [...cwdVariants, ...ownFolderVariants].some((shown) =>
    homeVariants.some((hv) => isPathAtOrInside(hv, shown, true)),
  );
  const homeMaskReadDenyRules = !homeIsShown && homeVariants.length > 0
    ? homeVariants
      .filter((hv) => !isProtectedCoverRoot(hv, true))
      .map((hv) => `(deny file-read* (subpath "${escapeSbplString(hv)}"))`)
    : [];

  const machLookupAllowNames = [
    'com.apple.system.logger',
    'com.apple.system.notification_center',
    'com.apple.system.opendirectoryd.libinfo',
    'com.apple.system.DirectoryService.libinfo_v1',
    'com.apple.system.syslogd',
    'com.apple.bsd.dirhelper',
    'com.apple.diagnosticd',
    'com.apple.logd',
    'com.apple.cfprefsd.daemon',
    'com.apple.cfprefsd.agent',
    'com.apple.dyld.closured',
    'com.apple.trustd.agent',
    'com.apple.SecurityServer',
    'com.apple.CoreServices.coreservicesd',
    ...(!isolateNetwork
      ? [
          'com.apple.SystemConfiguration.configd',
          'com.apple.SystemConfiguration.DNSConfiguration',
          'com.apple.dnssd.service',
          'com.apple.mDNSResponder',
        ]
      : []),
    ...(extra?.id ? [sandboxNameOf(extra.id), sandboxNameOf(serviceName())] : []),
  ];
  const machLookupExpr = machLookupAllowNames.map((n) => `(global-name "${n}")`).join(' ');
  /** Programs look at every folder above one to find its real path. */
  const wayTo = (escaped: string): string =>
    `(allow file-read-metadata ${[1, 2, 3, 4].map((up) => `(literal "${resolve(escaped, '../'.repeat(up))}")`).join(' ')})`;
  /** Bun lists every folder above the one it is in, and runs no script when it may not. That tells the names in them and nothing else. */
  const above = [...new Set([...cwdVariants, ...ownFolderVariants].flatMap((folder) => ancestorChain(dirname(folder))))].map(escapeSbplString);

  const rules = [
    '(version 1)',
    ';; Fail-closed Seatbelt profile: deny all operations unless explicitly allowlisted below.',
    ';; Apple SBPL evaluates last-matching-rule-wins; sensitive deny rules are emitted last.',
    '(deny default)',
    '(import "system.sb")',
    '(deny file-write*)',
    '(allow process-exec)',
    '(allow process-fork)',
    '(allow process-info* (target same-sandbox))',
    '(allow sysctl-read)',
    `(allow mach-lookup ${machLookupExpr})`,
    // The names under which the processes of a browser find each other. One made from Chromium ends at once when it can't have its own,
    // and answers nobody there but the processes that it started.
    ...[String.raw`[.]MachPortRendezvousServer[.][0-9]+$`, String.raw`^org[.]mozilla[.]machname[.]-?[0-9]+$`]
      .map((name) => `(allow mach-lookup mach-register (global-name-regex #"${name}"))`),
    '(allow ipc-posix-shm*)',
    '(allow ipc-posix-sem*)',
    '(allow pseudo-tty)',
    '(allow system-fsctl)',
    '(allow system-sched)',
    // Each command has a sandbox of its own, and there is no rule for those of a session. A later one has to end what an earlier one has
    // left running, such as a server that holds a port.
    '(allow signal)',
    '(allow file-ioctl)',
    '(allow file-map-executable)',
    '(allow user-preference-read)',
    // The project can lie in there, or something that is closed. All rules about those come later.
    ...(extra?.closedInTmp ? tmpRules(extra.closedInTmp) : []),
    ...homeMaskReadDenyRules,
    '(allow file-read-metadata)',
    `(allow file-read* ${readAllowExpr})`,
    ...productHomeDenyReadRules,
    `(allow file-read-metadata file-read-data ${above.map((p) => `(literal "${p}")`).join(' ')})`,
    ...worktreeReadCarveOut,
    // Git takes a worktree for left over when it can't see that its files are there, and deletes what it keeps for it. This
    // file only says where that is.
    ...(extra?.worktrees
      ? listV4GoodVibesWorktreeRoots(homeDir).flatMap((root) => macPathVariants(root)).filter((root) => !root.includes('"'))
          .map((root) => `(allow file-read* (regex #"^${root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/[^/]+/\\.git$"))`)
      : []),
    ...[...worktreeReadTargets.map(escapeSbplString), ...ownReadable].map(wayTo),
    ...ownReadable.map((p) => `(allow file-read* (subpath "${p}"))`),
    ...secondFolders.map((each) => `(allow file-read* (regex #"${each}(/|$)"))`),
    ...(extra?.settingsFolders ?? []).flatMap((folder) => (folder
      ? [`(allow file-read* ${macPathVariants(folder).map((p) => `(subpath "${escapeSbplString(p)}")`).join(' ')})`]
      : [])),
    ...otherDenyReadRules,
    ...variantsOf([...(extra?.openSettings ?? [])]).map((p) => `(allow file-read* (literal "${p}"))`),
    ...profileReadable.flatMap((p) => [wayTo(p), `(allow file-read* (subpath "${p}"))`]),
    `(allow file-write* ${writeAllowExpr})`,
    ...productHomeDenyWriteRules,
    ...worktreeWriteCarveOut,
    ...ownWritable.flatMap((p) => [`(allow file-write* (subpath "${p}"))`, `(deny file-write-unlink (literal "${p}"))`]),
    ...secondFolders.map((each) => `(allow file-write* (regex #"${each}/"))`),
    ...ownPipes.map((p) => `(allow file-write-data (subpath "${p}"))`),
    ...extraRoDenyWriteRules,
    ...worktreeRules(extra?.worktrees ?? []),
    // What is locked (`chflags uchg`), or has an entry in its access list that says so, not even its owner can delete.
    // Older systems have no name of its own for the second.
    ...[...variantsOf(extra?.neverLocked ?? []).map((p) => `(subpath "${p}")`), ...secondFolders.map((each) => `(regex #"${each}/")`)].flatMap((places) => [
      `(deny file-write-flags ${places})`,
      `(when (defined? 'file-write-acl) (deny file-write-acl ${places}))`,
    ]),
    ...otherDenyWriteRules,
    ...profileWritable.flatMap((p) => [`(allow file-write* (subpath "${p}"))`, `(deny file-write-unlink (literal "${p}"))`]),
    ...headlessProfiles.flatMap((p) => [wayTo(p), `(allow file-read* file-write* (subpath "${p}"))`]),
    ...ancestorUnlinkDenyRules,
    '(allow system-socket (socket-domain AF_UNIX))',
    ...(isolateNetwork
      ? [
          '(deny network*)',
          ...socketRules('allow', writableAllowRoots.map(escapeSbplString)),
          ...socketRules('deny', [...emittedProductTargets, ...emittedOtherTargets].map(escapeSbplString)),
          ...socketRules('allow', [...ownWritable, ...profileWritable]),
          ...(extra?.gitCommand?.socket ? variantsOf([extra.gitCommand.socket]).map((p) => `(allow network-outbound (remote unix-socket (subpath "${p}")))`) : []),
        ]
      : ['(allow network*)']),
  ];
  const closed = [...emittedProductTargets, ...emittedOtherTargets];
  return {
    rules: rules.join('\n'),
    missingAbove: [...emittedAncestorUnlinkTargets].filter((folder) => !pathEntryLstat(folder) && !closed.some((place) => isPathAtOrInside(folder, place, true))),
  };
}
