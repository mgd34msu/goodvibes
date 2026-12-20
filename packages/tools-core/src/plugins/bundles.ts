import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { isIP } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import {
  assertSafePublicHttpsUrl,
  pinnedHttpRequestAnyAddress,
  resolveSafePublicDestination,
  resolveSafeServiceDestination,
  spawnContainedProcess,
  type DnsLookupFn,
  type ResolvedDestination,
} from '@goodvibes/sandbox';
import {
  isHighRiskCapability,
  isPluginCapability,
  PLUGIN_NAME_RE,
  PluginTrustStore,
  readRegularFileNoFollow,
  type PluginCapability,
  type PluginTrustTier,
  resolveCapabilityManifest,
} from './trust.ts';

/**
 * Signed/SHA-256 pinned capability bundles, safe USTAR tar unpacker, quarantine planner,
 * runtime bundle capability guard, and governed marketplace index parser, lifted from
 * `main@0793f5bee:platform/runtime/ecosystem/bundle-*.ts` & `marketplace-index.ts`.
 */

export const MAX_BUNDLE_BYTES = 64 * 1024 * 1024;
export const MAX_BUNDLE_ENTRIES = 4_096;
export const MAX_MARKETPLACE_INDEX_BYTES = 4 * 1024 * 1024;
export const BUNDLE_FETCH_TIMEOUT_MS = 60_000;
export const MAX_BUNDLE_REDIRECTS = 5;
export const RESERVED_GRANT_FILENAME = '.bundle-grant.json';
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export type BundleKind = 'plugin' | 'skill' | 'hook-pack' | 'policy-pack';
const ALLOWED_BUNDLE_KINDS = new Set<string>(['plugin', 'skill', 'hook-pack', 'policy-pack']);

export interface BundleCapabilities {
  readonly runtime: readonly PluginCapability[];
  readonly tools: readonly string[];
  readonly hooks: readonly string[];
  readonly configDomains: readonly string[];
  readonly channels: readonly string[];
}

export interface BundleManifestV1 {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly kind: BundleKind;
  readonly author: string;
  readonly minRuntimeVersion?: string | undefined;
  readonly entry?: string | undefined;
  readonly main?: string | undefined;
  readonly capabilities: BundleCapabilities;
}

export interface PinnedBundleSource {
  readonly kind: 'file' | 'url' | 'git';
  readonly location: string;
  readonly sha256: string;
  readonly ref?: string | undefined;
}

export class BundlePinRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BundlePinRefusal';
  }
}

export class BundleCapabilityViolation extends Error {
  readonly bundleId: string;
  readonly surface: string;
  readonly target: string;

  constructor(bundleId: string, surface: string, target: string) {
    super(`Bundle "${bundleId}" is not granted ${surface} capability for "${target}"`);
    this.name = 'BundleCapabilityViolation';
    this.bundleId = bundleId;
    this.surface = surface;
    this.target = target;
  }
}

export function sanitizeDisplayText(text: string): string {
  // Strip ANSI escape sequences and Unicode bidi/control spoofing characters
  return text
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '');
}

export function validateBundleManifest(
  raw: unknown,
): { readonly ok: true; readonly manifest: BundleManifestV1 } | { readonly ok: false; readonly errors: readonly string[] } {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['Bundle manifest must be a JSON object.'] };
  }
  const rec = raw as Record<string, unknown>;
  if (rec['schemaVersion'] !== 1) errors.push('Bundle manifest "schemaVersion" must be 1.');
  const id = typeof rec['id'] === 'string' ? rec['id'].trim() : '';
  if (!PLUGIN_NAME_RE.test(id)) errors.push('Bundle "id" must match /^[a-z0-9][a-z0-9-]*$/.');
  const name = typeof rec['name'] === 'string' ? rec['name'].trim() : '';
  if (!name) errors.push('Bundle "name" must be a non-empty string.');
  const version = typeof rec['version'] === 'string' ? rec['version'].trim() : '';
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)) {
    errors.push('Bundle "version" must be a valid semver string.');
  }
  const description = typeof rec['description'] === 'string' ? rec['description'].trim() : '';
  if (!description) errors.push('Bundle "description" must be a non-empty string.');
  const kind = typeof rec['kind'] === 'string' ? rec['kind'].trim() : '';
  if (!ALLOWED_BUNDLE_KINDS.has(kind)) {
    errors.push(`Bundle "kind" must be one of plugin | skill | hook-pack | policy-pack (got "${kind}").`);
  }
  const author = typeof rec['author'] === 'string' ? rec['author'].trim() : '';
  if (!author) errors.push('Bundle "author" must be a non-empty string.');

  const capsRaw = rec['capabilities'];
  const runtime: PluginCapability[] = [];
  const tools: string[] = [];
  const hooks: string[] = [];
  const configDomains: string[] = [];
  const channels: string[] = [];

  if (!capsRaw || typeof capsRaw !== 'object' || Array.isArray(capsRaw)) {
    errors.push('Bundle "capabilities" object is required.');
  } else {
    const c = capsRaw as Record<string, unknown>;
    const readStrArr = (key: string, dest: string[]): void => {
      if (c[key] === undefined) return;
      if (!Array.isArray(c[key])) {
        errors.push(`capabilities.${key} must be an array of strings.`);
        return;
      }
      for (const item of c[key] as unknown[]) {
        if (typeof item !== 'string' || !item.trim()) {
          errors.push(`capabilities.${key} contains invalid non-string entry.`);
        } else {
          dest.push(item.trim());
        }
      }
    };
    if (c['runtime'] !== undefined) {
      if (!Array.isArray(c['runtime'])) {
        errors.push('capabilities.runtime must be an array.');
      } else {
        for (const item of c['runtime'] as unknown[]) {
          if (typeof item !== 'string' || !isPluginCapability(item)) {
            errors.push(`Unknown runtime capability "${String(item)}" in bundle manifest.`);
          } else {
            runtime.push(item);
          }
        }
      }
    }
    readStrArr('tools', tools);
    readStrArr('hooks', hooks);
    readStrArr('configDomains', configDomains);
    readStrArr('channels', channels);
  }

  if (rec['entry'] !== undefined && (typeof rec['entry'] !== 'string' || !rec['entry'].trim())) {
    errors.push('Bundle "entry" must be a non-empty string when specified.');
  }
  if (rec['main'] !== undefined && (typeof rec['main'] !== 'string' || !rec['main'].trim())) {
    errors.push('Bundle "main" must be a non-empty string when specified.');
  }

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    manifest: {
      schemaVersion: 1,
      id,
      name,
      version,
      description,
      kind: kind as BundleKind,
      author,
      ...(typeof rec['minRuntimeVersion'] === 'string' ? { minRuntimeVersion: rec['minRuntimeVersion'] } : {}),
      ...(typeof rec['entry'] === 'string' ? { entry: rec['entry'].trim() } : {}),
      ...(typeof rec['main'] === 'string' ? { main: rec['main'].trim() } : {}),
      capabilities: { runtime, tools, hooks, configDomains, channels },
    },
  };
}

export interface BundleCapabilityGuard {
  readonly bundleId: string;
  readonly granted: BundleCapabilities;
  allows(surface: 'runtime' | 'tools' | 'hooks' | 'configDomains' | 'channels', target: string): boolean;
  enforce(surface: 'runtime' | 'tools' | 'hooks' | 'configDomains' | 'channels', target: string): void;
}

export function createBundleCapabilityGuard(bundleId: string, granted: BundleCapabilities): BundleCapabilityGuard {
  const sets = {
    runtime: new Set<string>(granted.runtime),
    tools: new Set<string>(granted.tools),
    hooks: new Set<string>(granted.hooks),
    configDomains: new Set<string>(granted.configDomains),
    channels: new Set<string>(granted.channels),
  };
  return {
    bundleId,
    granted,
    allows(surface, target) {
      return sets[surface].has(target);
    },
    enforce(surface, target) {
      if (!sets[surface].has(target)) {
        throw new BundleCapabilityViolation(bundleId, surface, target);
      }
    },
  };
}

export function enforceBundleCapability(
  guard: BundleCapabilityGuard,
  surface: 'runtime' | 'tools' | 'hooks' | 'configDomains' | 'channels',
  target: string,
): void {
  guard.enforce(surface, target);
}

export interface BundleActivationPlan {
  readonly manifest: BundleManifestV1;
  readonly trustTier: PluginTrustTier;
  readonly activeCapabilities: BundleCapabilities;
  readonly quarantine: {
    readonly required: boolean;
    readonly revokedCapabilities: readonly PluginCapability[];
    readonly reason?: string | undefined;
  };
}

export function planBundleActivation(
  manifest: BundleManifestV1,
  opts?: { readonly trustTier?: PluginTrustTier | undefined },
): BundleActivationPlan {
  const trustTier: PluginTrustTier = opts?.trustTier ?? 'untrusted';
  const resolved = resolveCapabilityManifest(manifest.capabilities.runtime, trustTier);
  const quarantined = resolved.highRiskWithheld.length > 0;
  return {
    manifest,
    trustTier,
    activeCapabilities: {
      runtime: resolved.granted,
      tools: resolved.granted.includes('register.tool') ? manifest.capabilities.tools : [],
      hooks: resolved.granted.includes('register.hook') ? manifest.capabilities.hooks : [],
      configDomains: manifest.capabilities.configDomains,
      channels: resolved.granted.includes('register.channel') ? manifest.capabilities.channels : [],
    },
    quarantine: {
      required: quarantined,
      revokedCapabilities: resolved.withheld,
      ...(quarantined
        ? {
            reason: `Bundle "${manifest.id}" requests high-risk capabilities (${resolved.highRiskWithheld.join(', ')}) unavailable at trust tier "${trustTier}".`,
          }
        : {}),
    },
  };
}

async function readBoundedBytes(resp: Response, maxBytes: number): Promise<Uint8Array> {
  const lenHeader = resp.headers.get('content-length');
  if (lenHeader && Number(lenHeader) > maxBytes) {
    throw new BundlePinRefusal(`Bundle download exceeded ${maxBytes} byte cap`);
  }
  if (!resp.body) {
    const ab = await resp.arrayBuffer();
    if (ab.byteLength > maxBytes) throw new BundlePinRefusal(`Bundle download exceeded ${maxBytes} byte cap`);
    return new Uint8Array(ab);
  }
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new BundlePinRefusal(`Bundle download exceeded ${maxBytes} byte cap`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

/**
 * Fetch bundle bytes from `file`, `url`, or `git` and verify exact 64-hex SHA-256 pin BEFORE returning bytes.
 * No bypass flag exists; any missing or mismatched pin throws `BundlePinRefusal`.
 */
const LOOPBACK_BUNDLE_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

async function resolveBundleRemoteDestination(
  rawUrl: string,
  allowLocalhostUrl: boolean,
  allowQuery: boolean,
  options?: {
    readonly useRealTransport: boolean;
    readonly dnsLookupFn?: DnsLookupFn | undefined;
  },
): Promise<ResolvedDestination> {
  const trimmed = rawUrl.trim();
  const parsed = new URL(trimmed);
  if (parsed.username || parsed.password) {
    throw new BundlePinRefusal('Embedded credentials are not allowed in bundle URL.');
  }
  if (!allowQuery && (parsed.search || parsed.hash)) {
    throw new BundlePinRefusal('Query parameters and fragments are not allowed in git bundle URL.');
  }
  const host = parsed.hostname.toLowerCase();
  if (allowLocalhostUrl && LOOPBACK_BUNDLE_HOSTS.has(host)) {
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new BundlePinRefusal(`Unsupported loopback bundle URL scheme: ${parsed.protocol}`);
    }
    return resolveSafeServiceDestination(trimmed, 'bundle URL', {
      allowQuery,
      preserveTrailingSlash: true,
      ...(options?.dnsLookupFn ? { dnsLookupFn: options.dnsLookupFn } : {}),
    });
  }
  if (!options?.useRealTransport && !options?.dnsLookupFn) {
    return { url: assertSafePublicHttpsUrl(trimmed), addresses: [] };
  }
  // Public hosts MUST use HTTPS and pass full SSRF + DNS resolution validation (blocking RFC1918, loopback, metadata)
  return resolveSafePublicDestination(trimmed, options?.dnsLookupFn, { requireHttps: true });
}

export async function fetchAndVerifyBundle(
  source: PinnedBundleSource,
  opts?: {
    readonly fetchImpl?: typeof fetch | undefined;
    readonly dnsLookupFn?: DnsLookupFn | undefined;
    readonly allowLocalhostUrl?: boolean | undefined;
    readonly cwd?: string | undefined;
  },
): Promise<{ readonly bytes: Uint8Array; readonly sha256: string }> {
  const expected = source.sha256.trim().toLowerCase();
  if (!SHA256_HEX_RE.test(expected)) {
    throw new BundlePinRefusal('A 64-character lowercase hexadecimal --sha256 pin is required for all bundle installs.');
  }

  let bytes: Uint8Array;
  if (source.kind === 'file') {
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0);
    const fd = openSync(source.location, flags);
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) throw new BundlePinRefusal(`Bundle file "${source.location}" is not a regular file.`);
      if (st.size > MAX_BUNDLE_BYTES) throw new BundlePinRefusal(`Bundle file exceeds ${MAX_BUNDLE_BYTES} byte limit.`);
      bytes = new Uint8Array(readFileSync(fd));
      if (bytes.byteLength > MAX_BUNDLE_BYTES) {
        throw new BundlePinRefusal(`Bundle file exceeds ${MAX_BUNDLE_BYTES} byte limit.`);
      }
    } finally {
      closeSync(fd);
    }
  } else if (source.kind === 'url') {
    const fetcher = opts?.fetchImpl ?? fetch;
    const useRealTransport = fetcher === fetch;
    let currentUrl = source.location;
    let resp: Response | undefined;
    // Only allow loopback destinations if the initial URL itself was loopback (never public -> loopback redirect)
    let allowLoopback = opts?.allowLocalhostUrl === true;
    for (let hop = 0; hop <= MAX_BUNDLE_REDIRECTS; hop += 1) {
      const dest = await resolveBundleRemoteDestination(currentUrl, allowLoopback, true, {
        useRealTransport,
        dnsLookupFn: opts?.dnsLookupFn,
      });
      if (!LOOPBACK_BUNDLE_HOSTS.has(dest.url.hostname.toLowerCase())) {
        allowLoopback = false;
      }
      const signal = AbortSignal.timeout(BUNDLE_FETCH_TIMEOUT_MS);
      resp = useRealTransport
        ? await pinnedHttpRequestAnyAddress(dest.url, dest.addresses, {
            method: 'GET',
            signal,
          })
        : await fetcher(dest.url.toString(), {
            method: 'GET',
            redirect: 'manual',
            signal,
          });
      if (resp.status >= 300 && resp.status < 400) {
        const loc = resp.headers.get('location');
        await resp.body?.cancel().catch(() => {});
        if (!loc || hop === MAX_BUNDLE_REDIRECTS) {
          throw new BundlePinRefusal(`Bundle URL redirect refused or exceeded ${MAX_BUNDLE_REDIRECTS} hops.`);
        }
        currentUrl = new URL(loc, dest.url).toString();
        continue;
      }
      break;
    }
    if (!resp || !resp.ok) {
      await resp?.body?.cancel().catch(() => {});
      throw new BundlePinRefusal(`Failed to fetch bundle URL "${source.location}": HTTP ${resp?.status ?? 0}`);
    }
    bytes = await readBoundedBytes(resp, MAX_BUNDLE_BYTES);
  } else {
    const ref = source.ref?.trim() ?? '';
    if (!ref || ref.startsWith('-') || /[\s\0]/.test(ref)) {
      throw new BundlePinRefusal('Git bundle source requires a safe non-empty --ref (commit/tag/branch).');
    }
    const validatedGitDest = await resolveBundleRemoteDestination(source.location, opts?.allowLocalhostUrl === true, false, {
      useRealTransport: true,
      dnsLookupFn: opts?.dnsLookupFn,
    });
    const validatedGitUrl = validatedGitDest.url.toString();
    const gitUrlParsed = validatedGitDest.url;
    const bareHost = gitUrlParsed.hostname.replace(/^\[|\]$/g, '');
    const gitPort = gitUrlParsed.port || (gitUrlParsed.protocol === 'https:' ? '443' : '80');
    const gitAllowProtocol =
      opts?.allowLocalhostUrl === true && gitUrlParsed.protocol === 'http:' && LOOPBACK_BUNDLE_HOSTS.has(gitUrlParsed.hostname.toLowerCase())
        ? 'http:https'
        : 'https';
    const gitArgs: string[] = [
      'git',
      '-c', 'http.followRedirects=false',
      '-c', 'credential.helper=',
      '-c', 'http.proxy=',
      '-c', 'http.extraHeader=',
      '-c', 'core.sshCommand=false',
      '-c', 'http.curloptResolve=',
    ];
    if (isIP(bareHost) === 0) {
      if (validatedGitDest.addresses.length === 0) {
        throw new BundlePinRefusal(`Unable to resolve pinned IP address for git bundle host "${bareHost}".`);
      }
      const formattedAddrs = validatedGitDest.addresses
        .map((ip) => (ip.includes(':') && !ip.startsWith('[') ? `[${ip}]` : ip))
        .join(',');
      gitArgs.push('-c', `http.curloptResolve=+${bareHost}:${gitPort}:${formattedAddrs}`);
    }
    gitArgs.push('archive', '--format=tar', `--remote=${validatedGitUrl}`, '--', ref);

    const tmpDir = mkdtempSync(join(tmpdir(), 'gv-git-bundle-'));
    try {
      const proc = spawnContainedProcess(gitArgs, {
        cwd: tmpDir,
        sandboxPolicy: 'host',
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
        env: {
          ...process.env,
          GIT_ALLOW_PROTOCOL: gitAllowProtocol,
          GIT_TERMINAL_PROMPT: '0',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
        },
        allowDangerousEnvKeys: ['GIT_CONFIG_GLOBAL'],
      });
      let timedOut = false;
      let exceededCap = false;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const terminateProc = (): void => {
        try { proc.kill('SIGTERM'); } catch { /* ignore */ }
        if (!killTimer) {
          killTimer = setTimeout(() => {
            try { proc.kill('SIGKILL'); } catch { /* ignore */ }
          }, 1_500);
          (killTimer as unknown as { unref?: () => void }).unref?.();
        }
      };
      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        terminateProc();
      }, BUNDLE_FETCH_TIMEOUT_MS);
      (timeoutTimer as unknown as { unref?: () => void }).unref?.();

      const readBoundedStream = async (
        stream: ReadableStream<Uint8Array> | undefined,
        cap: number,
        onOverflow: () => void,
      ): Promise<Uint8Array> => {
        if (!stream) return new Uint8Array(0);
        const reader = stream.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            if (total + value.byteLength > cap) {
              onOverflow();
              await reader.cancel().catch(() => {});
              break;
            }
            chunks.push(value);
            total += value.byteLength;
          }
        } catch {
          // stream aborted/terminated
        } finally {
          reader.releaseLock();
        }
        const out = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) {
          out.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return out;
      };

      try {
        const [stdoutBytes, stderrBytes, exitCode] = await Promise.all([
          readBoundedStream(proc.stdout, MAX_BUNDLE_BYTES, () => {
            exceededCap = true;
            terminateProc();
          }),
          readBoundedStream(proc.stderr, 64 * 1024, () => {
            // drop excess stderr without killing process
          }),
          proc.exited,
        ]);
        if (exceededCap) {
          throw new BundlePinRefusal(`Git bundle archive exceeded ${MAX_BUNDLE_BYTES} byte limit.`);
        }
        if (timedOut) {
          throw new BundlePinRefusal(`git archive timed out after ${BUNDLE_FETCH_TIMEOUT_MS}ms.`);
        }
        if (exitCode !== 0) {
          const stderrText = new TextDecoder('utf-8').decode(stderrBytes).trim();
          throw new BundlePinRefusal(`git archive failed (exit ${exitCode}): ${stderrText}`);
        }
        bytes = stdoutBytes;
      } finally {
        clearTimeout(timeoutTimer);
        if (killTimer) clearTimeout(killTimer);
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== expected) {
    throw new BundlePinRefusal(
      `Bundle SHA-256 pin mismatch: expected ${expected}, got ${actual}. Refusing to unpack unverified bundle.`,
    );
  }
  return { bytes, sha256: actual };
}

function readTarString(block: Uint8Array, offset: number, length: number): string {
  let end = offset;
  const max = offset + length;
  while (end < max && block[end] !== 0) end += 1;
  return new TextDecoder('utf-8').decode(block.subarray(offset, end));
}

function readTarOctal(block: Uint8Array, offset: number, length: number): number {
  const raw = readTarString(block, offset, length).trim();
  if (!raw) return 0;
  if (!/^[0-7]+$/.test(raw)) {
    throw new Error(`Invalid tar octal field: "${raw}"`);
  }
  return Number.parseInt(raw, 8);
}

function verifyTarChecksum(block: Uint8Array): boolean {
  const stored = readTarOctal(block, 148, 8);
  let sum = 0;
  for (let i = 0; i < 512; i += 1) {
    sum += i >= 148 && i < 156 ? 32 : block[i]!;
  }
  return sum === stored;
}

function parsePaxRecords(data: Uint8Array): Record<string, string> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  let pos = 0;
  while (pos < data.byteLength) {
    let sp = -1;
    for (let i = pos; i < data.byteLength; i += 1) {
      if (data[i] === 0x20) {
        sp = i;
        break;
      }
    }
    if (sp === -1) throw new Error('Malformed PAX header record');
    const lenAscii = decoder.decode(data.subarray(pos, sp));
    if (!/^\d+$/.test(lenAscii)) throw new Error('Invalid PAX record length');
    const len = Number.parseInt(lenAscii, 10);
    if (!Number.isFinite(len) || len <= sp - pos + 1 || pos + len > data.byteLength) {
      throw new Error('Invalid PAX record length bounds');
    }
    const end = pos + len;
    if (data[end - 1] !== 0x0a) {
      throw new Error('PAX record missing trailing newline');
    }
    const payload = decoder.decode(data.subarray(sp + 1, end - 1));
    const eq = payload.indexOf('=');
    if (eq === -1) throw new Error('Malformed PAX key=value record');
    out[payload.slice(0, eq)] = payload.slice(eq + 1);
    pos = end;
  }
  return out;
}

function normalizeAndCheckArchivePath(rawPath: string, isDir: boolean): string {
  if (!rawPath || rawPath.includes('\0') || rawPath.includes('\\')) {
    throw new Error(`Unsafe archive entry path: "${rawPath}"`);
  }
  if (/^[A-Za-z]:/.test(rawPath) || rawPath.startsWith('/')) {
    throw new Error(`Refused absolute or drive-prefixed archive path: "${rawPath}"`);
  }
  if (!isDir && rawPath.endsWith('/')) {
    throw new Error(`Refused regular file archive entry ending with "/": "${rawPath}"`);
  }
  const stripped = rawPath.replace(/^(?:\.\/)+/, '').replace(/\/+$/, '');
  if (!stripped || stripped === '.') {
    if (isDir) return '';
    throw new Error(`Unsafe archive file path: "${rawPath}"`);
  }
  if (/^[A-Za-z]:/.test(stripped) || stripped.startsWith('/')) {
    throw new Error(`Refused absolute or drive-prefixed archive path: "${rawPath}"`);
  }
  const segments = stripped.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..') {
      throw new Error(`Refused path traversal in archive entry: "${rawPath}"`);
    }
    if (/^[A-Za-z]:/.test(seg)) {
      throw new Error(`Refused drive-prefixed path segment in archive entry: "${rawPath}"`);
    }
    if (seg.toLowerCase() === '.git') {
      throw new Error(`Refused ".git" path segment in archive entry: "${rawPath}"`);
    }
  }
  const normalized = posix.join(...segments);
  const lower = normalized.toLowerCase();
  const reservedLower = RESERVED_GRANT_FILENAME.toLowerCase();
  if (lower === reservedLower || lower.endsWith(`/${reservedLower}`)) {
    throw new Error(`Bundles may not ship reserved file "${RESERVED_GRANT_FILENAME}".`);
  }
  return normalized;
}

export interface UnpackedBundle {
  readonly manifest: BundleManifestV1;
  readonly files: ReadonlyMap<string, Uint8Array>;
}

/**
 * Unpack a USTAR tar bundle (or bare `goodvibes-bundle.json`) with fail-closed archive safety:
 * regular files + directories + safe PAX only; refuses symlinks, devices, `..`, absolute paths,
 * drive letters, backslashes, NUL bytes, duplicate entries, file/dir conflicts, and `.bundle-grant.json`.
 */
export function unpackBundleArchive(bytes: Uint8Array): UnpackedBundle {
  const isTar =
    bytes.byteLength >= 512 &&
    readTarString(bytes.subarray(0, 512), 257, 5) === 'ustar';

  if (!isTar) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder('utf-8').decode(bytes));
    } catch {
      throw new Error('Bundle payload is neither a valid USTAR tar archive nor a bare goodvibes-bundle.json.');
    }
    const validated = validateBundleManifest(parsed);
    if (!validated.ok) {
      throw new Error(`Invalid bundle manifest: ${validated.errors.join('; ')}`);
    }
    const files = new Map<string, Uint8Array>([['goodvibes-bundle.json', bytes]]);
    return { manifest: validated.manifest, files };
  }

  const files = new Map<string, Uint8Array>();
  const dirs = new Set<string>();
  const filesLower = new Set<string>();
  const dirsLower = new Set<string>();
  let offset = 0;
  let nextPaxPath: string | undefined;
  let hasPendingPax = false;
  let entryCount = 0;
  let sawZeroEof = false;

  while (offset + 512 <= bytes.byteLength) {
    const header = bytes.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) {
      if (hasPendingPax) {
        throw new Error('Dangling PAX extended header before end-of-archive.');
      }
      for (let i = offset + 512; i < bytes.byteLength; i += 1) {
        if (bytes[i] !== 0) {
          throw new Error('Refused trailing non-zero data after tar end-of-archive zero block.');
        }
      }
      sawZeroEof = true;
      break;
    }
    entryCount += 1;
    if (entryCount > MAX_BUNDLE_ENTRIES) {
      throw new Error(`Bundle archive exceeded maximum entry count (${MAX_BUNDLE_ENTRIES}).`);
    }
    if (!verifyTarChecksum(header)) {
      throw new Error(`Corrupt tar header checksum at offset ${offset}`);
    }
    const typeFlag = String.fromCharCode(header[156]!);
    const size = readTarOctal(header, 124, 12);
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > bytes.byteLength) {
      throw new Error('Truncated tar archive entry');
    }
    const payload = bytes.subarray(dataStart, dataEnd);
    const paddedSize = Math.ceil(size / 512) * 512;
    offset = dataStart + paddedSize;

    if (typeFlag === 'x' || typeFlag === 'g') {
      if (hasPendingPax) {
        throw new Error(
          typeFlag === 'x'
            ? 'Refused consecutive PAX extended headers without target entry.'
            : 'Refused global PAX header following a pending local PAX header.',
        );
      }
      const pax = parsePaxRecords(payload);
      if ('size' in pax || 'linkpath' in pax) {
        throw new Error('Refused PAX size/linkpath override in bundle archive.');
      }
      if (typeFlag === 'g' && 'path' in pax) {
        throw new Error('Refused global PAX path override in bundle archive.');
      }
      if (typeFlag === 'x') {
        hasPendingPax = true;
        if (typeof pax['path'] === 'string') {
          nextPaxPath = pax['path'];
        }
      }
      continue;
    }

    if (typeFlag !== '0' && typeFlag !== '\0' && typeFlag !== '5') {
      throw new Error(`Refused unsupported tar entry type "${typeFlag}" (symlinks/devices are forbidden).`);
    }

    const namePart = readTarString(header, 0, 100);
    const prefixPart = readTarString(header, 345, 155);
    const rawName = nextPaxPath ?? (prefixPart ? `${prefixPart}/${namePart}` : namePart);
    nextPaxPath = undefined;
    hasPendingPax = false;

    const isDir = typeFlag === '5';
    const relPath = normalizeAndCheckArchivePath(rawName, isDir);
    if (!relPath) continue;

    // Check parent prefixes do not collide with existing files for BOTH directory and file entries
    // (including case-insensitive collisions for APFS/NTFS safety)
    const parts = relPath.split('/');
    for (let i = 1; i < parts.length; i += 1) {
      const parent = parts.slice(0, i).join('/');
      const parentLower = parent.toLowerCase();
      if (files.has(parent) || filesLower.has(parentLower)) {
        throw new Error(`Archive parent path "${parent}" conflicts with file`);
      }
      dirs.add(parent);
      dirsLower.add(parentLower);
    }

    const relLower = relPath.toLowerCase();
    if (isDir) {
      if (files.has(relPath) || filesLower.has(relLower)) {
        throw new Error(`Archive file/directory conflict at "${relPath}"`);
      }
      dirs.add(relPath);
      dirsLower.add(relLower);
    } else {
      if (files.has(relPath) || filesLower.has(relLower)) {
        throw new Error(`Duplicate archive entry "${relPath}"`);
      }
      if (dirs.has(relPath) || dirsLower.has(relLower)) {
        throw new Error(`Archive directory/file conflict at "${relPath}"`);
      }
      files.set(relPath, new Uint8Array(payload));
      filesLower.add(relLower);
    }
  }

  if (hasPendingPax) {
    throw new Error('Dangling PAX extended header at end of bundle archive.');
  }
  if (!sawZeroEof && offset !== bytes.byteLength) {
    throw new Error('Truncated tar archive or trailing unaligned data at end of bundle archive.');
  }

  const manifestBytes = files.get('goodvibes-bundle.json');
  if (!manifestBytes) {
    throw new Error('Bundle archive missing required top-level "goodvibes-bundle.json".');
  }
  let manifestJson: unknown;
  try {
    manifestJson = JSON.parse(new TextDecoder('utf-8').decode(manifestBytes));
  } catch {
    throw new Error('Unparseable top-level "goodvibes-bundle.json".');
  }
  const validated = validateBundleManifest(manifestJson);
  if (!validated.ok) {
    throw new Error(`Invalid bundle manifest: ${validated.errors.join('; ')}`);
  }
  return { manifest: validated.manifest, files };
}

export interface InstalledBundleReceipt {
  readonly id: string;
  readonly kind: BundleKind;
  readonly name: string;
  readonly version: string;
  readonly sha256: string;
  readonly source: PinnedBundleSource;
  readonly installDir: string;
  readonly installedAt: string;
  readonly trustTier: PluginTrustTier;
  readonly quarantined: boolean;
  readonly grantedCapabilities: BundleCapabilities;
  readonly revokedCapabilities: readonly PluginCapability[];
}

function ensureConfinedRealDirectory(
  dirPath: string,
  label: string,
  expectedParentReal?: string,
): { readonly abs: string; readonly real: string } {
  const abs = resolve(dirPath);
  let lst: ReturnType<typeof lstatSync> | undefined;
  try {
    lst = lstatSync(abs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') throw err;
  }
  if (lst) {
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      throw new Error(`Refused symlinked or non-directory ${label}: "${abs}"`);
    }
  } else {
    mkdirSync(abs, { recursive: true, mode: 0o700 });
    const created = lstatSync(abs);
    if (created.isSymbolicLink() || !created.isDirectory()) {
      throw new Error(`Refused symlinked or non-directory ${label}: "${abs}"`);
    }
  }
  const real = realpathSync(abs);
  if (expectedParentReal !== undefined) {
    const rel = relative(expectedParentReal, real);
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || isAbsolute(rel)) {
      throw new Error(`Refused ${label} escaping "${expectedParentReal}": "${real}"`);
    }
  }
  return { abs, real };
}

export function installVerifiedBundle(params: {
  readonly unpacked: UnpackedBundle;
  readonly source: PinnedBundleSource;
  readonly sha256: string;
  readonly ecosystemDir: string;
  readonly trustTier?: PluginTrustTier | undefined;
}): InstalledBundleReceipt {
  const plan = planBundleActivation(params.unpacked.manifest, { trustTier: params.trustTier });
  const m = params.unpacked.manifest;
  if (typeof m.id !== 'string' || !PLUGIN_NAME_RE.test(m.id) || typeof m.kind !== 'string' || !ALLOWED_BUNDLE_KINDS.has(m.kind)) {
    throw new Error(`Refused to install bundle with invalid identity: "${String(m.kind)}:${String(m.id)}"`);
  }
  const ecosystemRoot = ensureConfinedRealDirectory(params.ecosystemDir, 'ecosystem directory');
  const bundlesRootDir = ensureConfinedRealDirectory(join(ecosystemRoot.abs, 'bundles'), 'bundles root', ecosystemRoot.real);
  const bundlesRoot = bundlesRootDir.abs;
  const installDir = join(bundlesRoot, `${m.kind}-${m.id}`);
  const stageDir = join(bundlesRoot, `.staging-${m.kind}-${m.id}-${randomUUID().slice(0, 12)}`);
  const backupDir = join(bundlesRoot, `.backup-${m.kind}-${m.id}-${randomUUID().slice(0, 12)}`);

  let existingInstallLst: ReturnType<typeof lstatSync> | undefined;
  try {
    existingInstallLst = lstatSync(installDir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') throw err;
  }
  if (existingInstallLst && (existingInstallLst.isSymbolicLink() || !existingInstallLst.isDirectory())) {
    throw new Error(`Refused to overwrite symlinked or non-directory bundle install path: "${installDir}"`);
  }

  mkdirSync(stageDir, { recursive: true, mode: 0o700 });
  const stageRoot = resolve(stageDir);
  try {
    for (const [relPath, content] of params.unpacked.files.entries()) {
      const dest = resolve(stageRoot, relPath);
      const rel = relative(stageRoot, dest);
      if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || isAbsolute(rel)) {
        throw new Error(`Refused bundle file escaping staging directory: "${relPath}"`);
      }
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      writeFileSync(dest, content);
    }

    // Persist authoritative runtime capability grant inside staged bundle directory BEFORE atomic swap
    writeFileSync(
      join(stageDir, RESERVED_GRANT_FILENAME),
      `${JSON.stringify(
        {
          bundleId: m.id,
          trustTier: plan.trustTier,
          quarantined: plan.quarantine.required,
          granted: plan.activeCapabilities,
          revoked: plan.quarantine.revokedCapabilities,
        },
        null,
        2,
      )}\n`,
      { mode: 0o600 },
    );

    // Prepare & validate the bundle receipt BEFORE swapping installDir so a validation failure
    // or disk I/O error (ENOSPC/EACCES) never destroys the prior working install or leaves a
    // bundle on disk without a matching receipt.
    const receipt: InstalledBundleReceipt = {
      id: m.id,
      kind: m.kind,
      name: m.name,
      version: m.version,
      sha256: params.sha256,
      source: params.source,
      installDir,
      installedAt: new Date().toISOString(),
      trustTier: plan.trustTier,
      quarantined: plan.quarantine.required,
      grantedCapabilities: plan.activeCapabilities,
      revokedCapabilities: plan.quarantine.revokedCapabilities,
    };
    const receiptsDir = ensureConfinedRealDirectory(
      join(ecosystemRoot.abs, 'installed'),
      'bundle receipts directory',
      ecosystemRoot.real,
    ).abs;
    const receiptPath = join(receiptsDir, `${m.kind}-${m.id}.json`);
    let existingReceiptLst: ReturnType<typeof lstatSync> | undefined;
    try {
      existingReceiptLst = lstatSync(receiptPath);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') throw err;
    }
    if (existingReceiptLst && (existingReceiptLst.isSymbolicLink() || !existingReceiptLst.isFile())) {
      throw new Error(`Refused to overwrite symlinked or non-regular bundle receipt: "${receiptPath}"`);
    }
    const receiptTmp = `${receiptPath}.tmp.${process.pid}.${randomUUID()}`;
    writeFileSync(receiptTmp, `${JSON.stringify(receipt, null, 2)}\n`, { mode: 0o600 });

    let postInstallLst: ReturnType<typeof lstatSync> | undefined;
    let swappedInstallDir = false;
    let hadExisting = false;
    try {
      try {
        postInstallLst = lstatSync(installDir);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT') throw err;
      }
      if (postInstallLst && (postInstallLst.isSymbolicLink() || !postInstallLst.isDirectory())) {
        throw new Error(`Refused to overwrite symlinked or non-directory bundle install path: "${installDir}"`);
      }
      hadExisting = postInstallLst !== undefined;
      if (hadExisting) {
        renameSync(installDir, backupDir);
      }
      renameSync(stageDir, installDir);
      swappedInstallDir = true;
      renameSync(receiptTmp, receiptPath);
    } catch (swapErr) {
      try {
        if (existsSync(receiptTmp)) rmSync(receiptTmp, { force: true });
      } catch { /* best-effort cleanup */ }
      if (swappedInstallDir) {
        try {
          rmSync(installDir, { recursive: true, force: true });
        } catch { /* best-effort rollback */ }
      }
      if (hadExisting && existsSync(backupDir) && !existsSync(installDir)) {
        try { renameSync(backupDir, installDir); } catch { /* best-effort rollback */ }
      }
      throw swapErr;
    }
    if (hadExisting && existsSync(backupDir)) {
      rmSync(backupDir, { recursive: true, force: true });
    }
    return receipt;
  } catch (err) {
    rmSync(stageDir, { recursive: true, force: true });
    throw err;
  }
}

const MAX_BUNDLE_RECEIPT_BYTES = 256 * 1024;

interface InstalledBundleRecordWithFile {
  readonly receipt: InstalledBundleReceipt;
  readonly receiptFile: string;
}

function listInstalledBundleRecords(ecosystemDir: string): InstalledBundleRecordWithFile[] {
  const receiptsDir = join(ecosystemDir, 'installed');
  if (!existsSync(receiptsDir)) return [];
  let receiptsLst: ReturnType<typeof lstatSync>;
  try {
    receiptsLst = lstatSync(receiptsDir);
  } catch {
    return [];
  }
  if (receiptsLst.isSymbolicLink() || !receiptsLst.isDirectory()) return [];
  const out: InstalledBundleRecordWithFile[] = [];
  for (const file of readdirSync(receiptsDir).sort()) {
    if (!file.endsWith('.json')) continue;
    if (file.includes('/') || file.includes('\\') || file.includes('\0') || file === '.' || file === '..') continue;
    try {
      const parsed = JSON.parse(
        readRegularFileNoFollow(join(receiptsDir, file), MAX_BUNDLE_RECEIPT_BYTES).toString('utf8'),
      ) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const rec = parsed as Record<string, unknown>;
      const id = rec['id'];
      const kind = rec['kind'];
      const installDir = rec['installDir'];
      if (typeof id !== 'string' || !PLUGIN_NAME_RE.test(id)) continue;
      if (typeof kind !== 'string' || !ALLOWED_BUNDLE_KINDS.has(kind)) continue;
      if (typeof installDir !== 'string' || installDir.trim().length === 0) continue;
      // Enforce canonical receipt filenames `${kind}-${id}.json` so duplicate non-canonical receipts
      // cannot collide or shadow installed records.
      if (file !== `${kind}-${id}.json`) continue;
      out.push({ receipt: parsed as InstalledBundleReceipt, receiptFile: file });
    } catch { /* skip corrupt or symlinked receipt */ }
  }
  return out;
}

export function listInstalledBundles(ecosystemDir: string): InstalledBundleReceipt[] {
  return listInstalledBundleRecords(ecosystemDir).map((entry) => entry.receipt);
}

export interface UninstallBundleOptions {
  readonly kind?: BundleKind | undefined;
  readonly trustStore?: PluginTrustStore | undefined;
  readonly trustStorePath?: string | undefined;
}

export function uninstallBundle(
  ecosystemDir: string,
  bundleId: string,
  kindOrOpts?: BundleKind | UninstallBundleOptions,
): boolean {
  const kind = typeof kindOrOpts === 'string' ? kindOrOpts : kindOrOpts?.kind;
  const opts: UninstallBundleOptions | undefined = typeof kindOrOpts === 'object' ? kindOrOpts : undefined;
  const installed = listInstalledBundleRecords(ecosystemDir);
  let matches: InstalledBundleRecordWithFile[];
  if (kind) {
    matches = installed.filter((r) => r.receipt.id === bundleId && r.receipt.kind === kind);
  } else {
    matches = installed.filter(
      (r) =>
        r.receipt.id === bundleId
        || `${r.receipt.kind}-${r.receipt.id}` === bundleId
        || `${r.receipt.kind}:${r.receipt.id}` === bundleId,
    );
    if (matches.length > 1) {
      throw new Error(
        `Multiple installed bundles match "${bundleId}" (${matches.map((m) => `${m.receipt.kind}-${m.receipt.id}`).join(', ')}); specify kind.`,
      );
    }
  }
  const matchedEntry = matches[0];
  if (!matchedEntry) return false;
  const match = matchedEntry.receipt;
  if (!PLUGIN_NAME_RE.test(match.id) || !ALLOWED_BUNDLE_KINDS.has(match.kind)) {
    throw new Error(`Refused to uninstall bundle with invalid receipt identity: "${match.kind}:${match.id}"`);
  }
  const escapesRoot = (root: string, candidate: string): boolean => {
    const rel = relative(root, candidate);
    return !rel || rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || isAbsolute(rel);
  };
  const bundlesRoot = resolve(ecosystemDir, 'bundles');
  const resolvedInstall = resolve(match.installDir);
  if (escapesRoot(bundlesRoot, resolvedInstall)) {
    throw new Error(`Refused to remove bundle directory outside "${bundlesRoot}": "${match.installDir}"`);
  }
  if (existsSync(bundlesRoot)) {
    const rootLst = lstatSync(bundlesRoot);
    if (rootLst.isSymbolicLink() || !rootLst.isDirectory()) {
      throw new Error(`Refused to remove bundle directory: bundles root "${bundlesRoot}" is not a real directory.`);
    }
    const bundlesRootReal = realpathSync(bundlesRoot);
    let installLst: ReturnType<typeof lstatSync> | undefined;
    try {
      installLst = lstatSync(resolvedInstall);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
    }
    if (installLst) {
      if (installLst.isSymbolicLink() || !installLst.isDirectory()) {
        throw new Error(`Refused to remove non-directory or symlinked bundle path outside confinement: "${match.installDir}"`);
      }
      const realInstall = realpathSync(resolvedInstall);
      if (escapesRoot(bundlesRootReal, realInstall)) {
        throw new Error(`Refused to remove bundle directory outside "${bundlesRootReal}": "${match.installDir}"`);
      }
      rmSync(realInstall, { recursive: true, force: true });
    }
  }
  const receiptsRoot = resolve(ecosystemDir, 'installed');
  if (existsSync(receiptsRoot)) {
    const receiptsRootLst = lstatSync(receiptsRoot);
    if (receiptsRootLst.isSymbolicLink() || !receiptsRootLst.isDirectory()) {
      throw new Error(`Refused to remove bundle receipt: receipts root "${receiptsRoot}" is not a real directory.`);
    }
    const receiptsRootReal = realpathSync(receiptsRoot);
    const removeConfinedReceipt = (fileName: string): void => {
      if (!fileName.endsWith('.json') || fileName.includes('/') || fileName.includes('\\') || fileName.includes('\0')) {
        throw new Error(`Refused to remove invalid bundle receipt filename: "${fileName}"`);
      }
      const candidate = resolve(receiptsRootReal, fileName);
      if (dirname(candidate) !== receiptsRootReal || escapesRoot(receiptsRootReal, candidate)) {
        throw new Error(`Refused to remove bundle receipt outside "${receiptsRootReal}": "${fileName}"`);
      }
      let lst: ReturnType<typeof lstatSync> | undefined;
      try {
        lst = lstatSync(candidate);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR') return;
        throw err;
      }
      if (lst.isSymbolicLink() || !lst.isFile()) {
        throw new Error(`Refused to remove non-regular or symlinked bundle receipt: "${fileName}"`);
      }
      rmSync(candidate, { force: true });
    };
    removeConfinedReceipt(matchedEntry.receiptFile);
    const canonicalName = `${match.kind}-${match.id}.json`;
    if (canonicalName !== matchedEntry.receiptFile) {
      removeConfinedReceipt(canonicalName);
    }
  }

  // Revoke any matching trust-store record so re-installing the same bundle starts fresh at 'untrusted'.
  const explicitTrustStore = opts?.trustStore ?? (opts?.trustStorePath ? new PluginTrustStore(opts.trustStorePath) : undefined);
  if (explicitTrustStore) {
    explicitTrustStore.revoke(match.id, match.kind);
  } else {
    const resolvedEco = resolve(ecosystemDir);
    if (basename(resolvedEco) === 'ecosystem') {
      const siblingTrustPath = join(dirname(resolvedEco), 'plugin-trust.json');
      try {
        const trustLst = lstatSync(siblingTrustPath);
        if (!trustLst.isSymbolicLink() && trustLst.isFile()) {
          new PluginTrustStore(siblingTrustPath).revoke(match.id, match.kind);
        }
      } catch {
        // no conventional sibling plugin-trust.json present
      }
    }
  }
  return true;
}

export interface PinnedMarketplaceIndexEntry {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly kind: BundleKind;
  readonly description: string;
  readonly source: PinnedBundleSource;
  readonly capabilities: {
    readonly runtime: readonly PluginCapability[];
    readonly toolCount: number;
    readonly hookCount: number;
    readonly configDomainCount: number;
    readonly channelCount: number;
    readonly highRisk: boolean;
  };
}

export interface GovernedMarketplaceIndex {
  readonly version: 1;
  readonly bundles: readonly PinnedMarketplaceIndexEntry[];
}

/**
 * Governed marketplace index parser: structurally requires 64-hex `source.sha256` AND
 * full capability summary on every entry; rejects any entry missing them.
 */
export function parseMarketplaceIndex(raw: unknown): GovernedMarketplaceIndex {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Marketplace index must be a JSON object.');
  }
  const rec = raw as Record<string, unknown>;
  if (rec['version'] !== 1 || !Array.isArray(rec['bundles'])) {
    throw new Error('Marketplace index must have version=1 and a bundles array.');
  }
  const bundles: PinnedMarketplaceIndexEntry[] = [];
  for (const [idx, entry] of (rec['bundles'] as unknown[]).entries()) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`Marketplace bundle entry #${idx} must be an object.`);
    }
    const e = entry as Record<string, unknown>;
    const id = typeof e['id'] === 'string' ? e['id'].trim() : '';
    const name = typeof e['name'] === 'string' ? sanitizeDisplayText(e['name'].trim()) : '';
    const version = typeof e['version'] === 'string' ? e['version'].trim() : '';
    const kind = typeof e['kind'] === 'string' ? e['kind'].trim() : '';
    const description = typeof e['description'] === 'string' ? sanitizeDisplayText(e['description'].trim()) : '';
    if (!PLUGIN_NAME_RE.test(id) || !name || !version || !ALLOWED_BUNDLE_KINDS.has(kind)) {
      throw new Error(`Marketplace entry #${idx} ("${id}") missing required metadata.`);
    }
    const src = e['source'] as Record<string, unknown> | undefined;
    const srcKind = src && typeof src['kind'] === 'string' ? src['kind'] : '';
    const srcLoc = src && typeof src['location'] === 'string' ? src['location'].trim() : '';
    const srcSha = src && typeof src['sha256'] === 'string' ? src['sha256'].trim().toLowerCase() : '';
    if (!['file', 'url', 'git'].includes(srcKind) || !srcLoc || !SHA256_HEX_RE.test(srcSha)) {
      throw new Error(`Marketplace entry "${id}" missing valid source or 64-hex sha256 pin.`);
    }
    const caps = e['capabilities'] as Record<string, unknown> | undefined;
    if (!caps || !Array.isArray(caps['runtime'])) {
      throw new Error(`Marketplace entry "${id}" missing capabilities summary.`);
    }
    const runtime: PluginCapability[] = [];
    for (const r of caps['runtime'] as unknown[]) {
      if (typeof r !== 'string' || !isPluginCapability(r)) {
        throw new Error(`Marketplace entry "${id}" declares unknown runtime capability "${String(r)}".`);
      }
      runtime.push(r);
    }
    const toolCount = typeof caps['toolCount'] === 'number' && Number.isInteger(caps['toolCount']) && caps['toolCount'] >= 0 ? caps['toolCount'] : -1;
    const hookCount = typeof caps['hookCount'] === 'number' && Number.isInteger(caps['hookCount']) && caps['hookCount'] >= 0 ? caps['hookCount'] : -1;
    const configDomainCount = typeof caps['configDomainCount'] === 'number' && Number.isInteger(caps['configDomainCount']) && caps['configDomainCount'] >= 0 ? caps['configDomainCount'] : -1;
    const channelCount = typeof caps['channelCount'] === 'number' && Number.isInteger(caps['channelCount']) && caps['channelCount'] >= 0 ? caps['channelCount'] : -1;
    if (toolCount < 0 || hookCount < 0 || configDomainCount < 0 || channelCount < 0 || typeof caps['highRisk'] !== 'boolean') {
      throw new Error(`Marketplace entry "${id}" has incomplete capability summary counts.`);
    }
    const actualHighRisk = runtime.some(isHighRiskCapability);
    if (actualHighRisk && !caps['highRisk']) {
      throw new Error(`Marketplace entry "${id}" claims highRisk=false despite declaring high-risk runtime capabilities.`);
    }
    bundles.push({
      id,
      name,
      version,
      kind: kind as BundleKind,
      description,
      source: {
        kind: srcKind as 'file' | 'url' | 'git',
        location: srcLoc,
        sha256: srcSha,
        ...(typeof src?.['ref'] === 'string' ? { ref: src['ref'] } : {}),
      },
      capabilities: {
        runtime,
        toolCount,
        hookCount,
        configDomainCount,
        channelCount,
        highRisk: caps['highRisk'] || actualHighRisk,
      },
    });
  }
  return { version: 1, bundles };
}

/**
 * Helper to build a valid USTAR tar archive from in-memory `{ path -> bytes }` (used by CLI `plugin` tooling & tests).
 */
export function buildUstarTar(entries: ReadonlyArray<{ readonly path: string; readonly content: Uint8Array | string }>): Uint8Array {
  const blocks: Uint8Array[] = [];
  const encoder = new TextEncoder();

  const writeField = (buf: Uint8Array, offset: number, len: number, text: string): void => {
    const encoded = encoder.encode(text);
    buf.set(encoded.subarray(0, Math.min(len, encoded.length)), offset);
  };

  const makeHeader = (name: string, prefix: string, size: number, typeFlag: string): Uint8Array => {
    const header = new Uint8Array(512);
    writeField(header, 0, 100, name);
    writeField(header, 100, 8, '0000644\0');
    writeField(header, 108, 8, '0000000\0');
    writeField(header, 116, 8, '0000000\0');
    writeField(header, 124, 12, `${size.toString(8).padStart(11, '0')}\0`);
    writeField(header, 136, 12, `${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')}\0`);
    header.fill(32, 148, 156);
    header[156] = typeFlag.charCodeAt(0);
    writeField(header, 257, 6, 'ustar\0');
    writeField(header, 263, 2, '00');
    if (prefix) writeField(header, 345, 155, prefix);
    let checksum = 0;
    for (let i = 0; i < 512; i += 1) checksum += header[i]!;
    writeField(header, 148, 8, `${checksum.toString(8).padStart(6, '0')}\0 `);
    return header;
  };

  const pushDataBlocks = (data: Uint8Array): void => {
    const paddedLen = Math.ceil(data.byteLength / 512) * 512;
    if (paddedLen > 0) {
      const padded = new Uint8Array(paddedLen);
      padded.set(data, 0);
      blocks.push(padded);
    }
  };

  const buildPaxPathRecord = (fullPath: string): Uint8Array => {
    const body = ` path=${fullPath}\n`;
    const bodyBytes = encoder.encode(body).byteLength;
    let len = bodyBytes + String(bodyBytes + 2).length;
    while (String(len).length + bodyBytes !== len) {
      len = String(len).length + bodyBytes;
    }
    return encoder.encode(`${len}${body}`);
  };

  for (const entry of entries) {
    const data = typeof entry.content === 'string' ? encoder.encode(entry.content) : entry.content;
    const pathBytes = encoder.encode(entry.path);
    let nameField = entry.path;
    let prefixField = '';
    let needsPax = false;

    if (pathBytes.byteLength > 100) {
      // Try USTAR prefix/name split at a `/` boundary first; fall back to PAX `path=` header for arbitrary long paths
      const slash = entry.path.lastIndexOf('/');
      if (
        slash > 0
        && encoder.encode(entry.path.slice(0, slash)).byteLength <= 155
        && encoder.encode(entry.path.slice(slash + 1)).byteLength <= 100
      ) {
        prefixField = entry.path.slice(0, slash);
        nameField = entry.path.slice(slash + 1);
      } else {
        needsPax = true;
        nameField = entry.path.slice(-100);
      }
    }

    if (needsPax) {
      const paxPayload = buildPaxPathRecord(entry.path);
      blocks.push(makeHeader('PaxHeader/entry', '', paxPayload.byteLength, 'x'));
      pushDataBlocks(paxPayload);
    }

    blocks.push(makeHeader(nameField, prefixField, data.byteLength, '0'));
    pushDataBlocks(data);
  }
  blocks.push(new Uint8Array(1024));
  const total = blocks.reduce((acc, b) => acc + b.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const b of blocks) {
    out.set(b, off);
    off += b.byteLength;
  }
  return out;
}
