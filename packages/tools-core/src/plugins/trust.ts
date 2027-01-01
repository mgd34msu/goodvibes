import { createHash, randomUUID, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import { fileSizeText } from '@goodvibes/contracts';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import {
  ALL_PLUGIN_CAPABILITIES,
  HIGH_RISK_PLUGIN_CAPABILITIES,
  LIMITED_PLUGIN_CAPABILITIES,
  SAFE_PLUGIN_CAPABILITIES,
  type PluginCapability,
  type PluginManifest,
  type PluginTrustTier,
} from '@goodvibes/plugin-sdk';
import { doAtOnce, realPath, type Steps } from '@goodvibes/sandbox';
import { allOf, PIECE_BYTES, type BundleFile } from './bundle-archive.ts';

/**
 * Deny-by-default plugin capability model, content-bound trust store (`plugin-trust.json`),
 * and Ed25519 manifest + code-digest signing/verification.
 *
 * Trust-tier invariant: `untrusted` plugins and bundles are strictly quarantined by
 * `PluginRuntimeHost` and `BundleActivationLoader` and are NEVER activated until an
 * operator explicitly grants `limited` or verified `trusted` trust.
 */

export {
  ALL_PLUGIN_CAPABILITIES,
  HIGH_RISK_PLUGIN_CAPABILITIES,
  LIMITED_PLUGIN_CAPABILITIES,
  SAFE_PLUGIN_CAPABILITIES,
  type PluginCapability,
  type PluginManifest,
  type PluginTrustTier,
};

/** Alias for `SAFE_PLUGIN_CAPABILITIES` (single source of truth in `@goodvibes/plugin-sdk`). */
export const SAFE_CAPABILITIES = SAFE_PLUGIN_CAPABILITIES;
/** Alias for `LIMITED_PLUGIN_CAPABILITIES` (single source of truth in `@goodvibes/plugin-sdk`). */
export const LIMITED_ONLY_CAPABILITIES = LIMITED_PLUGIN_CAPABILITIES;
/** Alias for `HIGH_RISK_PLUGIN_CAPABILITIES` (single source of truth in `@goodvibes/plugin-sdk`). */
export const HIGH_RISK_CAPABILITIES = HIGH_RISK_PLUGIN_CAPABILITIES;
/** Alias for `ALL_PLUGIN_CAPABILITIES` (single source of truth in `@goodvibes/plugin-sdk`). */
export const ALL_CAPABILITIES = ALL_PLUGIN_CAPABILITIES;

const ALL_CAP_SET = new Set<string>(ALL_CAPABILITIES);
const SAFE_CAP_SET = new Set<string>(SAFE_CAPABILITIES);
const LIMITED_CAP_SET = new Set<string>([...SAFE_CAPABILITIES, ...LIMITED_ONLY_CAPABILITIES]);
const HIGH_RISK_CAP_SET = new Set<string>(HIGH_RISK_CAPABILITIES);

export const PLUGIN_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
export const SHA256_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
export const MAX_MANIFEST_BYTES = 1024 * 1024;

export const DEFAULT_PLUGIN_RUNTIME_VERSION: string = GOODVIBES_VERSION;

/** Parse a `major.minor.patch` semver tuple (optionally prefixed with `v` or `>=`). */
export function parseRuntimeSemver(raw: string): readonly [number, number, number] | null {
  const cleaned = raw.trim().replace(/^(?:>=|v)/i, '').trim();
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.exec(cleaned);
  if (!match?.[1] || !match[2] || !match[3]) return null;
  const maj = Number(match[1]);
  const min = Number(match[2]);
  const pat = Number(match[3]);
  if (!Number.isSafeInteger(maj) || !Number.isSafeInteger(min) || !Number.isSafeInteger(pat)) return null;
  return [maj, min, pat] as const;
}

export type MinRuntimeVersionCheckResult = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/**
 * Resolve the stricter (higher) `minRuntimeVersion` across two sources (e.g.
 * `goodvibes-bundle.json` and `manifest.json`). Fail-closed: if either non-empty
 * constraint is malformed semver, return that invalid string so downstream
 * `checkMinRuntimeVersion` quarantines the plugin cleanly.
 */
export function pickStricterMinRuntimeVersion(
  first: string | undefined,
  second: string | undefined,
): string | undefined {
  const a = typeof first === 'string' && first.trim() ? first.trim() : undefined;
  const b = typeof second === 'string' && second.trim() ? second.trim() : undefined;
  if (!a) return b;
  if (!b) return a;
  const parsedA = parseRuntimeSemver(a);
  if (!parsedA) return a;
  const parsedB = parseRuntimeSemver(b);
  if (!parsedB) return b;
  const [aMaj, aMin, aPat] = parsedA;
  const [bMaj, bMin, bPat] = parsedB;
  if (bMaj > aMaj || (bMaj === aMaj && bMin > aMin) || (bMaj === aMaj && bMin === aMin && bPat > aPat)) {
    return b;
  }
  return a;
}

/**
 * Enforce manifest `minRuntimeVersion` against the active GoodVibes runtime version.
 * Missing/empty `minRuntimeVersion` is always allowed; malformed or unsatisfied versions
 * fail closed so incompatible plugins and bundles are quarantined before activation.
 */
export function checkMinRuntimeVersion(
  currentRuntimeVersion: string,
  minRuntimeVersion: string | undefined,
): MinRuntimeVersionCheckResult {
  if (minRuntimeVersion === undefined || !minRuntimeVersion.trim()) {
    return { ok: true };
  }
  const required = parseRuntimeSemver(minRuntimeVersion);
  if (!required) {
    return {
      ok: false,
      reason: `Its manifest asks for GoodVibes "${minRuntimeVersion}", which is not a version number like 4.5.0.`,
    };
  }
  const current = parseRuntimeSemver(currentRuntimeVersion);
  if (!current) {
    return {
      ok: false,
      reason: `It needs GoodVibes ${minRuntimeVersion} or newer, and this one calls itself "${currentRuntimeVersion}", which is not a version number.`,
    };
  }
  const [cMaj, cMin, cPat] = current;
  const [rMaj, rMin, rPat] = required;
  const satisfied =
    cMaj > rMaj
    || (cMaj === rMaj && cMin > rMin)
    || (cMaj === rMaj && cMin === rMin && cPat >= rPat);
  if (!satisfied) {
    return {
      ok: false,
      reason: `It needs GoodVibes ${rMaj}.${rMin}.${rPat} or newer, and this is ${cMaj}.${cMin}.${cPat}.`,
    };
  }
  return { ok: true };
}

export const fileTooLarge = (file: string, maxBytes: number): Error =>
  new Error(`The file "${file}" is too large: at most ${fileSizeText(maxBytes)} are allowed.`);

export function readRegularFileNoFollow(filePath: string, maxBytes?: number): Buffer {
  const lst = lstatSync(filePath);
  if (lst.isSymbolicLink()) {
    throw new Error(`Refused symbolic link: "${filePath}"`);
  }
  if (!lst.isFile()) {
    throw new Error(`Refused non-regular file: "${filePath}"`);
  }
  if (maxBytes !== undefined && lst.size > maxBytes) throw fileTooLarge(filePath, maxBytes);
  const flags =
    fsConstants.O_RDONLY
    | (fsConstants.O_NOFOLLOW ?? 0)
    | (fsConstants.O_NONBLOCK ?? 0);
  const fd = openSync(filePath, flags);
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile()) {
      throw new Error(`Refused non-regular file: "${filePath}"`);
    }
    if (maxBytes === undefined) {
      return readFileSync(fd);
    }
    if (fst.size > maxBytes) throw fileTooLarge(filePath, maxBytes);
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(Math.min(64 * 1024, Math.max(1, maxBytes + 1)));
    while (true) {
      const n = readSync(fd, buf, 0, buf.byteLength, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) throw fileTooLarge(filePath, maxBytes);
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return Buffer.concat(chunks, total);
  } finally {
    closeSync(fd);
  }
}

export interface CapabilityResolution {
  readonly tier: PluginTrustTier;
  readonly granted: readonly PluginCapability[];
  readonly withheld: readonly PluginCapability[];
  readonly highRiskWithheld: readonly PluginCapability[];
  readonly allowedToStart: boolean;
}

export class PluginTierRefusalError extends Error {
  readonly capability: string;
  readonly requiredTier: PluginTrustTier;

  constructor(message: string, capability: string, requiredTier: PluginTrustTier = 'trusted') {
    super(message);
    this.name = 'PluginTierRefusalError';
    this.capability = capability;
    this.requiredTier = requiredTier;
  }
}

export function isPluginCapability(value: string): value is PluginCapability {
  return ALL_CAP_SET.has(value);
}

export function isHighRiskCapability(cap: PluginCapability): boolean {
  return HIGH_RISK_CAP_SET.has(cap);
}

/**
 * Resolve declared capabilities against a trust tier.
 *
 * Note: `PluginRuntimeHost` and `BundleActivationLoader` strictly quarantine `untrusted`
 * bundles before activation and never start them until explicitly granted `limited` or
 * verified `trusted`. At low-level sandbox/manifest resolution time, `untrusted` only maps
 * to `SAFE_PLUGIN_CAPABILITIES` and withholds all limited/high-risk capabilities.
 */
export function resolveCapabilityManifest(
  declared: readonly PluginCapability[] | undefined,
  tier: PluginTrustTier,
): CapabilityResolution {
  const unique = [...new Set(declared ?? [])];
  const granted: PluginCapability[] = [];
  const withheld: PluginCapability[] = [];
  const highRiskWithheld: PluginCapability[] = [];

  for (const cap of unique) {
    const allowed =
      tier === 'trusted'
        ? true
        : tier === 'limited'
          ? LIMITED_CAP_SET.has(cap)
          : SAFE_CAP_SET.has(cap);
    if (allowed) {
      granted.push(cap);
    } else {
      withheld.push(cap);
      if (HIGH_RISK_CAP_SET.has(cap)) {
        highRiskWithheld.push(cap);
      }
    }
  }

  return {
    tier,
    granted,
    withheld,
    highRiskWithheld,
    allowedToStart: highRiskWithheld.length === 0,
  };
}

const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function validatePluginManifest(
  raw: unknown,
): { readonly ok: true; readonly manifest: PluginManifest } | { readonly ok: false; readonly errors: readonly string[] } {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['Plugin manifest must be a JSON object.'] };
  }
  const rec = raw as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) {
      errors.push(`Manifest contains forbidden prototype key "${key}".`);
    }
  }
  const name = typeof rec['name'] === 'string' ? rec['name'].trim() : '';
  if (!PLUGIN_NAME_RE.test(name)) {
    errors.push('Manifest "name" must match /^[a-z0-9][a-z0-9-]*$/.');
  }
  const version = typeof rec['version'] === 'string' ? rec['version'].trim() : '';
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)) {
    errors.push('Manifest "version" must be a valid semver string.');
  }
  const description = typeof rec['description'] === 'string' ? rec['description'].trim() : '';
  if (!description) {
    errors.push('Manifest "description" must be a non-empty string.');
  }

  let main: string | undefined;
  if (rec['main'] !== undefined) {
    if (typeof rec['main'] !== 'string' || !rec['main'].trim()) {
      errors.push('Manifest "main" must be a non-empty relative path string.');
    } else {
      const m = rec['main'].trim().replaceAll('\\', '/');
      if (
        m.startsWith('/')
        || m.includes('\0')
        || m.split('/').some((seg) => seg === '..' || seg.toLowerCase() === '.git')
      ) {
        errors.push(`Manifest "main" path "${m}" must be relative and confined to plugin directory (no ".." or ".git").`);
      } else {
        main = m;
      }
    }
  }

  let capabilities: PluginCapability[] | undefined;
  if (rec['capabilities'] !== undefined) {
    if (!Array.isArray(rec['capabilities'])) {
      errors.push('Manifest "capabilities" must be an array of capability strings.');
    } else {
      capabilities = [];
      for (const entry of rec['capabilities']) {
        if (typeof entry !== 'string' || !isPluginCapability(entry)) {
          errors.push(`Unknown plugin capability "${String(entry)}".`);
        } else {
          capabilities.push(entry);
        }
      }
    }
  }

  let codeDigests: Record<string, string> | undefined;
  if (rec['codeDigests'] !== undefined) {
    if (!rec['codeDigests'] || typeof rec['codeDigests'] !== 'object' || Array.isArray(rec['codeDigests'])) {
      errors.push('Manifest "codeDigests" must be an object mapping relative paths to sha256:<64hex>.');
    } else {
      codeDigests = Object.create(null) as Record<string, string>;
      for (const [relPath, digest] of Object.entries(rec['codeDigests'] as Record<string, unknown>)) {
        if (
          FORBIDDEN_PROTO_KEYS.has(relPath)
          || relPath.startsWith('/')
          || relPath.includes('\\')
          || relPath.includes('\0')
          || relPath.split('/').some((seg) => seg === '..' || seg.toLowerCase() === '.git')
        ) {
          errors.push(`Invalid codeDigests path "${relPath}".`);
        } else if (typeof digest !== 'string' || !SHA256_DIGEST_RE.test(digest)) {
          errors.push(`Invalid codeDigests value for "${relPath}" (expected sha256:<64hex>).`);
        } else {
          codeDigests[relPath] = digest;
        }
      }
    }
  }

  let minRuntimeVersion: string | undefined;
  if (rec['minRuntimeVersion'] !== undefined) {
    if (typeof rec['minRuntimeVersion'] !== 'string' || !rec['minRuntimeVersion'].trim()) {
      errors.push('Manifest "minRuntimeVersion" must be a non-empty string when specified.');
    } else {
      minRuntimeVersion = rec['minRuntimeVersion'].trim();
    }
  }

  let signature: string | undefined;
  if (rec['signature'] !== undefined) {
    if (typeof rec['signature'] !== 'string' || !/^[A-Za-z0-9+/=]+$/.test(rec['signature'].trim())) {
      errors.push('Manifest "signature" must be a base64 string.');
    } else {
      signature = rec['signature'].trim();
    }
  }

  if (errors.length > 0) return { ok: false, errors };

  return {
    ok: true,
    manifest: {
      name,
      version,
      description,
      ...(typeof rec['author'] === 'string' ? { author: rec['author'] } : {}),
      ...(main !== undefined ? { main } : {}),
      ...(capabilities !== undefined ? { capabilities } : {}),
      ...(minRuntimeVersion !== undefined ? { minRuntimeVersion } : {}),
      ...(codeDigests !== undefined ? { codeDigests } : {}),
      ...(signature !== undefined ? { signature } : {}),
    },
  };
}

export interface PluginDirectorySnapshot {
  readonly rootRealpath: string;
  readonly files: Readonly<Record<string, string>>;
  readonly aggregateDigest: string;
  readonly manifestDigest?: string | undefined;
}

export interface CapturedPluginDirectorySnapshot extends PluginDirectorySnapshot {
  /** The files that were kept in memory. `readSnapshotFile` gives the others too. */
  readonly fileContents: Readonly<Record<string, Buffer>>;
  /** All files of the folder together. */
  readonly totalBytes: number;
}

const DEFAULT_MAX_CAPTURE_FILE_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_CAPTURE_TOTAL_BYTES = 8 * 1024 * 1024;

function* hashAndMaybeCaptureRegularFileNoFollow(
  filePath: string,
  relPosix: string,
  captureCfg?: {
    readonly maxFileBytes: number;
    readonly remainingTotalBytes: number;
    readonly shouldCapture?: ((relPosix: string, size: number) => boolean) | undefined;
  },
): Steps<{ readonly digest: string; readonly bytesRead: number; readonly captured?: Buffer | undefined }> {
  const lst = lstatSync(filePath);
  if (lst.isSymbolicLink()) {
    throw new Error(`Refused symbolic link: "${filePath}"`);
  }
  if (!lst.isFile()) {
    throw new Error(`Refused non-regular file: "${filePath}"`);
  }
  const flags =
    fsConstants.O_RDONLY
    | (fsConstants.O_NOFOLLOW ?? 0)
    | (fsConstants.O_NONBLOCK ?? 0);
  const fd = openSync(filePath, flags);
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile()) {
      throw new Error(`Refused non-regular file: "${filePath}"`);
    }

    let shouldBuffer = Boolean(
      captureCfg
      && (!captureCfg.shouldCapture || captureCfg.shouldCapture(relPosix, fst.size))
      && fst.size <= captureCfg.maxFileBytes
      && fst.size <= captureCfg.remainingTotalBytes,
    );
    const captureLimit = captureCfg
      ? Math.min(captureCfg.maxFileBytes, captureCfg.remainingTotalBytes)
      : 0;

    const hash = createHash('sha256');
    const chunks: Buffer[] = [];
    const chunkBuf = Buffer.allocUnsafe(Math.max(1, Math.min(PIECE_BYTES, fst.size)));
    let totalRead = 0;

    while (true) {
      const n = readSync(fd, chunkBuf, 0, chunkBuf.byteLength, null);
      if (n <= 0) break;
      totalRead += n;
      const slice = chunkBuf.subarray(0, n);
      hash.update(slice);
      if (shouldBuffer) {
        if (totalRead > captureLimit) {
          shouldBuffer = false;
          chunks.length = 0;
        } else {
          chunks.push(Buffer.from(slice));
        }
      }
      yield;
    }

    const digest = `sha256:${hash.digest('hex')}`;
    return {
      digest,
      bytesRead: totalRead,
      ...(shouldBuffer ? { captured: Buffer.concat(chunks, totalRead) } : {}),
    };
  } finally {
    closeSync(fd);
  }
}

/** Which of the files stay in memory. */
interface SnapshotCapture {
  readonly maxFileBytes?: number | undefined;
  readonly maxTotalBytes?: number | undefined;
  readonly shouldCapture?: ((relPosix: string, size: number) => boolean) | undefined;
}

/** What one digest says about all files of a folder. */
function aggregateDigestOf(digests: Readonly<Record<string, string>>): string {
  const agg = createHash('sha256');
  for (const key of Object.keys(digests).sort()) {
    agg.update(key);
    agg.update('\0');
    agg.update(digests[key]!);
    agg.update('\n');
  }
  return `sha256:${agg.digest('hex')}`;
}

/**
 * A tree walk computing SHA-256 digests of ALL regular files inside `pluginDir` (excluding `.bundle-grant.json`, keeping
 * `manifest.json` in `aggregateDigest` and out of `codeDigests`). Fails closed on any symlink (dangling, escaping, or
 * cyclic) to eliminate symlink substitution attacks. It can keep bounded `O_NOFOLLOW` file bytes, so that callers verify
 * trust AND parse manifests from the exact bytes covered by `aggregateDigest`. A plugin can be of any size: the service
 * does this with `doInSteps`.
 */
export function* snapshotInSteps(pluginDir: string, mainFile = 'index.js', capture?: SnapshotCapture): Steps<CapturedPluginDirectorySnapshot> {
  const rootReal = realPath(resolve(pluginDir));
  const normalizedMain = posix.normalize(mainFile.replaceAll('\\', '/')).replace(/^\.\//, '');
  if (
    normalizedMain.startsWith('/')
    || normalizedMain.includes('\0')
    || normalizedMain.split('/').some((seg) => seg === '..' || seg.toLowerCase() === '.git')
  ) {
    throw new Error(`Unsafe plugin main path: "${mainFile}"`);
  }
  const files: Record<string, string> = Object.create(null) as Record<string, string>;
  const allTrustFiles: Record<string, string> = Object.create(null) as Record<string, string>;
  const fileContents: Record<string, Buffer> = Object.create(null) as Record<string, Buffer>;
  let totalCapturedBytes = 0;
  let totalWalkedBytes = 0;

  const walk = function* (absDir: string): Steps<void> {
    const entries = readdirSync(absDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      yield;
      const absPath = join(absDir, entry.name);
      const lst = lstatSync(absPath);
      if (lst.isSymbolicLink()) {
        throw new Error(`Refused symlink inside plugin directory: "${relative(rootReal, absPath)}"`);
      }
      if (entry.name.toLowerCase() === '.git') {
        throw new Error(`Refused ".git" entry inside plugin directory: "${relative(rootReal, absPath)}"`);
      }
      if (lst.isDirectory()) {
        yield* walk(absPath);
        continue;
      }
      if (!lst.isFile()) {
        throw new Error(`Refused non-regular file inside plugin directory: "${relative(rootReal, absPath)}"`);
      }
      const relPosix = relative(rootReal, absPath).split(sep).join('/');
      if (relPosix === '.bundle-grant.json') continue;
      const shouldHashCode = relPosix !== 'manifest.json';
      const streamed = yield* hashAndMaybeCaptureRegularFileNoFollow(absPath, relPosix, capture && {
        maxFileBytes: capture.maxFileBytes ?? DEFAULT_MAX_CAPTURE_FILE_BYTES,
        remainingTotalBytes: Math.max(0, (capture.maxTotalBytes ?? DEFAULT_MAX_CAPTURE_TOTAL_BYTES) - totalCapturedBytes),
        shouldCapture: capture.shouldCapture,
      });
      totalWalkedBytes += streamed.bytesRead;
      allTrustFiles[relPosix] = streamed.digest;
      if (shouldHashCode) {
        files[relPosix] = streamed.digest;
      }
      if (streamed.captured !== undefined) {
        fileContents[relPosix] = streamed.captured;
        totalCapturedBytes += streamed.captured.byteLength;
      }
    }
  };

  yield* walk(rootReal);
  const manifestDigest = allTrustFiles['manifest.json'];
  return {
    rootRealpath: rootReal,
    files,
    aggregateDigest: aggregateDigestOf(allTrustFiles),
    ...(manifestDigest !== undefined ? { manifestDigest } : {}),
    fileContents,
    totalBytes: totalWalkedBytes,
  };
}

function snapshotDigest(snapshot: PluginDirectorySnapshot, relPosix: string): string | undefined {
  if (relPosix === 'manifest.json') return snapshot.manifestDigest;
  return Object.hasOwn(snapshot.files, relPosix) ? snapshot.files[relPosix] : undefined;
}

export function hasSnapshotFile(snapshot: PluginDirectorySnapshot, relPosix: string): boolean {
  return snapshotDigest(snapshot, relPosix) !== undefined;
}

/**
 * A file as the snapshot found it, or `undefined` if it has none of that name. One that isn't in memory is read now, and
 * must still be the same.
 */
export function readSnapshotFile(
  snapshot: CapturedPluginDirectorySnapshot,
  relPosix: string,
  maxBytes?: number,
): Buffer | undefined {
  const refuseSize = (size: number): void => {
    if (maxBytes !== undefined && size > maxBytes) throw fileTooLarge(relPosix, maxBytes);
  };
  const held = Object.hasOwn(snapshot.fileContents, relPosix) ? snapshot.fileContents[relPosix] : undefined;
  if (held) {
    refuseSize(held.byteLength);
    return held;
  }
  const digest = snapshotDigest(snapshot, relPosix);
  if (digest === undefined) return undefined;
  const path = join(snapshot.rootRealpath, ...relPosix.split('/'));
  let bytes: Buffer | undefined;
  try {
    refuseSize(lstatSync(path).size);
    bytes = readRegularFileNoFollow(path, maxBytes);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
  }
  if (!bytes || digest !== `sha256:${createHash('sha256').update(bytes).digest('hex')}`) {
    throw new Error(`The plugin's file "${relPosix}" was changed while the plugin was being loaded.`);
  }
  return bytes;
}

/** For the command line, where nothing else goes on. */
export const computePluginDirectorySnapshot = (pluginDir: string, mainFile?: string): PluginDirectorySnapshot =>
  doAtOnce(snapshotInSteps(pluginDir, mainFile));

/** The same, with those of the files kept in memory that `opts` names. */
export const capturePluginDirectorySnapshot = (pluginDir: string, mainFile?: string, opts: SnapshotCapture = {}): CapturedPluginDirectorySnapshot =>
  doAtOnce(snapshotInSteps(pluginDir, mainFile, opts));

function canonicalizeObject(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalizeObject);
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const v = (value as Record<string, unknown>)[key];
    if (v !== undefined) {
      Object.defineProperty(out, key, {
        value: canonicalizeObject(v),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return out;
}

export function canonicalJsonBuffer(
  value: Readonly<Record<string, unknown>>,
  omitKeys?: ReadonlySet<string>,
): Buffer {
  const unsigned: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const [k, v] of Object.entries(value)) {
    if (omitKeys?.has(k)) continue;
    unsigned[k] = v;
  }
  return Buffer.from(JSON.stringify(canonicalizeObject(unsigned)), 'utf8');
}

export function canonicalManifestSignPayload(manifest: PluginManifest | Readonly<Record<string, unknown>>): Buffer {
  return canonicalJsonBuffer(manifest as Readonly<Record<string, unknown>>, new Set(['signature']));
}

export function computePublicKeyFingerprint(publicKeyPem: string): string {
  return `sha256:${createHash('sha256').update(publicKeyPem.trim(), 'utf8').digest('hex')}`;
}

/**
 * Compute code digests for `pluginDir`, attach them to `manifest.json`, and sign with Ed25519 private key PEM.
 * With `made` the file is written from that.
 */
export function signPluginManifest(
  pluginDir: string,
  privateKeyPem: string,
  made?: PluginManifest,
): { readonly manifest: PluginManifest; readonly aggregateDigest: string } {
  const manifestPath = join(pluginDir, 'manifest.json');
  const raw: unknown = made ?? JSON.parse(readRegularFileNoFollow(manifestPath, MAX_MANIFEST_BYTES).toString('utf8'));
  const parsed = validatePluginManifest(raw);
  if (!parsed.ok) {
    throw new Error(`Invalid plugin manifest: ${parsed.errors.join('; ')}`);
  }
  const snapshot = computePluginDirectorySnapshot(pluginDir, parsed.manifest.main ?? 'index.js');
  const withDigests: PluginManifest = {
    ...parsed.manifest,
    codeDigests: snapshot.files,
  };
  const payload = canonicalManifestSignPayload(withDigests);
  const sig = cryptoSign(null, payload, privateKeyPem).toString('base64');
  const signed: PluginManifest = {
    ...withDigests,
    signature: sig,
  };
  writeFileSync(manifestPath, `${JSON.stringify(signed, null, 2)}\n`, 'utf8');
  const postSignSnapshot = computePluginDirectorySnapshot(pluginDir, parsed.manifest.main ?? 'index.js');
  return { manifest: signed, aggregateDigest: postSignSnapshot.aggregateDigest };
}

export interface PluginSignatureVerificationResult {
  readonly valid: boolean;
  readonly reason?: string | undefined;
  readonly codeVerified: boolean;
  readonly signatureFingerprint?: string | undefined;
  readonly aggregateDigest?: string | undefined;
  readonly snapshot?: PluginDirectorySnapshot | undefined;
}

interface SignatureOptions {
  readonly requireCodeDigests?: boolean | undefined;
}

const NOT_SIGNED = 'there is no signature in it';
export const WRONG_SIGNATURE = 'it is signed with another key, or its manifest.json has changed since';

export const validatePluginSignature = (pluginDir: string, publicKeyPem: string, opts?: SignatureOptions): PluginSignatureVerificationResult =>
  doAtOnce(signatureInSteps(pluginDir, publicKeyPem, opts));

/**
 * Verify Ed25519 signature on `manifest.json` and fail-closed against tampered bytes, missing files,
 * symlink escapes, or unsigned extra code files.
 */
export function* signatureInSteps(pluginDir: string, publicKeyPem: string, opts?: SignatureOptions): Steps<PluginSignatureVerificationResult> {
  const manifestPath = join(pluginDir, 'manifest.json');
  let manifestLst: ReturnType<typeof lstatSync>;
  try {
    manifestLst = lstatSync(manifestPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { valid: false, reason: NOT_SIGNED, codeVerified: false };
    }
    return {
      valid: false,
      reason: `Unable to stat manifest.json: ${err instanceof Error ? err.message : String(err)}`,
      codeVerified: false,
    };
  }
  if (manifestLst.isSymbolicLink()) {
    return { valid: false, reason: 'Refused symlinked manifest.json', codeVerified: false };
  }
  if (!manifestLst.isFile()) {
    return { valid: false, reason: 'Refused non-regular manifest.json', codeVerified: false };
  }
  if (manifestLst.size > MAX_MANIFEST_BYTES) {
    return { valid: false, reason: `manifest.json exceeded ${MAX_MANIFEST_BYTES} byte limit`, codeVerified: false };
  }
  let manifestBytes: Buffer;
  try {
    manifestBytes = readRegularFileNoFollow(manifestPath, MAX_MANIFEST_BYTES);
  } catch {
    return { valid: false, reason: 'Unparseable manifest.json', codeVerified: false };
  }
  return yield* checkSignature(manifestBytes, publicKeyPem, (mainFile) => snapshotInSteps(pluginDir, mainFile), opts);
}

/** The same for one that is still in its archive. */
export function* archivedSignatureInSteps(
  files: ReadonlyMap<string, BundleFile>,
  publicKeyPem: string,
  opts?: SignatureOptions,
): Steps<PluginSignatureVerificationResult> {
  const manifestFile = files.get('manifest.json');
  if (!manifestFile) return { valid: false, reason: NOT_SIGNED, codeVerified: false };
  if (manifestFile.size > MAX_MANIFEST_BYTES) {
    return { valid: false, reason: `manifest.json exceeded ${MAX_MANIFEST_BYTES} byte limit`, codeVerified: false };
  }
  return yield* checkSignature(allOf(manifestFile), publicKeyPem, function* () {
    const digests: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const [relPosix, file] of files) {
      const hash = createHash('sha256');
      for (const piece of file.pieces()) {
        hash.update(piece);
        yield;
      }
      digests[relPosix] = `sha256:${hash.digest('hex')}`;
      yield;
    }
    const { 'manifest.json': manifestDigest, ...code } = digests;
    return { rootRealpath: '', files: code, aggregateDigest: aggregateDigestOf(digests), manifestDigest };
  }, opts);
}

function* checkSignature(
  manifestBytes: Buffer,
  publicKeyPem: string,
  snapshotOf: (mainFile: string) => Steps<PluginDirectorySnapshot>,
  opts: SignatureOptions | undefined,
): Steps<PluginSignatureVerificationResult> {
  const manifestDigest = `sha256:${createHash('sha256').update(manifestBytes).digest('hex')}`;
  let raw: unknown;
  try {
    raw = JSON.parse(manifestBytes.toString('utf8'));
  } catch {
    return { valid: false, reason: 'Unparseable manifest.json', codeVerified: false };
  }
  const parsed = validatePluginManifest(raw);
  if (!parsed.ok) {
    return { valid: false, reason: parsed.errors.join('; '), codeVerified: false };
  }
  const manifest = parsed.manifest;
  if (!manifest.signature) {
    return { valid: false, reason: NOT_SIGNED, codeVerified: false };
  }

  let verifiedSig = false;
  try {
    // Verify against the FULL raw parsed manifest object (minus signature) so injected/tampered extra fields ALWAYS fail verification
    const payload = canonicalManifestSignPayload(raw as Record<string, unknown>);
    verifiedSig = cryptoVerify(null, payload, publicKeyPem, Buffer.from(manifest.signature, 'base64'));
  } catch (err) {
    return {
      valid: false,
      reason: `Ed25519 verification error: ${err instanceof Error ? err.message : String(err)}`,
      codeVerified: false,
    };
  }
  if (!verifiedSig) {
    return { valid: false, reason: WRONG_SIGNATURE, codeVerified: false };
  }

  let snapshot: PluginDirectorySnapshot;
  try {
    snapshot = yield* snapshotOf(manifest.main ?? 'index.js');
  } catch (err) {
    return {
      valid: false,
      reason: err instanceof Error ? err.message : String(err),
      codeVerified: false,
    };
  }
  if (snapshot.manifestDigest !== manifestDigest) {
    return {
      valid: false,
      reason: 'manifest.json changed while its signature was being checked.',
      codeVerified: false,
    };
  }

  const fingerprint = computePublicKeyFingerprint(publicKeyPem);
  const declared = manifest.codeDigests;
  if (!declared || Object.keys(declared).length === 0) {
    if (opts?.requireCodeDigests) {
      return { valid: false, reason: 'Manifest missing required codeDigests', codeVerified: false };
    }
    return { valid: true, codeVerified: false, signatureFingerprint: fingerprint, aggregateDigest: snapshot.aggregateDigest };
  }

  // Every declared file must exist and match exactly
  for (const [relPath, expectedDigest] of Object.entries(declared)) {
    const actual = Object.hasOwn(snapshot.files, relPath) ? snapshot.files[relPath] : undefined;
    if (!actual) {
      return { valid: false, reason: `Signed file missing from plugin directory: "${relPath}"`, codeVerified: false };
    }
    if (actual !== expectedDigest) {
      return { valid: false, reason: `Tampered file detected: "${relPath}"`, codeVerified: false };
    }
  }
  // Every executable/config file on disk must be covered by signed codeDigests (fail closed on extra unsigned files)
  for (const relPath of Object.keys(snapshot.files)) {
    if (!Object.hasOwn(declared, relPath)) {
      return { valid: false, reason: `Unsigned extra code/config file detected: "${relPath}"`, codeVerified: false };
    }
  }

  return {
    valid: true,
    codeVerified: true,
    signatureFingerprint: fingerprint,
    aggregateDigest: snapshot.aggregateDigest,
    snapshot,
  };
}

export const KNOWN_BUNDLE_TRUST_KINDS = ['plugin', 'skill', 'hook-pack', 'policy-pack'] as const;
const KNOWN_BUNDLE_TRUST_KIND_SET = new Set<string>(KNOWN_BUNDLE_TRUST_KINDS);

export function trustRecordKey(pluginName: string, kind?: string): string {
  const trimmedKind = kind?.trim();
  if (!trimmedKind) return pluginName;
  if (pluginName.startsWith(`${trimmedKind}:`)) return pluginName;
  return `${trimmedKind}:${pluginName}`;
}

function splitQualifiedTrustName(pluginName: string): { readonly kind?: string | undefined; readonly id: string } {
  const colonIdx = pluginName.indexOf(':');
  if (colonIdx > 0) {
    const prefix = pluginName.slice(0, colonIdx);
    const rest = pluginName.slice(colonIdx + 1);
    if (KNOWN_BUNDLE_TRUST_KIND_SET.has(prefix) && rest.length > 0) {
      return { kind: prefix, id: rest };
    }
  }
  return { id: pluginName };
}

function inferBundleKindFromDir(pluginDir: string | undefined, bareId: string): string | undefined {
  if (!pluginDir) return undefined;
  for (const filename of ['goodvibes-bundle.json', 'manifest.json'] as const) {
    try {
      const manifestPath = join(pluginDir, filename);
      if (existsSync(manifestPath)) {
        const parsed = JSON.parse(readRegularFileNoFollow(manifestPath, MAX_MANIFEST_BYTES).toString('utf8')) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const rec = parsed as Record<string, unknown>;
          const kind = typeof rec['kind'] === 'string' ? rec['kind'].trim() : '';
          const id = typeof rec['id'] === 'string' ? rec['id'].trim() : '';
          if (KNOWN_BUNDLE_TRUST_KIND_SET.has(kind) && (!id || id === bareId)) {
            return kind;
          }
        }
      }
    } catch {
      // ignore missing or unreadable manifest file
    }
  }
  const base = pluginDir.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? '';
  for (const kind of KNOWN_BUNDLE_TRUST_KINDS) {
    if (base === `${kind}-${bareId}`) {
      return kind;
    }
  }
  return undefined;
}

function legacyRecordBelongsToOtherKind(record: PluginTrustRecord, expectedKind: string, bareId: string): boolean {
  if (record.kind && record.kind !== expectedKind) return true;
  if (!record.boundDir) return false;
  const inferred = inferBundleKindFromDir(record.boundDir, bareId);
  if (inferred && inferred !== expectedKind) return true;
  return false;
}

export interface PluginTrustRecord {
  readonly pluginName: string;
  readonly kind?: string | undefined;
  readonly tier: PluginTrustTier;
  readonly updatedAt: string;
  readonly grantedBy: 'operator' | 'signed-manifest';
  readonly signatureFingerprint?: string | undefined;
  readonly signatureAlgorithm?: 'ed25519-v1' | undefined;
  readonly codeVerified?: boolean | undefined;
  readonly operatorConfirmed?: boolean | undefined;
  readonly boundDir?: string | undefined;
  readonly contentDigest?: string | undefined;
  /** Not there when its trust was taken away, or when it was stopped or broke down by itself. */
  readonly ranLast?: RanLastTrust | undefined;
}

/** The version that ran last, and what it could do. `last-run-version.ts` keeps its files when another one is installed over it. */
export interface RanLastTrust {
  readonly tier: 'limited' | 'trusted';
  readonly contentDigest: string;
}

function ranLastIn(value: unknown): RanLastTrust | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const { tier, contentDigest } = value as Record<string, unknown>;
  return (tier === 'limited' || tier === 'trusted') && typeof contentDigest === 'string' && SHA256_DIGEST_RE.test(contentDigest)
    ? { tier, contentDigest }
    : undefined;
}

export interface ResolvedPluginTrust {
  readonly effectiveTier: PluginTrustTier;
  readonly record?: PluginTrustRecord | undefined;
  readonly unappliedTier?: 'files-changed' | 'moved' | 'unbound' | undefined;
}

/**
 * Resolve the runtime-effective trust tier for a content-bound trust resolution:
 * - Preserves `'trusted'` when `codeVerified === true` (Ed25519 signature + code digests verified),
 *   when `allowUnverifiedTrusted === true` (explicit host override), OR when an operator explicitly
 *   confirmed an unsigned grant (`grantedBy === 'operator'`, `operatorConfirmed === true`, and
 *   content-bound via `contentDigest`).
 * - Otherwise downgrades unverified `'trusted'` grants to `'limited'`.
 */
export function resolveEffectiveRuntimeTrustTier(
  resolved: ResolvedPluginTrust,
  allowUnverifiedTrusted: boolean,
): PluginTrustTier {
  if (resolved.effectiveTier !== 'trusted') return resolved.effectiveTier;
  if (allowUnverifiedTrusted) return 'trusted';
  const rec = resolved.record;
  if (rec?.codeVerified === true) return 'trusted';
  if (rec?.grantedBy === 'operator' && rec.operatorConfirmed === true && Boolean(rec.contentDigest)) {
    return 'trusted';
  }
  return 'limited';
}

interface TrustFileShape {
  readonly version: 1;
  readonly plugins: Record<string, PluginTrustRecord>;
}

/** The record of one with its key. An older one can be there without its kind. */
function recordIn({ plugins }: TrustFileShape, id: string, kind: string | undefined): readonly [string, PluginTrustRecord] | undefined {
  for (const key of [trustRecordKey(id, kind), id]) {
    const record = Object.hasOwn(plugins, key) ? plugins[key] : undefined;
    if (record && (key !== id || !kind || !legacyRecordBelongsToOtherKind(record, kind, id))) return [key, record];
  }
  return undefined;
}

/**
 * Content-bound plugin trust store (`~/.goodvibes/v4/plugin-trust.json`, `0o600`).
 * Automatically degrades trust to `'untrusted'` whenever plugin files change or move directories.
 */
export class PluginTrustStore {
  constructor(readonly filePath: string) {}

  private load(): TrustFileShape {
    const empty = (): TrustFileShape => ({ version: 1, plugins: Object.create(null) as Record<string, PluginTrustRecord> });
    try {
      const raw = readRegularFileNoFollow(this.filePath, MAX_MANIFEST_BYTES).toString('utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const obj = parsed as Record<string, unknown>;
        if (obj['version'] === 1 && obj['plugins'] && typeof obj['plugins'] === 'object' && !Array.isArray(obj['plugins'])) {
          const cleanPlugins: Record<string, PluginTrustRecord> = Object.create(null) as Record<string, PluginTrustRecord>;
          for (const [k, v] of Object.entries(obj['plugins'] as Record<string, unknown>)) {
            if (FORBIDDEN_PROTO_KEYS.has(k)) continue;
            if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
            const rec = v as Record<string, unknown>;
            const tier = rec['tier'];
            if (tier !== 'untrusted' && tier !== 'limited' && tier !== 'trusted') continue;
            const pluginName = rec['pluginName'];
            if (typeof pluginName !== 'string' || pluginName.trim().length === 0 || FORBIDDEN_PROTO_KEYS.has(pluginName)) {
              continue;
            }
            const kind = rec['kind'];
            if (kind !== undefined && (typeof kind !== 'string' || kind.trim().length === 0)) continue;
            const boundDir = rec['boundDir'];
            if (boundDir !== undefined && (typeof boundDir !== 'string' || boundDir.trim().length === 0)) continue;
            const contentDigest = rec['contentDigest'];
            if (contentDigest !== undefined && (typeof contentDigest !== 'string' || !SHA256_DIGEST_RE.test(contentDigest))) {
              continue;
            }
            const codeVerified = rec['codeVerified'];
            if (codeVerified !== undefined && typeof codeVerified !== 'boolean') continue;
            const operatorConfirmed = rec['operatorConfirmed'];
            if (operatorConfirmed !== undefined && typeof operatorConfirmed !== 'boolean') continue;
            const grantedByRaw = rec['grantedBy'];
            if (grantedByRaw !== undefined && grantedByRaw !== 'operator' && grantedByRaw !== 'signed-manifest') {
              continue;
            }
            const updatedAtRaw = rec['updatedAt'];
            if (updatedAtRaw !== undefined && typeof updatedAtRaw !== 'string') continue;
            const sigFp = rec['signatureFingerprint'];
            if (sigFp !== undefined && (typeof sigFp !== 'string' || sigFp.trim().length === 0)) continue;
            const sigAlg = rec['signatureAlgorithm'];
            if (sigAlg !== undefined && sigAlg !== 'ed25519-v1') continue;
            const ranLast = ranLastIn(rec['ranLast']);

            cleanPlugins[k] = {
              pluginName,
              ...(kind !== undefined ? { kind } : {}),
              tier,
              updatedAt: updatedAtRaw ?? '',
              grantedBy: grantedByRaw ?? 'operator',
              ...(sigFp !== undefined ? { signatureFingerprint: sigFp } : {}),
              ...(sigAlg !== undefined ? { signatureAlgorithm: sigAlg } : {}),
              ...(codeVerified !== undefined ? { codeVerified } : {}),
              ...(operatorConfirmed !== undefined ? { operatorConfirmed } : {}),
              ...(boundDir !== undefined ? { boundDir } : {}),
              ...(contentDigest !== undefined ? { contentDigest } : {}),
              ...(ranLast ? { ranLast } : {}),
            };
          }
          return { version: 1, plugins: cleanPlugins };
        }
      }
    } catch { /* missing, symlinked, oversize, or corrupt store fails closed to empty */ }
    return empty();
  }

  private save(data: TrustFileShape): void {
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.tmp.${process.pid}.${randomUUID()}`;
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.filePath);
  }

  setTrust(
    pluginName: string,
    tier: PluginTrustTier,
    opts?: {
      readonly kind?: string | undefined;
      readonly pluginDir?: string | undefined;
      readonly mainFile?: string | undefined;
      readonly snapshot?: PluginDirectorySnapshot | undefined;
      readonly expectedAggregateDigest?: string | undefined;
      readonly grantedBy?: 'operator' | 'signed-manifest' | undefined;
      readonly signatureFingerprint?: string | undefined;
      readonly codeVerified?: boolean | undefined;
      readonly operatorConfirmed?: boolean | undefined;
    },
  ): PluginTrustRecord {
    if (!pluginName || FORBIDDEN_PROTO_KEYS.has(pluginName)) {
      throw new Error(`Invalid plugin name: "${pluginName}"`);
    }
    if (tier !== 'untrusted' && tier !== 'limited' && tier !== 'trusted') {
      throw new Error(`Invalid plugin trust tier: "${String(tier)}"`);
    }
    const split = splitQualifiedTrustName(pluginName);
    if (!split.id || FORBIDDEN_PROTO_KEYS.has(split.id)) {
      throw new Error(`Invalid plugin name: "${pluginName}"`);
    }
    if (opts?.expectedAggregateDigest !== undefined && !SHA256_DIGEST_RE.test(opts.expectedAggregateDigest)) {
      throw new Error(`Invalid expectedAggregateDigest: "${opts.expectedAggregateDigest}"`);
    }
    let effectiveKind =
      opts?.kind?.trim()
      || split.kind
      || inferBundleKindFromDir(opts?.pluginDir ?? opts?.snapshot?.rootRealpath, split.id);
    let boundDir: string | undefined;
    let contentDigest: string | undefined;
    if (opts?.snapshot) {
      if (!opts.snapshot.rootRealpath || !SHA256_DIGEST_RE.test(opts.snapshot.aggregateDigest)) {
        throw new Error('Invalid plugin directory snapshot provided to setTrust()');
      }
      if (opts.pluginDir) {
        const expectedRoot = realPath(resolve(opts.pluginDir));
        if (opts.snapshot.rootRealpath !== expectedRoot) {
          throw new Error(
            `Snapshot root "${opts.snapshot.rootRealpath}" does not match pluginDir "${expectedRoot}"`,
          );
        }
      }
      if (opts.expectedAggregateDigest !== undefined && opts.snapshot.aggregateDigest !== opts.expectedAggregateDigest) {
        throw new Error(
          `Plugin directory snapshot digest mismatch (expected ${opts.expectedAggregateDigest}, got ${opts.snapshot.aggregateDigest})`,
        );
      }
      boundDir = opts.snapshot.rootRealpath;
      contentDigest = opts.snapshot.aggregateDigest;
    } else if (opts?.pluginDir) {
      const snap = computePluginDirectorySnapshot(opts.pluginDir, opts.mainFile);
      if (opts.expectedAggregateDigest !== undefined && snap.aggregateDigest !== opts.expectedAggregateDigest) {
        throw new Error(
          `Plugin directory contents changed during trust grant (expected ${opts.expectedAggregateDigest}, got ${snap.aggregateDigest})`,
        );
      }
      boundDir = snap.rootRealpath;
      contentDigest = snap.aggregateDigest;
    } else if (opts?.expectedAggregateDigest !== undefined) {
      throw new Error('expectedAggregateDigest requires pluginDir or snapshot');
    }
    const data = this.load();
    if (!effectiveKind) {
      // If caller passed a bare ID without kind and matching qualified record(s) already exist,
      // never write a shadowed bare duplicate that leaves higher-tier qualified records active.
      const existingQualified = KNOWN_BUNDLE_TRUST_KINDS
        .map((k) => ({ kind: k, key: trustRecordKey(split.id, k) }))
        .filter((entry) => Object.hasOwn(data.plugins, entry.key));
      if (boundDir && existingQualified.length > 0) {
        const dirMatches = existingQualified.filter((entry) => data.plugins[entry.key]!.boundDir === boundDir);
        if (dirMatches.length === 1) {
          effectiveKind = dirMatches[0]!.kind;
        }
      }
      const hasBare = Object.hasOwn(data.plugins, split.id);
      const bareEntry = hasBare ? data.plugins[split.id]! : undefined;
      if (!effectiveKind && existingQualified.length === 1) {
        const onlyKind = existingQualified[0]!.kind;
        if (!bareEntry || !legacyRecordBelongsToOtherKind(bareEntry, onlyKind, split.id)) {
          effectiveKind = onlyKind;
        }
      }
      if (!effectiveKind && existingQualified.length > 0) {
        // Ambiguous bare ID: multiple qualified kinds exist (or a qualified kind plus a bare record
        // belonging to a distinct kind). Fail closed:
        // - For downgrades to 'untrusted', downgrade ALL matching qualified records and any bare record.
        // - For grants ('limited'/'trusted'), require an explicit qualified kind:id or --dir.
        if (tier === 'untrusted') {
          const nowIso = new Date().toISOString();
          const grantedBy = opts?.grantedBy ?? 'operator';
          for (const entry of existingQualified) {
            data.plugins[entry.key] = {
              pluginName: split.id,
              kind: entry.kind,
              tier: 'untrusted',
              updatedAt: nowIso,
              grantedBy,
            };
          }
          if (hasBare) {
            delete data.plugins[split.id];
          }
          this.save(data);
          return {
            pluginName: split.id,
            tier: 'untrusted',
            updatedAt: nowIso,
            grantedBy,
          };
        }
        const kindsLabel = existingQualified.map((e) => e.kind).join(', ');
        throw new Error(
          `Ambiguous bare bundle id "${split.id}" matches multiple trust records (${kindsLabel}); specify a qualified id (e.g. "${existingQualified[0]!.kind}:${split.id}") or pass pluginDir.`,
        );
      }
    }
    const storageKey = trustRecordKey(split.id, effectiveKind);
    if (!storageKey || FORBIDDEN_PROTO_KEYS.has(storageKey)) {
      throw new Error(`Invalid plugin name: "${pluginName}"`);
    }
    const ranLast = tier === 'untrusted' ? undefined : recordIn(data, split.id, effectiveKind)?.[1].ranLast;
    const record: PluginTrustRecord = {
      pluginName: split.id,
      ...(effectiveKind ? { kind: effectiveKind } : {}),
      tier,
      updatedAt: new Date().toISOString(),
      grantedBy: opts?.grantedBy ?? 'operator',
      ...(opts?.signatureFingerprint ? { signatureFingerprint: opts.signatureFingerprint, signatureAlgorithm: 'ed25519-v1' as const } : {}),
      ...(opts?.codeVerified !== undefined ? { codeVerified: opts.codeVerified } : {}),
      ...(opts?.operatorConfirmed !== undefined ? { operatorConfirmed: opts.operatorConfirmed } : {}),
      ...(boundDir !== undefined ? { boundDir } : {}),
      ...(contentDigest !== undefined ? { contentDigest } : {}),
      ...(ranLast ? { ranLast } : {}),
    };
    data.plugins[storageKey] = record;
    // Migrate/remove any legacy bare key belonging to this same kind so stale higher-tier
    // bare entries can never linger and resurrect on future revocation.
    if (effectiveKind && storageKey !== split.id && Object.hasOwn(data.plugins, split.id)) {
      const legacy = data.plugins[split.id]!;
      if (!legacyRecordBelongsToOtherKind(legacy, effectiveKind, split.id)) {
        delete data.plugins[split.id];
      }
    }
    this.save(data);
    return record;
  }

  getTrust(pluginName: string, kind?: string): PluginTrustRecord | undefined {
    const data = this.load();
    const split = splitQualifiedTrustName(pluginName);
    const effectiveKind = kind?.trim() || split.kind;
    if (effectiveKind) return recordIn(data, split.id, effectiveKind)?.[1];
    const candidates = KNOWN_BUNDLE_TRUST_KINDS
      .map((k) => ({ kind: k, key: trustRecordKey(pluginName, k) }))
      .filter((entry) => Object.hasOwn(data.plugins, entry.key));
    if (Object.hasOwn(data.plugins, pluginName)) {
      const bare = data.plugins[pluginName]!;
      if (candidates.length === 1 && !legacyRecordBelongsToOtherKind(bare, candidates[0]!.kind, pluginName)) {
        return data.plugins[candidates[0]!.key];
      }
      return bare;
    }
    return candidates.length === 1 ? data.plugins[candidates[0]!.key] : undefined;
  }

  /** Notes which version runs, or with `undefined` that none is to run again when a newer one doesn't start. */
  noteRan(id: string, kind: string, ranLast: RanLastTrust | undefined): void {
    const data = this.load();
    const [key, record] = recordIn(data, id, kind) ?? [];
    if (key === undefined || !record) return;
    if (record.ranLast?.tier === ranLast?.tier && record.ranLast?.contentDigest === ranLast?.contentDigest) return;
    const { ranLast: _, ...others } = record;
    data.plugins[key] = { ...others, ...(ranLast ? { ranLast } : {}) };
    this.save(data);
  }

  revoke(pluginName: string, kind?: string): boolean {
    const data = this.load();
    const split = splitQualifiedTrustName(pluginName);
    const effectiveKind = kind?.trim() || split.kind;
    if (effectiveKind) {
      const qualified = trustRecordKey(split.id, effectiveKind);
      let removed = false;
      if (Object.hasOwn(data.plugins, qualified)) {
        delete data.plugins[qualified];
        removed = true;
      }
      // Also remove any legacy bare key that `getTrust`/`tierFor` would fall back to for this kind,
      // preventing revoked plugins from staying trusted or resurrecting at a prior higher tier.
      if (Object.hasOwn(data.plugins, split.id)) {
        const legacy = data.plugins[split.id]!;
        if (!legacyRecordBelongsToOtherKind(legacy, effectiveKind, split.id)) {
          delete data.plugins[split.id];
          removed = true;
        }
      }
      if (removed) this.save(data);
      return removed;
    }
    let removed = false;
    if (Object.hasOwn(data.plugins, pluginName)) {
      delete data.plugins[pluginName];
      removed = true;
    }
    for (const k of KNOWN_BUNDLE_TRUST_KINDS) {
      const qualified = trustRecordKey(pluginName, k);
      if (Object.hasOwn(data.plugins, qualified)) {
        delete data.plugins[qualified];
        removed = true;
      }
    }
    if (!removed) return false;
    this.save(data);
    return true;
  }

  list(): readonly PluginTrustRecord[] {
    return Object.values(this.load().plugins);
  }

  tierFor(pluginName: string, pluginDir?: string, mainFile?: string, kind?: string): ResolvedPluginTrust {
    return doAtOnce(this.tierInSteps(pluginName, pluginDir, mainFile, kind));
  }

  *tierInSteps(pluginName: string, pluginDir?: string, mainFile?: string, kind?: string): Steps<ResolvedPluginTrust> {
    let snap: PluginDirectorySnapshot | undefined;
    let snapFailed = false;
    if (pluginDir) {
      try {
        snap = yield* snapshotInSteps(pluginDir, mainFile);
      } catch {
        snapFailed = true;
      }
    }
    return this.resolveTrustForSnapshot(pluginName, snap, snapFailed, pluginDir, kind);
  }

  /**
   * Evaluate trust against a pre-captured `PluginDirectorySnapshot` so callers can
   * perform trust verification and payload parsing from a single `O_NOFOLLOW` snapshot
   * without re-reading the directory from disk (eliminating TOCTOU).
   */
  tierForSnapshot(
    pluginName: string,
    snapshot: PluginDirectorySnapshot,
    kind?: string,
  ): ResolvedPluginTrust {
    return this.resolveTrustForSnapshot(pluginName, snapshot, false, snapshot.rootRealpath, kind);
  }

  private resolveTrustForSnapshot(
    pluginName: string,
    snap: PluginDirectorySnapshot | undefined,
    snapFailed: boolean,
    pluginDir?: string,
    kind?: string,
  ): ResolvedPluginTrust {
    const data = this.load();
    const split = splitQualifiedTrustName(pluginName);
    const effectiveKind =
      kind?.trim()
      || split.kind
      || inferBundleKindFromDir(pluginDir, split.id);
    let record: PluginTrustRecord | undefined;
    if (effectiveKind) {
      const qualified = trustRecordKey(split.id, effectiveKind);
      if (Object.hasOwn(data.plugins, qualified)) {
        record = data.plugins[qualified];
      } else if (Object.hasOwn(data.plugins, split.id)) {
        const legacy = data.plugins[split.id]!;
        if (!legacyRecordBelongsToOtherKind(legacy, effectiveKind, split.id)) {
          record = legacy;
        }
      }
    } else {
      // Check qualified entries first so a pre-existing legacy bare entry cannot shadow
      // a newer qualified record (e.g., after a tier downgrade).
      const kindMatches = KNOWN_BUNDLE_TRUST_KINDS
        .map((k) => ({ kind: k, key: trustRecordKey(pluginName, k) }))
        .filter((entry) => Object.hasOwn(data.plugins, entry.key))
        .map((entry) => ({ kind: entry.kind, record: data.plugins[entry.key]! }));
      let dirReal: string | undefined = snap?.rootRealpath;
      if (!dirReal && pluginDir && kindMatches.length > 0) {
        try {
          dirReal = realPath(pluginDir);
        } catch {
          dirReal = undefined;
        }
      }
      if (dirReal && kindMatches.length > 0) {
        const matchedByDir = kindMatches.find((m) => m.record.boundDir === dirReal);
        if (matchedByDir) {
          record = matchedByDir.record;
        }
      }
      if (!record && Object.hasOwn(data.plugins, pluginName)) {
        const bare = data.plugins[pluginName]!;
        if (kindMatches.length === 1 && !legacyRecordBelongsToOtherKind(bare, kindMatches[0]!.kind, pluginName)) {
          record = kindMatches[0]!.record;
        } else if (kindMatches.length === 0) {
          record = bare;
        }
      } else if (!record && kindMatches.length === 1) {
        record = kindMatches[0]!.record;
      }
    }
    if (!record) return { effectiveTier: 'untrusted' };
    if (record.tier !== 'limited' && record.tier !== 'trusted') {
      return { effectiveTier: 'untrusted', record };
    }

    if (!pluginDir && !snap) {
      if (!record.boundDir || !record.contentDigest) {
        return { effectiveTier: 'untrusted', record, unappliedTier: 'unbound' };
      }
      return { effectiveTier: record.tier, record };
    }

    if (!record.boundDir || !record.contentDigest) {
      return { effectiveTier: 'untrusted', record, unappliedTier: 'unbound' };
    }

    if (snapFailed || !snap) {
      return { effectiveTier: 'untrusted', record, unappliedTier: 'files-changed' };
    }
    if (snap.rootRealpath !== record.boundDir) {
      return { effectiveTier: 'untrusted', record, unappliedTier: 'moved' };
    }
    if (snap.aggregateDigest !== record.contentDigest) {
      return { effectiveTier: 'untrusted', record, unappliedTier: 'files-changed' };
    }
    return { effectiveTier: record.tier, record };
  }
}
