import { existsSync, lstatSync, readdirSync, readlinkSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  ContainmentUnavailableError,
  type ContainmentResourceLimits,
  detectBubblewrapNetworkIsolation,
  detectBubblewrapPath,
  detectContainmentCapabilities,
  detectLandlockBackend,
  detectSeatbeltPath,
  type SandboxBackend,
} from './backends.ts';
import { gitIdentityFolder, gitSettingsFiles } from './git-identity.ts';
import { buildLandlockWrappedCommand } from './landlock.ts';
import { wrapWithLinuxCgroup } from './linux-cgroup.ts';
import { carryOverNewFiles, newFolderBehindLink, StandInFolders } from './new-files.ts';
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
  matchesForbiddenSystemPath,
  pathEntryLstat,
  resolveRealOrParent,
  SEATBELT_DENIED_HOME_SUBPATHS,
  SEATBELT_WRITE_ONLY_DENIED_HOME_ENTRIES,
  SEATBELT_WRITE_ONLY_DENIED_HOME_SUBPATHS,
} from './paths.ts';
import { LINUXBREW_FOLDER, programPlaces } from './program-folders.ts';
import { buildSeatbeltProfile } from './seatbelt.ts';
import {
  hasActiveResourceLimits,
  normalizeContainmentResourceLimits,
} from './resource-limits.ts';
import { gitAccessFor, removePlanted } from './worktree-git.ts';

export interface WrappedCommand {
  readonly cmd: string[];
  readonly sandboxedWithBwrap: boolean;
  readonly sandboxBackend: SandboxBackend;
  readonly containmentStatus: 'active' | 'unavailable' | 'host';
  readonly containmentWarning?: string | undefined;
  readonly resourceLimitsApplied?: boolean | undefined;
  /**
   * Call it once the process has ended (or could not be started): it puts the files the command has newly made in the
   * home folder in their place for good, and returns what is worth telling about them.
   */
  readonly release?: (() => readonly string[]) | undefined;
}

function applyPostWrapResourceLimits(
  result: Omit<WrappedCommand, 'resourceLimitsApplied'>,
  resourceLimits?: ContainmentResourceLimits,
): WrappedCommand {
  if (!resourceLimits || !hasActiveResourceLimits(resourceLimits)) {
    return result;
  }
  const normalized = normalizeContainmentResourceLimits(resourceLimits);
  if (process.platform === 'linux') {
    const cg = wrapWithLinuxCgroup(result.cmd, normalized);
    return {
      ...result,
      cmd: cg.cmd,
      resourceLimitsApplied: cg.applied,
    };
  }
  if (normalized.requireResourceLimits) {
    throw new ContainmentUnavailableError(
      `Refused to run with requireResourceLimits=true because OS resource limits are not supported on platform "${process.platform}".`,
    );
  }
  return {
    ...result,
    resourceLimitsApplied: false,
  };
}

/**
 * Wrap an argv array with the available OS containment backend (Linux `bwrap`,
 * macOS Seatbelt `sandbox-exec`, or Linux Landlock fallback) and optional OS
 * resource limits (Linux cgroup v2 `systemd-run --user --scope`).
 * Shared by `runContained` and long-running background commands.
 */
export function wrapContainedCommand(
  argv: readonly string[],
  options: {
    readonly cwd: string;
    /** The command's environment has Git leave out the settings of the computer. */
    readonly withoutSystemGitSettings?: boolean | undefined;
    readonly useBubblewrap?: boolean | undefined;
    readonly boundary?: 'host-allowed' | 'required' | undefined;
    readonly isolateNetwork?: boolean | undefined;
    readonly privateTmpDir?: string | undefined;
    readonly extraRoBinds?: readonly string[] | undefined;
    readonly extraRwBinds?: readonly string[] | undefined;
    readonly readOnlyCwd?: boolean | undefined;
    /** For programs of others, such as plugins: nothing of the repository around their folder is shown to them. */
    readonly ownFolderOnly?: boolean | undefined;
    /** For a command that starts no other program by its name, such as Git runs of GoodVibes itself. */
    readonly noOtherPrograms?: boolean | undefined;
    readonly resourceLimits?: ContainmentResourceLimits | undefined;
  },
): WrappedCommand {
  const needsBoundary = options.boundary === 'required' || options.isolateNetwork === true;
  const wantSandbox = Boolean(options.useBubblewrap || needsBoundary);
  if (wantSandbox) {
    assertNotForbiddenSystemCwd(options.cwd, 'sandbox working directory');
  }
  const bwrap = wantSandbox ? detectBubblewrapPath() : null;
  const seatbelt = !bwrap && wantSandbox ? detectSeatbeltPath() : null;
  const landlock = !bwrap && !seatbelt && wantSandbox ? detectLandlockBackend() : null;

  if (needsBoundary && !bwrap && !seatbelt && !landlock) {
    throw new ContainmentUnavailableError(
      options.isolateNetwork
        ? 'Refused to run with isolateNetwork=true without full OS network isolation (requires bwrap --unshare-net or macOS Seatbelt).'
        : 'Refused to run with boundary="required" because no OS sandbox backend (bwrap, seatbelt, or Landlock) is available.',
    );
  }
  if (options.isolateNetwork && bwrap && !detectBubblewrapNetworkIsolation()) {
    throw new ContainmentUnavailableError(
      'Refused to run with isolateNetwork=true because bwrap on this host does not support --unshare-net.',
    );
  }
  if (options.isolateNetwork && !bwrap && !seatbelt && landlock) {
    throw new ContainmentUnavailableError(
      `Refused to run with isolateNetwork=true because bwrap --unshare-net is unavailable and Linux Landlock (ABI v${landlock.abiVersion}) cannot block UDP/DNS/QUIC egress.`,
    );
  }
  if (bwrap || seatbelt || landlock) {
    const realCwd = assertNotForbiddenSystemCwd(options.cwd, 'sandbox working directory');
    const rawHome = process.env['HOME']?.trim() || homedir();
    const realHome = rawHome ? resolveRealOrParent(rawHome) : '';
    const productHomes = listGoodVibesProductHomes(realHome);
    const relocatedEnvEntries = collectRelocatedSensitiveEnvPaths(realHome || rawHome);
    const relocatedWriteDeniedEntries = collectRelocatedWriteDeniedEnvPaths(realHome || rawHome);
    const isRealCwdGoodVibesWorktree = isV4GoodVibesWorktreePath(realCwd, realHome);
    const deniedHomeTargets = [
      ...(realHome ? SEATBELT_DENIED_HOME_SUBPATHS.map((s) => join(realHome, s)) : []),
      ...productHomes,
      ...relocatedEnvEntries.map((e) => e.path),
    ];
    const writeOnlyDeniedTargets = [
      ...(realHome ? SEATBELT_WRITE_ONLY_DENIED_HOME_SUBPATHS.map((s) => join(realHome, s)) : []),
      ...relocatedWriteDeniedEntries.map((e) => e.path),
    ];
    // The same protected paths are asked for again and again while one command is prepared.
    const realTargets = new Map<string, string>();
    const realTargetOf = (path: string): string => {
      const known = realTargets.get(path);
      if (known !== undefined) return known;
      const found = resolveRealOrParent(path);
      realTargets.set(path, found);
      return found;
    };
    const expandBwrapTargets = (targets: readonly string[]): string[] =>
      targets.flatMap((d) => {
        const list = [d];
        try {
          const resolved = realTargetOf(d);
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
    const expandedProductHomes = expandBwrapTargets(productHomes);
    const expandedDeniedTargets = expandBwrapTargets(deniedHomeTargets);
    const expandedWriteDeniedTargets = [...expandedDeniedTargets, ...expandBwrapTargets(writeOnlyDeniedTargets)];
    const isWorktreeExemptProductHome = (d: string, target: string, isV4Wt: boolean): boolean =>
      isV4Wt
      && expandedProductHomes.some((ph) => isPathEqual(d, ph))
      && isPathStrictlyInside(target, d);
    if (
      expandedDeniedTargets.some(
        (d) => !isWorktreeExemptProductHome(d, realCwd, isRealCwdGoodVibesWorktree) && !escapesRelative(relative(d, realCwd)),
      )
    ) {
      throw new Error(`Refused to sandbox command with working directory inside sensitive path (${realCwd}).`);
    }
    // No Git command works in a worktree without the Git folder of its project, or in a folder of a repository without
    // the rest of it. The home folder and what lies above it are never shown for that.
    const mayShowRepository = (top: string): boolean => {
      if (
        isProtectedCoverRoot(top)
        || matchesForbiddenSystemPath(top)
        || /^(?:(?:\/private)?\/var\/tmp|\/dev\/shm)\//.test(top)
        || (realHome !== '' && isPathAtOrInside(realHome, top))
        || (/^\/(?:home|Users)\//.test(top) && !(realHome !== '' && isPathAtOrInside(top, realHome)))
      ) {
        return false;
      }
      const above = expandedDeniedTargets.filter((d) => isPathAtOrInside(top, d));
      return above.length === 0
        || (isV4GoodVibesWorktreePath(top, realHome) && above.every((d) => isWorktreeExemptProductHome(d, top, true)));
    };
    const attached = (options.extraRwBinds ?? []).filter((path) => !isV4GoodVibesWorktreePath(path, realHome));
    const { folders: gitFolders, around } = gitAccessFor({
      writable: options.readOnlyCwd ? attached : [realCwd, ...attached],
      readOnly: options.readOnlyCwd ? [realCwd, ...(options.extraRoBinds ?? [])] : (options.extraRoBinds ?? []),
      mayShow: options.ownFolderOnly ? undefined : mayShowRepository,
      hidden: expandedDeniedTargets,
    });
    if (gitFolders.length > 0) {
      options = {
        ...options,
        extraRwBinds: [...(options.extraRwBinds ?? []), ...gitFolders.filter((git) => git.writable).map((git) => git.path)],
        extraRoBinds: [...(options.extraRoBinds ?? []), ...gitFolders.filter((git) => !git.writable).map((git) => git.path)],
      };
    }

    if (bwrap) {
      // Read-only bind the directory (or safe tool-manager prefix) of argv[0] if it lives outside
      // standard system prefixes (e.g. ~/.bun, ~/.local/share/mise, ~/.nvm, ~/.volta, ~/.cargo/bin)
      // while NEVER exposing `/`, `/tmp`, `/run`, `/var/*`, `/dev/shm`, `/sys`, `/root`, `/home`, `/Users`,
      // $HOME, another user's home, or any sensitive subpath or its ancestors (parity with main:sandbox/backend.ts).
      const BLOCKED_AUTO_BIND_SUBTREES = ['/tmp', '/private/tmp', '/private/var/tmp', '/run', '/var/run', '/var/log', '/var/lib', '/var/tmp', '/dev/shm', '/sys', '/root', '/home', '/Users'];
      const HOME_HOSTING_ROOTS = new Set(['/home', '/Users', '/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp']);
      const isBlockedAutoBindDir = (dir: string): boolean => {
        for (const blocked of BLOCKED_AUTO_BIND_SUBTREES) {
          if (dir === blocked) return true;
          // Allow user-owned tool-manager subdirs strictly INSIDE `realHome` (checked below),
          // even when an isolated/ephemeral `$HOME` lives under `/tmp`, but NEVER sibling dirs or other users' homes.
          if (!HOME_HOSTING_ROOTS.has(blocked) && dir.startsWith(`${blocked}/`)) {
            return true;
          }
          if (HOME_HOSTING_ROOTS.has(blocked) && dir.startsWith(`${blocked}/`)) {
            if (!realHome || dir === realHome || escapesRelative(relative(realHome, dir))) {
              return true;
            }
          }
        }
        return false;
      };
      const addedRoBinds: string[] = [];
      const seenRoBinds = new Set<string>(['/usr', '/bin', '/sbin', '/lib', '/lib64', '/opt', '/nix/store', '/etc', '/tmp', '/proc', '/dev']);
      const effectiveArgv = [...argv];
      const binArg = effectiveArgv[0];
      if (binArg === 'bun' && process.execPath && existsSync(process.execPath)) {
        effectiveArgv[0] = resolveRealOrParent(process.execPath);
      }
      const ownExecPath = process.execPath && existsSync(process.execPath) ? process.execPath : '';
      const ownExecReal = ownExecPath ? resolveRealOrParent(ownExecPath) : '';
      const isBlockedSingleFileAutoBind = (candidate: string): boolean => {
        const norm = candidate.length > 1 ? candidate.replace(/\/+$/, '') : candidate;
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
        if (expandedDeniedTargets.some((d) => !escapesRelative(relative(d, norm)) || !escapesRelative(relative(norm, d)))) {
          return true;
        }
        return false;
      };
      const effectiveBin = effectiveArgv[0];
      if (effectiveBin) {
        const resolvedBin = isAbsolute(effectiveBin) ? effectiveBin : Bun.which(effectiveBin);
        if (resolvedBin && existsSync(resolvedBin)) {
          const realBin = resolveRealOrParent(resolvedBin);
          // If the binary itself lives directly inside /tmp or a blocked subtree, bind only the single executable file (never host dir!),
          // and NEVER auto-bind if EITHER resolvedBin or realBin lies inside a denied, sensitive, or forbidden subtree.
          if (!isBlockedSingleFileAutoBind(resolvedBin) && !isBlockedSingleFileAutoBind(realBin)) {
            for (const p of new Set([resolvedBin, realBin])) {
              const parentDir = dirname(p);
              if ((parentDir === '/tmp' || isBlockedAutoBindDir(parentDir)) && !seenRoBinds.has(p)) {
                seenRoBinds.add(p);
                addedRoBinds.push(p);
              }
            }
          }
          const candidates = new Set<string>([dirname(resolvedBin), dirname(realBin)]);
          const SAFE_HOME_TOOL_MGR_PREFIXES = ['.local/share/mise', '.asdf', '.nvm', '.fnm', '.volta', '.bun', '.cargo/bin', '.rustup'];
          for (const p of [resolvedBin, realBin]) {
            if (realHome) {
              for (const relMgr of SAFE_HOME_TOOL_MGR_PREFIXES) {
                const mgrPath = join(realHome, relMgr);
                if (p === mgrPath || p.startsWith(`${mgrPath}/`)) {
                  candidates.add(mgrPath);
                  if (relMgr === '.cargo/bin') {
                    const cargoRoot = join(realHome, '.cargo');
                    for (const cfg of ['config.toml', 'config']) {
                      const cfgPath = join(cargoRoot, cfg);
                      if (existsSync(cfgPath)) candidates.add(cfgPath);
                    }
                  }
                }
              }
            }
          }
          for (const candidate of candidates) {
            if (seenRoBinds.has(candidate) || candidate === '/') continue;
            const realCandidate = resolveRealOrParent(candidate);
            if (isBlockedAutoBindDir(candidate) || isBlockedAutoBindDir(realCandidate)) continue;
            if (!escapesRelative(relative(realCwd, candidate)) || !escapesRelative(relative(candidate, realCwd))) continue;
            if (realHome && (!escapesRelative(relative(candidate, realHome)) || !escapesRelative(relative(realCandidate, realHome)))) continue;
            if (
              expandedDeniedTargets.some((d) =>
                !escapesRelative(relative(d, candidate))
                || !escapesRelative(relative(candidate, d))
                || !escapesRelative(relative(d, realCandidate))
                || !escapesRelative(relative(realCandidate, d)),
              )
            ) {
              continue;
            }
            if (['/usr', '/bin', '/sbin', '/lib', '/lib64', '/opt', '/nix/store', '/etc'].some((p) => candidate === p || candidate.startsWith(`${p}/`))) {
              continue;
            }
            seenRoBinds.add(candidate);
            addedRoBinds.push(candidate);
          }
        }
      }

      // The command is nearly always a shell, so the programs it starts by name have to be there too, read-only.
      const shownWritable = [realCwd, ...(options.extraRwBinds ?? []).filter((raw) => raw && existsSync(raw)).map((raw) => resolveRealOrParent(raw))];
      for (const { at, source } of options.noOtherPrograms ? [] : programPlaces(process.env['PATH'], realHome)) {
        if (source !== LINUXBREW_FOLDER && isBlockedAutoBindDir(source)) continue;
        if (addedRoBinds.some((root) => isPathAtOrInside(at, root))) continue;
        if (shownWritable.some((root) => isPathAtOrInside(at, root) || isPathAtOrInside(root, at))) continue;
        const isDenied = (path: string): boolean => expandedDeniedTargets.some((d) => isPathAtOrInside(path, d) || isPathAtOrInside(d, path));
        if (isDenied(at) || (source !== at && isDenied(source))) continue;
        seenRoBinds.add(at);
        addedRoBinds.push(at);
      }

      // If /etc/resolv.conf is a symlink into /run (e.g. systemd-resolved), bind ONLY that resolved file
      // when network is not isolated so DNS lookups succeed inside bwrap without exposing /run.
      if (!options.isolateNetwork && existsSync('/etc/resolv.conf')) {
        try {
          const resolvSt = lstatSync('/etc/resolv.conf');
          if (resolvSt.isSymbolicLink()) {
            const realResolv = resolveRealOrParent('/etc/resolv.conf');
            if (realResolv.startsWith('/run/') && existsSync(realResolv) && !seenRoBinds.has(realResolv)) {
              seenRoBinds.add(realResolv);
              addedRoBinds.push(realResolv);
            }
          }
        } catch {
          // Best-effort resolv.conf target bind
        }
      }

      // Explicit caller-supplied extra read-only & read-write binds (e.g. vendor CLI config/cache dirs)
      // Strictly refuses ALL FORBIDDEN_SYSTEM_ROOTS / FORBIDDEN_SYSTEM_PREFIXES, `/tmp`, `$HOME` root/ancestors,
      // and any sensitive credential/GoodVibes subpath.
      const extraRwBindsArgs: string[] = [];
      const addedRwBinds: string[] = [];
      const seenRwBinds = new Set<string>([realCwd]);
      const isSafeExtraBind = (candidate: string, isWritable: boolean, allowV4WorktreeRo = false): boolean => {
        const norm = candidate.length > 1 ? candidate.replace(/\/+$/, '') : candidate;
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
        const blockedTargets = isWritable ? expandedWriteDeniedTargets : expandedDeniedTargets;
        if (
          blockedTargets.some((d) => {
            if (isWorktreeExemptProductHome(d, norm, allowV4WorktreeRo && !isWritable)) {
              return false;
            }
            return !escapesRelative(relative(d, norm)) || !escapesRelative(relative(norm, d));
          })
        ) {
          return false;
        }
        if (isWritable && (norm === '/opt' || norm.startsWith('/opt/') || norm === '/nix' || norm.startsWith('/nix/'))) {
          return false;
        }
        return true;
      };
      const safeExtraRoPaths: string[] = [];
      for (const rawRo of options.extraRoBinds ?? []) {
        if (!rawRo || !rawRo.trim()) continue;
        const absRo = resolve(rawRo);
        const realRo = resolveRealOrParent(rawRo);
        const allowV4WorktreeRo =
          isV4GoodVibesWorktreePath(absRo, rawHome || realHome)
          && isV4GoodVibesWorktreePath(realRo, rawHome || realHome);
        if (!isSafeExtraBind(absRo, false, allowV4WorktreeRo) || !isSafeExtraBind(realRo, false, allowV4WorktreeRo)) continue;
        safeExtraRoPaths.push(realRo);
        if (!existsSync(rawRo) || seenRoBinds.has(realRo) || isPathEqual(realRo, realCwd)) continue;
        seenRoBinds.add(realRo);
        addedRoBinds.push(realRo);
      }
      const cwdIsReadOnly =
        Boolean(options.readOnlyCwd)
        || safeExtraRoPaths.some((ro) => isPathAtOrInside(realCwd, ro));
      for (const rawRw of options.extraRwBinds ?? []) {
        if (!rawRw || !existsSync(rawRw)) continue;
        const absRw = resolve(rawRw);
        const realRw = resolveRealOrParent(rawRw);
        if (seenRwBinds.has(realRw) || !isSafeExtraBind(absRw, true) || !isSafeExtraBind(realRw, true)) continue;
        // Read-only roots always dominate read-write binds (including read-only cwd).
        if (
          safeExtraRoPaths.some((ro) => isPathAtOrInside(realRw, ro))
          || (cwdIsReadOnly && isPathAtOrInside(realRw, realCwd))
        ) {
          continue;
        }
        seenRwBinds.add(realRw);
        addedRwBinds.push(realRw);
        extraRwBindsArgs.push('--bind', realRw, realRw);
        const git = gitFolders.find((folder) => folder.path === realRw);
        // As a mount of its own, a folder can't be moved away with what is fixed in it.
        for (const path of git?.onTheWay ?? []) extraRwBindsArgs.push('--bind', path, path);
        for (const path of git?.fixed ?? []) extraRwBindsArgs.push('--ro-bind', path, path);
      }

      // Cover sensitive $HOME subpaths (including ~/.goodvibes, ~/.ssh, ~/.aws, ~/.cargo/credentials*,
      // browser profiles/caches, shell history, shell rc files, etc.) across ALL bound roots (realCwd,
      // auto-bound RO dirs, extraRoBinds, extraRwBinds), emitted LAST after all binds.
      // For high-risk credential directories AND persistence/credential dotfiles under writable bound roots,
      // cover even when absent on host (and cover dangling symlink targets via lstat) so a process launched
      // in $HOME cannot plant ~/.ssh/authorized_keys, ~/.bash_profile, ~/.gitconfig, or follow a dangling symlink!
      const ALWAYS_COVER_HOME_DIRS = new Set([
        '.ssh', '.aws', '.gnupg', '.goodvibes', '.kube', '.docker',
        '.azure', '.config/gh', '.config/gcloud', '.config/op', '.password-store',
        '.config/fish', '.config/direnv', '.config/autostart', '.config/systemd', '.config/environment.d',
        '.local/share/keyrings',
        'Library/LaunchAgents',
      ]);
      const ALWAYS_COVER_HOME_FILES = new Set([
        '.bashrc', '.zshrc', '.profile', '.bash_profile', '.zprofile',
        '.zshenv', '.zlogin', '.zlogout', '.bash_login', '.bash_logout', '.bash_aliases',
        '.envrc', '.direnvrc',
        '.gitconfig', '.npmrc', '.netrc', '.git-credentials', '.pypirc',
        '.yarnrc', '.yarnrc.yml',
        '.gem/credentials',
        '.cargo/credentials', '.cargo/credentials.toml',
        '.config/git/config', '.config/git/credentials', '.config/hub',
      ]);
      const hostBoundRoots = [...new Set([realCwd, ...addedRoBinds, ...addedRwBinds, ...around])];
      const writableBoundRoots = cwdIsReadOnly
        ? [...new Set(addedRwBinds)]
        : [...new Set([realCwd, ...addedRwBinds])];
      const isStrictlyInsideAnyRoot = (targetPath: string, roots: readonly string[]): boolean =>
        roots.some((root) => {
          const rel = relative(root, targetPath);
          return rel !== '' && !escapesRelative(rel);
        });
      const cwdIsNestedReadOnly = cwdIsReadOnly && isStrictlyInsideAnyRoot(realCwd, writableBoundRoots);
      // Partition read-only binds so any RO bind strictly inside realCwd (or extraRwBinds) —
      // including a read-only cwd nested inside an extraRwBinds ancestor — is emitted AFTER
      // `--bind realCwd realCwd` / `extraRwBindsArgs` (and overlay mounts) and BEFORE `sensitiveCovers`,
      // preventing writable root binds or intermediate overlays from overmounting nested RO binds.
      const preRwRoBinds: string[] = around.flatMap((top) => ['--ro-bind', top, top]);
      const postRwRoBindPaths: string[] = [];
      for (const roPath of addedRoBinds) {
        if (isStrictlyInsideAnyRoot(roPath, writableBoundRoots)) {
          postRwRoBindPaths.push(roPath);
        } else {
          preRwRoBinds.push('--ro-bind', roPath, roPath);
        }
      }
      if (cwdIsNestedReadOnly && !postRwRoBindPaths.some((p) => isPathEqual(p, realCwd))) {
        postRwRoBindPaths.push(realCwd);
      }
      postRwRoBindPaths.sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
      const postRwRoBindPathSet = new Set<string>(postRwRoBindPaths);
      const existingNestedRoDirSet = new Set<string>();
      for (const roPath of postRwRoBindPaths) {
        const roSt = pathEntryLstat(roPath);
        if (roSt && roSt.isDirectory()) {
          existingNestedRoDirSet.add(roPath);
        }
      }
      const isInsideExistingNestedRoDir = (candidate: string): boolean => {
        for (const roDir of existingNestedRoDirSet) {
          if (isPathAtOrInside(candidate, roDir)) return true;
        }
        return false;
      };
      const isStrictlyInsideExistingNestedRoDir = (candidate: string): boolean => {
        for (const roDir of existingNestedRoDirSet) {
          if (isPathStrictlyInside(candidate, roDir)) return true;
        }
        return false;
      };
      const nonexistentNestedRoPaths = [...new Set(
        safeExtraRoPaths.filter((roPath) =>
          isStrictlyInsideAnyRoot(roPath, writableBoundRoots)
          && !postRwRoBindPathSet.has(roPath)
          && !isInsideExistingNestedRoDir(roPath)
          && pathEntryLstat(roPath) === null,
        ),
      )].sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
      const effectiveNonexistentNestedRoPaths: string[] = [];
      for (const roPath of nonexistentNestedRoPaths) {
        if (effectiveNonexistentNestedRoPaths.some((anc) => isPathAtOrInside(roPath, anc))) continue;
        effectiveNonexistentNestedRoPaths.push(roPath);
      }
      const postRwRoBinds: string[] = [];
      for (const roPath of postRwRoBindPaths) {
        postRwRoBinds.push('--ro-bind', roPath, roPath);
      }
      const sensitiveCovers: string[] = [];
      const seenCovers = new Set<string>();
      const addCover = (targetPath: string, isDir: boolean, roBindSource?: string): void => {
        if (isProtectedCoverRoot(targetPath) || targetPath === realCwd) return;
        if (seenCovers.has(targetPath)) return;
        seenCovers.add(targetPath);
        if (roBindSource !== undefined) sensitiveCovers.push('--ro-bind', roBindSource, targetPath);
        else if (isDir) sensitiveCovers.push('--tmpfs', targetPath);
        else sensitiveCovers.push('--ro-bind', '/dev/null', targetPath);
      };

      const isRealTargetProtectedOrHomeAncestor = (candidate: string): boolean =>
        isProtectedCoverRoot(candidate)
        || (realHome !== '' && (candidate === realHome || !escapesRelative(relative(candidate, realHome))));

      // Unified sensitive entry list: $HOME subpaths + relocated env-var credential/state paths + GoodVibes product homes.
      // Expand each spec with its symlink-resolved target (via `resolveRealOrParent`) so credentials/dotfiles
      // symlinked into `cwd` or extra binds (e.g. `~/.bashrc -> ~/dotfiles/bashrc`, `~/.ssh -> ~/dotfiles/ssh`,
      // `~/.config -> ~/dotfiles/config`, `KUBECONFIG=~/link -> ~/project/kube.yaml`) are covered and their
      // parent directories are overlaid even when the lexical path lies outside `hostBoundRoots`.
      interface BwrapSensitiveSpec {
        readonly target: string;
        readonly alwaysCoverDir: boolean;
        readonly alwaysCoverFile: boolean;
        /** When true (e.g. ~/.cargo/config.toml), existing files are bound read-only instead of hidden with /dev/null. */
        readonly readOnlyCover?: boolean | undefined;
      }
      const sensitiveSpecMap = new Map<string, BwrapSensitiveSpec>();
      const upsertSpec = (entry: BwrapSensitiveSpec): void => {
        const prev = sensitiveSpecMap.get(entry.target);
        if (!prev) {
          sensitiveSpecMap.set(entry.target, entry);
        } else {
          // A full read+write deny always dominates a read-only cover on the same path.
          const readOnlyCover = Boolean(prev.readOnlyCover && entry.readOnlyCover);
          sensitiveSpecMap.set(entry.target, {
            target: entry.target,
            alwaysCoverDir: prev.alwaysCoverDir || entry.alwaysCoverDir,
            alwaysCoverFile: prev.alwaysCoverFile || entry.alwaysCoverFile,
            ...(readOnlyCover ? { readOnlyCover: true } : {}),
          });
        }
      };
      const addSpec = (spec: BwrapSensitiveSpec): void => {
        upsertSpec(spec);
        try {
          const resolved = realTargetOf(spec.target);
          if (resolved !== spec.target && !isRealTargetProtectedOrHomeAncestor(resolved)) {
            const origSt = pathEntryLstat(spec.target);
            const resolvedSt = pathEntryLstat(resolved);
            const danglingSymlink = Boolean(origSt?.isSymbolicLink() && !resolvedSt);
            upsertSpec({
              target: resolved,
              alwaysCoverDir: spec.alwaysCoverDir,
              alwaysCoverFile: spec.alwaysCoverFile || (danglingSymlink && !spec.alwaysCoverDir),
              ...(spec.readOnlyCover ? { readOnlyCover: true } : {}),
            });
          }
        } catch {
          // Ignore cyclic/unreadable symlink target during sensitive spec expansion
        }
      };
      if (realHome) {
        for (const subpath of SEATBELT_DENIED_HOME_SUBPATHS) {
          addSpec({
            target: join(realHome, subpath),
            alwaysCoverDir: ALWAYS_COVER_HOME_DIRS.has(subpath),
            alwaysCoverFile: ALWAYS_COVER_HOME_FILES.has(subpath),
          });
        }
        for (const entry of SEATBELT_WRITE_ONLY_DENIED_HOME_ENTRIES) {
          addSpec({
            target: join(realHome, entry.sub),
            alwaysCoverDir: entry.kind === 'dir',
            alwaysCoverFile: entry.kind === 'file',
            readOnlyCover: true,
          });
        }
      }
      for (const envEntry of relocatedEnvEntries) {
        addSpec({
          target: envEntry.path,
          alwaysCoverDir: envEntry.kind === 'dir',
          alwaysCoverFile: envEntry.kind === 'file',
        });
      }
      for (const envEntry of relocatedWriteDeniedEntries) {
        addSpec({
          target: envEntry.path,
          alwaysCoverDir: envEntry.kind === 'dir',
          alwaysCoverFile: envEntry.kind === 'file',
          readOnlyCover: true,
        });
      }
      for (const prodHome of productHomes) {
        addSpec({
          target: prodHome,
          alwaysCoverDir: true,
          alwaysCoverFile: false,
        });
      }
      // Sort shallower targets first so deeper full-deny covers always mount on top of shallower read-only covers.
      const sensitiveSpecs = [...sensitiveSpecMap.values()].sort(
        (a, b) => a.target.split('/').length - b.target.split('/').length || a.target.localeCompare(b.target),
      );
      const sensitiveTargetSet = new Set(sensitiveSpecs.map((s) => s.target));

      // Linux VFS/bwrap hardening:
      // 1. VFS `rename()` allows renaming a parent directory containing submounts unless the parent
      //    itself is a mountpoint (returns `EBUSY`). Every intermediate ancestor directory strictly
      //    inside `writableBoundRoots` leading to ANY multi-segment sensitive cover or symlinked
      //    dotfile target MUST be overlaid as a `--tmpfs` mountpoint (binding only its non-sensitive
      //    children), preventing `mv ~/.config ~/.config.moved && mkdir -p ~/.config/autostart` and
      //    `mv ~/dotfiles ~/dotfiles.moved` escapes!
      // 2. When a sensitive target (or an intermediate ancestor) does NOT exist on host or is a
      //    symlink, its parent directory (even if it is a `writableBoundRoot` such as `$HOME`) is
      //    also overlaid with `--tmpfs` so `bwrap` neither fails on symlink mount destinations nor
      //    creates and leaves behind empty mountpoint files/directories on host `$HOME`.
      // 3. Never overlay a sensitive directory itself (e.g. `~/.goodvibes`, `~/.ssh`) with host children.
      const isAtOrInsideAnyRoot = (targetPath: string, roots: readonly string[]): boolean =>
        roots.some((root) => isPathAtOrInside(targetPath, root));

      // Identify non-symlink sensitive directory targets so we never overlay a sensitive directory with host children.
      const sensitiveDirCoverSet = new Set<string>();
      for (const spec of sensitiveSpecs) {
        if (!isStrictlyInsideAnyRoot(spec.target, writableBoundRoots)) continue;
        const st = pathEntryLstat(spec.target);
        if ((st && st.isDirectory()) || (!st && spec.alwaysCoverDir)) {
          sensitiveDirCoverSet.add(spec.target);
        }
      }
      const isInsideSensitiveDirCover = (candidate: string): boolean => {
        for (const dirTarget of sensitiveDirCoverSet) {
          if (isPathAtOrInside(candidate, dirTarget)) return true;
        }
        return false;
      };

      const overlayDirs = new Map<string, string | null>();
      const coveredSensitiveTargets = new Set<string>(sensitiveTargetSet);
      const isSensitivePathOrTarget = (candidate: string): boolean => {
        if (coveredSensitiveTargets.has(candidate)) return true;
        return sensitiveSpecs.some(
          (s) =>
            !(
              isRealCwdGoodVibesWorktree
              && isWorktreeExemptProductHome(s.target, candidate, isV4GoodVibesWorktreePath(candidate, realHome))
            )
            && isPathAtOrInside(candidate, s.target),
        );
      };
      const isForbiddenOverlaySourceDir = (realDir: string, lexicalCandidate: string): boolean => {
        const norm = realDir.length > 1 ? realDir.replace(/\/+$/, '') : realDir;
        if (isProtectedCoverRoot(norm) || matchesForbiddenSystemPath(norm)) return true;
        if (
          norm === '/var/tmp'
          || norm.startsWith('/var/tmp/')
          || norm === '/private/var/tmp'
          || norm.startsWith('/private/var/tmp/')
          || norm === '/dev/shm'
          || norm.startsWith('/dev/shm/')
        ) {
          return true;
        }
        if (norm.startsWith('/home/') || norm.startsWith('/Users/')) {
          if (!realHome || !isPathAtOrInside(norm, realHome)) return true;
        }
        if (!isAtOrInsideAnyRoot(norm, writableBoundRoots)) return true;
        if (!isPathEqual(norm, lexicalCandidate) && isPathAtOrInside(lexicalCandidate, norm)) return true;
        if (isInsideSensitiveDirCover(norm) || isSensitivePathOrTarget(norm) || isInsideExistingNestedRoDir(norm)) return true;
        return false;
      };
      const resolveOverlaySourceDir = (candidate: string): string | null => {
        try {
          const realDir = resolveRealOrParent(candidate);
          const dirSt = statSync(realDir);
          if (!dirSt.isDirectory() || isForbiddenOverlaySourceDir(realDir, candidate)) return null;
          return realDir;
        } catch {
          return null;
        }
      };

      const registerOverlayAncestorsForTarget = (targetPath: string, targetSt: ReturnType<typeof pathEntryLstat>): void => {
        if (!isStrictlyInsideAnyRoot(targetPath, writableBoundRoots)) return;
        // If a non-symlink ancestor is already a sensitive directory cover (e.g. ~/.goodvibes covers ~/.goodvibes/v4)
        // or an existing nested read-only directory, that subtree is already protected; do not overlay inside it.
        const parentOfTarget = dirname(targetPath);
        if (isInsideSensitiveDirCover(parentOfTarget) || isInsideExistingNestedRoDir(parentOfTarget)) return;

        // Check whether any intermediate ancestor on host is a regular non-dir file (cannot hold children).
        const ancestors: string[] = [];
        let cur = parentOfTarget;
        while (isStrictlyInsideAnyRoot(cur, writableBoundRoots) && !isProtectedCoverRoot(cur)) {
          if (isInsideSensitiveDirCover(cur) || isInsideExistingNestedRoDir(cur)) {
            return;
          }
          const curSt = pathEntryLstat(cur);
          if (curSt && !curSt.isDirectory() && !curSt.isSymbolicLink()) {
            return;
          }
          ancestors.push(cur);
          const next = dirname(cur);
          if (next === cur) break;
          cur = next;
        }

        let hasMissingOrSymlinkInChain = !targetSt || targetSt.isSymbolicLink();
        let highestSymlink: string | null = null;
        for (const anc of ancestors) {
          const ancSt = pathEntryLstat(anc);
          if (!ancSt || ancSt.isSymbolicLink()) {
            hasMissingOrSymlinkInChain = true;
            if (ancSt?.isSymbolicLink()) highestSymlink = anc;
          }
          // Every intermediate ancestor strictly inside writableBoundRoots becomes a --tmpfs mountpoint
          // so Linux VFS blocks `mv <ancestor> <ancestor>.moved` with EBUSY!
          if (!overlayDirs.has(anc)) {
            overlayDirs.set(anc, !ancSt ? null : resolveOverlaySourceDir(anc));
          }
        }

        if (highestSymlink !== null) {
          const realParentOfChain = dirname(highestSymlink);
          if (
            !isProtectedCoverRoot(realParentOfChain)
            && !isInsideSensitiveDirCover(realParentOfChain)
            && isAtOrInsideAnyRoot(realParentOfChain, writableBoundRoots)
            && !overlayDirs.has(realParentOfChain)
          ) {
            overlayDirs.set(realParentOfChain, resolveOverlaySourceDir(realParentOfChain));
          }
        }

        // If the target or any intermediate ancestor is absent on host or a symlink, overlay the
        // enclosing parent directory (including the writable root such as `$HOME`) so `bwrap`
        // mounts onto tmpfs and NEVER leaves empty host mountpoint dirs/files behind!
        if (hasMissingOrSymlinkInChain) {
          const topParent = ancestors.length > 0 ? dirname(ancestors[ancestors.length - 1]!) : parentOfTarget;
          if (
            !isProtectedCoverRoot(topParent)
            && !isInsideSensitiveDirCover(topParent)
            && isAtOrInsideAnyRoot(topParent, writableBoundRoots)
            && !overlayDirs.has(topParent)
          ) {
            overlayDirs.set(topParent, resolveOverlaySourceDir(topParent));
          }
        }
      };

      for (const spec of sensitiveSpecs) {
        if (!isStrictlyInsideAnyRoot(spec.target, writableBoundRoots)) continue;
        const st = pathEntryLstat(spec.target);
        const needsCover = st !== null || spec.alwaysCoverDir || spec.alwaysCoverFile;
        if (!needsCover) continue;

        registerOverlayAncestorsForTarget(spec.target, st);

        // Also register overlay ancestors for symlink-resolved targets inside writableBoundRoots
        // (e.g. `~/.bashrc -> ~/dotfiles/bashrc` overlays `~/dotfiles` so `mv ~/dotfiles ...` returns EBUSY!).
        try {
          const realTarget = realTargetOf(spec.target);
          if (
            realTarget !== spec.target
            && !isRealTargetProtectedOrHomeAncestor(realTarget)
            && isStrictlyInsideAnyRoot(realTarget, writableBoundRoots)
          ) {
            coveredSensitiveTargets.add(realTarget);
            const realSt = pathEntryLstat(realTarget);
            registerOverlayAncestorsForTarget(realTarget, realSt);
          }
        } catch {
          // Ignore cyclic/unreadable symlink target during overlay discovery
        }
      }
      // Also register intermediate ancestors for nested RO binds, nested read-only cwd,
      // and nonexistent nested safeExtraRoPaths strictly inside writableBoundRoots so Linux VFS
      // blocks `mv <ancestor> <ancestor>.moved` with EBUSY and nonexistent RO targets cannot be
      // created on the host filesystem.
      for (const roPath of postRwRoBindPaths) {
        if (isStrictlyInsideExistingNestedRoDir(roPath)) continue;
        registerOverlayAncestorsForTarget(roPath, pathEntryLstat(roPath));
      }
      for (const roPath of effectiveNonexistentNestedRoPaths) {
        registerOverlayAncestorsForTarget(roPath, null);
      }
      const sortedParentOverlays = [...overlayDirs.keys()].sort(
        (a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b),
      );
      const isDirectChildOfOverlay = (targetPath: string): boolean => overlayDirs.has(dirname(targetPath));
      const isInsideAnyOverlay = (targetPath: string): boolean =>
        sortedParentOverlays.some((overlayDir) => isPathStrictlyInside(targetPath, overlayDir));
      const hasUncoveredSymlinkAncestor = (targetPath: string): boolean => {
        let cur = dirname(targetPath);
        while (isStrictlyInsideAnyRoot(cur, writableBoundRoots) && !isProtectedCoverRoot(cur)) {
          const curSt = pathEntryLstat(cur);
          if (curSt?.isSymbolicLink() && !overlayDirs.has(cur)) return true;
          const next = dirname(cur);
          if (next === cur) break;
          cur = next;
        }
        return false;
      };
      const effectiveNonexistentNestedRoPathSet = new Set<string>(effectiveNonexistentNestedRoPaths);
      const hasProtectedDescendant = (candidate: string): boolean => {
        for (const target of coveredSensitiveTargets) {
          if (isPathStrictlyInside(target, candidate)) return true;
        }
        for (const roPath of postRwRoBindPaths) {
          if (isPathStrictlyInside(roPath, candidate)) return true;
        }
        for (const roPath of effectiveNonexistentNestedRoPaths) {
          if (isPathStrictlyInside(roPath, candidate)) return true;
        }
        return false;
      };
      const overlayMounts: string[] = [];
      // Folders the command can't write to for real: it gets an error there instead of losing what it writes.
      const readOnlyOverlays: string[] = [];
      const standIns = sortedParentOverlays.length > 0 ? StandInFolders.open(rawHome) : null;
      if (standIns) carryOverNewFiles();
      for (const overlayDir of sortedParentOverlays) {
        const sourceDir = overlayDirs.get(overlayDir) ?? null;
        let realDir = sourceDir;
        if (!realDir && pathEntryLstat(overlayDir) === null) {
          try {
            realDir = resolveRealOrParent(overlayDir);
          } catch {
            // A circular link on the way to it.
          }
        }
        // Re-validate against the finalized sensitive target set (including symlink-resolved targets).
        if (realDir && isForbiddenOverlaySourceDir(realDir, overlayDir)) realDir = null;
        const standIn = realDir ? standIns?.addFolder(realDir, overlayDir) : null;
        if (standIn) {
          overlayMounts.push('--bind', standIn, overlayDir);
        } else {
          overlayMounts.push('--tmpfs', overlayDir);
          readOnlyOverlays.push('--remount-ro', overlayDir);
        }
        if (!sourceDir || !realDir) continue;
        let children: string[] = [];
        try {
          children = readdirSync(sourceDir);
        } catch {
          children = [];
        }
        for (const name of children) {
          const childMountPath = join(overlayDir, name);
          const childHostPath = join(sourceDir, name);
          if (
            overlayDirs.has(childMountPath)
            || overlayDirs.has(childHostPath)
            || postRwRoBindPathSet.has(childMountPath)
            || postRwRoBindPathSet.has(childHostPath)
            || effectiveNonexistentNestedRoPathSet.has(childMountPath)
            || effectiveNonexistentNestedRoPathSet.has(childHostPath)
            || isInsideExistingNestedRoDir(childMountPath)
            || isInsideExistingNestedRoDir(childHostPath)
          ) continue;
          if (
            isSensitivePathOrTarget(childMountPath)
            || isSensitivePathOrTarget(childHostPath)
            || hasProtectedDescendant(childMountPath)
            || hasProtectedDescendant(childHostPath)
          ) continue;
          const childSt = pathEntryLstat(childHostPath);
          if (!childSt) continue;
          if (childSt.isDirectory() || childSt.isFile()) {
            // `-try`: a temporary file of another program may be gone before the sandbox starts.
            overlayMounts.push('--bind-try', childHostPath, childMountPath);
          } else if (childSt.isSymbolicLink()) {
            const madeByRunningCommand = newFolderBehindLink(childHostPath);
            if (madeByRunningCommand) {
              overlayMounts.push('--bind-try', madeByRunningCommand, childMountPath);
              continue;
            }
            let safeLink = false;
            try {
              const resolvedChild = resolveRealOrParent(childHostPath);
              if (!isSensitivePathOrTarget(resolvedChild)) {
                safeLink = true;
              }
            } catch {
              safeLink = false;
            }
            if (safeLink) {
              try {
                const rawLink = readlinkSync(childHostPath);
                const linkTarget = sourceDir === overlayDir || isAbsolute(rawLink)
                  ? rawLink
                  : resolve(sourceDir, rawLink);
                overlayMounts.push('--symlink', linkTarget, childMountPath);
              } catch {
                // Skip unreadable symlink
              }
            }
          }
        }
      }

      for (const roPath of effectiveNonexistentNestedRoPaths) {
        if (isProtectedCoverRoot(roPath) || isPathEqual(roPath, realCwd)) continue;
        if (sensitiveTargetSet.has(roPath) || !isDirectChildOfOverlay(roPath)) continue;
        postRwRoBinds.push('--ro-bind', '/dev/null', roPath);
      }

      for (const spec of sensitiveSpecs) {
        const { target, alwaysCoverDir, alwaysCoverFile, readOnlyCover } = spec;
        if (!isStrictlyInsideAnyRoot(target, hostBoundRoots)) continue;
        const st = pathEntryLstat(target);
        if (!st) {
          if (!isStrictlyInsideAnyRoot(target, writableBoundRoots)) continue;
          if (isInsideExistingNestedRoDir(target)) continue;
          if (hasUncoveredSymlinkAncestor(target)) continue;
          const parentSt = pathEntryLstat(dirname(target));
          const parentCanHoldChild =
            !parentSt
            || parentSt.isDirectory()
            || (parentSt.isSymbolicLink() && overlayDirs.has(dirname(target)));
          if (parentCanHoldChild && (alwaysCoverDir || alwaysCoverFile)) {
            addCover(target, alwaysCoverDir);
            const realTarget = resolveRealOrParent(target);
            const realTargetIsProtectedOrHomeAncestor =
              isProtectedCoverRoot(realTarget)
              || (realHome !== '' && (realTarget === realHome || !escapesRelative(relative(realTarget, realHome))));
            if (
              realTarget !== target
              && !realTargetIsProtectedOrHomeAncestor
              && isStrictlyInsideAnyRoot(realTarget, writableBoundRoots)
              && !pathEntryLstat(realTarget)?.isSymbolicLink()
            ) {
              const realParentSt = pathEntryLstat(dirname(realTarget));
              if (!realParentSt || realParentSt.isDirectory()) {
                addCover(realTarget, alwaysCoverDir);
              }
            }
          }
          continue;
        }
        try {
          if (st.isDirectory() || st.isFile()) {
            const roSrc = readOnlyCover && (st.isFile() || st.isDirectory()) ? target : undefined;
            if (!hasUncoveredSymlinkAncestor(target)) {
              addCover(target, st.isDirectory(), roSrc);
            }
            const realTarget = resolveRealOrParent(target);
            const realTargetIsProtectedOrHomeAncestor =
              isProtectedCoverRoot(realTarget)
              || (realHome !== '' && (realTarget === realHome || !escapesRelative(relative(realTarget, realHome))));
            if (
              realTarget !== target
              && !realTargetIsProtectedOrHomeAncestor
              && isStrictlyInsideAnyRoot(realTarget, hostBoundRoots)
              && (!pathEntryLstat(realTarget)?.isSymbolicLink() || isInsideAnyOverlay(realTarget))
            ) {
              addCover(realTarget, st.isDirectory(), readOnlyCover && (st.isFile() || st.isDirectory()) ? realTarget : undefined);
            }
          } else if (st.isSymbolicLink()) {
            // If parent directory was overlaid with `--tmpfs`, cover the symlink path itself on tmpfs so
            // neither writes nor `rm -f <dotfile> && echo evil > <dotfile>` can succeed or persist!
            let coverDirOnOverlay = alwaysCoverDir;
            let overlayRoSrc: string | undefined;
            const realTarget = resolveRealOrParent(target);
            const targetIsProtectedOrHomeAncestor =
              isProtectedCoverRoot(realTarget)
              || (realHome !== '' && (realTarget === realHome || !escapesRelative(relative(realTarget, realHome))));
            if (!targetIsProtectedOrHomeAncestor) {
              const realInsideBound = isStrictlyInsideAnyRoot(realTarget, hostBoundRoots);
              const realInRoSystem = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc', '/opt', '/nix/store'].some((p) => realTarget === p || realTarget.startsWith(`${p}/`));
              try {
                const targetStat = statSync(realTarget);
                coverDirOnOverlay = targetStat.isDirectory();
                if (readOnlyCover && (targetStat.isFile() || targetStat.isDirectory())) {
                  overlayRoSrc = realTarget;
                }
                const realLstat = pathEntryLstat(realTarget);
                if (
                  (targetStat.isDirectory() || targetStat.isFile())
                  && (realInsideBound || realInRoSystem)
                  && (!realLstat?.isSymbolicLink() || isInsideAnyOverlay(realTarget))
                ) {
                  addCover(realTarget, targetStat.isDirectory(), readOnlyCover && (targetStat.isFile() || targetStat.isDirectory()) ? realTarget : undefined);
                }
              } catch {
                // Dangling symlink pointing inside a writable bound root: cover resolved target so writes fail closed
                if (isStrictlyInsideAnyRoot(realTarget, writableBoundRoots)) {
                  const realLstat = pathEntryLstat(realTarget);
                  if (!realLstat?.isSymbolicLink() || isInsideAnyOverlay(realTarget)) {
                    addCover(realTarget, alwaysCoverDir);
                  }
                }
              }
            }
            if (isDirectChildOfOverlay(target)) {
              addCover(target, coverDirOnOverlay, overlayRoSrc);
            }
          }
        } catch {
          // Skip unreadable entry
        }
      }

      standIns?.begin(
        [...overlayMounts, ...postRwRoBinds, ...sensitiveCovers],
        [...coveredSensitiveTargets, ...postRwRoBindPaths, ...effectiveNonexistentNestedRoPaths],
      );

      // In place of the settings of the computer, so that every other setting still comes before it. Only where Git leaves
      // those out, or the person's own settings files are covered, it takes their place: Git gives up when it can't open them.
      const settingsAreCovered = options.withoutSystemGitSettings === true
        || (realHome !== '' && gitSettingsFiles(realHome).some((file) => isStrictlyInsideAnyRoot(file, hostBoundRoots)));
      const gitIdentity = gitIdentityFolder(realHome, [realCwd, ...addedRwBinds, ...safeExtraRoPaths, ...around], !settingsAreCovered);
      const gitIdentityArgs = [
        ...(gitIdentity ? ['--ro-bind', gitIdentity, '/run/goodvibes-git'] : []),
        ...(settingsAreCovered
          ? ['--setenv', 'GIT_CONFIG_GLOBAL', gitIdentity ? '/run/goodvibes-git/0' : '/dev/null']
          : gitIdentity ? ['--setenv', 'GIT_CONFIG_SYSTEM', '/run/goodvibes-git/0'] : []),
      ];

      return applyPostWrapResourceLimits(
        {
          ...(standIns || gitFolders.length > 0
            ? {
                release: () => {
                  removePlanted(gitFolders);
                  return standIns?.finish() ?? [];
                },
              }
            : {}),
          cmd: [
            bwrap,
            '--ro-bind', '/usr', '/usr',
            '--ro-bind', '/bin', '/bin',
            '--ro-bind-try', '/sbin', '/sbin',
            '--ro-bind', '/lib', '/lib',
            ...(existsSync('/lib64') ? ['--ro-bind', '/lib64', '/lib64'] : []),
            ...(existsSync('/opt') ? ['--ro-bind', '/opt', '/opt'] : []),
            ...(existsSync('/nix/store') ? ['--ro-bind', '/nix/store', '/nix/store'] : []),
            '--ro-bind', '/etc', '/etc',
            '--proc', '/proc',
            '--dev', '/dev',
            '--tmpfs', '/tmp',
            ...preRwRoBinds,
            ...extraRwBindsArgs,
            ...(cwdIsNestedReadOnly ? [] : cwdIsReadOnly ? ['--ro-bind', realCwd, realCwd] : ['--bind', realCwd, realCwd]),
            ...overlayMounts,
            ...postRwRoBinds,
            ...sensitiveCovers,
            ...readOnlyOverlays,
            ...gitIdentityArgs,
            '--chdir', realCwd,
            '--unshare-pid',
            '--unshare-ipc',
            '--unshare-uts',
            '--new-session',
            '--die-with-parent',
            '--cap-drop', 'ALL',
            ...(options.isolateNetwork ? ['--unshare-net'] : []),
            '--',
            ...effectiveArgv,
          ],
          sandboxedWithBwrap: true,
          sandboxBackend: 'bwrap',
          containmentStatus: 'active',
        },
        options.resourceLimits,
      );
    }
    const gitIdentity = gitIdentityFolder(realHome, [realCwd, ...(options.extraRwBinds ?? []), ...(options.extraRoBinds ?? []), ...around], false) ?? undefined;
    if (seatbelt) {
      const seatbeltRoFiles: string[] = [];
      const firstArg = argv[0];
      if (firstArg) {
        const resolvedBin = isAbsolute(firstArg) ? firstArg : Bun.which(firstArg);
        if (resolvedBin && existsSync(resolvedBin)) {
          seatbeltRoFiles.push(resolvedBin);
          const realBin = resolveRealOrParent(resolvedBin);
          if (realBin !== resolvedBin) seatbeltRoFiles.push(realBin);
        }
      }
      const programFolders: string[] = [];
      for (const { at, source } of options.noOtherPrograms ? [] : programPlaces(process.env['PATH'], realHome)) {
        (statSync(source).isDirectory() ? programFolders : seatbeltRoFiles).push(at);
      }
      const effectivePrivateTmpDir = options.privateTmpDir?.trim()
        ? options.privateTmpDir.trim()
        : ensurePrivateSafeTmpCwd('goodvibes-sandbox-tmp');
      return applyPostWrapResourceLimits(
        {
          cmd: [
            seatbelt,
            '-p',
            buildSeatbeltProfile(realCwd, Boolean(options.isolateNetwork), rawHome, effectivePrivateTmpDir, {
              extraRoBinds: [...(options.extraRoBinds ?? []), ...gitFolders.flatMap((git) => (git.writable ? [...git.fixed, ...git.missing] : []))],
              extraRwBinds: options.extraRwBinds,
              around,
              extraRoFiles: seatbeltRoFiles,
              programFolders,
              gitIdentity,
              readOnlyCwd: options.readOnlyCwd,
            }),
            '--',
            // Git gives up when it can't open the person's own settings, so it gets others in their place.
            '/usr/bin/env', `GIT_CONFIG_GLOBAL=${gitIdentity ? join(gitIdentity, '0') : '/dev/null'}`,
            ...argv,
          ],
          sandboxedWithBwrap: false,
          sandboxBackend: 'seatbelt',
          containmentStatus: 'active',
        },
        options.resourceLimits,
      );
    }
    if (landlock) {
      const effectivePrivateTmpDir = options.privateTmpDir?.trim()
        ? options.privateTmpDir.trim()
        : ensurePrivateSafeTmpCwd('goodvibes-sandbox-tmp');
      return applyPostWrapResourceLimits(
        {
          cmd: buildLandlockWrappedCommand(argv, {
            launcherPath: landlock.launcherPath,
            abiVersion: landlock.abiVersion,
            cwd: realCwd,
            isolateNetwork: options.isolateNetwork,
            privateTmpDir: effectivePrivateTmpDir,
            around,
            // With Landlock no new file can be made in a folder that holds something fixed, and Git has to make some in
            // the folder of the worktree. A repository without one can be read but not committed to.
            extraRoBinds: [
              ...(options.extraRoBinds ?? []),
              ...gitFolders.flatMap((git) => git.fixed.filter((path) => dirname(path) === git.path)),
            ],
            extraRwBinds: options.extraRwBinds,
            readOnlyCwd: options.readOnlyCwd,
            homeDir: rawHome,
            gitIdentity,
            noOtherPrograms: options.noOtherPrograms,
          }),
          sandboxedWithBwrap: false,
          sandboxBackend: 'landlock',
          containmentStatus: 'active',
        },
        options.resourceLimits,
      );
    }
  }
  if (wantSandbox) {
    const caps = detectContainmentCapabilities();
    const detail = caps.unavailableReason ? ` (${caps.unavailableReason})` : '';
    return applyPostWrapResourceLimits(
      {
        cmd: [...argv],
        sandboxedWithBwrap: false,
        sandboxBackend: 'none',
        containmentStatus: 'unavailable',
        containmentWarning: `OS containment was requested but is unavailable on ${caps.platform}${detail}; running on host with sanitized environment.`,
      },
      options.resourceLimits,
    );
  }
  return applyPostWrapResourceLimits(
    { cmd: [...argv], sandboxedWithBwrap: false, sandboxBackend: 'none', containmentStatus: 'host' },
    options.resourceLimits,
  );
}
