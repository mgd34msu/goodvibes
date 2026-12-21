import { randomUUID } from 'node:crypto';
import { chmodSync, lstatSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import type { ContainmentResourceLimits } from './backends.ts';
import {
  isDangerousEnvKey,
  SANDBOX_TLS_OVERRIDE_ENV_KEYS,
  SECRET_ENV_PATTERN,
} from './env.ts';
import { writeFileAtomic } from './fs-safety.ts';
import {
  assertSafeWorkspaceDir,
  collectRelocatedSensitiveEnvPaths,
  collectRelocatedWriteDeniedEnvPaths,
  escapesRelative,
  isPathAtOrInside,
  isPathEqual,
  isPathStrictlyInside,
  isProtectedCoverRoot,
  listGoodVibesProductHomes,
  resolvePathThroughSymlinks,
  SEATBELT_DENIED_HOME_SUBPATHS,
  SEATBELT_WRITE_ONLY_DENIED_HOME_SUBPATHS,
} from './paths.ts';
import { runContained, type ContainedRunOptions, type ContainedRunResult } from './spawn.ts';
import {
  assertSafePublicHttpsUrl,
  isCloudMetadataHost,
  isRestrictedHost,
  pinnedHttpsFetch,
  readBoundedJsonStrict,
  type DnsLookupFn,
  type PinnedHttpsFetchImpl,
} from './ssrf.ts';

// ---------------------------------------------------------------------------
// Spine-Clean Remote Sandbox Port & Vault Secrets Adapter
// ---------------------------------------------------------------------------

export type RemoteSandboxKind = 'docker-iron-proxy' | 'modal' | 'daytona' | 'vercel';

/** Minimal injected secrets port keeping `@goodvibes/sandbox` 100% spine-pure. */
export interface RemoteSandboxSecretsPort {
  set(key: string, value: string, scope: 'daemon-needed'): void;
  get(key: string): string | undefined;
}

export interface RemoteSandboxSessionOptions {
  readonly sessionId?: string | undefined;
  readonly cwd: string;
  readonly extraRwBinds?: readonly string[] | undefined;
  readonly extraRoBinds?: readonly string[] | undefined;
  readonly readOnlyCwd?: boolean | undefined;
  readonly isolateNetwork?: boolean | undefined;
  readonly image?: string | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly resourceLimits?: ContainmentResourceLimits | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface RemoteSandboxSessionHandle {
  readonly id: string;
  readonly kind: RemoteSandboxKind;
  readonly isolateNetwork: boolean;
  readonly createdAt: number;
  readonly metadata?: Readonly<Record<string, unknown>> | undefined;
}

export interface RemoteSandboxExecOptions {
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxOutputBytes?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface RemoteSandboxExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly durationMs: number;
}

export interface RemoteSandboxHealthResult {
  readonly ok: boolean;
  readonly kind: RemoteSandboxKind;
  readonly detail?: string | undefined;
}

export interface RemoteSandboxProvider {
  readonly kind: RemoteSandboxKind;
  createSession(options: RemoteSandboxSessionOptions): Promise<RemoteSandboxSessionHandle>;
  exec(
    sessionId: string,
    argv: readonly string[],
    options?: RemoteSandboxExecOptions,
  ): Promise<RemoteSandboxExecResult>;
  destroySession(sessionId: string): Promise<void>;
  healthCheck(signal?: AbortSignal): Promise<RemoteSandboxHealthResult>;
}

// ---------------------------------------------------------------------------
// Vault Credential Helpers (`daemon-needed` scope)
// ---------------------------------------------------------------------------

export function storeModalSandboxCredentials(
  secrets: RemoteSandboxSecretsPort,
  input: { readonly tokenId: string; readonly tokenSecret: string },
): void {
  const tokenId = input.tokenId.trim();
  const tokenSecret = input.tokenSecret.trim();
  if (!tokenId || !tokenSecret) {
    throw new Error('Modal credentials require non-empty tokenId and tokenSecret');
  }
  secrets.set('MODAL_TOKEN_ID', tokenId, 'daemon-needed');
  secrets.set('MODAL_TOKEN_SECRET', tokenSecret, 'daemon-needed');
}

export function storeDaytonaSandboxCredentials(
  secrets: RemoteSandboxSecretsPort,
  input: { readonly apiKey: string },
): void {
  const apiKey = input.apiKey.trim();
  if (!apiKey) {
    throw new Error('Daytona credentials require a non-empty apiKey');
  }
  secrets.set('DAYTONA_API_KEY', apiKey, 'daemon-needed');
}

export function storeVercelSandboxCredentials(
  secrets: RemoteSandboxSecretsPort,
  input: { readonly token: string },
): void {
  const token = input.token.trim();
  if (!token) {
    throw new Error('Vercel sandbox credentials require a non-empty token');
  }
  secrets.set('VERCEL_TOKEN', token, 'daemon-needed');
}

// ---------------------------------------------------------------------------
// Docker + `iron-proxy` Egress-Filtering Credential-Injecting Sidecar
// ---------------------------------------------------------------------------

export interface IronProxyEgressRule {
  /** Destination host allowed through the proxy (never private/loopback/cloud-metadata). */
  readonly host: string;
  /** Optional secret key name read from `RemoteSandboxSecretsPort` and injected ONLY at proxy egress. */
  readonly secretKey?: string | undefined;
  /** HTTP header name receiving the injected secret (default `Authorization`). */
  readonly headerName?: string | undefined;
  /** Optional prefix prepended to the secret value (e.g. `Bearer `). */
  readonly headerPrefix?: string | undefined;
}

export interface IronProxySidecarConfig {
  readonly enabled: boolean;
  readonly proxyImage: string;
  readonly proxyHost: string;
  readonly proxyPort: number;
  readonly internalNetwork: string;
  readonly allowedHosts: readonly string[];
  readonly headerInjections: readonly {
    readonly host: string;
    readonly headerName: string;
    readonly headerValue: string;
  }[];
}

export type DockerCommandRunner = (
  argv: readonly string[],
  options: ContainedRunOptions,
) => Promise<ContainedRunResult>;

export interface DockerIronProxyProviderOptions {
  readonly dockerBin?: string | undefined;
  readonly defaultImage?: string | undefined;
  readonly proxyImage?: string | undefined;
  readonly proxyPort?: number | undefined;
  /** Docker egress network attached to the iron-proxy sidecar (default `bridge`). */
  readonly egressNetwork?: string | undefined;
  readonly allowedHosts?: readonly string[] | undefined;
  readonly egressRules?: readonly IronProxyEgressRule[] | undefined;
  readonly secrets?: RemoteSandboxSecretsPort | undefined;
  /** Defaults strictly to `runContained` in `packages/sandbox/src/spawn.ts`. */
  readonly runCommand?: DockerCommandRunner | undefined;
}

const SAFE_CONTAINER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const SAFE_DOCKER_IMAGE_RE = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,255}$/;
const SAFE_DOCKER_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SAFE_HTTP_HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const SAFE_EGRESS_HOST_RE = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const DOCKER_PROXY_ENV_KEYS: ReadonlySet<string> = new Set([
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
]);
const DOCKER_SENSITIVE_BIND_SEGMENTS: ReadonlySet<string> = new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  '.docker',
  '.kube',
  '.goodvibes',
  '.azure',
  '.password-store',
  '.npmrc',
  '.netrc',
  '.git-credentials',
  '.pypirc',
]);

function isAllowedDockerEnvEntry(key: string, value: string): boolean {
  if (!SAFE_DOCKER_ENV_KEY_RE.test(key)) return false;
  if (value.includes('\0')) return false;
  const upper = key.toUpperCase();
  if (DOCKER_PROXY_ENV_KEYS.has(upper)) return false;
  if (SECRET_ENV_PATTERN.test(key)) return false;
  if (isDangerousEnvKey(key)) return false;
  if (SANDBOX_TLS_OVERRIDE_ENV_KEYS.has(upper)) return false;
  return true;
}

function assertSafeProxyPort(rawPort: number): number {
  if (!Number.isInteger(rawPort) || rawPort < 1 || rawPort > 65535) {
    throw new Error(`Invalid iron-proxy port "${String(rawPort)}": must be an integer between 1 and 65535`);
  }
  return rawPort;
}

function assertSafeDockerImage(rawImage: string, label: string): string {
  const image = rawImage.trim();
  if (
    !image
    || image.startsWith('-')
    || /\s/.test(image)
    || image.includes('..')
    || !SAFE_DOCKER_IMAGE_RE.test(image)
  ) {
    throw new Error(`Invalid Docker ${label} "${rawImage}"`);
  }
  return image;
}

function assertSafeDockerBindPath(
  rawPath: string,
  label: string,
  options?: { readonly isWritable?: boolean | undefined },
): string {
  const isWritable = options?.isWritable ?? true;
  if (!rawPath || !rawPath.trim()) {
    throw new Error(`Empty path for ${label}`);
  }
  if (/[:,\r\n\0]/.test(rawPath)) {
    throw new Error(`Refused unsafe delimiter character in ${label} "${rawPath}"`);
  }
  const absPath = resolve(rawPath);
  const safePath = assertSafeWorkspaceDir(resolvePathThroughSymlinks(rawPath), label);
  if (/[:,\r\n\0]/.test(safePath)) {
    throw new Error(`Refused unsafe delimiter character in resolved ${label} "${safePath}"`);
  }
  const rawHome = process.env['HOME']?.trim() || homedir();
  const realHome = rawHome ? resolvePathThroughSymlinks(rawHome) : '';
  const candidates = [absPath, safePath].map((p) => (p.length > 1 ? p.replace(/[\\/]+$/, '') : p));

  for (const norm of candidates) {
    const lowerNorm = norm.toLowerCase();
    // Reject foreign user homes (`/home/<other>` / `/Users/<other>`), matching wrap.ts/seatbelt.ts/landlock.ts.
    if (lowerNorm.startsWith('/home/') || lowerNorm.startsWith('/users/')) {
      if (!realHome || escapesRelative(relative(realHome, norm))) {
        throw new Error(`Refused foreign home path "${norm}" in ${label}`);
      }
    }
    // Reject $HOME itself or any ancestor of $HOME.
    if (realHome && (norm === realHome || !escapesRelative(relative(norm, realHome)))) {
      throw new Error(`Refused home root or ancestor "${norm}" in ${label}`);
    }
    // Reject /opt and /nix as writable binds, matching wrap.ts/seatbelt.ts/landlock.ts.
    if (
      isWritable
      && (lowerNorm === '/opt' || lowerNorm.startsWith('/opt/') || lowerNorm === '/nix' || lowerNorm.startsWith('/nix/'))
    ) {
      throw new Error(`Refused writable system toolchain path "${norm}" in ${label}`);
    }
  }

  const expandTargets = (targets: readonly string[]): string[] =>
    targets.flatMap((d) => {
      const list = [d];
      try {
        const resolved = resolvePathThroughSymlinks(d);
        if (
          resolved !== d
          && !isProtectedCoverRoot(resolved)
          && !(realHome && (resolved === realHome || !escapesRelative(relative(resolved, realHome))))
        ) {
          list.push(resolved);
        }
      } catch {
        // Ignore cyclic/unreadable symlinks
      }
      return list;
    });

  const baseDeniedTargets = [
    ...(realHome ? SEATBELT_DENIED_HOME_SUBPATHS.map((sub) => join(realHome, sub)) : []),
    ...listGoodVibesProductHomes(realHome),
    ...collectRelocatedSensitiveEnvPaths(realHome || rawHome).map((e) => e.path),
  ];
  const writeOnlyDeniedTargets = isWritable
    ? [
        ...(realHome ? SEATBELT_WRITE_ONLY_DENIED_HOME_SUBPATHS.map((sub) => join(realHome, sub)) : []),
        ...collectRelocatedWriteDeniedEnvPaths(realHome || rawHome).map((e) => e.path),
      ]
    : [];
  const blockedTargets = expandTargets([...baseDeniedTargets, ...writeOnlyDeniedTargets]);

  for (const cand of candidates) {
    for (const denied of blockedTargets) {
      if (isPathAtOrInside(cand, denied) || isPathAtOrInside(denied, cand)) {
        throw new Error(`Refused sensitive or write-protected path "${safePath}" in ${label}`);
      }
    }
  }

  const segments = safePath.replace(/\\/g, '/').split('/').filter(Boolean).map((s) => s.toLowerCase());
  if (segments.some((seg) => DOCKER_SENSITIVE_BIND_SEGMENTS.has(seg))) {
    throw new Error(`Refused sensitive credential/config path "${safePath}" in ${label}`);
  }
  return safePath;
}

function assertSafeEgressHost(rawHost: string): string {
  const host = rawHost.trim().toLowerCase().replace(/\.+$/, '');
  if (
    !host
    || host.length > 253
    || /[\s\r\n\0*?#@/:\\[\]]/.test(host)
    || host.includes('..')
    || !SAFE_EGRESS_HOST_RE.test(host)
  ) {
    throw new Error(`Invalid iron-proxy egress host "${rawHost}"`);
  }
  if (isCloudMetadataHost(host) || isRestrictedHost(host)) {
    throw new Error(`Refused restricted or metadata egress host "${host}" in iron-proxy configuration`);
  }
  return host;
}

function assertSafeContainerId(sessionId: string): string {
  const clean = sessionId.trim();
  if (!SAFE_CONTAINER_NAME_RE.test(clean)) {
    throw new Error(`Invalid remote sandbox session identifier "${sessionId}"`);
  }
  return clean;
}

export function buildIronProxySidecarConfig(options: {
  readonly sessionId: string;
  readonly isolateNetwork: boolean;
  readonly proxyImage?: string | undefined;
  readonly proxyPort?: number | undefined;
  readonly allowedHosts?: readonly string[] | undefined;
  readonly egressRules?: readonly IronProxyEgressRule[] | undefined;
  readonly secrets?: RemoteSandboxSecretsPort | undefined;
}): IronProxySidecarConfig {
  const safeId = assertSafeContainerId(options.sessionId);
  const proxyImage = assertSafeDockerImage(
    options.proxyImage?.trim() || 'ghcr.io/goodvibes/iron-proxy:latest',
    'proxy image',
  );
  const proxyPort = assertSafeProxyPort(options.proxyPort ?? 8080);
  const internalNetwork = `gv-iron-net-${safeId}`;
  const proxyHost = `gv-iron-proxy-${safeId}`;

  if (options.isolateNetwork) {
    return {
      enabled: false,
      proxyImage,
      proxyHost,
      proxyPort,
      internalNetwork,
      allowedHosts: [],
      headerInjections: [],
    };
  }

  const allowedSet = new Set<string>();
  for (const h of options.allowedHosts ?? []) {
    allowedSet.add(assertSafeEgressHost(h));
  }
  const headerInjections: Array<{ readonly host: string; readonly headerName: string; readonly headerValue: string }> = [];
  for (const rule of options.egressRules ?? []) {
    const host = assertSafeEgressHost(rule.host);
    allowedSet.add(host);
    if (rule.secretKey) {
      const secretVal = options.secrets?.get(rule.secretKey);
      if (secretVal) {
        const headerName = rule.headerName?.trim() || 'Authorization';
        if (!SAFE_HTTP_HEADER_NAME_RE.test(headerName)) {
          throw new Error(`Invalid iron-proxy header name "${headerName}"`);
        }
        const prefix = rule.headerPrefix ?? 'Bearer ';
        if (/[\r\n\0]/.test(prefix) || /[\r\n\0]/.test(secretVal)) {
          throw new Error(`Invalid control character in iron-proxy header value for host "${host}"`);
        }
        headerInjections.push({
          host,
          headerName,
          headerValue: `${prefix}${secretVal}`,
        });
      }
    }
  }

  return {
    enabled: true,
    proxyImage,
    proxyHost,
    proxyPort,
    internalNetwork,
    allowedHosts: [...allowedSet],
    headerInjections,
  };
}

interface DockerSessionState {
  readonly handle: RemoteSandboxSessionHandle;
  readonly containerName: string;
  readonly sidecarName?: string | undefined;
  readonly internalNetwork?: string | undefined;
  readonly configDir?: string | undefined;
  readonly hostCwd: string;
}

export class DockerIronProxySandboxProvider implements RemoteSandboxProvider {
  readonly kind = 'docker-iron-proxy' as const;
  private readonly dockerBin: string;
  private readonly defaultImage: string;
  private readonly proxyImage: string;
  private readonly proxyPort: number;
  private readonly egressNetwork: string;
  private readonly allowedHosts: readonly string[];
  private readonly egressRules: readonly IronProxyEgressRule[];
  private readonly secrets: RemoteSandboxSecretsPort | undefined;
  private readonly runCommand: DockerCommandRunner;
  private readonly sessions = new Map<string, DockerSessionState>();

  constructor(options?: DockerIronProxyProviderOptions) {
    this.dockerBin = options?.dockerBin?.trim() || 'docker';
    this.defaultImage = assertSafeDockerImage(
      options?.defaultImage?.trim() || 'debian:bookworm-slim',
      'default image',
    );
    this.proxyImage = assertSafeDockerImage(
      options?.proxyImage?.trim() || 'ghcr.io/goodvibes/iron-proxy:latest',
      'proxy image',
    );
    this.proxyPort = assertSafeProxyPort(options?.proxyPort ?? 8080);
    const rawEgressNet = options?.egressNetwork?.trim() || 'bridge';
    if (!SAFE_CONTAINER_NAME_RE.test(rawEgressNet)) {
      throw new Error(`Invalid Docker egress network name "${rawEgressNet}"`);
    }
    this.egressNetwork = rawEgressNet;
    this.allowedHosts = options?.allowedHosts ? [...options.allowedHosts] : [];
    this.egressRules = options?.egressRules ? [...options.egressRules] : [];
    this.secrets = options?.secrets;
    this.runCommand = options?.runCommand ?? runContained;
  }

  buildDockerCreateArgs(
    sessionId: string,
    options: RemoteSandboxSessionOptions,
    sidecar: IronProxySidecarConfig,
  ): readonly string[] {
    const safeId = assertSafeContainerId(sessionId);
    const safeExtraRoBinds: string[] = [];
    const seenRoBinds = new Set<string>();
    for (const rawRo of options.extraRoBinds ?? []) {
      const safeBind = assertSafeDockerBindPath(rawRo, 'docker extraRoBind', { isWritable: false });
      if (seenRoBinds.has(safeBind)) continue;
      seenRoBinds.add(safeBind);
      safeExtraRoBinds.push(safeBind);
    }
    const prelimSafeCwd = assertSafeDockerBindPath(options.cwd, 'docker sandbox workspace', { isWritable: false });
    const cwdIsReadOnly =
      Boolean(options.readOnlyCwd)
      || safeExtraRoBinds.some((ro) => isPathAtOrInside(prelimSafeCwd, ro));
    const safeCwd = cwdIsReadOnly
      ? prelimSafeCwd
      : assertSafeDockerBindPath(options.cwd, 'docker sandbox workspace', { isWritable: true });
    const containerName = `gv-sb-${safeId}`;
    const image = assertSafeDockerImage(options.image ?? this.defaultImage, 'container image');

    const args: string[] = [
      this.dockerBin,
      'run',
      '-d',
      '--rm',
      '--name',
      containerName,
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '--read-only',
      '--tmpfs',
      '/tmp:rw,noexec,nosuid,size=256m',
      '--workdir',
      '/workspace',
      '--mount',
      `type=bind,source=${safeCwd},target=/workspace${cwdIsReadOnly ? ',readonly' : ''}`,
    ];

    const effectiveRoRoots = cwdIsReadOnly ? [...safeExtraRoBinds, safeCwd] : safeExtraRoBinds;
    const seenRwBinds = new Set<string>([safeCwd]);
    const safeExtraRwBinds: string[] = [];
    for (const rawRw of options.extraRwBinds ?? []) {
      const safeBind = assertSafeDockerBindPath(rawRw, 'docker extraRwBind', { isWritable: true });
      if (seenRwBinds.has(safeBind)) continue;
      // RO always dominates RW: exclude any extraRwBind at or inside an extraRoBind or read-only cwd.
      if (effectiveRoRoots.some((ro) => isPathAtOrInside(safeBind, ro))) continue;
      seenRwBinds.add(safeBind);
      safeExtraRwBinds.push(safeBind);
    }
    for (const safeBind of safeExtraRwBinds) {
      args.push('--mount', `type=bind,source=${safeBind},target=${safeBind}`);
    }

    const sortedRoBinds = [...safeExtraRoBinds].sort(
      (a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b),
    );
    const plannedRoMounts: Array<{ readonly source: string; readonly target: string }> = [];
    const seenRoTargets = new Set<string>();
    const planRoMount = (source: string, target: string): void => {
      if (seenRoTargets.has(target)) return;
      seenRoTargets.add(target);
      plannedRoMounts.push({ source, target });
    };
    for (const safeBind of sortedRoBinds) {
      if (!cwdIsReadOnly && isPathStrictlyInside(safeBind, safeCwd)) {
        const relPosix = relative(safeCwd, safeBind).replace(/\\/g, '/');
        if (relPosix && !escapesRelative(relPosix)) {
          planRoMount(safeBind, `/workspace/${relPosix}`);
        }
      }
      if (!isPathEqual(safeBind, safeCwd) || safeExtraRwBinds.some((rw) => isPathStrictlyInside(safeBind, rw))) {
        planRoMount(safeBind, safeBind);
      }
    }
    if (cwdIsReadOnly && safeExtraRwBinds.some((rw) => isPathStrictlyInside(safeCwd, rw))) {
      planRoMount(safeCwd, safeCwd);
    }
    plannedRoMounts.sort((a, b) => a.target.split('/').length - b.target.split('/').length || a.target.localeCompare(b.target));

    // Linux VFS rename() hardening (mirroring wrap.ts):
    // Protect intermediate writable ancestors >= 2 segments deep for nested RO binds inside
    // writable `/workspace` (`safeCwd`) and `safeExtraRwBinds` by overlaying each intermediate
    // ancestor with `type=tmpfs,destination=<ancestor>` + explicit `type=bind` for non-RO sibling
    // entries BEFORE mounting the nested `,readonly` targets, so `mv ancestor ancestor.moved` returns EBUSY.
    const writableMounts: Array<{ readonly hostRoot: string; readonly containerRoot: string }> = [];
    if (!cwdIsReadOnly) {
      writableMounts.push({ hostRoot: safeCwd, containerRoot: '/workspace' });
    }
    for (const rw of safeExtraRwBinds) {
      writableMounts.push({ hostRoot: rw, containerRoot: rw });
    }
    const existingRoDirContainers = new Set<string>();
    const existingRoDirHosts = new Set<string>();
    for (const ro of plannedRoMounts) {
      try {
        const st = lstatSync(ro.source);
        if (st.isDirectory()) {
          existingRoDirContainers.add(ro.target);
          existingRoDirHosts.add(ro.source);
        }
      } catch {
        // Non-existent or inaccessible RO target is not an existing RO directory
      }
    }
    const isAtOrInsideAny = (candidate: string, roots: ReadonlySet<string>): boolean => {
      for (const root of roots) {
        if (isPathAtOrInside(candidate, root)) return true;
      }
      return false;
    };
    const isStrictlyInsideAny = (candidate: string, roots: ReadonlySet<string>): boolean => {
      for (const root of roots) {
        if (isPathStrictlyInside(candidate, root)) return true;
      }
      return false;
    };

    const ancestorOverlays = new Map<string, string>();
    for (const ro of plannedRoMounts) {
      if (isStrictlyInsideAny(ro.target, existingRoDirContainers)) continue;
      for (const wm of writableMounts) {
        if (!isPathStrictlyInside(ro.target, wm.containerRoot)) continue;
        const relPosix = relative(wm.containerRoot, ro.target).replace(/\\/g, '/');
        if (!relPosix || escapesRelative(relPosix)) continue;
        const segs = relPosix.split('/').filter(Boolean);
        if (segs.length < 2) continue;
        for (let depth = 1; depth < segs.length; depth += 1) {
          const ancestorSegs = segs.slice(0, depth);
          const containerAnc = `${wm.containerRoot === '/' ? '' : wm.containerRoot}/${ancestorSegs.join('/')}`;
          const hostAnc = join(wm.hostRoot, ...ancestorSegs);
          if (isAtOrInsideAny(containerAnc, existingRoDirContainers)) continue;
          if (/[:,\r\n\0]/.test(containerAnc) || /[:,\r\n\0]/.test(hostAnc)) {
            throw new Error(
              `Refused nested read-only Docker mount "${ro.target}": intermediate ancestor "${hostAnc}" contains unsafe mount delimiter characters`,
            );
          }
          let ancSt: ReturnType<typeof lstatSync>;
          try {
            ancSt = lstatSync(hostAnc);
          } catch {
            throw new Error(
              `Refused nested read-only Docker mount "${ro.target}": intermediate ancestor "${hostAnc}" does not exist or cannot be inspected`,
            );
          }
          if (ancSt.isSymbolicLink() || !ancSt.isDirectory()) {
            throw new Error(
              `Refused nested read-only Docker mount "${ro.target}": intermediate ancestor "${hostAnc}" is not a real directory`,
            );
          }
          const existingHost = ancestorOverlays.get(containerAnc);
          if (existingHost !== undefined && !isPathEqual(existingHost, hostAnc)) {
            throw new Error(
              `Refused nested read-only Docker mount "${ro.target}": conflicting overlay sources for "${containerAnc}"`,
            );
          }
          ancestorOverlays.set(containerAnc, hostAnc);
        }
      }
    }

    const sortedOverlayAncestors = [...ancestorOverlays.entries()].sort(
      (a, b) => a[0].split('/').length - b[0].split('/').length || a[0].localeCompare(b[0]),
    );
    for (const [containerAnc, hostAnc] of sortedOverlayAncestors) {
      let entries: string[];
      try {
        entries = readdirSync(hostAnc).sort();
      } catch {
        throw new Error(
          `Refused nested read-only Docker mount: intermediate ancestor "${hostAnc}" cannot be enumerated for tmpfs overlay`,
        );
      }
      args.push('--mount', `type=tmpfs,destination=${containerAnc}`);
      for (const name of entries) {
        if (!name || /[:,\r\n\0]/.test(name)) continue;
        if (DOCKER_SENSITIVE_BIND_SEGMENTS.has(name.toLowerCase())) continue;
        const childContainer = `${containerAnc}/${name}`;
        const childHost = join(hostAnc, name);
        if (
          ancestorOverlays.has(childContainer)
          || seenRoTargets.has(childContainer)
          || isAtOrInsideAny(childContainer, existingRoDirContainers)
          || isAtOrInsideAny(childHost, existingRoDirHosts)
          || plannedRoMounts.some((m) => isPathStrictlyInside(m.target, childContainer) || isPathStrictlyInside(m.source, childHost))
        ) {
          continue;
        }
        let childSt: ReturnType<typeof lstatSync>;
        try {
          childSt = lstatSync(childHost);
        } catch {
          continue;
        }
        if (childSt.isSymbolicLink()) continue;
        if (childSt.isDirectory() || childSt.isFile()) {
          args.push('--mount', `type=bind,source=${childHost},target=${childContainer}`);
        }
      }
    }

    for (const ro of plannedRoMounts) {
      args.push('--mount', `type=bind,source=${ro.source},target=${ro.target},readonly`);
    }

    const memBytes = options.resourceLimits?.maxMemoryBytes;
    if (typeof memBytes === 'number' && Number.isFinite(memBytes) && memBytes > 0) {
      args.push('--memory', String(Math.floor(memBytes)));
    }
    const maxProcs = options.resourceLimits?.maxProcesses;
    if (typeof maxProcs === 'number' && Number.isFinite(maxProcs) && maxProcs > 0) {
      args.push('--pids-limit', String(Math.floor(maxProcs)));
    }

    if (options.isolateNetwork || !sidecar.enabled) {
      args.push('--network=none');
    } else {
      const proxyUrl = `http://${sidecar.proxyHost}:${sidecar.proxyPort}`;
      args.push(
        '--network',
        sidecar.internalNetwork,
        '-e',
        `HTTP_PROXY=${proxyUrl}`,
        '-e',
        `HTTPS_PROXY=${proxyUrl}`,
        '-e',
        'NO_PROXY=localhost,127.0.0.1',
      );
    }

    // Never pass secret-bearing, proxy-routing, TLS-override, or injection env vars into the
    // untrusted workload container; upstream credentials are injected solely by the iron-proxy sidecar.
    for (const [k, v] of Object.entries(options.env ?? {})) {
      if (!isAllowedDockerEnvEntry(k, v)) continue;
      args.push('-e', `${k}=${v}`);
    }

    args.push(image, 'sleep', 'infinity');
    return args;
  }

  async createSession(options: RemoteSandboxSessionOptions): Promise<RemoteSandboxSessionHandle> {
    const safeCwd = assertSafeDockerBindPath(options.cwd, 'docker sandbox workspace', { isWritable: false });
    const sessionId = assertSafeContainerId(options.sessionId ?? `dk_${randomUUID().slice(0, 12)}`);
    const isolateNetwork = options.isolateNetwork ?? true;
    const sidecar = buildIronProxySidecarConfig({
      sessionId,
      isolateNetwork,
      proxyImage: this.proxyImage,
      proxyPort: this.proxyPort,
      allowedHosts: this.allowedHosts,
      egressRules: this.egressRules,
      secrets: this.secrets,
    });

    // Validate workload container arguments (image, binds, etc.) BEFORE creating any Docker networks or sidecars.
    const createArgs = this.buildDockerCreateArgs(sessionId, { ...options, isolateNetwork }, sidecar);
    const containerName = `gv-sb-${sessionId}`;
    let sidecarName: string | undefined;
    let internalNetwork: string | undefined;
    let configDir: string | undefined;

    const cleanupOnError = async (): Promise<void> => {
      if (sidecarName) {
        await this.runCommand([this.dockerBin, 'rm', '-f', sidecarName], { cwd: safeCwd }).catch(() => {});
      }
      if (internalNetwork) {
        await this.runCommand([this.dockerBin, 'network', 'rm', internalNetwork], { cwd: safeCwd }).catch(() => {});
      }
      if (configDir) {
        try { rmSync(configDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    };

    if (sidecar.enabled) {
      internalNetwork = sidecar.internalNetwork;
      sidecarName = sidecar.proxyHost;
      const netRes = await this.runCommand(
        [this.dockerBin, 'network', 'create', '--internal', internalNetwork],
        { cwd: safeCwd, signal: options.signal },
      );
      if (netRes.exitCode !== 0) {
        throw new Error(`Failed to create internal iron-proxy network: ${netRes.stderr || netRes.stdout}`);
      }
      configDir = mkdtempSync(join(tmpdir(), 'gv-iron-proxy-'));
      try {
        chmodSync(configDir, 0o700);
      } catch {
        // Ignore on filesystems without POSIX chmod
      }
      const configPath = join(configDir, 'config.json');
      const proxyConfigJson = JSON.stringify({
        allowedHosts: sidecar.allowedHosts,
        headerInjections: sidecar.headerInjections,
      });
      writeFileAtomic(configPath, proxyConfigJson, { mode: 0o600, ensurePrivateParent: false });

      const sidecarRes = await this.runCommand(
        [
          this.dockerBin,
          'run',
          '-d',
          '--rm',
          '--name',
          sidecarName,
          '--network',
          internalNetwork,
          '--cap-drop=ALL',
          '--security-opt=no-new-privileges',
          '--read-only',
          '--mount',
          `type=bind,source=${configPath},target=/run/iron-proxy/config.json,readonly`,
          '-e',
          `IRON_PROXY_PORT=${sidecar.proxyPort}`,
          '-e',
          'IRON_PROXY_CONFIG_FILE=/run/iron-proxy/config.json',
          sidecar.proxyImage,
        ],
        { cwd: safeCwd, signal: options.signal },
      );
      if (sidecarRes.exitCode !== 0) {
        sidecarName = undefined;
        await cleanupOnError();
        throw new Error(`Failed to start iron-proxy sidecar: ${sidecarRes.stderr || sidecarRes.stdout}`);
      }

      // Attach sidecar to egress network so it can forward allowlisted HTTPS traffic out of the --internal sandbox net.
      const connectRes = await this.runCommand(
        [this.dockerBin, 'network', 'connect', this.egressNetwork, sidecarName],
        { cwd: safeCwd, signal: options.signal },
      );
      if (connectRes.exitCode !== 0) {
        await cleanupOnError();
        throw new Error(`Failed to connect iron-proxy sidecar to egress network "${this.egressNetwork}": ${connectRes.stderr || connectRes.stdout}`);
      }
    }

    const runRes = await this.runCommand(createArgs, { cwd: safeCwd, signal: options.signal });
    if (runRes.exitCode !== 0) {
      await cleanupOnError();
      throw new Error(`Failed to create Docker sandbox container: ${runRes.stderr || runRes.stdout}`);
    }

    const handle: RemoteSandboxSessionHandle = {
      id: sessionId,
      kind: this.kind,
      isolateNetwork,
      createdAt: Date.now(),
      metadata: {
        containerName,
        ...(sidecarName ? { sidecarName } : {}),
        ...(internalNetwork ? { internalNetwork } : {}),
        ...(sidecar.enabled ? { egressNetwork: this.egressNetwork } : {}),
        allowedHosts: sidecar.allowedHosts,
      },
    };
    this.sessions.set(sessionId, {
      handle,
      containerName,
      sidecarName,
      internalNetwork,
      configDir,
      hostCwd: safeCwd,
    });
    return handle;
  }

  async exec(
    sessionId: string,
    argv: readonly string[],
    options?: RemoteSandboxExecOptions,
  ): Promise<RemoteSandboxExecResult> {
    if (argv.length === 0 || !argv[0]?.trim()) {
      throw new Error('DockerIronProxySandboxProvider.exec requires non-empty argv');
    }
    const state = this.sessions.get(sessionId);
    if (!state) {
      throw new Error(`Unknown Docker sandbox session "${sessionId}"`);
    }
    const execArgs: string[] = [this.dockerBin, 'exec'];
    if (options?.cwd) {
      execArgs.push('-w', options.cwd);
    }
    for (const [k, v] of Object.entries(options?.env ?? {})) {
      if (!isAllowedDockerEnvEntry(k, v)) continue;
      execArgs.push('-e', `${k}=${v}`);
    }
    execArgs.push(state.containerName, ...argv);

    const res = await this.runCommand(execArgs, {
      cwd: state.hostCwd,
      timeoutMs: options?.timeoutMs,
      maxOutputBytes: options?.maxOutputBytes,
      signal: options?.signal,
    });
    return {
      exitCode: res.exitCode,
      stdout: res.stdout,
      stderr: res.stderr,
      timedOut: res.timedOut,
      aborted: res.aborted,
      durationMs: res.durationMs,
    };
  }

  async destroySession(sessionId: string): Promise<void> {
    const state = this.sessions.get(sessionId);
    if (!state) return;
    this.sessions.delete(sessionId);
    await this.runCommand([this.dockerBin, 'rm', '-f', state.containerName], { cwd: state.hostCwd }).catch(() => {});
    if (state.sidecarName) {
      await this.runCommand([this.dockerBin, 'rm', '-f', state.sidecarName], { cwd: state.hostCwd }).catch(() => {});
    }
    if (state.internalNetwork) {
      await this.runCommand([this.dockerBin, 'network', 'rm', state.internalNetwork], { cwd: state.hostCwd }).catch(() => {});
    }
    if (state.configDir) {
      try { rmSync(state.configDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  async healthCheck(signal?: AbortSignal): Promise<RemoteSandboxHealthResult> {
    const cwd = assertSafeWorkspaceDir(process.cwd(), 'docker health check cwd');
    const res = await this.runCommand([this.dockerBin, 'info', '--format', '{{.ServerVersion}}'], {
      cwd,
      timeoutMs: 5_000,
      signal,
    });
    return {
      ok: res.exitCode === 0,
      kind: this.kind,
      detail: res.exitCode === 0 ? res.stdout.trim() : (res.stderr.trim() || 'docker unavailable'),
    };
  }
}

// ---------------------------------------------------------------------------
// Cloud Remote Sandbox Providers (Modal, Daytona, Vercel) — Pinned HTTPS Only
// ---------------------------------------------------------------------------

export interface CloudSandboxProviderOptions {
  readonly baseUrl?: string | undefined;
  readonly secrets: RemoteSandboxSecretsPort;
  readonly fetchImpl?: PinnedHttpsFetchImpl | undefined;
  readonly dnsLookupFn?: DnsLookupFn | undefined;
}

interface CloudJsonResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly body: Record<string, unknown>;
}

async function cloudPinnedJsonRequest(
  rawUrl: string,
  opts: {
    readonly method: string;
    readonly headers: Record<string, string>;
    readonly body?: Record<string, unknown> | undefined;
    readonly signal?: AbortSignal | undefined;
    readonly fetchImpl?: PinnedHttpsFetchImpl | undefined;
    readonly dnsLookupFn?: DnsLookupFn | undefined;
  },
): Promise<CloudJsonResponse> {
  // Always assert HTTPS + public non-metadata destination BEFORE issuing any network call.
  const safeUrl = assertSafePublicHttpsUrl(rawUrl).toString();
  const resp = await pinnedHttpsFetch(safeUrl, {
    method: opts.method,
    headers: {
      accept: 'application/json',
      ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...opts.headers,
    },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    signal: opts.signal,
    fetchImpl: opts.fetchImpl,
    dnsLookupFn: opts.dnsLookupFn,
  });
  let parsed: Record<string, unknown> = {};
  try {
    const raw: unknown = await readBoundedJsonStrict(resp, 512 * 1024);
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      parsed = raw as Record<string, unknown>;
    }
  } catch {
    parsed = {};
  }
  return { status: resp.status, ok: resp.ok, body: parsed };
}

function readExecResultFromBody(body: Record<string, unknown>, startedAt: number): RemoteSandboxExecResult {
  return {
    exitCode: typeof body['exitCode'] === 'number'
      ? body['exitCode']
      : (typeof body['exit_code'] === 'number' ? body['exit_code'] : 0),
    stdout: typeof body['stdout'] === 'string' ? body['stdout'] : '',
    stderr: typeof body['stderr'] === 'string' ? body['stderr'] : '',
    timedOut: body['timedOut'] === true || body['timed_out'] === true,
    aborted: false,
    durationMs: Date.now() - startedAt,
  };
}

export class ModalSandboxProvider implements RemoteSandboxProvider {
  readonly kind = 'modal' as const;
  private readonly baseUrl: string;
  private readonly secrets: RemoteSandboxSecretsPort;
  private readonly fetchImpl: PinnedHttpsFetchImpl | undefined;
  private readonly dnsLookupFn: DnsLookupFn | undefined;

  constructor(options: CloudSandboxProviderOptions) {
    this.baseUrl = assertSafePublicHttpsUrl(options.baseUrl ?? 'https://api.modal.com').toString().replace(/\/+$/, '');
    this.secrets = options.secrets;
    this.fetchImpl = options.fetchImpl;
    this.dnsLookupFn = options.dnsLookupFn;
  }

  private authHeaders(): Record<string, string> {
    const tokenId = this.secrets.get('MODAL_TOKEN_ID')?.trim();
    const tokenSecret = this.secrets.get('MODAL_TOKEN_SECRET')?.trim();
    if (!tokenId || !tokenSecret) {
      throw new Error('Modal sandbox requires MODAL_TOKEN_ID and MODAL_TOKEN_SECRET in vault');
    }
    return {
      'Modal-Key': tokenId,
      'Modal-Secret': tokenSecret,
    };
  }

  async createSession(options: RemoteSandboxSessionOptions): Promise<RemoteSandboxSessionHandle> {
    const isolateNetwork = options.isolateNetwork ?? true;
    const res = await cloudPinnedJsonRequest(`${this.baseUrl}/v1/sandboxes`, {
      method: 'POST',
      headers: this.authHeaders(),
      body: {
        image: options.image ?? 'debian:bookworm-slim',
        block_network: isolateNetwork,
        ...(options.resourceLimits?.maxMemoryBytes ? { memory_mb: Math.ceil(options.resourceLimits.maxMemoryBytes / (1024 * 1024)) } : {}),
      },
      signal: options.signal,
      fetchImpl: this.fetchImpl,
      dnsLookupFn: this.dnsLookupFn,
    });
    if (!res.ok) {
      throw new Error(`Modal createSession failed (HTTP ${res.status})`);
    }
    const id = typeof res.body['sandbox_id'] === 'string'
      ? res.body['sandbox_id']
      : (typeof res.body['id'] === 'string' ? res.body['id'] : `modal_${randomUUID().slice(0, 12)}`);
    return { id, kind: this.kind, isolateNetwork, createdAt: Date.now() };
  }

  async exec(
    sessionId: string,
    argv: readonly string[],
    options?: RemoteSandboxExecOptions,
  ): Promise<RemoteSandboxExecResult> {
    if (argv.length === 0 || !argv[0]?.trim()) {
      throw new Error('ModalSandboxProvider.exec requires non-empty argv');
    }
    const startedAt = Date.now();
    const safeId = assertSafeContainerId(sessionId);
    const res = await cloudPinnedJsonRequest(`${this.baseUrl}/v1/sandboxes/${encodeURIComponent(safeId)}/exec`, {
      method: 'POST',
      headers: this.authHeaders(),
      body: {
        argv: [...argv],
        ...(options?.cwd ? { cwd: options.cwd } : {}),
        ...(options?.timeoutMs ? { timeout_ms: options.timeoutMs } : {}),
      },
      signal: options?.signal,
      fetchImpl: this.fetchImpl,
      dnsLookupFn: this.dnsLookupFn,
    });
    if (!res.ok) {
      throw new Error(`Modal exec failed (HTTP ${res.status})`);
    }
    return readExecResultFromBody(res.body, startedAt);
  }

  async destroySession(sessionId: string): Promise<void> {
    const safeId = assertSafeContainerId(sessionId);
    await cloudPinnedJsonRequest(`${this.baseUrl}/v1/sandboxes/${encodeURIComponent(safeId)}`, {
      method: 'DELETE',
      headers: this.authHeaders(),
      fetchImpl: this.fetchImpl,
      dnsLookupFn: this.dnsLookupFn,
    });
  }

  async healthCheck(signal?: AbortSignal): Promise<RemoteSandboxHealthResult> {
    try {
      const res = await cloudPinnedJsonRequest(`${this.baseUrl}/v1/health`, {
        method: 'GET',
        headers: this.authHeaders(),
        signal,
        fetchImpl: this.fetchImpl,
        dnsLookupFn: this.dnsLookupFn,
      });
      return { ok: res.ok, kind: this.kind, detail: `HTTP ${res.status}` };
    } catch (err) {
      return { ok: false, kind: this.kind, detail: err instanceof Error ? err.message : String(err) };
    }
  }
}

export class DaytonaSandboxProvider implements RemoteSandboxProvider {
  readonly kind = 'daytona' as const;
  private readonly baseUrl: string;
  private readonly secrets: RemoteSandboxSecretsPort;
  private readonly fetchImpl: PinnedHttpsFetchImpl | undefined;
  private readonly dnsLookupFn: DnsLookupFn | undefined;

  constructor(options: CloudSandboxProviderOptions) {
    this.baseUrl = assertSafePublicHttpsUrl(options.baseUrl ?? 'https://app.daytona.io/api').toString().replace(/\/+$/, '');
    this.secrets = options.secrets;
    this.fetchImpl = options.fetchImpl;
    this.dnsLookupFn = options.dnsLookupFn;
  }

  private authHeaders(): Record<string, string> {
    const apiKey = this.secrets.get('DAYTONA_API_KEY')?.trim();
    if (!apiKey) {
      throw new Error('Daytona sandbox requires DAYTONA_API_KEY in vault');
    }
    return { Authorization: `Bearer ${apiKey}` };
  }

  async createSession(options: RemoteSandboxSessionOptions): Promise<RemoteSandboxSessionHandle> {
    const isolateNetwork = options.isolateNetwork ?? true;
    const res = await cloudPinnedJsonRequest(`${this.baseUrl}/sandbox`, {
      method: 'POST',
      headers: this.authHeaders(),
      body: {
        image: options.image ?? 'daytonaio/sandbox:latest',
        networkBlockAll: isolateNetwork,
      },
      signal: options.signal,
      fetchImpl: this.fetchImpl,
      dnsLookupFn: this.dnsLookupFn,
    });
    if (!res.ok) {
      throw new Error(`Daytona createSession failed (HTTP ${res.status})`);
    }
    const id = typeof res.body['id'] === 'string' ? res.body['id'] : `daytona_${randomUUID().slice(0, 12)}`;
    return { id, kind: this.kind, isolateNetwork, createdAt: Date.now() };
  }

  async exec(
    sessionId: string,
    argv: readonly string[],
    options?: RemoteSandboxExecOptions,
  ): Promise<RemoteSandboxExecResult> {
    if (argv.length === 0 || !argv[0]?.trim()) {
      throw new Error('DaytonaSandboxProvider.exec requires non-empty argv');
    }
    const startedAt = Date.now();
    const safeId = assertSafeContainerId(sessionId);
    const res = await cloudPinnedJsonRequest(`${this.baseUrl}/sandbox/${encodeURIComponent(safeId)}/process/execute`, {
      method: 'POST',
      headers: this.authHeaders(),
      body: {
        argv: [...argv],
        ...(options?.cwd ? { cwd: options.cwd } : {}),
        ...(options?.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
      },
      signal: options?.signal,
      fetchImpl: this.fetchImpl,
      dnsLookupFn: this.dnsLookupFn,
    });
    if (!res.ok) {
      throw new Error(`Daytona exec failed (HTTP ${res.status})`);
    }
    return readExecResultFromBody(res.body, startedAt);
  }

  async destroySession(sessionId: string): Promise<void> {
    const safeId = assertSafeContainerId(sessionId);
    await cloudPinnedJsonRequest(`${this.baseUrl}/sandbox/${encodeURIComponent(safeId)}`, {
      method: 'DELETE',
      headers: this.authHeaders(),
      fetchImpl: this.fetchImpl,
      dnsLookupFn: this.dnsLookupFn,
    });
  }

  async healthCheck(signal?: AbortSignal): Promise<RemoteSandboxHealthResult> {
    try {
      const res = await cloudPinnedJsonRequest(`${this.baseUrl}/health`, {
        method: 'GET',
        headers: this.authHeaders(),
        signal,
        fetchImpl: this.fetchImpl,
        dnsLookupFn: this.dnsLookupFn,
      });
      return { ok: res.ok, kind: this.kind, detail: `HTTP ${res.status}` };
    } catch (err) {
      return { ok: false, kind: this.kind, detail: err instanceof Error ? err.message : String(err) };
    }
  }
}

export class VercelSandboxProvider implements RemoteSandboxProvider {
  readonly kind = 'vercel' as const;
  private readonly baseUrl: string;
  private readonly secrets: RemoteSandboxSecretsPort;
  private readonly fetchImpl: PinnedHttpsFetchImpl | undefined;
  private readonly dnsLookupFn: DnsLookupFn | undefined;

  constructor(options: CloudSandboxProviderOptions) {
    this.baseUrl = assertSafePublicHttpsUrl(options.baseUrl ?? 'https://api.vercel.com').toString().replace(/\/+$/, '');
    this.secrets = options.secrets;
    this.fetchImpl = options.fetchImpl;
    this.dnsLookupFn = options.dnsLookupFn;
  }

  private authHeaders(): Record<string, string> {
    const token = this.secrets.get('VERCEL_TOKEN')?.trim();
    if (!token) {
      throw new Error('Vercel sandbox requires VERCEL_TOKEN in vault');
    }
    return { Authorization: `Bearer ${token}` };
  }

  async createSession(options: RemoteSandboxSessionOptions): Promise<RemoteSandboxSessionHandle> {
    const isolateNetwork = options.isolateNetwork ?? true;
    const res = await cloudPinnedJsonRequest(`${this.baseUrl}/v1/sandboxes`, {
      method: 'POST',
      headers: this.authHeaders(),
      body: {
        runtime: options.image ?? 'node22',
        networkPolicy: isolateNetwork ? 'deny-all' : 'allow-public',
      },
      signal: options.signal,
      fetchImpl: this.fetchImpl,
      dnsLookupFn: this.dnsLookupFn,
    });
    if (!res.ok) {
      throw new Error(`Vercel createSession failed (HTTP ${res.status})`);
    }
    const id = typeof res.body['id'] === 'string' ? res.body['id'] : `vercel_${randomUUID().slice(0, 12)}`;
    return { id, kind: this.kind, isolateNetwork, createdAt: Date.now() };
  }

  async exec(
    sessionId: string,
    argv: readonly string[],
    options?: RemoteSandboxExecOptions,
  ): Promise<RemoteSandboxExecResult> {
    if (argv.length === 0 || !argv[0]?.trim()) {
      throw new Error('VercelSandboxProvider.exec requires non-empty argv');
    }
    const startedAt = Date.now();
    const safeId = assertSafeContainerId(sessionId);
    const res = await cloudPinnedJsonRequest(`${this.baseUrl}/v1/sandboxes/${encodeURIComponent(safeId)}/commands`, {
      method: 'POST',
      headers: this.authHeaders(),
      body: {
        cmd: argv[0],
        args: argv.slice(1),
        ...(options?.cwd ? { cwd: options.cwd } : {}),
      },
      signal: options?.signal,
      fetchImpl: this.fetchImpl,
      dnsLookupFn: this.dnsLookupFn,
    });
    if (!res.ok) {
      throw new Error(`Vercel exec failed (HTTP ${res.status})`);
    }
    return readExecResultFromBody(res.body, startedAt);
  }

  async destroySession(sessionId: string): Promise<void> {
    const safeId = assertSafeContainerId(sessionId);
    await cloudPinnedJsonRequest(`${this.baseUrl}/v1/sandboxes/${encodeURIComponent(safeId)}`, {
      method: 'DELETE',
      headers: this.authHeaders(),
      fetchImpl: this.fetchImpl,
      dnsLookupFn: this.dnsLookupFn,
    });
  }

  async healthCheck(signal?: AbortSignal): Promise<RemoteSandboxHealthResult> {
    try {
      const res = await cloudPinnedJsonRequest(`${this.baseUrl}/v1/sandboxes/health`, {
        method: 'GET',
        headers: this.authHeaders(),
        signal,
        fetchImpl: this.fetchImpl,
        dnsLookupFn: this.dnsLookupFn,
      });
      return { ok: res.ok, kind: this.kind, detail: `HTTP ${res.status}` };
    } catch (err) {
      return { ok: false, kind: this.kind, detail: err instanceof Error ? err.message : String(err) };
    }
  }
}
