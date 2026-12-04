/**
 * sandbox.ts, per-command OS-level execution boundary for the exec tool,
 * backed by bubblewrap (`bwrap`) on Linux.
 *
 * GOAL. Shrink the approval tail: a command that runs inside a real OS boundary
 *, workspace writable, the rest of the filesystem read-only, /tmp isolated,
 * network off unless explicitly allowed, is far less able to do harm outside
 * that boundary, so the permission layer can auto-allow it (see
 * runtime/permissions/sandbox-policy.ts) instead of prompting. This module is
 * the RUNNER half: honest availability detection, pure bwrap-argv construction,
 * and a per-command plan. It composes with the existing credential-env scrub
 * (credential-env.ts) rather than replacing it, the scrubbed env is what bwrap
 * hands to the child.
 *
 * HONESTY. Detection never claims a boundary it cannot deliver. No bwrap (or a
 * non-Linux host) → the feature reports unavailable with a stated reason and the
 * caller runs the byte-for-byte-unchanged non-sandboxed exec path. When bwrap is
 * present but a host-level probe cannot confirm that `--unshare-net` yields a
 * real, empty network namespace (e.g. a container without CAP_NET_ADMIN), the
 * sandbox is reported unavailable: every boundary run adds `--unshare-net`, so
 * offering it would turn each command into a bwrap error.
 *
 * NOT a permission decision and NOT the catastrophic block. The catastrophic
 * reading (rm -rf /, dd to a device, mkfs, fork bomb …) belongs to the
 * permission gate, which reads it before a command reaches this module and
 * applies it the same INSIDE the sandbox: a boundary is not a licence for a
 * catastrophic command.
 */

import { currentExternalOperationSource } from '../../permissions/external-operation-scope.js';
import { ownersYesToThisCall } from '../../gate/admitted-decision.js';
import type { JudgmentReadingOptions } from '@goodvibes/engine/errors';
import { type CommandNeeds } from '../../runtime/permissions/normalization/index.js';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readlinkSync, realpathSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { decideSandboxedExec, egressAllowed, readCommandNeeds } from '../../runtime/permissions/sandbox-policy.js';
import { DEFAULT_CONTROL_PLANE_PORT } from '../../config/control-plane-base-url.js';
import type { ExecCommandResult } from './schema.js';
import {
  parseEgressDomainPattern,
  parseSecretInjectionRule,
  resolveSandboxPython3Path,
  SANDBOX_EGRESS_BRIDGE_PATH,
  SANDBOX_EGRESS_MOUNT_DIR,
  startSandboxEgressProxy,
  type RunningSandboxEgressProxy,
  type SecretResolver,
} from './egress-proxy.js';
import {
  buildHomeSecretsList,
  goodVibesStateCoverArgs,
  goodVibesStateCovers,
  goodVibesStateRoots,
  hiddenHomePathHint,
  homeSecretsUnderBindsCoverArgs,
  isProtectedCoverRoot,
  sandboxHomeBindArgs,
  sandboxHomeCoverArgs,
  sandboxHomeView,
} from './sandbox-home.js';

// The one reading of the text an exec entry runs; an approval reader judges the same text.
export { execCommandText } from './schema.js';

/** Operator-facing per-command exec sandbox configuration (`sandbox.*`). */
export interface ExecSandboxConfig {
  /** Master switch. Default false, the sandbox is off unless explicitly enabled. */
  readonly enabled: boolean;
  /**
   * Command base names (e.g. `curl`, `git`, or `*` for all) whose network access
   * is re-enabled inside the boundary as a NAMED escalation. Empty → the sandbox
   * disables network for every command.
   */
  readonly egressAllowlist: readonly string[];
  /**
   * Allowed domain patterns (`api.github.com`, `*.npmjs.org`) reachable through
   * the host-side egress proxy while keeping direct network access off.
   */
  readonly egressDomains?: readonly string[] | undefined;
  /**
   * Host-side secret injection rules (`domain|Header|secretKey` or
   * `domain|Header|prefix|secretKey`) resolved strictly on the host.
   */
  readonly secretInjections?: readonly string[] | undefined;
  /**
   * Absolute paths outside the workspace that are bound writable into the
   * boundary as a NAMED escalation. Empty → only the workspace (and an isolated
   * /tmp) is writable.
   */
  readonly workspaceWritable: readonly string[];
  /**
   * The port the daemon listens on (`controlPlane.port`), named in the
   * isolation note so it matches the refused connection. Absent → the default port.
   */
  readonly daemonPort?: number | undefined;
  /**
   * Hand-edited list entries the settings rule rejected and the sandbox left out,
   * each with the reason, so the result says why a listed command has no network.
   */
  readonly ignoredEntries?: readonly string[] | undefined;
}

/** The honest, host-probed availability of the exec sandbox backend. */
export interface SandboxAvailability {
  readonly available: boolean;
  readonly backend: 'bubblewrap' | 'seatbelt' | 'none';
  /** Resolved `bwrap` path when available on Linux. */
  readonly bwrapPath?: string | undefined;
  /** Resolved `sandbox-exec` path when available on macOS. */
  readonly seatbeltPath?: string | undefined;
  /** Stated reason, a diagnosis when unavailable, a one-line summary when available. */
  readonly reason: string;
  /**
   * Whether network isolation is trustworthy on THIS host (`--unshare-net` on Linux
   * or Seatbelt `(deny network*)` on macOS).
   */
  readonly networkIsolationGuaranteed: boolean;
}

/**
 * The raw host-probe inputs detection reasons over. Kept as plain data so
 * {@link detectSandboxAvailability} is pure and unit-testable; production wires
 * the real probe in {@link probeSandboxHost}.
 */
export interface SandboxHostProbe {
  /** `process.platform`. */
  readonly platform: string;
  /** Resolved `bwrap` path, or null when not on PATH. */
  readonly bwrapPath: string | null;
  /** A trivial `bwrap --ro-bind / / /bin/true`-style run exited 0. */
  readonly bwrapWorks: boolean;
  /** A trivial `bwrap --unshare-net --ro-bind / / /bin/true`-style run exited 0. */
  readonly netUnshareWorks: boolean;
  /** Resolved macOS `sandbox-exec` path, or null when absent. */
  readonly seatbeltPath?: string | null | undefined;
  /** A trivial `sandbox-exec -p '(version 1)(allow default)' /usr/bin/true` exited 0. */
  readonly seatbeltWorks?: boolean | undefined;
  /** First line of stderr when `sandbox-exec` probe failed. */
  readonly seatbeltError?: string | undefined;
  /** Why the probe could not run at all (no usable temp folder), when that is the cause. */
  readonly probeFault?: string | undefined;
  /** What bubblewrap printed when the trivial run failed (its first line). */
  readonly bwrapError?: string | undefined;
}

/**
 * Decide availability from a host probe. Pure. Linux uses bubblewrap (`bwrap`),
 * macOS uses Seatbelt (`sandbox-exec`), and Windows stays WSL-only (reported
 * unavailable natively). Never fakes a boundary.
 */
export function detectSandboxAvailability(probe: SandboxHostProbe): SandboxAvailability {
  if (probe.platform === 'darwin') {
    const seatbeltPath = probe.seatbeltPath ?? null;
    if (!seatbeltPath) {
      return {
        available: false,
        backend: 'none',
        reason: 'per-command exec sandbox unavailable: macOS sandbox-exec was not found',
        networkIsolationGuaranteed: false,
      };
    }
    if (probe.seatbeltWorks !== true) {
      const cause = probe.seatbeltError !== undefined && probe.seatbeltError !== ''
        ? `a trivial Seatbelt probe failed: ${probe.seatbeltError}`
        : 'a trivial Seatbelt probe failed';
      return {
        available: false,
        backend: 'none',
        seatbeltPath,
        reason: `per-command exec sandbox unavailable: macOS sandbox-exec is present (${seatbeltPath}) but ${cause}`,
        networkIsolationGuaranteed: false,
      };
    }
    return {
      available: true,
      backend: 'seatbelt',
      seatbeltPath,
      reason: `macOS Seatbelt sandbox available (${seatbeltPath}); filesystem and network denial confirmed`,
      networkIsolationGuaranteed: true,
    };
  }
  if (probe.platform !== 'linux') {
    return {
      available: false,
      backend: 'none',
      reason:
        `per-command exec sandbox unavailable: native ${probe.platform} has no supported process boundary ` +
        `(Linux uses bubblewrap, macOS uses Seatbelt, Windows is supported via WSL 2)`,
      networkIsolationGuaranteed: false,
    };
  }
  if (!probe.bwrapPath) {
    return {
      available: false,
      backend: 'none',
      reason: 'per-command exec sandbox unavailable: bubblewrap (bwrap) was not found on PATH',
      networkIsolationGuaranteed: false,
    };
  }
  if (!probe.bwrapWorks) {
    // The cause found is reported: a probe that never ran, or what bubblewrap said; a guess only when it said nothing.
    const cause = probe.probeFault !== undefined
      ? `its trivial probe could not run: ${probe.probeFault}`
      : probe.bwrapError !== undefined && probe.bwrapError !== ''
        ? `a trivial sandbox probe failed: ${probe.bwrapError}`
        : 'a trivial sandbox probe failed without saying why, unprivileged user namespaces are likely disabled on this host';
    return {
      available: false,
      backend: 'none',
      bwrapPath: probe.bwrapPath,
      reason: `per-command exec sandbox unavailable: bubblewrap is installed (${probe.bwrapPath}) but ${cause}`,
      networkIsolationGuaranteed: false,
    };
  }
  if (!probe.netUnshareWorks) {
    return {
      available: false,
      backend: 'none',
      bwrapPath: probe.bwrapPath,
      reason:
        `per-command exec sandbox unavailable: bubblewrap works (${probe.bwrapPath}) but cannot create a network namespace ` +
        `(--unshare-net failed), which every sandboxed command needs; the host may lack CAP_NET_ADMIN`,
      networkIsolationGuaranteed: false,
    };
  }
  return {
    available: true,
    backend: 'bubblewrap',
    bwrapPath: probe.bwrapPath,
    reason: `bubblewrap sandbox available (${probe.bwrapPath}); network isolation confirmed`,
    networkIsolationGuaranteed: true,
  };
}

/** Pure inputs for {@link buildBwrapArgv}. */
export interface BwrapArgvInput {
  readonly bwrapPath: string;
  /** Absolute workspace path, bound read-write (read-only with `readOnlyWorkspace`). */
  readonly workspaceDir: string;
  /** Bind the workspace read-only: a contained program that may change nothing (runtime/sandbox/contained-spawn.ts). */
  readonly readOnlyWorkspace?: boolean | undefined;
  /** Absolute working directory for the child (chdir'd into the boundary). */
  readonly cwd: string;
  /** Extra absolute paths bound read-write. */
  readonly writableExtras: readonly string[];
  /** When true, the child keeps host network; when false, `--unshare-net`. */
  readonly networkEnabled: boolean;
  /** When set, the home directory is masked with a tmpfs (hidden, not just read-only). */
  readonly maskHomeDir?: string | undefined;
  /** Extra absolute paths bound read-only, after the home mask (a program installed under $HOME). */
  readonly readOnlyExtras?: readonly string[] | undefined;
  /**
   * The command writes nothing it can keep: the home's caches are shown read-only as well (with `readOnlyWorkspace` and
   * no writable extras: a turn on someone else's input, tools/exec/containment.ts). Only /tmp is its scratch.
   */
  readonly writesNothing?: boolean | undefined;
  /** Resolved regular DNS configuration file when /etc/resolv.conf points into /run. */
  readonly resolverConfigPath?: string | undefined;
  /** Host temp directory containing the per-command egress proxy Unix socket + bridge script (mounted read-only). */
  readonly egressSocketDir?: string | undefined;
}

/**
 * Construct the bwrap argument vector to PREPEND to `['/bin/sh','-c',cmd]`.
 * With `maskHomeDir` it reads which toolchain directories exist under home
 * (sandbox-home.ts); otherwise it is pure.
 *
 * System executables, libraries and configuration are bound read-only; host
 * runtime directories and service sockets are absent. The workspace and any
 * writable extras are bound read-write. Network is
 * unshared unless explicitly enabled. The env is NOT set here, the caller hands
 * bwrap the already-credential-scrubbed environment, which bwrap passes through.
 */
export function buildBwrapArgv(input: BwrapArgvInput): string[] {
  const argv: string[] = [input.bwrapPath];
  // A read-only root still exposes connectable Unix sockets. Start with bwrap's
  // empty root and admit the system files needed to execute commands instead.
  for (const path of ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc']) {
    argv.push('--ro-bind-try', path, path);
  }
  argv.push('--dev', '/dev');
  argv.push('--proc', '/proc');
  // … isolated /tmp …
  argv.push('--tmpfs', '/tmp');
  argv.push('--tmpfs', '/run', '--dir', '/var', '--symlink', '/run', '/var/run', '--tmpfs', '/var/tmp');
  if (input.resolverConfigPath) argv.push('--ro-bind', input.resolverConfigPath, input.resolverConfigPath);
  // … optionally mask $HOME so its contents are hidden, not merely read-only,
  // then show its toolchain installs read-only and its caches writable
  // (sandbox-home.ts, the one policy every boundary uses) …
  const homeView = input.maskHomeDir ? sandboxHomeView(input.maskHomeDir) : undefined;
  if (input.maskHomeDir && homeView) {
    argv.push('--tmpfs', input.maskHomeDir);
    argv.push(...(input.writesNothing === true
      ? sandboxHomeBindArgs({ ...homeView, binds: homeView.binds.map((bind) => ({ ...bind, access: 'read' as const })) })
      : sandboxHomeBindArgs(homeView)));
  }
  for (const extra of input.readOnlyExtras ?? []) {
    argv.push('--ro-bind-try', extra, extra);
  }
  // … then carve the writable workspace + extras back in (bound LAST so they win).
  argv.push(input.readOnlyWorkspace === true ? '--ro-bind' : '--bind', input.workspaceDir, input.workspaceDir);
  for (const extra of input.writableExtras) {
    argv.push('--bind', extra, extra);
  }
  // … and cover the secrets inside any shown home folder or bound workspace/extra again, last, so no bind above exposes them.
  const overlayPaths = [...(input.readOnlyExtras ?? []), input.workspaceDir, ...input.writableExtras];
  const maskedDirs: string[] = [];
  if (homeView) argv.push(...sandboxHomeCoverArgs(homeView, overlayPaths, maskedDirs));
  if (input.maskHomeDir) {
    argv.push(...homeSecretsUnderBindsCoverArgs(
      input.maskHomeDir,
      overlayPaths,
      process.env,
      maskedDirs,
    ));
  }
  // … and the GoodVibes state and the daemon's home wherever they are (outside $HOME, inside the workspace or a bound
  // folder), keeping only the workspace and writable extras (never untrusted `input.cwd`).
  argv.push(...goodVibesStateCoverArgs(
    [input.workspaceDir, ...input.writableExtras],
    process.env,
    input.maskHomeDir,
    input.readOnlyExtras ?? [],
    maskedDirs,
  ));
  if (!input.networkEnabled) {
    if (input.egressSocketDir) {
      argv.push('--ro-bind', input.egressSocketDir, SANDBOX_EGRESS_MOUNT_DIR);
    }
    argv.push('--unshare-net');
  }
  argv.push('--unshare-pid');
  argv.push('--unshare-uts');
  argv.push('--unshare-ipc');
  argv.push('--die-with-parent');
  argv.push('--new-session');
  argv.push('--chdir', input.cwd);
  argv.push('--');
  return argv;
}

/** Pure inputs for {@link buildSeatbeltProfile} and {@link buildSeatbeltArgv}. */
export interface SeatbeltProfileInput {
  readonly seatbeltPath?: string | undefined;
  readonly workspaceDir: string;
  readonly readOnlyWorkspace?: boolean | undefined;
  readonly writableExtras: readonly string[];
  /** Extra absolute paths explicitly granted read-only access inside the Seatbelt boundary. */
  readonly readOnlyExtras?: readonly string[] | undefined;
  readonly networkEnabled: boolean;
  readonly maskHomeDir?: string | undefined;
  /** Per-command private temp directory (`mkdtempSync`), isolated from shared host `/tmp`. */
  readonly privateTmpDir?: string | undefined;
  /** Ephemeral host loopback port for the sandbox egress proxy (only permitted outbound endpoint when networkEnabled is false). */
  readonly egressProxyPort?: number | undefined;
}

const SEATBELT_MACOS_SENSITIVE_HOME_SUBPATHS = [
  '.goodvibes',
  '.ssh',
  '.gnupg',
  '.aws',
  '.azure',
  '.kube',
  '.docker',
  '.netrc',
  '.npmrc',
  '.pypirc',
  '.git-credentials',
  'Library/Keychains',
  'Library/Cookies',
  'Library/Safari',
  'Library/Application Support/Google/Chrome',
  'Library/Application Support/BraveSoftware',
  'Library/Application Support/Firefox',
  'Documents',
  'Desktop',
  'Downloads',
] as const;

const SEATBELT_WORKSPACE_ELIGIBLE_HOME_SUBPATHS = new Set<string>(['Documents', 'Desktop', 'Downloads']);

function escapeSbplString(value: string): string {
  return value.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
}

function normalizeSbplPath(rawPath: string): string {
  const normalized = resolve(rawPath);
  if (normalized === '/') return '/';
  return normalized.replace(/\/+$/, '') || '/';
}

/**
 * Resolve the canonical (`realpathSync`) form of `rawPath`. When `rawPath` itself
 * does not exist yet (e.g. a sensitive subpath under a symlinked `$HOME` or
 * `/var/folders/...` on macOS), resolve the longest existing ancestor and rejoin
 * the trailing segments.
 */
function canonicalizeSbplPath(rawPath: string): string {
  const lexical = normalizeSbplPath(rawPath);
  try {
    return normalizeSbplPath(realpathSync(lexical));
  } catch {
    const suffix: string[] = [];
    let cursor = lexical;
    while (true) {
      const parent = dirname(cursor);
      if (parent === cursor) return lexical;
      suffix.push(cursor.slice(parent === '/' ? 1 : parent.length + 1));
      cursor = parent;
      try {
        const realAncestor = normalizeSbplPath(realpathSync(cursor));
        const tail = suffix.reverse().join('/');
        return realAncestor === '/' ? `/${tail}` : `${realAncestor}/${tail}`;
      } catch {
        // Keep walking up until an existing ancestor resolves.
      }
    }
  }
}

/** Emit lexical, parent-canonicalized leaf, and canonical path forms when they differ. */
function sbplPathVariants(rawPath: string): string[] {
  const lexical = normalizeSbplPath(rawPath);
  const canonical = canonicalizeSbplPath(lexical);
  const variants = [lexical];
  if (lexical !== '/') {
    const parent = dirname(lexical);
    const base = lexical.slice(parent === '/' ? 1 : parent.length + 1);
    const canonicalParent = canonicalizeSbplPath(parent);
    const parentCanonical = canonicalParent === '/' ? `/${base}` : `${canonicalParent}/${base}`;
    if (parentCanonical !== lexical && parentCanonical !== canonical) {
      variants.push(parentCanonical);
    }
  }
  if (canonical !== lexical) {
    variants.push(canonical);
  }
  return variants;
}

function isPathInside(candidate: string, ancestor: string): boolean {
  const normCandidate = normalizeSbplPath(candidate);
  const normAncestor = normalizeSbplPath(ancestor);
  if (normAncestor === '/') return normCandidate.startsWith('/');
  return normCandidate === normAncestor || normCandidate.startsWith(`${normAncestor}${sep}`);
}

/**
 * Build a strict macOS Seatbelt (SBPL) profile matching Linux bubblewrap's
 * home-masking and private-temp containment posture:
 * - Denies everything by default; allows process execution, read-only access
 *   to system toolchains outside `$HOME`, and `file-read-metadata` so `getcwd()`,
 *   `realpath()`, and `git` work inside `$HOME` workspaces.
 * - Canonicalizes paths with `realpathSync` (emitting both lexical and canonical
 *   variants when they differ, such as `/var/folders/...` + `/private/var/folders/...`).
 * - Orders rules strictly general -> specific (last matching rule wins in SBPL):
 *   base rules -> `$HOME` read deny + `file-read-metadata` -> read allows ->
 *   write allows -> highest-precedence secret/state/sensitive denies LAST.
 * - When `privateTmpDir` is set, restricts temporary writes to that private
 *   per-command directory (bound as `TMPDIR`) instead of shared host `/tmp`.
 * - Denies all network access unless `networkEnabled` is explicitly true.
 */
export function buildSeatbeltProfile(input: SeatbeltProfileInput): string {
  const lines: string[] = [
    '(version 1)',
    '(deny default)',
    '(allow process-exec process-fork signal sysctl-read mach-lookup)',
    '(allow file-read*)',
  ];

  const workspaceVariants = sbplPathVariants(input.workspaceDir);
  const privateTmpVariants = input.privateTmpDir ? sbplPathVariants(input.privateTmpDir) : [];
  const writableExtraVariants = [...new Set(input.writableExtras.flatMap(sbplPathVariants))];
  const cleanHome = input.maskHomeDir ? normalizeSbplPath(input.maskHomeDir) : undefined;
  const homeVariants = cleanHome ? sbplPathVariants(cleanHome) : [];
  const homeView = cleanHome ? sandboxHomeView(cleanHome) : undefined;

  // 2. Default-deny ALL reads under $HOME, then allow file-read-metadata so
  // getcwd(), realpath(), and git can stat ancestor directories inside $HOME
  // without exposing file contents or directory listings (secret denies in step 5
  // still override metadata on sensitive paths).
  if (homeVariants.length > 0) {
    for (const homePath of homeVariants) {
      lines.push(`(deny file-read* (subpath "${escapeSbplString(homePath)}"))`);
    }
  }
  lines.push('(allow file-read-metadata)');

  // 3. Read allows: privateTmpDir, workspaceDir, writableExtras, readOnlyExtras, and toolchain/cache binds.
  const readOnlyExtraVariants = [...new Set((input.readOnlyExtras ?? []).flatMap(sbplPathVariants))];
  const readAllowedSubpaths = new Set<string>([
    ...privateTmpVariants,
    ...workspaceVariants,
    ...writableExtraVariants,
    ...readOnlyExtraVariants,
  ]);
  if (homeView) {
    for (const bind of homeView.binds) {
      for (const variant of sbplPathVariants(bind.path)) {
        readAllowedSubpaths.add(variant);
      }
    }
  }
  for (const subpath of readAllowedSubpaths) {
    lines.push(`(allow file-read* (subpath "${escapeSbplString(subpath)}"))`);
  }

  // 4. Write allows: /dev/null, /dev/tty, privateTmpDir (or /tmp fallback),
  // homeView.binds ordered shallowest-first (emitting write allows for 'write' binds
  // and write denies for deeper 'read' binds nested inside a shallower 'write' bind),
  // then workspaceDir (unless readOnlyWorkspace) and writableExtras LAST so they win.
  lines.push('(allow file-write* (literal "/dev/null") (literal "/dev/tty"))');
  const baseTmpWriteSubpaths = new Set<string>(
    privateTmpVariants.length > 0
      ? privateTmpVariants
      : ['/tmp', '/private/tmp', '/private/var/tmp'],
  );
  for (const subpath of baseTmpWriteSubpaths) {
    lines.push(`(allow file-write* (subpath "${escapeSbplString(subpath)}"))`);
  }
  if (input.readOnlyWorkspace === true) {
    for (const wsPath of workspaceVariants) {
      if ([...baseTmpWriteSubpaths].some((tmpPath) => isPathInside(wsPath, tmpPath))) {
        lines.push(`(deny file-write* (subpath "${escapeSbplString(wsPath)}"))`);
      }
    }
  }

  const preWorkspaceWriteSubpaths: string[] = [...baseTmpWriteSubpaths];
  const homeWriteVariantGroups: string[][] = [];
  if (homeView) {
    // Flatten every bind's lexical + canonical variants and sort by each variant's OWN path
    // depth (never canonical depth of another variant) so shallower write allows always precede
    // deeper read-only write-denies even when a read-only bind is a symlink to a shorter path.
    // Seed with `baseTmpWriteSubpaths` so read-only binds under /tmp are write-denied too.
    const variantAccess = new Map<string, 'read' | 'write'>();
    const bindVariantsList: { readonly variants: string[]; readonly effectiveAccess: 'read' | 'write' }[] = [];
    for (const bind of homeView.binds) {
      const effectiveAccess: 'read' | 'write' = input.readOnlyWorkspace === true ? 'read' : bind.access;
      const variants = sbplPathVariants(bind.path);
      bindVariantsList.push({ variants, effectiveAccess });
      for (const variant of variants) {
        const existing = variantAccess.get(variant);
        if (existing === undefined || effectiveAccess === 'read') {
          variantAccess.set(variant, effectiveAccess);
        }
      }
    }
    const sortedVariantEntries = [...variantAccess.entries()].sort(([a], [b]) =>
      a.split(sep).length - b.split(sep).length
      || a.length - b.length
      || (a < b ? -1 : a > b ? 1 : 0),
    );
    const allowedHomeWriteSubpaths: string[] = [...baseTmpWriteSubpaths];
    for (const [variant, access] of sortedVariantEntries) {
      if (access === 'write') {
        lines.push(`(allow file-write* (subpath "${escapeSbplString(variant)}"))`);
        allowedHomeWriteSubpaths.push(variant);
        preWorkspaceWriteSubpaths.push(variant);
      } else if (allowedHomeWriteSubpaths.some((writePath) => isPathInside(variant, writePath))) {
        lines.push(`(deny file-write* (subpath "${escapeSbplString(variant)}"))`);
      }
    }
    for (const { variants, effectiveAccess } of bindVariantsList) {
      if (effectiveAccess !== 'write') continue;
      const writeVariants = variants.filter((v) => variantAccess.get(v) === 'write');
      if (writeVariants.length > 0) homeWriteVariantGroups.push(writeVariants);
    }
  }
  const readOnlyWriteDenies = new Set<string>();
  for (const roPath of readOnlyExtraVariants) {
    if (preWorkspaceWriteSubpaths.some((writePath) => isPathInside(roPath, writePath))) {
      readOnlyWriteDenies.add(roPath);
    }
    for (const group of homeWriteVariantGroups) {
      if (group.some((homeWrite) => isPathInside(homeWrite, roPath))) {
        for (const variant of group) {
          readOnlyWriteDenies.add(variant);
        }
      }
    }
  }
  for (const denyPath of readOnlyWriteDenies) {
    lines.push(`(deny file-write* (subpath "${escapeSbplString(denyPath)}"))`);
  }

  const finalWritableSubpaths = new Set<string>();
  if (input.readOnlyWorkspace !== true) {
    for (const wsPath of workspaceVariants) {
      finalWritableSubpaths.add(wsPath);
    }
  }
  for (const extraPath of writableExtraVariants) {
    finalWritableSubpaths.add(extraPath);
  }
  for (const subpath of finalWritableSubpaths) {
    lines.push(`(allow file-write* (subpath "${escapeSbplString(subpath)}"))`);
  }

  // 5A. Blanket-deny every GoodVibes state root (including configured absent roots and
  // relocated/symlinked roots outside $HOME) plus any external/ancestor-allowed Documents/Desktop/Downloads
  // root, emitting each root's blanket deny immediately followed by ONLY its own strictly nested
  // kept carve-outs, shallowest canonical root first so a deeper nested root's deny is never
  // cancelled by an ancestor carve-out. Emitted BEFORE Step 5B so every secret and sensitive-path
  // deny in Step 5B has strictly higher precedence (SBPL last-match-wins).
  const stateRootVariants = [...new Set(
    goodVibesStateRoots(process.env, input.maskHomeDir, { includeAbsent: true })
      .flatMap((rootPath) => sbplPathVariants(rootPath)),
  )];
  const stateRootSet = new Set(stateRootVariants);
  const isHomeAncestor = (candidate: string): boolean =>
    homeVariants.some((hv) => isPathInside(hv, candidate));
  const isStateRootVariant = (candidate: string): boolean =>
    stateRootSet.has(candidate) || stateRootSet.has(canonicalizeSbplPath(candidate));
  const workspaceOrExtraVariants = [...workspaceVariants, ...writableExtraVariants];
  const eligibleFolderCandidates = [...workspaceOrExtraVariants, ...privateTmpVariants];
  const step5aRoots: string[] = [...stateRootVariants];
  const seenStep5aRoots = new Set<string>(step5aRoots);
  if (homeVariants.length > 0) {
    for (const sub of SEATBELT_WORKSPACE_ELIGIBLE_HOME_SUBPATHS) {
      const targetVariants = [...new Set(homeVariants.flatMap((hv) => sbplPathVariants(`${hv}/${sub}`)))];
      const insideEligibleFolder = eligibleFolderCandidates.some((candidate) =>
        targetVariants.some((target) => isPathInside(candidate, target)),
      );
      if (!insideEligibleFolder) continue;
      // Blanket-deny Documents/Desktop/Downloads whenever a strictly nested candidate lies inside
      // it (so neither external symlinks nor homeView.binds nor $HOME ancestors expose sibling files),
      // then carve out only the strictly nested workspace/extra/tmp subpaths below.
      for (const target of targetVariants) {
        if (isProtectedCoverRoot(target) || isHomeAncestor(target) || seenStep5aRoots.has(target)) continue;
        const canonicalTarget = canonicalizeSbplPath(target);
        if (eligibleFolderCandidates.some(
          (candidate) => candidate === target || candidate === canonicalTarget || canonicalizeSbplPath(candidate) === canonicalTarget,
        )) continue;
        seenStep5aRoots.add(target);
        step5aRoots.push(target);
      }
    }
  }
  // Sort by each root's OWN path depth: whenever `kept` is strictly inside `rootA` and `rootB`
  // lies inside `kept`, `depth(rootA) < depth(kept) <= depth(rootB)` holds unconditionally
  // (including for symlinked lexical paths), so `rootB`'s deny always runs AFTER `rootA`'s
  // carve-out while preserving `rootB`'s own strict worktree carve-outs.
  step5aRoots.sort((a, b) =>
    a.split(sep).length - b.split(sep).length
    || a.length - b.length
    || (a < b ? -1 : a > b ? 1 : 0),
  );
  for (const rootToCarve of step5aRoots) {
    if (isProtectedCoverRoot(rootToCarve) || isHomeAncestor(rootToCarve)) continue;
    const escapedRoot = escapeSbplString(rootToCarve);
    lines.push(`(deny file-read* (subpath "${escapedRoot}"))`);
    lines.push(`(deny file-write* (subpath "${escapedRoot}"))`);
    const rootCarvedMeta = new Set<string>();
    const rootCarvedRead = new Set<string>();
    const rootCarvedTmpWrite = new Set<string>();
    const rootCarvedExplicitWrite = new Set<string>();
    const canonicalRootToCarve = canonicalizeSbplPath(rootToCarve);
    const collectStrictCarveOut = (keptPath: string, writeBucket: 'none' | 'tmp' | 'explicit'): void => {
      if (isStateRootVariant(keptPath)) return;
      let targetPath: string | undefined;
      if (keptPath !== rootToCarve && isPathInside(keptPath, rootToCarve)) {
        targetPath = keptPath;
      } else if (
        canonicalRootToCarve !== rootToCarve
        && keptPath !== canonicalRootToCarve
        && isPathInside(keptPath, canonicalRootToCarve)
      ) {
        const suffix = canonicalRootToCarve === '/' ? keptPath : keptPath.slice(canonicalRootToCarve.length);
        const projected = rootToCarve === '/' ? suffix : `${rootToCarve}${suffix}`;
        if (projected !== rootToCarve && !isStateRootVariant(projected)) {
          targetPath = projected;
        }
      }
      if (!targetPath) return;
      rootCarvedRead.add(targetPath);
      if (writeBucket === 'tmp') rootCarvedTmpWrite.add(targetPath);
      else if (writeBucket === 'explicit') rootCarvedExplicitWrite.add(targetPath);
      let cursor = dirname(targetPath);
      while (cursor !== '/' && isPathInside(cursor, rootToCarve)) {
        rootCarvedMeta.add(cursor);
        const parent = dirname(cursor);
        if (parent === cursor) break;
        cursor = parent;
      }
      rootCarvedMeta.add(rootToCarve);
    };
    for (const wsPath of workspaceVariants) collectStrictCarveOut(wsPath, input.readOnlyWorkspace === true ? 'none' : 'explicit');
    for (const extraPath of writableExtraVariants) collectStrictCarveOut(extraPath, 'explicit');
    for (const tmpPath of privateTmpVariants) collectStrictCarveOut(tmpPath, 'tmp');
    for (const ancestor of rootCarvedMeta) {
      lines.push(`(allow file-read-metadata (literal "${escapeSbplString(ancestor)}"))`);
    }
    for (const subpath of rootCarvedRead) {
      lines.push(`(allow file-read* (subpath "${escapeSbplString(subpath)}"))`);
    }
    // Emit write rules in Step-4 precedence order: privateTmp allows -> readOnlyWorkspace deny -> explicit workspace/writableExtra allows.
    for (const subpath of rootCarvedTmpWrite) {
      lines.push(`(allow file-write* (subpath "${escapeSbplString(subpath)}"))`);
    }
    if (input.readOnlyWorkspace === true) {
      const readOnlyWsTargets = new Set<string>(workspaceVariants);
      if (canonicalRootToCarve !== rootToCarve) {
        for (const wsPath of workspaceVariants) {
          if (wsPath !== canonicalRootToCarve && isPathInside(wsPath, canonicalRootToCarve)) {
            const suffix = canonicalRootToCarve === '/' ? wsPath : wsPath.slice(canonicalRootToCarve.length);
            readOnlyWsTargets.add(rootToCarve === '/' ? suffix : `${rootToCarve}${suffix}`);
          }
        }
      }
      for (const wsPath of readOnlyWsTargets) {
        if ([...rootCarvedTmpWrite].some((writePath) => isPathInside(wsPath, writePath))) {
          lines.push(`(deny file-write* (subpath "${escapeSbplString(wsPath)}"))`);
        }
      }
    }
    for (const subpath of rootCarvedExplicitWrite) {
      lines.push(`(allow file-write* (subpath "${escapeSbplString(subpath)}"))`);
    }
  }

  // 5B. LAST (highest precedence in SBPL): emit ALL secret, GoodVibes state-cover, nested
  // state-root, and macOS sensitive-home denies after every allow/carve-out above.
  const finalDeniedRules = new Set<string>();
  const pushFinalDeny = (kind: 'file' | 'dir', targetPath: string): void => {
    const predicate = kind === 'file' ? 'literal' : 'subpath';
    const escaped = escapeSbplString(targetPath);
    const readRule = `(deny file-read* (${predicate} "${escaped}"))`;
    const writeRule = `(deny file-write* (${predicate} "${escaped}"))`;
    if (!finalDeniedRules.has(readRule)) {
      finalDeniedRules.add(readRule);
      lines.push(readRule);
    }
    if (!finalDeniedRules.has(writeRule)) {
      finalDeniedRules.add(writeRule);
      lines.push(writeRule);
    }
  };
  if (homeView) {
    for (const hidden of homeView.hidden) {
      for (const variant of sbplPathVariants(hidden.path)) {
        if (stateRootSet.has(variant) || isProtectedCoverRoot(variant) || isHomeAncestor(variant)) continue;
        pushFinalDeny(hidden.kind, variant);
      }
    }
  }
  if (cleanHome) {
    // Deny every HOME_SECRETS entry (plus relocated CARGO_HOME, XDG_CONFIG_HOME, and XDG_CACHE_HOME
    // browser caches) even when workspace/writableExtras includes $HOME or a secret is symlinked
    // outside $HOME. `.goodvibes` roots are handled with strict worktree carve-outs in Step 5A.
    for (const secretPath of buildHomeSecretsList(cleanHome, process.env)) {
      for (const variant of sbplPathVariants(secretPath)) {
        if (stateRootSet.has(variant) || isProtectedCoverRoot(variant) || isHomeAncestor(variant)) continue;
        let kind: 'file' | 'dir' = 'dir';
        try { kind = statSync(variant).isDirectory() ? 'dir' : 'file'; } catch { /* absent: subpath blocks creation */ }
        pushFinalDeny(kind, variant);
      }
    }
  }
  for (const cover of goodVibesStateCovers([...workspaceVariants, ...writableExtraVariants, ...privateTmpVariants], process.env, input.maskHomeDir)) {
    for (const variant of sbplPathVariants(cover.path)) {
      if (isProtectedCoverRoot(variant) || isHomeAncestor(variant)) continue;
      pushFinalDeny(cover.kind, variant);
    }
  }
  if (homeVariants.length > 0) {
    for (const sub of SEATBELT_MACOS_SENSITIVE_HOME_SUBPATHS) {
      const targetVariants = [...new Set(homeVariants.flatMap((hv) => sbplPathVariants(`${hv}/${sub}`)))];
      // Do not block Documents/Desktop/Downloads when the workspace, a writableExtra, or
      // privateTmpDir itself lives inside that folder; Step 2 (for $HOME) and Step 5A (for
      // external symlink targets) already denied sibling files.
      if (SEATBELT_WORKSPACE_ELIGIBLE_HOME_SUBPATHS.has(sub)) {
        const insideEligibleFolder = eligibleFolderCandidates.some((candidate) =>
          targetVariants.some((target) => isPathInside(candidate, target)),
        );
        if (insideEligibleFolder) continue;
      }
      for (const target of targetVariants) {
        // Never deny protected system/runtime roots or $HOME ancestors (e.g. `~/.npmrc -> /dev/null` or `~/.goodvibes -> $HOME`).
        if (isProtectedCoverRoot(target) || isHomeAncestor(target)) continue;
        // `.goodvibes` roots already blanket-denied in Step 5A (with strict worktree carve-outs)
        // must not be re-denied wholesale here when a valid worktree was carved out.
        if (stateRootSet.has(target)) continue;
        pushFinalDeny('dir', target);
      }
    }
  }

  if (input.networkEnabled) {
    lines.push('(allow network*)');
  } else {
    lines.push('(deny network*)');
    if (
      input.egressProxyPort !== undefined
      && Number.isInteger(input.egressProxyPort)
      && input.egressProxyPort >= 1
      && input.egressProxyPort <= 65535
    ) {
      lines.push(`(allow network-outbound (remote tcp "localhost:${input.egressProxyPort}"))`);
    }
  }
  return lines.join('\n');
}

/** Build the macOS `sandbox-exec` argv prefix to prepend to a command argv. */
export function buildSeatbeltArgv(input: SeatbeltProfileInput): string[] {
  const seatbeltPath = input.seatbeltPath ?? '/usr/bin/sandbox-exec';
  return [seatbeltPath, '-p', buildSeatbeltProfile(input)];
}

/**
 * The DNS configuration file to bind into a boundary that keeps the network:
 * /etc/resolv.conf often points into /run, which a boundary replaces with an
 * empty tmpfs. Undefined when it does not.
 */
export function runResolverConfigPath(): string | undefined {
  try {
    const path = realpathSync('/etc/resolv.conf');
    if (path.startsWith('/run/') && statSync(path).isFile()) return path;
  } catch { /* Hosts without resolv.conf keep their existing resolver behavior. */ }
  return undefined;
}

/** Where the boundary sits on network access for a given command. */
export type SandboxNetworkState = 'disabled' | 'enabled' | 'unknown';

/** Active host-side egress proxy attached to one sandboxed command plan. */
export interface ActiveSandboxEgressProxy {
  readonly mode: 'unix' | 'tcp';
  readonly port?: number | undefined;
  readonly authToken?: string | undefined;
  readonly socketDir?: string | undefined;
  readonly allowedDomains: readonly string[];
  readonly injectionTargets: readonly string[];
  /** Command wrapper prefix inside Linux `--unshare-net` (e.g. `['/usr/bin/python3', '-I', '/run/gv-egress/bridge.py', '--']`). */
  readonly bridgeArgv: readonly string[];
  readonly close: () => Promise<void>;
}

/** The resolved per-command plan the exec runtime acts on. */
export interface ExecSandboxPlan {
  /** True when the command will actually run inside an OS sandbox boundary. */
  readonly sandboxed: boolean;
  /** The OS sandbox backend that built this plan (`'none'` when not sandboxed). */
  readonly backend?: 'bubblewrap' | 'seatbelt' | 'none' | undefined;
  /** argv to prepend to `['/bin/sh','-c',cmd]`; empty when not sandboxed. */
  readonly argvPrefix: string[];
  /** One-line human summary of the boundary (or why there is none). */
  readonly boundary: string;
  /** Network posture for this command inside the boundary. */
  readonly network: SandboxNetworkState;
  /** True when network was opened via intentional Classic-mode egress allowlist fallback. */
  readonly classicNetworkFallback?: boolean | undefined;
  /** Named host-access grants applied to this run (network, writable extras). */
  readonly escalationsGranted: string[];
  /**
   * Whether $HOME was masked with a tmpfs for this run. Recorded so the context
   * note claims the mask only when it actually applied, a note that overstates
   * the boundary is the same defect as one that hides it.
   *
   * Optional so adding it does not break a consumer that builds a plan itself;
   * absent is read as "not masked", which is the claim-nothing default.
   */
  readonly homeMasked?: boolean | undefined;
  /** The home directory masked, and the extra paths shown (sandbox.workspaceWritable), for the missing-path hint. */
  readonly homeDir?: string | undefined;
  readonly extraShown?: readonly string[] | undefined;
  /** The daemon port the context note names; absent → the default port. */
  readonly daemonPort?: number | undefined;
  /** Present when the sandbox was requested but the host cannot provide it. */
  readonly unavailableReason?: string | undefined;
  /** Sandbox list entries ignored for this run, each with the reason (see ExecSandboxConfig.ignoredEntries). */
  readonly ignoredSettings?: readonly string[] | undefined;
  /** Per-command private temp directory created for Seatbelt runs (passed as TMPDIR and cleaned up after exit). */
  readonly privateTmpDir?: string | undefined;
  /** Active per-command host egress proxy handle (torn down after command exit). */
  readonly egressProxy?: ActiveSandboxEgressProxy | undefined;
}

/** Inputs to {@link resolveExecSandboxPlan}. */
export interface ResolveSandboxPlanInput {
  readonly config: ExecSandboxConfig;
  readonly availability: SandboxAvailability;
  /** Whether the exec-sandbox capability gate is on (sandbox.enabled). */
  readonly featureEnabled: boolean;
  readonly command: string;
  readonly workspaceDir: string;
  readonly cwd: string;
  readonly homeDir?: string | undefined;
  /** Optional per-command private temp directory for macOS Seatbelt containment. */
  readonly privateTmpDir?: string | undefined;
  /** Optional host-side egress proxy already started for this command. */
  readonly egressProxy?: ActiveSandboxEgressProxy | undefined;
  /** What host access the command needs, read by Jev (readCommandNeeds). */
  readonly needs: CommandNeeds;
  /**
   * The command runs for a turn on someone else's input (security/turn-input-party.ts): the workspace is bound read-only,
   * none of the owner's `sandbox.workspaceWritable` extras is bound, and the home's caches are read-only. Only /tmp (a
   * private tmpfs) takes its writes, so it writes no file anyone keeps (tools/exec/containment.ts).
   */
  readonly readOnly?: boolean | undefined;
}

const NOT_SANDBOXED_ARGV: string[] = [];

/** Needs for a command the sandbox will not wrap: nothing to open, nothing read. */
const NO_NEEDS: CommandNeeds = { needsNetwork: false, needsPrivilege: false };

/**
 * Resolve the per-command sandbox plan. When the capability gate is off, the config
 * switch is off, or the host cannot provide a boundary, returns a not-sandboxed
 * plan (the caller then runs today's unchanged exec path). Otherwise returns the
 * bwrap argv prefix plus honest boundary/network/escalation metadata.
 */
export function resolveExecSandboxPlan(input: ResolveSandboxPlanInput): ExecSandboxPlan {
  if (!input.featureEnabled || !input.config.enabled) {
    return {
      sandboxed: false,
      backend: 'none',
      argvPrefix: NOT_SANDBOXED_ARGV,
      boundary: 'no sandbox: per-command exec sandbox is not enabled',
      network: 'enabled',
      escalationsGranted: [],
      homeMasked: false,
    };
  }
  const hasBubblewrap = input.availability.backend === 'bubblewrap' && Boolean(input.availability.bwrapPath);
  const hasSeatbelt = input.availability.backend === 'seatbelt' && Boolean(input.availability.seatbeltPath);
  if (!input.availability.available || (!hasBubblewrap && !hasSeatbelt)) {
    return {
      sandboxed: false,
      backend: 'none',
      argvPrefix: NOT_SANDBOXED_ARGV,
      boundary: `no sandbox: ${input.availability.reason}`,
      network: 'enabled',
      escalationsGranted: [],
      homeMasked: false,
      unavailableReason: input.availability.reason,
    };
  }

  // The owner's list names whole commands: network is shared only when every
  // command in the line is listed, so a listed word cannot carry another program.
  // When Jev is active and explicitly answers needsNetwork=false (or fails/times
  // out with provenance='unavailable'), network stays closed even if listed.
  // Only intentional Classic mode (provenance='classic' & needsNetwork=null)
  // falls back to explicitly named commands on egressAllowlist (never bare '*').
  const classicFallback = input.needs.needsNetwork === null && input.needs.provenance === 'classic';
  const explicitClassicAllowlist = classicFallback
    ? input.config.egressAllowlist.filter((entry) => entry !== '*')
    : [];
  const networkEnabled = input.needs.needsNetwork === true
    ? egressAllowed(input.command, input.config.egressAllowlist)
    : classicFallback
      && explicitClassicAllowlist.length > 0
      && egressAllowed(input.command, explicitClassicAllowlist);

  const escalationsGranted: string[] = [];
  if (networkEnabled) {
    escalationsGranted.push(classicFallback ? 'network (command on egress allowlist, classic mode)' : 'network (command on egress allowlist)');
  }
  // Someone else's turn is given none of the owner's writable extras (their own setting for their own builds).
  const writableExtras = input.readOnly === true ? [] : input.config.workspaceWritable;
  for (const extra of writableExtras) {
    escalationsGranted.push(`writable path outside workspace: ${extra}`);
  }

  const network: SandboxNetworkState = networkEnabled
    ? 'enabled'
    : input.availability.networkIsolationGuaranteed
      ? 'disabled'
      : 'unknown';

  const activeEgressProxy = !networkEnabled && input.readOnly !== true ? input.egressProxy : undefined;
  const argvPrefix = hasSeatbelt
    ? buildSeatbeltArgv({
      seatbeltPath: input.availability.seatbeltPath,
      workspaceDir: input.workspaceDir,
      writableExtras,
      networkEnabled,
      ...(input.readOnly === true ? { readOnlyWorkspace: true } : {}),
      ...(input.homeDir ? { maskHomeDir: input.homeDir } : {}),
      ...(input.privateTmpDir ? { privateTmpDir: input.privateTmpDir } : {}),
      ...(activeEgressProxy?.mode === 'tcp' && activeEgressProxy.port !== undefined
        ? { egressProxyPort: activeEgressProxy.port }
        : {}),
    })
    : buildBwrapArgv({
      bwrapPath: input.availability.bwrapPath!,
      workspaceDir: input.workspaceDir,
      cwd: input.cwd,
      writableExtras,
      networkEnabled,
      resolverConfigPath: runResolverConfigPath(),
      ...(input.readOnly === true ? { readOnlyWorkspace: true, writesNothing: true } : {}),
      ...(input.homeDir ? { maskHomeDir: input.homeDir } : {}),
      ...(activeEgressProxy?.mode === 'unix' && activeEgressProxy.socketDir
        ? { egressSocketDir: activeEgressProxy.socketDir }
        : {}),
    });

  const networkSummary = network === 'enabled'
    ? 'network allowed'
    : activeEgressProxy
      ? `network disabled except host egress proxy (${activeEgressProxy.allowedDomains.join(', ')})`
      : network === 'disabled'
        ? 'network disabled'
        : 'network isolation unconfirmed';
  const backendLabel = hasSeatbelt ? 'seatbelt' : 'bubblewrap';
  const tmpSummary = hasSeatbelt
    ? (input.privateTmpDir ? 'private TMPDIR isolated' : 'shared host /tmp')
    : '/tmp isolated';
  const homeSummary = input.homeDir !== undefined
    ? (hasSeatbelt ? ', $HOME default-deny with toolchain allowlist' : '')
    : '';
  const boundary = input.readOnly === true
    ? `${backendLabel}: workspace ${input.workspaceDir} read-only (this turn acts on someone else's input and writes no file; only ${tmpSummary}), system read-only${homeSummary}, ${networkSummary}`
    : `${backendLabel}: workspace ${input.workspaceDir} writable, system read-only, ${tmpSummary}${homeSummary}, ${networkSummary}`;

  const ignoredSettings = input.config.ignoredEntries ?? [];
  return {
    sandboxed: true,
    backend: hasSeatbelt ? 'seatbelt' : 'bubblewrap',
    argvPrefix,
    boundary,
    network,
    escalationsGranted,
    homeMasked: input.homeDir !== undefined,
    ...(networkEnabled && classicFallback ? { classicNetworkFallback: true } : {}),
    ...(input.homeDir === undefined ? {} : { homeDir: input.homeDir, extraShown: writableExtras }),
    ...(input.privateTmpDir === undefined ? {} : { privateTmpDir: input.privateTmpDir }),
    ...(activeEgressProxy === undefined ? {} : { egressProxy: activeEgressProxy }),
    ...(input.config.daemonPort === undefined ? {} : { daemonPort: input.config.daemonPort }),
    ...(ignoredSettings.length > 0 ? { ignoredSettings } : {}),
  };
}

/** A host-owned, exact-plan admission; never an instruction to widen containment. */
export interface SandboxEscalationRequest {
  readonly command: string;
  readonly escalations: readonly string[];
  readonly boundary: string;
  readonly policyReasons: readonly string[];
  readonly workingDirectory?: string | undefined;
  readonly plan?: Readonly<ExecSandboxPlan> | undefined;
}
export interface SandboxEscalationExecution {
  readonly signal?: AbortSignal | undefined;
  readonly assertCurrent: () => void;
}
export interface SandboxEscalationPermit {
  readonly signal: AbortSignal;
  readonly assertCurrent: () => void;
  readonly claim: () => void;
  readonly close: () => void;
}
export type SandboxEscalationHandler = (input: SandboxEscalationRequest,
  execution?: SandboxEscalationExecution) => Promise<boolean | SandboxEscalationPermit>;

/**
 * The resolved sandbox context the exec runtime threads per call: the config,
 * the host availability, and whether the graduation-gated flag is on. Null on a
 * createExecTool with no sandbox wiring, then every command runs the unchanged
 * non-sandboxed path.
 */
export interface ExecSandboxRuntime {
  readonly config: ExecSandboxConfig;
  readonly availability: SandboxAvailability;
  readonly featureEnabled: boolean;
  readonly homeDir?: string | undefined;
  /**
   * Broker a sandbox host-access escalation ask (network, host-privilege
   * escalation) through the approval broker before the command runs. Wired at
   * the composition root to the sandbox-escalation seam. Returns true when
   * approved. When absent, escalations are not asked (today's behavior); the
   * permission gate's catastrophic reading is made before the runtime runs
   * and is unaffected.
   */
  /**
   * Invoked each time a command actually runs inside the boundary. Wired at
   * the composition root to the announce-once containment receipt ("commands
   * now run contained; escalations will ask"), the announcer keeps the
   * once-semantics, this seam just reports the runs.
   */
  readonly onSandboxedRun?: (() => void) | undefined;
  readonly requestEscalation?: SandboxEscalationHandler | undefined;
  /** Host-side secret resolver backing `sandbox.secretInjections` on the egress proxy. */
  readonly resolveSecret?: SecretResolver | undefined;
}

/**
 * Resolve the per-command plan from a threaded runtime context. Returns null
 * when there is no sandbox wiring at all, so the caller can skip both the argv
 * wrapping and the result metadata entirely (byte-for-byte today's behavior).
 */
export async function resolveRuntimeSandboxPlan(
  sandbox: ExecSandboxRuntime | null,
  command: string,
  workspaceDir: string,
  cwd: string,
  options: Pick<JudgmentReadingOptions, 'signal' | 'assertCurrent'> & {
    /**
     * When true, allocate per-command runtime resources (macOS private TMPDIR and
     * host-side egress proxy) that the caller MUST tear down after command exit.
     * Defaults to false so admission/policy-only callers never leak servers or temp dirs.
     */
    readonly allocateRunResources?: boolean | undefined;
  } = {},
  /** The command writes no file anyone keeps (a turn on someone else's input, {@link ResolveSandboxPlanInput.readOnly}). */
  readOnly = false,
): Promise<ExecSandboxPlan | null> {
  if (!sandbox) return null;
  options.signal?.throwIfAborted(); options.assertCurrent?.();
  // Snapshot live config getters once so planning and resource allocation cannot diverge mid-await.
  const configSnapshot: ExecSandboxConfig = {
    enabled: sandbox.config.enabled,
    egressAllowlist: [...sandbox.config.egressAllowlist],
    egressDomains: [...(sandbox.config.egressDomains ?? [])],
    secretInjections: [...(sandbox.config.secretInjections ?? [])],
    workspaceWritable: [...sandbox.config.workspaceWritable],
    ...(sandbox.config.daemonPort !== undefined ? { daemonPort: sandbox.config.daemonPort } : {}),
    ...(sandbox.config.ignoredEntries !== undefined ? { ignoredEntries: [...sandbox.config.ignoredEntries] } : {}),
  };
  // The network is opened only for a command Jev reads as needing it AND whose
  // every command the owner listed (resolveExecSandboxPlan ANDs the two). The
  // allowlist alone never opens it: `*` or a listed `git` must not give a
  // command that needs no network the host network. A Classic fallback reads
  // no need (null), so the network stays closed.
  const needs = await readCommandNeeds(command, workspaceDir, options);
  const allocateResources = options.allocateRunResources === true;
  const isSandboxedEligible = sandbox.featureEnabled
    && configSnapshot.enabled
    && sandbox.availability.available
    && (
      (sandbox.availability.backend === 'seatbelt' && Boolean(sandbox.availability.seatbeltPath))
      || (sandbox.availability.backend === 'bubblewrap' && Boolean(sandbox.availability.bwrapPath))
    );
  const privateTmpDir = allocateResources && isSandboxedEligible && sandbox.availability.backend === 'seatbelt'
    ? mkdtempSync(join(tmpdir(), 'gv-seatbelt-tmp-'))
    : undefined;
  const parsedDomains = (configSnapshot.egressDomains ?? [])
    .map(parseEgressDomainPattern)
    .filter((d): d is string => d !== null);
  const classicFallback = needs.needsNetwork === null && needs.provenance === 'classic';
  const explicitClassicAllowlist = classicFallback
    ? configSnapshot.egressAllowlist.filter((entry) => entry !== '*')
    : [];
  const willEnableDirectNetwork = needs.needsNetwork === true
    ? egressAllowed(command, configSnapshot.egressAllowlist)
    : classicFallback
      && explicitClassicAllowlist.length > 0
      && egressAllowed(command, explicitClassicAllowlist);
  let startedProxy: RunningSandboxEgressProxy | undefined;
  try {
    let activeProxy: ActiveSandboxEgressProxy | undefined;
    if (allocateResources && isSandboxedEligible && !readOnly && !willEnableDirectNetwork && parsedDomains.length > 0) {
      const secretRules = (configSnapshot.secretInjections ?? [])
        .map(parseSecretInjectionRule)
        .filter((rule): rule is NonNullable<typeof rule> => rule !== null);
      startedProxy = await startSandboxEgressProxy({
        allowedDomains: parsedDomains,
        secretInjections: secretRules,
        ...(sandbox.resolveSecret ? { resolveSecret: sandbox.resolveSecret } : {}),
        listenMode: sandbox.availability.backend === 'seatbelt' ? 'tcp' : 'unix',
      });
      const sandboxPython = sandbox.availability.backend === 'bubblewrap' ? resolveSandboxPython3Path() : null;
      activeProxy = {
        mode: startedProxy.mode,
        ...(startedProxy.port !== undefined ? { port: startedProxy.port } : {}),
        ...(startedProxy.authToken !== undefined ? { authToken: startedProxy.authToken } : {}),
        ...(startedProxy.socketDir !== undefined ? { socketDir: startedProxy.socketDir } : {}),
        allowedDomains: startedProxy.allowedDomains,
        injectionTargets: startedProxy.injectionTargets,
        bridgeArgv: sandboxPython ? [sandboxPython, '-I', SANDBOX_EGRESS_BRIDGE_PATH, '--'] : [],
        close: startedProxy.close,
      };
    }
    const plan = resolveExecSandboxPlan({
      needs,
      ...(readOnly ? { readOnly: true } : {}),
      config: configSnapshot,
      availability: sandbox.availability,
      featureEnabled: sandbox.featureEnabled,
      command,
      workspaceDir,
      cwd,
      ...(sandbox.homeDir ? { homeDir: sandbox.homeDir } : {}),
      ...(privateTmpDir ? { privateTmpDir } : {}),
      ...(activeProxy ? { egressProxy: activeProxy } : {}),
    });
    if (privateTmpDir && !plan.privateTmpDir) {
      try { rmSync(privateTmpDir, { recursive: true, force: true }); } catch { /* best-effort temp cleanup */ }
    }
    if (startedProxy && !plan.egressProxy) {
      await startedProxy.close();
    }
    return plan;
  } catch (err) {
    if (privateTmpDir) {
      try { rmSync(privateTmpDir, { recursive: true, force: true }); } catch { /* best-effort temp cleanup */ }
    }
    if (startedProxy) {
      try { await startedProxy.close(); } catch { /* best-effort proxy cleanup */ }
    }
    throw err;
  }
}

/**
 * Broker a sandbox host-access escalation ask through the injected
 * `requestEscalation` seam BEFORE the command runs. Returns the named
 * escalations when the ask was DENIED (the caller then denies the command), or
 * a live admission to claim immediately before spawning, or null for no ask /
 * legacy direct approval. The permission gate's catastrophic reading is made
 * before this runs and is untouched here; this only ever gates the host-access
 * escalation, never the command class.
 */
export async function brokerSandboxEscalation(
  sandbox: ExecSandboxRuntime | null,
  plan: ExecSandboxPlan | null,
  command: string,
  workingDirectory: string,
  execution?: SandboxEscalationExecution,
): Promise<{ deniedEscalations: string[] } | { admission: SandboxEscalationPermit } | null> {
  if (!plan?.sandboxed) return null;
  // A null return means this command WILL run inside the boundary, report it
  // so the wired announcer can turn the first contained run into the one-time
  // "commands now run contained; escalations will ask" line.
  const reportContainedRun = (): null => {
    sandbox?.onSandboxedRun?.();
    return null;
  };
  if (!sandbox?.requestEscalation) return reportContainedRun();
  // In Classic mode the outer permission gate always asks the owner for every exec
  // command (it never auto-allows via sandbox), so an explicit owner yes to this
  // exact call already authorized the command's explicitly-allowlisted network access.
  if (plan.classicNetworkFallback === true && ownersYesToThisCall()) return reportContainedRun();
  const revision = JSON.stringify({ plan, config: sandbox.config, availability: sandbox.availability, featureEnabled: sandbox.featureEnabled });
  const assertCurrent = () => {
    execution?.signal?.throwIfAborted(); execution?.assertCurrent();
    if (revision !== JSON.stringify({ plan, config: sandbox.config, availability: sandbox.availability, featureEnabled: sandbox.featureEnabled })) throw new Error('Sandbox plan or policy changed');
  };
  const decision = decideSandboxedExec({
    command,
    // The plan already holds the grant (Jev's need AND the owner's allowlist); ask only when it opened the network.
    needs: { needsNetwork: plan.network === 'enabled', needsPrivilege: false },
    sandboxActive: true,
    egressAllowlist: sandbox.config.egressAllowlist,
    baseEffectWhenNotSandboxed: 'ask',
  });
  if (decision.effect !== 'ask' || decision.escalations.length === 0) return reportContainedRun();
  // This is the one place the owner is asked for this escalation: inside the call that runs the command,
  // with its exact plan. An approval gate in front of exec leaves it here (decision.askedAtRun).
  assertCurrent();
  const approved = await sandbox.requestEscalation(Object.freeze({
    command,
    escalations: Object.freeze([...decision.escalations]),
    boundary: plan.boundary,
    policyReasons: Object.freeze([decision.reason]),
    workingDirectory,
    plan: Object.freeze({ ...plan, argvPrefix: Object.freeze([...plan.argvPrefix]) as unknown as string[], escalationsGranted: Object.freeze([...plan.escalationsGranted]) as unknown as string[] }),
  }), { signal: execution?.signal, assertCurrent });
  try { assertCurrent(); } catch (error) { if (typeof approved === 'object') approved.close(); throw error; }
  // Canonical autonomous dispatch requires a live final-effect capability. A
  // wrapper must not downgrade that capability to a legacy truthy boolean.
  if (!approved || (currentExternalOperationSource() && approved === true)) return { deniedEscalations: decision.escalations };
  reportContainedRun();
  return typeof approved === 'object' ? { admission: approved } : null;
}

/**
 * Build the standing one-line context note for a run inside the boundary.
 *
 * The note exists because the boundary's world differs from the host's in ways
 * that look identical to fact when you only see the output: a fresh network
 * namespace whose `127.0.0.1` is its own, not the host's; a read-only
 * filesystem outside the workspace; a masked /tmp and $HOME; and narrower
 * device and process visibility. A probe that found no Bluetooth adapter and no
 * daemon on `127.0.0.1:3421` was read as the user's machine lacking both.
 *
 * Naming the isolation is only half of it. A model told the daemon is
 * unreachable and nothing else will keep reaching for it, a second curl, then
 * systemctl, then a port check, because the note ruled out the route it had
 * without naming another. So the note names the tools that DO answer the
 * question from outside the boundary, `goodvibes_context` and
 * `goodvibes_settings`, which is what turns a dead end into a next step.
 *
 * It names the isolation, the way through it, and the one action that changes
 * it, and stops. It is not a lecture and it is not repeated per line, one
 * field, once per result.
 */
export function buildSandboxNote(plan: ExecSandboxPlan): string {
  if (!plan.sandboxed) {
    return `not sandboxed: ${plan.unavailableReason ?? 'no boundary applied'}, this ran directly on the host.`;
  }
  const parts: string[] = ['sandboxed: this ran inside a boundary, not on the host'];
  if (plan.network === 'enabled') {
    parts.push('host network shared (localhost services reachable)');
  } else if (plan.network === 'unknown') {
    parts.push(
      'network isolation requested but unconfirmed on this host, so localhost reachability here is not something to reason from',
    );
  } else if (plan.egressProxy) {
    const injNote = plan.egressProxy.injectionTargets.length > 0
      ? `; host-side secret injection active for ${plan.egressProxy.injectionTargets.join(', ')} (raw credentials never enter the sandbox; use GOODVIBES_EGRESS_GATEWAY for authenticated HTTPS)`
      : '';
    parts.push(
      `separate network namespace with host-side egress proxy restricted to domains [${plan.egressProxy.allowedDomains.join(', ')}] (direct network and host localhost services remain unreachable${injNote})`,
    );
  } else {
    parts.push(
      `separate network namespace, so host localhost services are unreachable from here, the goodvibes daemon on 127.0.0.1:${plan.daemonPort ?? DEFAULT_CONTROL_PLANE_PORT} refuses connections inside the boundary even while it is running on the host, so read daemon and settings state with the built-in goodvibes_context tool (mode "summary" for runtime and daemon state, "config_get" for a setting) and change settings with the built-in goodvibes_settings tool, both of which run outside this boundary, rather than retrying curl or systemctl in here (a command that needs the host network has to be on sandbox.egressAllowlist, and widening that list is the owner's decision, so tell the owner which command needs it)`,
    );
  }
  parts.push(
    `filesystem read-only outside the workspace, /tmp isolated${plan.homeMasked ? ' and $HOME masked except its toolchain installs (read-only) and caches (writable)' : ''}, credential-bearing environment variables removed, and partial device and process visibility`,
  );
  parts.push(
    'absence observed here is not absence on the host, re-check on the host before concluding something is missing',
  );
  if (plan.ignoredSettings?.length) parts.push(`settings file entries not applied: ${plan.ignoredSettings.join('; ')}`);
  return `${parts.join('; ')}.`;
}

/**
 * Attach sandbox metadata to an exec result. Stays quiet (returns the result
 * unchanged) when there is no plan, or when the sandbox is off entirely and the
 * command simply ran unsandboxed, metadata appears only when the sandbox was
 * active OR was requested-but-unavailable (the honest-unavailable receipt).
 */
export function attachSandboxMeta(result: ExecCommandResult, plan: ExecSandboxPlan | null): ExecCommandResult {
  if (!plan) return result;
  if (!plan.sandboxed && !plan.unavailableReason) return result;
  // A failure that names a missing path in the hidden home directory says so, with the setting that shows it.
  const hint = plan.sandboxed && plan.homeDir !== undefined && result.success !== true
    ? hiddenHomePathHint(`${result.stderr}\n${result.stdout}`, plan.homeDir, sandboxHomeView(plan.homeDir), plan.extraShown ?? [])
    : undefined;
  return {
    ...result,
    sandboxed: plan.sandboxed,
    sandbox_boundary: plan.boundary,
    sandbox_note: hint === undefined ? buildSandboxNote(plan) : `${buildSandboxNote(plan)} ${hint}`,
    ...(plan.sandboxed ? { sandbox_network: plan.network } : {}),
    ...(plan.escalationsGranted.length > 0 ? { sandbox_escalations: plan.escalationsGranted } : {}),
  };
}

let hostAvailability: SandboxAvailability | undefined;

/**
 * The host's sandbox availability, probed once per process. The exec tool at
 * registration and the approval gates that auto-allow a contained command read
 * this one value, so a gate can never call a command contained while the exec
 * tool runs it on the host. Installing bubblewrap or enabling user namespaces
 * takes effect on the next start.
 */
export function hostSandboxAvailability(): SandboxAvailability {
  hostAvailability ??= detectSandboxAvailability(probeSandboxHost());
  return hostAvailability;
}

/** Why the sandbox cannot start here, in words, while it is switched on; undefined when it is off or working. */
function sandboxNotWorkingWhy(sandboxSetting: unknown): string | undefined {
  if (sandboxSetting !== true) return undefined;
  const availability = hostSandboxAvailability();
  if (availability.available) return undefined;
  return (availability.reason ?? 'no boundary can be made here').replace(/^per-command exec sandbox unavailable:\s*/, '');
}

/**
 * The sentence a question about a command carries while the sandbox is switched on (`sandbox.enabled`) but cannot
 * start on this host: this command runs without it on a yes, and why it could not start. Undefined when the sandbox is
 * off (the owner chose that) or working.
 */
export function sandboxNotWorkingSentence(sandboxSetting: unknown): string | undefined {
  const why = sandboxNotWorkingWhy(sandboxSetting);
  return why === undefined ? undefined : `The sandbox is switched on but could not start (${why}): if you say yes, this command runs on this computer without it.`;
}

/**
 * Probe the real host for bubblewrap availability. Impure (spawns `bwrap`
 * trivially, bounded to a short timeout); the pure {@link detectSandboxAvailability}
 * turns the result into an {@link SandboxAvailability}. Non-Linux short-circuits
 * without spawning. This is the wiring production uses; unit tests exercise
 * detection with fabricated probes instead of spawning.
 */
/**
 * Why /proc here does not show this process's own pid namespace (its /proc/self is not this process), or null when it
 * does or that cannot be read.
 */
function procOfAnotherPidNamespace(): string | null {
  let self: string;
  try { self = readlinkSync('/proc/self'); } catch { return null; }
  if (Number(self) === process.pid) return null;
  return `/proc here shows another pid namespace's processes (this process is ${process.pid} but /proc/self is ${self}), so bubblewrap cannot reach the processes it starts`;
}

export function probeSandboxHost(env: NodeJS.ProcessEnv = process.env): SandboxHostProbe {
  const platform = process.platform;
  if (platform === 'darwin') {
    const resolved = spawnSync('sh', ['-c', 'command -v sandbox-exec'], { encoding: 'utf8', timeout: 5000, env });
    const seatbeltPath = resolved.status === 0 ? resolved.stdout.trim() || '/usr/bin/sandbox-exec' : null;
    if (!seatbeltPath) {
      return { platform, bwrapPath: null, bwrapWorks: false, netUnshareWorks: false, seatbeltPath: null, seatbeltWorks: false };
    }
    const trial = spawnSync(seatbeltPath, ['-p', '(version 1)(allow default)(deny network*)', '/usr/bin/true'], {
      timeout: 5000,
      env,
      encoding: 'utf8',
    });
    const seatbeltWorks = trial.status === 0;
    const seatbeltError = seatbeltWorks ? undefined : (trial.stderr ?? '').trim().split('\n')[0] ?? '';
    return {
      platform,
      bwrapPath: null,
      bwrapWorks: false,
      netUnshareWorks: seatbeltWorks,
      seatbeltPath,
      seatbeltWorks,
      ...(seatbeltError !== undefined ? { seatbeltError } : {}),
    };
  }
  if (platform !== 'linux') {
    return { platform, bwrapPath: null, bwrapWorks: false, netUnshareWorks: false };
  }
  const resolved = spawnSync('sh', ['-c', 'command -v bwrap'], { encoding: 'utf8', timeout: 5000, env });
  const bwrapPath = resolved.status === 0 ? resolved.stdout.trim() || null : null;
  if (!bwrapPath) {
    return { platform, bwrapPath: null, bwrapWorks: false, netUnshareWorks: false };
  }
  // bubblewrap reaches the child it starts through /proc/<its pid>. Where /proc shows another pid namespace's processes
  // (a container, or `unshare --pid` without a /proc of its own), that number names another process or none: bubblewrap
  // then fails, or fails half-way leaving a process that holds the command's output open, so the command never ends.
  // A trial run cannot rule that out (it depends on which numbers happen to be taken), so such a host has no sandbox.
  const foreignProc = procOfAnotherPidNamespace();
  if (foreignProc !== null) return { platform, bwrapPath, bwrapWorks: false, netUnshareWorks: false, bwrapError: foreignProc };
  // Probe with the argv a real run uses, so a host where its namespaces, tmpfs or
  // binds fail is reported unavailable instead of failing every command later.
  let workspace: string;
  const tempRoot = tmpdir();
  try {
    workspace = mkdtempSync(join(tempRoot, 'gv-bwrap-probe-'));
  } catch (error) {
    // No usable temp directory means the probe cannot run; report that cause rather than throw at startup.
    const why = error instanceof Error ? error.message : String(error);
    return { platform, bwrapPath, bwrapWorks: false, netUnshareWorks: false, probeFault: `the temp folder ${tempRoot} could not be used (${why})` };
  }
  let bwrapWorks = false;
  let netUnshareWorks = false;
  let bwrapError: string | undefined;
  try {
    const attempt = (networkEnabled: boolean): { readonly ok: boolean; readonly said: string } => {
      const [command, ...args] = buildBwrapArgv({ bwrapPath, workspaceDir: workspace, cwd: workspace, writableExtras: [], networkEnabled });
      const run = spawnSync(command!, [...args, '/bin/true'], { timeout: 5000, env, encoding: 'utf8' });
      return { ok: run.status === 0, said: (run.stderr ?? '').trim().split('\n')[0] ?? '' };
    };
    const plain = attempt(true);
    bwrapWorks = plain.ok;
    if (!plain.ok) bwrapError = plain.said;
    netUnshareWorks = attempt(false).ok;
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
  return { platform, bwrapPath, bwrapWorks, netUnshareWorks, ...(bwrapError !== undefined ? { bwrapError } : {}) };
}
