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

const LANDLOCK_PYTHON_LAUNCHER = [
  'import ctypes, json, os, stat, struct, sys',
  'cfg = json.loads(sys.argv[1])',
  'cmd = sys.argv[3:] if len(sys.argv) > 3 and sys.argv[2] == "--" else sys.argv[2:]',
  'if not cmd:',
  '    sys.stderr.write("landlock-launcher: missing command\\n")',
  '    sys.exit(126)',
  'libc = ctypes.CDLL(None, use_errno=True)',
  'libc.syscall.restype = ctypes.c_long',
  'libc.prctl.restype = ctypes.c_int',
  'abi = int(cfg.get("abi", 1))',
  'fs_all = (1 << 13) - 1',
  'if abi >= 2: fs_all |= (1 << 13)',
  'if abi >= 3: fs_all |= (1 << 14)',
  'class RulesetAttrV1(ctypes.Structure):',
  '    _fields_ = [("handled_access_fs", ctypes.c_uint64)]',
  'attr = RulesetAttrV1(fs_all)',
  'rfd = libc.syscall(ctypes.c_long(444), ctypes.byref(attr), ctypes.c_size_t(ctypes.sizeof(attr)), ctypes.c_uint32(0))',
  'if rfd < 0:',
  '    sys.stderr.write(f"landlock-launcher: landlock_create_ruleset failed errno={ctypes.get_errno()}\\n")',
  '    sys.exit(126)',
  'O_PATH = getattr(os, "O_PATH", 0o10000000) | getattr(os, "O_CLOEXEC", 0o2000000) | getattr(os, "O_NOFOLLOW", 0o400000)',
  'RO_DIR = ((1 << 0) | (1 << 2) | (1 << 3)) & fs_all',
  'RO_FILE = ((1 << 0) | (1 << 2)) & fs_all',
  'RW_DIR = fs_all',
  'RW_FILE = ((1 << 0) | (1 << 1) | (1 << 2) | (1 << 14)) & fs_all',
  'def add_paths(paths, is_rw):',
  '    for p in paths:',
  '        try:',
  '            fd = os.open(p, O_PATH)',
  '        except OSError:',
  '            continue',
  '        try:',
  '            st = os.fstat(fd)',
  '            if stat.S_ISLNK(st.st_mode):',
  '                continue',
  '            is_dir = stat.S_ISDIR(st.st_mode)',
  '            rights = (RW_DIR if is_dir else RW_FILE) if is_rw else (RO_DIR if is_dir else RO_FILE)',
  '            pa = (ctypes.c_char * 12).from_buffer_copy(struct.pack("=Qi", rights, fd))',
  '            if libc.syscall(ctypes.c_long(445), ctypes.c_int(rfd), ctypes.c_uint32(1), ctypes.byref(pa), ctypes.c_uint32(0)) < 0:',
  '                sys.stderr.write(f"landlock-launcher: landlock_add_rule failed for {p} errno={ctypes.get_errno()}\\n")',
  '                sys.exit(126)',
  '        finally:',
  '            os.close(fd)',
  'add_paths(cfg.get("ro", []), False)',
  'add_paths(cfg.get("rw", []), True)',
  'if libc.prctl(ctypes.c_int(38), ctypes.c_ulong(1), ctypes.c_ulong(0), ctypes.c_ulong(0), ctypes.c_ulong(0)) != 0:',
  '    os.close(rfd)',
  '    sys.stderr.write(f"landlock-launcher: prctl(PR_SET_NO_NEW_PRIVS) failed errno={ctypes.get_errno()}\\n")',
  '    sys.exit(126)',
  'if libc.syscall(ctypes.c_long(446), ctypes.c_int(rfd), ctypes.c_uint32(0)) != 0:',
  '    os.close(rfd)',
  '    sys.stderr.write(f"landlock-launcher: landlock_restrict_self failed errno={ctypes.get_errno()}\\n")',
  '    sys.exit(126)',
  'os.close(rfd)',
  'tmpdir = cfg.get("tmpdir")',
  'if tmpdir:',
  '    for k in ("TMPDIR", "TEMP", "TMP"):',
  '        cur = os.environ.get(k, "")',
  '        if not cur or cur in ("/tmp", "/private/tmp", "/var/tmp"):',
  '            os.environ[k] = tmpdir',
  'os.execvp(cmd[0], cmd)',
].join('\n');

/**
 * Build a Linux Landlock confinement launcher argv invoking `SYS_landlock_create_ruleset`,
 * `SYS_landlock_add_rule`, `prctl(PR_SET_NO_NEW_PRIVS, 1)`, `SYS_landlock_restrict_self`,
 * and `os.execvp` via an isolated `python3 -I -c` wrapper.
 */
export function buildLandlockWrappedCommand(
  argv: readonly string[],
  options: {
    readonly python3Path: string;
    readonly abiVersion: number;
    readonly cwd: string;
    readonly isolateNetwork?: boolean | undefined;
    readonly privateTmpDir?: string | undefined;
    readonly extraRoBinds?: readonly string[] | undefined;
    readonly extraRwBinds?: readonly string[] | undefined;
    readonly readOnlyCwd?: boolean | undefined;
    readonly homeDir?: string | undefined;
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
  // NEVER grant `/proc` root under Landlock (host PID namespace would expose `/proc/<daemon-pid>/environ`)
  // and NEVER grant `/dev` root (Landlock traverses mountpoints, which would grant read/list access to
  // `/dev/shm`, `/dev/mqueue`, and `/dev/pts`). Grant only `/proc/self` (which also backs `/dev/fd` and
  // `/dev/stdin`/`stdout`/`stderr` symlinks) plus explicit safe character device nodes.
  for (const sysRo of [
    '/usr',
    '/lib',
    '/lib64',
    '/bin',
    '/sbin',
    '/etc',
    '/proc/self',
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

  if (cwdIsReadOnly) {
    // Never add a read-only cwd to rwSet; grant RO access to realCwd (or its non-sensitive children if cwd contains denied targets).
    const deniedStrictlyInsideCwd = expandedDenied.some(
      (d) => !isWorktreeExemptProductHome(d, realCwd, isRealCwdGoodVibesWorktree) && isPathStrictlyInside(d, realCwd),
    );
    if (!deniedStrictlyInsideCwd) {
      roSet.add(realCwd);
    } else {
      let entries: string[] = [];
      try {
        entries = readdirSync(realCwd);
      } catch {
        entries = [];
      }
      for (const entry of entries) {
        const child = join(realCwd, entry);
        let childReal: string;
        try {
          childReal = resolveRealOrParent(child);
        } catch {
          continue;
        }
        const relToCwd = relative(realCwd, childReal);
        if (!relToCwd || escapesRelative(relToCwd)) continue;
        if (
          !overlapsDenied(child, isRealCwdGoodVibesWorktree)
          && !overlapsDenied(childReal, isRealCwdGoodVibesWorktree)
        ) {
          roSet.add(childReal);
        }
      }
    }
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
  if (existsSync(tmpTarget) && !overlapsDenied(tmpTarget)) {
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

  const configJson = JSON.stringify({
    ro: [...roSet],
    rw: [...rwSet],
    abi: options.abiVersion,
    tmpdir: tmpTarget,
  });
  return [options.python3Path, '-I', '-c', LANDLOCK_PYTHON_LAUNCHER, configJson, '--', ...effectiveArgv];
}
