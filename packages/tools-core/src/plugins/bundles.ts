import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { asksForTrust } from '@goodvibes/contracts';
import { doAtOnce, realPath, type Steps } from '@goodvibes/sandbox';
import { allOf, assertRoom, bytesInMemory, fileIn, whyNotWritten, writeFileInSteps, type BundleBytes, type BundleFile } from './bundle-archive.ts';
import {
  isPluginCapability,
  MAX_MANIFEST_BYTES,
  PLUGIN_NAME_RE,
  PluginTrustStore,
  readRegularFileNoFollow,
  type PluginCapability,
  type PluginTrustTier,
  resolveCapabilityManifest,
} from './trust.ts';
import { beingWritten, deleteAside, finishSwaps, keptName, swapNames } from './bundle-swap.ts';
import type { PinnedBundleSource } from './signed-catalog.ts';
export {
  computeEd25519SpkiFingerprint,
  parseMarketplaceIndex,
  signMarketplaceIndexV2,
  verifyMarketplaceIndexV2,
  type GovernedMarketplaceIndex,
  type GovernedMarketplaceIndexV1,
  type GovernedMarketplaceIndexV2,
  type ParseMarketplaceIndexOptions,
  type PinnedBundleSource,
  type PinnedMarketplaceIndexEntry,
  type SignMarketplaceIndexV2Input,
  type VerifyMarketplaceIndexV2Options,
  type VerifyMarketplaceIndexV2Result,
} from './signed-catalog.ts';

/**
 * Signed/SHA-256 pinned capability bundles, safe USTAR tar unpacker, quarantine planner,
 * runtime bundle capability guard, and governed marketplace index parser.
 */

export { deletionsEnded } from './bundle-swap.ts';
export { BundlePinRefusal, fetchAndVerifyBundle, isAddressForSsh, SHA256_HEX_RE, type VerifiedBundle } from './bundle-download.ts';
export { fetchCatalog, readCatalogFile } from './catalog-source.ts';

export const RESERVED_GRANT_FILENAME = '.bundle-grant.json';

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
  readonly quarantine:
    | { readonly required: false; readonly revokedCapabilities: readonly PluginCapability[]; readonly reason?: undefined }
    | { readonly required: true; readonly revokedCapabilities: readonly PluginCapability[]; readonly reason: string };
}

export function planBundleActivation(
  manifest: BundleManifestV1,
  opts?: { readonly trustTier?: PluginTrustTier | undefined },
): BundleActivationPlan {
  const trustTier: PluginTrustTier = opts?.trustTier ?? 'untrusted';
  const resolved = resolveCapabilityManifest(manifest.capabilities.runtime, trustTier);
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
    quarantine: resolved.highRiskWithheld.length === 0
      ? { required: false, revokedCapabilities: resolved.withheld }
      : {
          required: true,
          revokedCapabilities: resolved.withheld,
          reason: `It asks to ${asksForTrust(resolved.highRiskWithheld)}, which only a trusted one may.`,
        },
  };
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
  /** They are read from the archive when they are needed. */
  readonly files: ReadonlyMap<string, BundleFile>;
}

const NOT_A_BUNDLE = 'Bundle payload is neither a valid USTAR tar archive nor a bare goodvibes-bundle.json.';

export const unpackBundleArchive = (archive: Uint8Array | BundleBytes): UnpackedBundle => doAtOnce(unpackInSteps(archive));

/**
 * Unpack a USTAR tar bundle (or bare `goodvibes-bundle.json`) with fail-closed archive safety:
 * regular files + directories + safe PAX only; refuses symlinks, devices, `..`, absolute paths,
 * drive letters, backslashes, NUL bytes, duplicate entries, file/dir conflicts, and `.bundle-grant.json`.
 */
export function* unpackInSteps(from: Uint8Array | BundleBytes): Steps<UnpackedBundle> {
  const archive = from instanceof Uint8Array ? bytesInMemory(from) : from;
  const isTar = archive.size >= 512 && readTarString(archive.read(0, 512), 257, 5) === 'ustar';

  if (!isTar) {
    if (archive.size > MAX_MANIFEST_BYTES) throw new Error(NOT_A_BUNDLE);
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder('utf-8').decode(archive.read(0, archive.size)));
    } catch {
      throw new Error(NOT_A_BUNDLE);
    }
    const validated = validateBundleManifest(parsed);
    if (!validated.ok) {
      throw new Error(`Invalid bundle manifest: ${validated.errors.join('; ')}`);
    }
    return { manifest: validated.manifest, files: new Map([['goodvibes-bundle.json', fileIn(archive, 0, archive.size)]]) };
  }

  const files = new Map<string, BundleFile>();
  const dirs = new Set<string>();
  const filesLower = new Set<string>();
  const dirsLower = new Set<string>();
  let offset = 0;
  let nextPaxPath: string | undefined;
  let hasPendingPax = false;
  let sawZeroEof = false;

  while (offset + 512 <= archive.size) {
    yield;
    const header = archive.read(offset, 512);
    if (header.every((b) => b === 0)) {
      if (hasPendingPax) {
        throw new Error('Dangling PAX extended header before end-of-archive.');
      }
      for (const piece of fileIn(archive, offset + 512, archive.size - offset - 512).pieces()) {
        if (piece.some((byte) => byte !== 0)) {
          throw new Error('Refused trailing non-zero data after tar end-of-archive zero block.');
        }
        yield;
      }
      sawZeroEof = true;
      break;
    }
    if (!verifyTarChecksum(header)) {
      throw new Error(`Corrupt tar header checksum at offset ${offset}`);
    }
    const typeFlag = String.fromCharCode(header[156]!);
    const size = readTarOctal(header, 124, 12);
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > archive.size) {
      throw new Error('Truncated tar archive entry');
    }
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
      // It holds the name of one file.
      if (size > MAX_MANIFEST_BYTES) throw new Error('Malformed PAX header record');
      const pax = parsePaxRecords(archive.read(dataStart, size));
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
      files.set(relPath, fileIn(archive, dataStart, size));
      filesLower.add(relLower);
    }
  }

  if (hasPendingPax) {
    throw new Error('Dangling PAX extended header at end of bundle archive.');
  }
  if (!sawZeroEof && offset !== archive.size) {
    throw new Error('Truncated tar archive or trailing unaligned data at end of bundle archive.');
  }

  const manifestFile = files.get('goodvibes-bundle.json');
  if (!manifestFile) {
    throw new Error('Bundle archive missing required top-level "goodvibes-bundle.json".');
  }
  let manifestJson: unknown;
  try {
    if (manifestFile.size > MAX_MANIFEST_BYTES) throw new Error('No manifest is as large as that.');
    manifestJson = JSON.parse(new TextDecoder('utf-8').decode(allOf(manifestFile)));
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
  const real = realPath(abs);
  if (expectedParentReal !== undefined) {
    const rel = relative(expectedParentReal, real);
    if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || isAbsolute(rel)) {
      throw new Error(`Refused ${label} escaping "${expectedParentReal}": "${real}"`);
    }
  }
  return { abs, real };
}

const trustFileBeside = (ecosystemDir: string): string => join(dirname(resolve(ecosystemDir)), 'plugin-trust.json');

export interface BundleInstallation {
  readonly unpacked: UnpackedBundle;
  readonly source: PinnedBundleSource;
  readonly sha256: string;
  readonly ecosystemDir: string;
  readonly trustTier?: PluginTrustTier | undefined;
}

export const installVerifiedBundle = (params: BundleInstallation): InstalledBundleReceipt => doAtOnce(installInSteps(params));

/** Writes the files in steps, and then puts all of it in its place at once. */
export function* installInSteps(params: BundleInstallation): Steps<InstalledBundleReceipt> {
  const plan = planBundleActivation(params.unpacked.manifest, { trustTier: params.trustTier });
  const m = params.unpacked.manifest;
  if (typeof m.id !== 'string' || !PLUGIN_NAME_RE.test(m.id) || typeof m.kind !== 'string' || !ALLOWED_BUNDLE_KINDS.has(m.kind)) {
    throw new Error(`Refused to install bundle with invalid identity: "${String(m.kind)}:${String(m.id)}"`);
  }
  const ecosystemRoot = ensureConfinedRealDirectory(params.ecosystemDir, 'ecosystem directory');
  const bundlesRootDir = ensureConfinedRealDirectory(join(ecosystemRoot.abs, 'bundles'), 'bundles root', ecosystemRoot.real);
  const bundlesRoot = bundlesRootDir.abs;
  const plugin = `${m.kind}-${m.id}`;
  const installDir = join(bundlesRoot, plugin);
  finishSwaps(ecosystemRoot.abs);
  const names = swapNames(plugin);
  const stageDir = join(bundlesRoot, names.stage);
  const bytes = [...params.unpacked.files.values()].reduce((sum, { size }) => sum + size, 0);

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

  assertRoom(bundlesRoot, bytes);
  beingWritten.add(names.stage);
  const stageRoot = resolve(stageDir);
  try {
    mkdirSync(stageDir, { recursive: true, mode: 0o700 });
    for (const [relPath, content] of params.unpacked.files.entries()) {
      const dest = resolve(stageRoot, relPath);
      const rel = relative(stageRoot, dest);
      if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || isAbsolute(rel)) {
        throw new Error(`Refused bundle file escaping staging directory: "${relPath}"`);
      }
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      yield* writeFileInSteps(dest, content);
    }
    // When the one in place ran last, it runs again if this one doesn't start. One that is kept already is that one.
    const keptDir = join(bundlesRoot, keptName(plugin));
    const trust = new PluginTrustStore(trustFileBeside(ecosystemRoot.abs)).getTrust(m.id, m.kind);
    const isKept = trust?.ranLast !== undefined && trust.ranLast.contentDigest === trust.contentDigest && !existsSync(keptDir);
    const backupDir = join(bundlesRoot, swapNames(plugin, isKept).before);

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
    const receiptTmp = join(receiptsDir, names.receipt);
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
        if (swappedInstallDir) renameSync(installDir, stageDir);
        if (hadExisting && existsSync(backupDir)) renameSync(backupDir, installDir);
        rmSync(receiptTmp, { force: true });
      } catch { /* `finishSwaps` does it */ }
      throw swapErr;
    }
    if (hadExisting && existsSync(backupDir)) {
      if (isKept) renameSync(backupDir, keptDir);
      else deleteAside(backupDir, plugin);
    }
    return receipt;
  } catch (err) {
    deleteAside(stageDir, plugin);
    throw whyNotWritten(err, bundlesRoot, bytes);
  } finally {
    beingWritten.delete(names.stage);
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

/** The file with the last lines of a plugin's log. It goes when no bundle of that name is installed any more. */
export function pluginLogFile(dataDir: string, pluginId: string): string {
  return join(dataDir, 'plugin-logs', `${encodeURIComponent(pluginId)}.jsonl`);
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
  let removed: string | undefined;
  if (existsSync(bundlesRoot)) {
    const rootLst = lstatSync(bundlesRoot);
    if (rootLst.isSymbolicLink() || !rootLst.isDirectory()) {
      throw new Error(`Refused to remove bundle directory: bundles root "${bundlesRoot}" is not a real directory.`);
    }
    const bundlesRootReal = realPath(bundlesRoot);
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
      const realInstall = realPath(resolvedInstall);
      if (escapesRoot(bundlesRootReal, realInstall)) {
        throw new Error(`Refused to remove bundle directory outside "${bundlesRootReal}": "${match.installDir}"`);
      }
      // Cut off before the receipt is gone, the plugin comes back, without its trust.
      removed = join(bundlesRootReal, swapNames(`${match.kind}-${match.id}`).before);
      renameSync(realInstall, removed);
    }
  }

  // Revoke any matching trust-store record so re-installing the same bundle starts fresh at 'untrusted'.
  const explicitTrustStore = opts?.trustStore ?? (opts?.trustStorePath ? new PluginTrustStore(opts.trustStorePath) : undefined);
  if (explicitTrustStore) {
    explicitTrustStore.revoke(match.id, match.kind);
  } else {
    if (basename(resolve(ecosystemDir)) === 'ecosystem') {
      const siblingTrustPath = trustFileBeside(ecosystemDir);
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

  const receiptsRoot = resolve(ecosystemDir, 'installed');
  if (existsSync(receiptsRoot)) {
    const receiptsRootLst = lstatSync(receiptsRoot);
    if (receiptsRootLst.isSymbolicLink() || !receiptsRootLst.isDirectory()) {
      throw new Error(`Refused to remove bundle receipt: receipts root "${receiptsRoot}" is not a real directory.`);
    }
    const receiptsRootReal = realPath(receiptsRoot);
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
  const plugin = `${match.kind}-${match.id}`;
  const kept = join(bundlesRoot, keptName(plugin));
  if (removed) deleteAside(removed, plugin);
  if (existsSync(kept)) deleteAside(kept, plugin);
  return true;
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
