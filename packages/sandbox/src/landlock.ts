import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { ContainmentUnavailableError } from './backends.ts';
import {
  assertNotForbiddenSystemCwd,
  collectRelocatedSensitiveEnvPaths,
  collectRelocatedWriteDeniedEnvPaths,
  ensurePrivateSafeTmpCwd,
  escapesRelative,
  FORBIDDEN_SYSTEM_PREFIXES,
  FORBIDDEN_SYSTEM_ROOTS,
  isPathAtOrInside,
  isPathEqual,
  isPathStrictlyInside,
  isProtectedCoverRoot,
  isV4GoodVibesWorktreePath,
  listGoodVibesProductHomes,
  resolveRealOrParent,
  SEATBELT_DENIED_HOME_SUBPATHS,
  SEATBELT_WRITE_ONLY_DENIED_HOME_SUBPATHS,
} from './paths.ts';
import { LINUXBREW_FOLDER, programPlaces } from './program-folders.ts';

/** Linux takes no single argument of 128 KiB or more. */
const MAX_CONFIG_BYTES = 128 * 1024;

const LANDLOCK_BUN_LAUNCHER = [
  'import { constants, fstatSync } from "node:fs";',
  'import { dlopen, FFIType, ptr } from "bun:ffi";',
  'const rawCfg = process.argv[1];',
  'const cmd = process.argv.slice(2);',
  'if (!rawCfg || cmd.length === 0) {',
  '  process.stderr.write("landlock-launcher: missing command\\n");',
  '  process.exit(126);',
  '}',
  'const cfg = JSON.parse(rawCfg);',
  'const LIBS = ["libc.so.6", "libc.musl-x86_64.so.1", "libc.musl-aarch64.so.1", "libc.so"];',
  'let libName = null;',
  'let scCreate = null;',
  'for (const candidate of LIBS) {',
  '  try {',
  '    scCreate = dlopen(candidate, { syscall: { args: [FFIType.i64, FFIType.ptr, FFIType.u64, FFIType.u32], returns: FFIType.i64 } }).symbols.syscall;',
  '    libName = candidate;',
  '    break;',
  '  } catch {}',
  '}',
  'if (!libName || !scCreate) {',
  '  process.stderr.write("landlock-launcher: failed to open libc\\n");',
  '  process.exit(126);',
  '}',
  'const scAdd = dlopen(libName, { syscall: { args: [FFIType.i64, FFIType.i32, FFIType.u32, FFIType.ptr, FFIType.u32], returns: FFIType.i64 } }).symbols.syscall;',
  'const scRestrict = dlopen(libName, { syscall: { args: [FFIType.i64, FFIType.i32, FFIType.u32], returns: FFIType.i64 } }).symbols.syscall;',
  'const libc = dlopen(libName, {',
  '  open: { args: [FFIType.cstring, FFIType.i32], returns: FFIType.i32 },',
  '  close: { args: [FFIType.i32], returns: FFIType.i32 },',
  '  prctl: { args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64], returns: FFIType.i32 },',
  '  setenv: { args: [FFIType.cstring, FFIType.cstring, FFIType.i32], returns: FFIType.i32 },',
  '  unsetenv: { args: [FFIType.cstring], returns: FFIType.i32 },',
  '  execvp: { args: [FFIType.cstring, FFIType.ptr], returns: FFIType.i32 },',
  '}).symbols;',
  'const abi = Number(cfg.abi || 1);',
  'let fsAll = (1n << 13n) - 1n;',
  'if (abi >= 2) fsAll |= 1n << 13n;',
  'if (abi >= 3) fsAll |= 1n << 14n;',
  'const attr = new Uint8Array(8);',
  'new DataView(attr.buffer).setBigUint64(0, fsAll, true);',
  'const rfd = Number(scCreate(444n, ptr(attr), 8n, 0));',
  'if (rfd < 0) {',
  '  process.stderr.write("landlock-launcher: landlock_create_ruleset failed\\n");',
  '  process.exit(126);',
  '}',
  'const O_PATH = 0o10000000;',
  'const O_CLOEXEC = 0o2000000;',
  'const O_NOFOLLOW = constants.O_NOFOLLOW ?? (process.arch === "arm64" ? 0o100000 : 0o400000);',
  'const OPEN_FLAGS = O_PATH | O_CLOEXEC | O_NOFOLLOW;',
  'const RO_DIR = ((1n << 0n) | (1n << 2n) | (1n << 3n)) & fsAll;',
  'const RO_FILE = ((1n << 0n) | (1n << 2n)) & fsAll;',
  'const RW_DIR = fsAll;',
  'const RW_FILE = ((1n << 0n) | (1n << 1n) | (1n << 2n) | (1n << 14n)) & fsAll;',
  'const pa = new Uint8Array(12);',
  'const paView = new DataView(pa.buffer);',
  'const READ_FILES = 1n << 2n;',
  'const addPaths = (paths, isRw) => {',
  '  for (const p of paths || []) {',
  '    const fd = libc.open(Buffer.from(p + "\\0"), OPEN_FLAGS);',
  '    if (fd < 0) continue;',
  '    try {',
  '      const st = fstatSync(fd);',
  '      if (st.isSymbolicLink()) continue;',
  '      const isDir = st.isDirectory();',
  '      const rights = p === "/proc" ? READ_FILES : isRw ? (isDir ? RW_DIR : RW_FILE) : (isDir ? RO_DIR : RO_FILE);',
  '      paView.setBigUint64(0, rights, true);',
  '      paView.setInt32(8, fd, true);',
  '      if (Number(scAdd(445n, rfd, 1, ptr(pa), 0)) < 0) {',
  '        process.stderr.write("landlock-launcher: landlock_add_rule failed for " + p + "\\n");',
  '        process.exit(126);',
  '      }',
  '    } finally {',
  '      libc.close(fd);',
  '    }',
  '  }',
  '};',
  'addPaths(cfg.ro, false);',
  'addPaths(cfg.rw, true);',
  'if (libc.prctl(38, 1n, 0n, 0n, 0n) !== 0) {',
  '  libc.close(rfd);',
  '  process.stderr.write("landlock-launcher: prctl(PR_SET_NO_NEW_PRIVS) failed\\n");',
  '  process.exit(126);',
  '}',
  'if (Number(scRestrict(446n, rfd, 0)) !== 0) {',
  '  libc.close(rfd);',
  '  process.stderr.write("landlock-launcher: landlock_restrict_self failed\\n");',
  '  process.exit(126);',
  '}',
  'libc.close(rfd);',
  'if (cfg.tmpdir) {',
  '  const tmpBuf = Buffer.from(String(cfg.tmpdir) + "\\0");',
  '  for (const k of ["TMPDIR", "TEMP", "TMP"]) {',
  '    const cur = process.env[k] || "";',
  '    if (!cur || cur === "/tmp" || cur === "/private/tmp" || cur === "/var/tmp") {',
  '      libc.setenv(Buffer.from(k + "\\0"), tmpBuf, 1);',
  '    }',
  '  }',
  '}',
  'for (const [k, v] of Object.entries(cfg.env || {})) libc.setenv(Buffer.from(k + "\\0"), Buffer.from(v + "\\0"), 1);',
  'libc.unsetenv(Buffer.from("BUN_BE_BUN\\0"));',
  'const argvBufs = cmd.map((s) => Buffer.from(String(s) + "\\0"));',
  'const argvPtrs = new BigUint64Array(argvBufs.length + 1);',
  'for (let i = 0; i < argvBufs.length; i += 1) argvPtrs[i] = BigInt(ptr(argvBufs[i]));',
  'argvPtrs[argvBufs.length] = 0n;',
  'libc.execvp(argvBufs[0], ptr(argvPtrs));',
  'process.stderr.write("landlock-launcher: execvp failed for " + cmd[0] + "\\n");',
  'process.exit(127);',
].join('\n');

/**
 * Build a Linux Landlock confinement launcher argv invoking `SYS_landlock_create_ruleset`,
 * `SYS_landlock_add_rule`, `prctl(PR_SET_NO_NEW_PRIVS, 1)`, `SYS_landlock_restrict_self`,
 * and `execvp` directly via Bun FFI (zero `python3` dependency).
 */
export function buildLandlockWrappedCommand(
  argv: readonly string[],
  options: {
    readonly launcherPath?: string | undefined;
    readonly abiVersion: number;
    readonly cwd: string;
    readonly isolateNetwork?: boolean | undefined;
    readonly privateTmpDir?: string | undefined;
    readonly extraRoBinds?: readonly string[] | undefined;
    readonly extraRwBinds?: readonly string[] | undefined;
    readonly readOnlyCwd?: boolean | undefined;
    readonly homeDir?: string | undefined;
    /** Repositories around the shown folders (`gitAccessFor`): readable, and no more writable than without them. */
    readonly around?: readonly string[] | undefined;
    /** The folder of `gitIdentityFolder`. */
    readonly gitIdentity?: string | undefined;
    /** The home folder and other folders of the person that a command may read and write, except for what is denied in them. */
    readonly ownFolders?: readonly string[] | undefined;
    /** `privateTmpDir` lies in GoodVibes' own folder, which stays closed otherwise. */
    readonly isSessionTmp?: boolean | undefined;
    readonly noOtherPrograms?: boolean | undefined;
  },
): string[] {
  if (options.isolateNetwork) {
    throw new ContainmentUnavailableError(
      `Refused to run with isolateNetwork=true under Linux Landlock (ABI v${options.abiVersion}): Landlock restricts TCP bind/connect only and cannot block UDP/DNS/QUIC egress (requires bwrap --unshare-net or macOS Seatbelt).`,
    );
  }
  const realCwd = assertNotForbiddenSystemCwd(options.cwd, 'Landlock working directory');
  const rawHome = options.homeDir ?? (process.env['HOME']?.trim() || homedir());
  const realHome = rawHome ? resolveRealOrParent(rawHome) : '';
  const productHomes = listGoodVibesProductHomes(realHome);
  const relocatedEnvEntries = collectRelocatedSensitiveEnvPaths(realHome || rawHome);
  const relocatedWriteDeniedEntries = collectRelocatedWriteDeniedEnvPaths(realHome || rawHome);
  const isRealCwdGoodVibesWorktree = isV4GoodVibesWorktreePath(realCwd, realHome);
  const deniedTargets = [
    ...(realHome ? SEATBELT_DENIED_HOME_SUBPATHS.map((s) => join(realHome, s)) : []),
    ...productHomes,
    ...relocatedEnvEntries.map((e) => e.path),
  ];
  const writeOnlyDeniedTargets = [
    ...(realHome ? SEATBELT_WRITE_ONLY_DENIED_HOME_SUBPATHS.map((s) => join(realHome, s)) : []),
    ...relocatedWriteDeniedEntries.map((e) => e.path),
  ];
  const expandLandlockTargets = (targets: readonly string[]): string[] =>
    targets.flatMap((d) => {
      const list = [d];
      try {
        const resolved = resolveRealOrParent(d);
        if (
          resolved !== d
          && !isProtectedCoverRoot(resolved)
          && !(realHome && (resolved === realHome || !escapesRelative(relative(resolved, realHome))))
        ) {
          list.push(resolved);
        }
      } catch {
        // ignore
      }
      return list;
    });
  const expandedProductHomes = expandLandlockTargets(productHomes);
  const expandedDenied = expandLandlockTargets(deniedTargets);
  const expandedWriteDenied = [...expandedDenied, ...expandLandlockTargets(writeOnlyDeniedTargets)];
  const isWorktreeExemptProductHome = (d: string, target: string, isV4Wt: boolean): boolean =>
    isV4Wt
    && expandedProductHomes.some((ph) => isPathEqual(d, ph))
    && isPathStrictlyInside(target, d);
  if (
    expandedDenied.some(
      (d) => !isWorktreeExemptProductHome(d, realCwd, isRealCwdGoodVibesWorktree) && !escapesRelative(relative(d, realCwd)),
    )
  ) {
    throw new Error(`Refused to sandbox command with working directory inside sensitive path (${realCwd}).`);
  }

  const overlapsDenied = (candidate: string, allowV4WorktreeRo = false): boolean =>
    expandedDenied.some((d) => {
      if (isWorktreeExemptProductHome(d, candidate, allowV4WorktreeRo)) {
        return false;
      }
      return !escapesRelative(relative(d, candidate)) || !escapesRelative(relative(candidate, d));
    });
  const overlapsWriteDenied = (candidate: string): boolean =>
    expandedWriteDenied.some((d) => !escapesRelative(relative(d, candidate)) || !escapesRelative(relative(candidate, d)));

  const isSafeLandlockExtra = (candidate: string, isWritable: boolean, allowV4WorktreeRo = false): boolean => {
    const norm = candidate.length > 1 ? candidate.replace(/\/+$/, '') : candidate;
    if (
      norm === '/'
      || norm === '/tmp'
      || norm === '/private/tmp'
      || norm === '/var/tmp'
      || norm.startsWith('/var/tmp/')
      || norm === '/dev/shm'
      || norm.startsWith('/dev/shm/')
    ) {
      return false;
    }
    if (norm.startsWith('/home/') || norm.startsWith('/Users/')) {
      if (!realHome || escapesRelative(relative(realHome, norm))) return false;
    }
    if (
      FORBIDDEN_SYSTEM_ROOTS.has(norm)
      || FORBIDDEN_SYSTEM_PREFIXES.some((prefix) => norm.startsWith(prefix))
    ) {
      return false;
    }
    if (realHome && (norm === realHome || !escapesRelative(relative(norm, realHome)))) return false;
    if (isWritable ? overlapsWriteDenied(norm) : overlapsDenied(norm, allowV4WorktreeRo)) return false;
    if (isWritable && (norm === '/opt' || norm.startsWith('/opt/') || norm === '/nix' || norm.startsWith('/nix/'))) {
      return false;
    }
    return true;
  };

  const roSet = new Set<string>();
  const addRoIfExists = (p: string): void => {
    if (p && existsSync(p)) roSet.add(p);
  };
  // Files in `/proc` can be read by their name, but not listed: Bun and other programs read their own memory map there
  // when they start, and give up without it. Every new process gets a new folder, so a rule for that one alone isn't
  // possible. What belongs to processes outside (their environment, memory, open files and folders) stays closed: Landlock
  // itself refuses that. What anybody on the computer can read of them, such as the command line, is readable.
  // NEVER grant `/dev` root (Landlock traverses mountpoints, which would grant read/list access to
  // `/dev/shm`, `/dev/mqueue`, and `/dev/pts`), only explicit safe character device nodes.
  for (const sysRo of [
    '/usr',
    '/lib',
    '/lib64',
    '/bin',
    '/sbin',
    '/etc',
    '/proc',
    '/dev/null',
    '/dev/zero',
    '/dev/full',
    '/dev/random',
    '/dev/urandom',
    '/dev/tty',
    '/opt',
    '/nix/store',
  ]) {
    addRoIfExists(sysRo);
  }
  if (!options.isolateNetwork && existsSync('/etc/resolv.conf')) {
    try {
      const resolvSt = lstatSync('/etc/resolv.conf');
      if (resolvSt.isSymbolicLink()) {
        const realResolv = resolveRealOrParent('/etc/resolv.conf');
        if (realResolv.startsWith('/run/') && existsSync(realResolv)) {
          roSet.add(realResolv);
        }
      }
    } catch {
      // Best-effort resolv.conf target allow
    }
  }

  const ownExecPath = process.execPath && existsSync(process.execPath) ? process.execPath : '';
  const ownExecReal = ownExecPath ? resolveRealOrParent(ownExecPath) : '';
  const isBlockedSingleFileAutoBind = (candidate: string): boolean => {
    const norm = candidate.length > 1 ? candidate.replace(/[\\/]+$/, '') : candidate;
    if (
      norm === '/'
      || norm === '/root' || norm.startsWith('/root/')
      || norm === '/var/root' || norm.startsWith('/var/root/')
      || norm === '/private/var/root' || norm.startsWith('/private/var/root/')
      || norm === '/run' || norm.startsWith('/run/')
      || norm === '/var/run' || norm.startsWith('/var/run/')
      || norm === '/private/var/run' || norm.startsWith('/private/var/run/')
      || norm === '/dev/shm' || norm.startsWith('/dev/shm/')
      || FORBIDDEN_SYSTEM_ROOTS.has(norm)
      || FORBIDDEN_SYSTEM_PREFIXES.some((prefix) => norm.startsWith(prefix))
    ) {
      return true;
    }
    if (norm.startsWith('/home/') || norm.startsWith('/Users/')) {
      const isOwnRuntimeBinary = Boolean(ownExecPath && (norm === ownExecPath || norm === ownExecReal));
      if (!isOwnRuntimeBinary && (!realHome || escapesRelative(relative(realHome, norm)))) {
        return true;
      }
    }
    if (overlapsDenied(norm)) {
      return true;
    }
    return false;
  };

  const effectiveArgv = [...argv];
  if (effectiveArgv[0] === 'bun' && process.execPath && existsSync(process.execPath)) {
    effectiveArgv[0] = resolveRealOrParent(process.execPath);
  }
  const effectiveBin = effectiveArgv[0];
  if (effectiveBin) {
    const resolvedBin = isAbsolute(effectiveBin) ? effectiveBin : Bun.which(effectiveBin);
    if (resolvedBin && existsSync(resolvedBin)) {
      const realBin = resolveRealOrParent(resolvedBin);
      if (!isBlockedSingleFileAutoBind(resolvedBin) && !isBlockedSingleFileAutoBind(realBin)) {
        for (const candidateBin of new Set([resolvedBin, realBin])) {
          roSet.add(candidateBin);
          const parentDir = dirname(candidateBin);
          if (isSafeLandlockExtra(parentDir, false)) {
            roSet.add(parentDir);
          }
        }
      }
      if (realHome) {
        const SAFE_HOME_TOOL_MGR_PREFIXES = ['.local/share/mise', '.asdf', '.nvm', '.fnm', '.volta', '.bun', '.cargo/bin', '.rustup'];
        for (const p of [resolvedBin, realBin]) {
          for (const relMgr of SAFE_HOME_TOOL_MGR_PREFIXES) {
            const mgrPath = join(realHome, relMgr);
            if ((p === mgrPath || p.startsWith(`${mgrPath}/`)) && existsSync(mgrPath) && !overlapsDenied(mgrPath)) {
              roSet.add(mgrPath);
            }
          }
        }
      }
    }
  }
  // The command is nearly always a shell, so the programs it starts by name have to be readable too.
  for (const { at, source } of options.noOtherPrograms ? [] : programPlaces(process.env['PATH'], realHome)) {
    // Landlock goes by real paths and leaves links alone.
    if (source === LINUXBREW_FOLDER || (isSafeLandlockExtra(source, false) && !overlapsDenied(at))) roSet.add(source);
  }
  const safeExtraRoPaths: string[] = [];
  for (const rawRo of options.extraRoBinds ?? []) {
    if (!rawRo || !rawRo.trim()) continue;
    const absRo = resolve(rawRo);
    const realRo = resolveRealOrParent(rawRo);
    const allowV4WorktreeRo =
      isV4GoodVibesWorktreePath(absRo, rawHome || realHome)
      && isV4GoodVibesWorktreePath(realRo, rawHome || realHome);
    if (isSafeLandlockExtra(absRo, false, allowV4WorktreeRo) && isSafeLandlockExtra(realRo, false, allowV4WorktreeRo)) {
      safeExtraRoPaths.push(realRo);
      if (existsSync(rawRo)) {
        roSet.add(realRo);
      }
    }
  }
  const cwdIsReadOnly =
    Boolean(options.readOnlyCwd)
    || safeExtraRoPaths.some((ro) => isPathAtOrInside(realCwd, ro));
  // Keep existing write-only-denied toolchain/config paths readable in Landlock while strictly excluded from rwSet
  // and refusing forbidden system roots (`/proc`, `/sys`, `/run`, `/dev/shm`, `/tmp`, `/var/tmp`, foreign homes).
  for (const roToolchain of writeOnlyDeniedTargets) {
    if (!existsSync(roToolchain)) continue;
    try {
      const realRoToolchain = resolveRealOrParent(roToolchain);
      if (isSafeLandlockExtra(roToolchain, false) && isSafeLandlockExtra(realRoToolchain, false)) {
        roSet.add(realRoToolchain);
      }
    } catch {
      // Ignore unreadable/cyclic symlink targets
    }
  }

  const effectiveRoExclusions = cwdIsReadOnly ? [...safeExtraRoPaths, realCwd] : safeExtraRoPaths;
  const rwSet = new Set<string>();
  const rwExclusions = [...expandedWriteDenied, ...effectiveRoExclusions];
  const isAtOrInsideAnyExclusion = (candidate: string, isV4Wt: boolean): boolean => {
    if (effectiveRoExclusions.some((ro) => isPathAtOrInside(candidate, ro))) return true;
    if (
      expandedWriteDenied.some(
        (d) => !isWorktreeExemptProductHome(d, candidate, isV4Wt) && isPathAtOrInside(candidate, d),
      )
    ) {
      return true;
    }
    return false;
  };
  const hasStrictExclusionInside = (rootDir: string, isV4Wt: boolean): boolean => {
    if (effectiveRoExclusions.some((ro) => isPathStrictlyInside(ro, rootDir))) return true;
    if (
      expandedWriteDenied.some(
        (d) => !isWorktreeExemptProductHome(d, rootDir, isV4Wt) && isPathStrictlyInside(d, rootDir),
      )
    ) {
      return true;
    }
    return false;
  };
  const grantRwExcludingSubtrees = (
    rootDir: string,
    isV4Wt: boolean,
    depthRemaining = 6,
  ): void => {
    if (isAtOrInsideAnyExclusion(rootDir, isV4Wt)) {
      return;
    }
    if (!hasStrictExclusionInside(rootDir, isV4Wt)) {
      rwSet.add(rootDir);
      return;
    }
    if (depthRemaining <= 0) {
      // Fail closed: never grant union-additive RW to a root that still contains excluded subtrees.
      return;
    }
    // Landlock rules are strictly union-additive along the path hierarchy: when a writable root
    // contains a sensitive path or nested read-only root, grant RW only to non-excluded sibling
    // subtrees (recursing down intermediate directories containing excluded descendants).
    let entries: string[] = [];
    try {
      entries = readdirSync(rootDir);
    } catch {
      return;
    }
    for (const entry of entries) {
      const child = join(rootDir, entry);
      let childLstat: ReturnType<typeof lstatSync>;
      try {
        childLstat = lstatSync(child);
      } catch {
        continue;
      }
      let childReal: string;
      try {
        childReal = resolveRealOrParent(child);
      } catch {
        continue;
      }
      const relToRoot = relative(rootDir, childReal);
      if (!relToRoot || escapesRelative(relToRoot)) {
        // Never grant RW to symlink targets outside `rootDir` or pointing back to `rootDir` itself.
        continue;
      }
      if (
        isAtOrInsideAnyExclusion(child, isV4Wt)
        || isAtOrInsideAnyExclusion(childReal, isV4Wt)
      ) {
        continue;
      }
      if (
        hasStrictExclusionInside(child, isV4Wt)
        || hasStrictExclusionInside(childReal, isV4Wt)
      ) {
        if (childLstat.isSymbolicLink() || !childLstat.isDirectory()) {
          continue;
        }
        grantRwExcludingSubtrees(childReal, isV4Wt, depthRemaining - 1);
      } else {
        rwSet.add(childReal);
      }
    }
  };

  // Grant RO access to a folder, or to its non-sensitive children if it contains denied targets.
  const grantRo = (root: string, isV4Wt: boolean): void => {
    const deniedStrictlyInside = expandedDenied.some(
      (d) => !isWorktreeExemptProductHome(d, root, isV4Wt) && isPathStrictlyInside(d, root),
    );
    if (!deniedStrictlyInside) {
      roSet.add(root);
      return;
    }
    let entries: string[] = [];
    try {
      entries = readdirSync(root);
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      const child = join(root, entry);
      let childReal: string;
      try {
        childReal = resolveRealOrParent(child);
      } catch {
        continue;
      }
      const relToRoot = relative(root, childReal);
      if (!relToRoot || escapesRelative(relToRoot)) continue;
      if (!overlapsDenied(child, isV4Wt) && !overlapsDenied(childReal, isV4Wt)) {
        roSet.add(childReal);
      }
    }
  };
  for (const top of options.around ?? []) grantRo(top, isV4GoodVibesWorktreePath(top, realHome));
  if (cwdIsReadOnly) {
    // Never add a read-only cwd to rwSet.
    grantRo(realCwd, isRealCwdGoodVibesWorktree);
  } else {
    grantRwExcludingSubtrees(realCwd, isRealCwdGoodVibesWorktree);
    // When realCwd had only nested extraRoBinds excluded (no sensitive read-denied subtrees),
    // keep realCwd readable so directory listings and reads inside realCwd succeed.
    if (
      !rwSet.has(realCwd)
      && !expandedDenied.some(
        (d) => !isWorktreeExemptProductHome(d, realCwd, isRealCwdGoodVibesWorktree) && isPathStrictlyInside(d, realCwd),
      )
    ) {
      roSet.add(realCwd);
    }
  }
  const effectiveTmp = options.privateTmpDir?.trim()
    ? options.privateTmpDir.trim()
    : ensurePrivateSafeTmpCwd('goodvibes-sandbox-tmp');
  const tmpTarget = assertNotForbiddenSystemCwd(effectiveTmp, 'Landlock private temp directory');
  if (options.isSessionTmp) {
    rwSet.add(tmpTarget);
  } else if (existsSync(tmpTarget) && !overlapsDenied(tmpTarget)) {
    grantRwExcludingSubtrees(tmpTarget, false);
  }
  if (existsSync('/dev/null')) rwSet.add('/dev/null');
  if (existsSync('/dev/tty')) rwSet.add('/dev/tty');
  for (const rawRw of options.extraRwBinds ?? []) {
    if (!rawRw || !existsSync(rawRw)) continue;
    const absRw = resolve(rawRw);
    const realRw = resolveRealOrParent(rawRw);
    if (!isSafeLandlockExtra(absRw, true) || !isSafeLandlockExtra(realRw, true)) continue;
    if (
      rwExclusions.some((ex) => isPathAtOrInside(realRw, ex))
      || (cwdIsReadOnly && isPathAtOrInside(realRw, realCwd))
    ) {
      continue;
    }
    grantRwExcludingSubtrees(realRw, false);
    if (!rwSet.has(realRw) && !expandedDenied.some((d) => isPathStrictlyInside(d, realRw))) {
      roSet.add(realRw);
    }
  }

  if (options.gitIdentity) roSet.add(options.gitIdentity);
  const config = (): string => JSON.stringify({
    ro: [...roSet],
    rw: [...rwSet],
    abi: options.abiVersion,
    tmpdir: tmpTarget,
    // Git gives up when it can't open the person's own settings, so it gets others in their place.
    env: { GIT_CONFIG_GLOBAL: options.gitIdentity ? join(options.gitIdentity, '0') : '/dev/null' },
  });
  const withoutOwnFolders = config();
  for (const folder of options.ownFolders ?? []) {
    const readable = new Set(roSet);
    grantRwExcludingSubtrees(folder, false);
    grantRo(folder, false);
    for (const path of rwSet) if (!readable.has(path)) roSet.delete(path);
  }
  const withOwnFolders = config();
  // A longer argument isn't possible. Without these folders a command that writes there gets an error.
  const configJson = Buffer.byteLength(withOwnFolders) < MAX_CONFIG_BYTES ? withOwnFolders : withoutOwnFolders;
  const launcherPath = options.launcherPath?.trim() || process.execPath;
  return [launcherPath, '-e', LANDLOCK_BUN_LAUNCHER, '--', configJson, ...effectiveArgv];
}
