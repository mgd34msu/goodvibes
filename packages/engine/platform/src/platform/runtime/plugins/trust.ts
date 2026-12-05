/**
 * Plugin extension trust framework.
 *
 * Defines trust tiers (untrusted, limited, trusted), signed manifest
 * validation for the trusted tier, and the PluginTrustStore that manages
 * trust records with persistence support.
 *
 * The tier decides what a plugin may do, and the plugin loader enforces it
 * at every start (plugins/loader.ts, plugins/api.ts):
 *   - untrusted, panels, commands and reading files only: its registrations
 *                of tools, providers, event hooks, gateway methods, channels
 *                and delivery strategies are refused
 *   - limited  , also the tools, providers and hooks its manifest declares,
 *                and gateway methods, channels and delivery strategies
 *   - trusted  , also the high-risk capabilities it declares (shell.exec,
 *                filesystem.write, network.outbound); a plugin that declares
 *                one is not started below this tier, because code running in
 *                this process cannot be held to a capability it was refused
 * A registration the manifest does not declare is refused at every tier.
 */

import { createHash, createPrivateKey, createPublicKey, sign, timingSafeEqual, verify } from 'node:crypto';
import { readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { extname, join, posix, resolve, sep } from 'node:path';
import { types as nodeTypes } from 'node:util';
import { captureOwnedJson } from '../../gate/judgment-input.js';
import { logger } from '../../utils/logger.js';
import { HIGH_RISK_CAPABILITIES, type PluginCapability } from './types.js';

function isHighRiskCapability(capability: PluginCapability): boolean {
  return (HIGH_RISK_CAPABILITIES as ReadonlyArray<string>).includes(capability);
}

// ── Trust Tier ────────────────────────────────────────────────────────────────

/**
 * The three trust tiers available to a plugin.
 *
 * - `untrusted`, Default for newly discovered plugins: may add panels and
 *   commands and read files; it may not put tools before the model, receive
 *   prompts as a provider, subscribe to runtime events, answer gateway calls,
 *   or receive or deliver channel messages.
 * - `limited`  , Owner-reviewed plugin: the tools, providers and hooks its
 *   manifest declares, and gateway methods, channels and delivery strategies.
 *   High-risk capabilities stay withheld.
 * - `trusted`  , Everything it declares, high-risk included. Set by a verified
 *   signature or by the owner after one confirmation.
 */
export type PluginTrustTier = 'untrusted' | 'limited' | 'trusted';

/** Why a tier the owner set does not apply to the copy of a plugin found now (PluginTrustStore.unappliedTier). */
export type PluginTrustUnappliedReason = 'files-changed' | 'moved' | 'unbound';

/** A tier the owner set that is not applied to the copy found now, and why. */
export interface PluginUnappliedTier {
  readonly tier: Exclude<PluginTrustTier, 'untrusted'>;
  readonly why: PluginTrustUnappliedReason;
}

/**
 * The sentence that says why a set tier is not applied and how to apply it,
 * for refusals, capability readings and plugin lists.
 */
export function describeUnappliedTier(pluginName: string, unapplied: PluginUnappliedTier, typed?: string): string {
  // In a program, the control (no slash command carries it); the command line passes its own words (`goodvibes plugin`).
  const again = typed === undefined
    ? `set it to ${unapplied.tier} again (s on ${pluginName} in the Plugins tab of Tools and extensions)`
    : `set it again with ${typed} trust ${pluginName} ${unapplied.tier}`;
  if (unapplied.why === 'unbound') {
    return `its tier '${unapplied.tier}' was set by an earlier version, before a tier was bound to a plugin's files, so it runs untrusted; ${again}`;
  }
  const cause = unapplied.why === 'files-changed' ? 'for files that have since changed' : 'for a copy in a different folder';
  return `its tier '${unapplied.tier}' was set ${cause}, so it runs untrusted; review the change, then ${again}`;
}

// ── Trust Record ──────────────────────────────────────────────────────────────

/**
 * A persisted trust record for a single plugin.
 */
export interface PluginTrustRecord {
  /** Plugin identifier (manifest name). */
  readonly pluginName: string;
  /** Current trust tier. */
  tier: PluginTrustTier;
  /** Unix epoch ms when the trust record was last updated. */
  updatedAt: number;
  /** Who or what granted this trust level. */
  grantedBy: 'operator' | 'signed-manifest';
  /**
   * Fingerprint of the verified signature for trusted-tier plugins.
   * Undefined for untrusted/limited plugins.
   */
  signatureFingerprint?: string | undefined;
  /** Identifies the public-key verifier used for a persisted signed grant. */
  signatureAlgorithm?: 'ed25519-v1' | undefined;
  /** True when the verified signature covered SHA-256 digests of all plugin code files on disk. */
  codeVerified?: boolean | undefined;
  /** Optional human-readable note attached by the operator. */
  note?: string | undefined;
  /**
   * The copy the tier was given to: its directory and the content digest of
   * its manifest and every file in its directory (plugins/loader.ts pluginContentDigest). The
   * tier applies to that copy only; a same-named copy elsewhere, or this copy
   * after its code changed, starts untrusted until trust is given to it.
   */
  boundDir?: string | undefined;
  contentDigest?: string | undefined;
}

// ── Signature Validation ──────────────────────────────────────────────────────

/** File extensions whose bytes are covered by Ed25519 plugin code-byte digests. */
export const PLUGIN_CODE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.wasm',
  '.node',
  '.json',
  '.toml',
  '.yaml',
  '.yml',
]);

const CODE_DIGEST_VALUE_RE = /^sha256:[0-9a-f]{64}$/;
const FORBIDDEN_DIGEST_KEYS = new Set<string>(['__proto__', 'constructor', 'prototype']);

/** Options controlling Ed25519 plugin signature + code-byte digest verification. */
export interface PluginSignatureVerifyOptions {
  /**
   * Plugin root directory on disk. Required whenever the signed manifest includes
   * `codeDigests` (or `requireCodeDigests` is true) so every JS/TS/MJS/CJS file
   * under the plugin root is hashed and checked against the signed digests.
   */
  readonly pluginDir?: string | undefined;
  /**
   * When true, reject legacy manifest-only signatures that omit `codeDigests`.
   * Signed manifests that already carry `codeDigests` ALWAYS require on-disk
   * code-byte verification regardless of this flag.
   */
  readonly requireCodeDigests?: boolean | undefined;
  /**
   * Optional single-pass precomputed `codeDigests` snapshot (produced alongside
   * `contentDigest` from the exact same file-read buffers) to avoid multi-pass
   * filesystem TOCTOU windows when binding a trust record to a directory copy.
   */
  readonly precomputedCodeDigests?: Readonly<Record<string, string>> | undefined;
}

/** Single-pass filesystem snapshot capturing both full-tree file hashes and code-byte digests. */
export interface PluginDirectorySnapshot {
  readonly codeDigests: Record<string, string>;
  readonly allFiles: ReadonlyArray<readonly [string, string]>;
}

/** Result of verifying on-disk plugin code files against signed `codeDigests`. */
export type PluginCodeDigestVerificationResult =
  | { readonly valid: true; readonly fileCount: number }
  | { readonly valid: false; readonly reason: string };

/**
 * Result of validating a plugin's signed manifest (and code-byte digests when present).
 */
export interface SignatureValidationResult {
  /** Whether the signature (and code-byte digests, when present or required) is valid. */
  valid: boolean;
  /**
   * True when the signed manifest carried `codeDigests` and every JS/TS/MJS/CJS
   * file on disk matched its signed SHA-256 digest with no missing files, no
   * tampered bytes, no escaping symlinks, and no unexpected unsigned code files.
   * False for legacy manifest-only signatures or failed verifications.
   */
  codeVerified?: boolean | undefined;
  /** A stable fingerprint derived from the signature (e.g. hex digest prefix). */
  fingerprint?: string | undefined;
  /** Human-readable failure reason. Only set when `valid` is false. */
  reason?: string | undefined;
}

export interface SignablePluginManifest {
  readonly name: string;
  readonly version: string;
  readonly main?: string | undefined;
  readonly capabilities?: readonly string[] | undefined;
  readonly codeDigests?: Readonly<Record<string, string>> | undefined;
  readonly signature?: string | undefined;
}

function isWithinPluginRoot(candidateRealPath: string, realRoot: string): boolean {
  return candidateRealPath === realRoot
    || candidateRealPath.startsWith(realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`);
}

function isValidCodeDigestPath(relPath: string): boolean {
  if (!relPath || relPath.startsWith('/') || relPath.includes('\\') || relPath.includes('\0')) {
    return false;
  }
  if (FORBIDDEN_DIGEST_KEYS.has(relPath)) return false;
  const segments = relPath.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || FORBIDDEN_DIGEST_KEYS.has(seg)) {
      return false;
    }
  }
  return true;
}

function normalizeMainRelativePath(main: string | undefined): string | undefined {
  if (typeof main !== 'string') return undefined;
  const raw = main.trim();
  if (!raw || raw.includes('\0')) return undefined;
  const normalized = posix.normalize(raw.replace(/\\/g, '/')).replace(/^(\.\/)+/, '');
  return isValidCodeDigestPath(normalized) ? normalized : undefined;
}

function validateCodeDigestsShape(value: unknown): Readonly<Record<string, string>> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Plugin manifest codeDigests must be a plain object mapping relative paths to sha256 digests');
  }
  const entries = Object.entries(value as Record<string, unknown>);
  const out: Record<string, string> = {};
  for (const [relPath, digest] of entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (!isValidCodeDigestPath(relPath)) {
      throw new Error('Plugin manifest codeDigests contains an invalid relative path');
    }
    if (typeof digest !== 'string' || !CODE_DIGEST_VALUE_RE.test(digest)) {
      throw new Error('Plugin manifest codeDigests contains an invalid SHA-256 digest');
    }
    Object.defineProperty(out, relPath, {
      value: digest,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

/**
 * Single-pass directory walk reading each plugin file once into memory to
 * compute both:
 *   1. `codeDigests`: sorted `sha256:<hex>` digests for all executable/config
 *      code files (plus normalized `main`, excluding root `manifest.json`).
 *   2. `allFiles`: sorted `[relativePosixPath, sha256Base64Url | "link:<target>"]`
 *      entries matching `pluginContentDigest` bit-for-bit from the exact same
 *      in-memory file buffers (eliminating multi-pass ABA TOCTOU windows).
 *
 * Fails closed on dangling symlinks, symlinks escaping `pluginDir`, cyclic
 * directory symlinks, or unreadable files.
 */
export function computePluginDirectorySnapshot(
  pluginDir: string,
  options: { readonly main?: string | undefined } = {},
): PluginDirectorySnapshot {
  const realRoot = realpathSync(resolve(pluginDir));
  const normalizedMain = normalizeMainRelativePath(options.main);
  const codeEntries: Array<readonly [string, string]> = [];
  const allFileEntries: Array<readonly [string, string]> = [];

  const isCodeTarget = (relativePosixPath: string): boolean => {
    if (relativePosixPath === 'manifest.json') return false;
    const ext = extname(relativePosixPath).toLowerCase();
    return PLUGIN_CODE_EXTENSIONS.has(ext)
      || (normalizedMain !== undefined && relativePosixPath === normalizedMain);
  };

  const hashFile = (relativePosixPath: string, realFilePath: string, recordAllFile: boolean): void => {
    if (!isValidCodeDigestPath(relativePosixPath)) {
      throw new Error(`Invalid plugin code path '${relativePosixPath}'`);
    }
    const wantCode = isCodeTarget(relativePosixPath);
    if (!wantCode && !recordAllFile) return;
    const content = readFileSync(realFilePath);
    if (recordAllFile) {
      const b64url = createHash('sha256').update(content).digest('base64url');
      allFileEntries.push([relativePosixPath, b64url]);
    }
    if (wantCode) {
      const hex = createHash('sha256').update(content).digest('hex');
      codeEntries.push([relativePosixPath, `sha256:${hex}`]);
    }
  };

  const walk = (absDir: string, relPrefix: string, insideSymlinkDir: boolean, activeAncestors: ReadonlySet<string>): void => {
    for (const dirent of readdirSync(absDir, { withFileTypes: true })) {
      const relPosix = relPrefix === '' ? dirent.name : `${relPrefix}/${dirent.name}`;
      const fullPath = join(absDir, dirent.name);
      if (dirent.isSymbolicLink()) {
        if (!insideSymlinkDir) {
          allFileEntries.push([relPosix, `link:${readlinkSync(fullPath)}`]);
        }
        let targetReal: string;
        try {
          targetReal = realpathSync(fullPath);
        } catch {
          throw new Error(`Plugin contains a dangling symlink: ${relPosix}`);
        }
        if (!isWithinPluginRoot(targetReal, realRoot)) {
          throw new Error(`Plugin symlink escapes plugin root: ${relPosix}`);
        }
        const st = statSync(targetReal);
        if (st.isDirectory()) {
          if (activeAncestors.has(targetReal)) {
            throw new Error(`Plugin contains a cyclic directory symlink: ${relPosix}`);
          }
          const nextAncestors = new Set(activeAncestors);
          nextAncestors.add(targetReal);
          walk(targetReal, relPosix, true, nextAncestors);
        } else if (st.isFile()) {
          hashFile(relPosix, targetReal, false);
        }
      } else if (dirent.isDirectory()) {
        const subReal = realpathSync(fullPath);
        if (!isWithinPluginRoot(subReal, realRoot)) {
          throw new Error(`Plugin directory escapes plugin root: ${relPosix}`);
        }
        if (activeAncestors.has(subReal)) continue;
        const nextAncestors = new Set(activeAncestors);
        nextAncestors.add(subReal);
        walk(subReal, relPosix, insideSymlinkDir, nextAncestors);
      } else if (dirent.isFile()) {
        hashFile(relPosix, fullPath, !insideSymlinkDir);
      }
    }
  };

  walk(realRoot, '', false, new Set<string>([realRoot]));
  codeEntries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  allFileEntries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const sorted: Record<string, string> = {};
  for (const [relPath, digest] of codeEntries) {
    Object.defineProperty(sorted, relPath, {
      value: digest,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return { codeDigests: sorted, allFiles: allFileEntries };
}

/**
 * Compute canonical sorted `sha256:<hex>` digests for every JS/TS/MJS/CJS code
 * file (plus the manifest `main` entry if specified) under `pluginDir`.
 *
 * Fails closed on dangling symlinks, symlinks escaping `pluginDir`, cyclic
 * directory symlinks, or unreadable files.
 */
export function computePluginCodeDigests(
  pluginDir: string,
  options: { readonly main?: string | undefined } = {},
): Record<string, string> {
  return computePluginDirectorySnapshot(pluginDir, options).codeDigests;
}

/**
 * Verify every JS/TS/MJS/CJS code file under `pluginDir` against the signed
 * `expectedDigests` map. Fails closed on missing signed files, modified bytes,
 * unexpected unsigned code files, or symlinks escaping the plugin root.
 */
export function verifyPluginCodeDigests(
  pluginDir: string,
  expectedDigests: Readonly<Record<string, string>>,
  options: {
    readonly main?: string | undefined;
    readonly precomputedActualDigests?: Readonly<Record<string, string>> | undefined;
  } = {},
): PluginCodeDigestVerificationResult {
  let validatedExpected: Readonly<Record<string, string>>;
  try {
    validatedExpected = validateCodeDigestsShape(expectedDigests);
  } catch (err) {
    return { valid: false, reason: err instanceof Error ? err.message : 'Invalid codeDigests in plugin manifest' };
  }

  const expectedKeys = Object.keys(validatedExpected);
  if (expectedKeys.length === 0) {
    return { valid: false, reason: 'Signed manifest codeDigests must cover at least one plugin code file' };
  }

  let actualDigests: Readonly<Record<string, string>>;
  try {
    actualDigests = options.precomputedActualDigests !== undefined
      ? validateCodeDigestsShape(options.precomputedActualDigests)
      : computePluginCodeDigests(pluginDir, options);
  } catch (err) {
    return { valid: false, reason: err instanceof Error ? err.message : 'Failed to hash plugin code files' };
  }

  for (const relPath of expectedKeys) {
    const expected = validatedExpected[relPath]!;
    if (!Object.prototype.hasOwnProperty.call(actualDigests, relPath)) {
      return { valid: false, reason: `Signed plugin code file is missing: ${relPath}` };
    }
    const actual = actualDigests[relPath]!;
    const expectedBuf = Buffer.from(expected, 'utf8');
    const actualBuf = Buffer.from(actual, 'utf8');
    if (expectedBuf.length !== actualBuf.length || !timingSafeEqual(expectedBuf, actualBuf)) {
      return { valid: false, reason: `Plugin code digest mismatch: ${relPath}` };
    }
  }

  for (const relPath of Object.keys(actualDigests)) {
    if (!Object.prototype.hasOwnProperty.call(validatedExpected, relPath)) {
      return { valid: false, reason: `Unexpected unsigned plugin code file present: ${relPath}` };
    }
  }

  return { valid: true, fileCount: expectedKeys.length };
}

/** Canonical UTF-8 bytes for an Ed25519 manifest signature. All own JSON
 * fields except the root signature participate, including entry point,
 * `codeDigests` (canonical SHA-256 digests of plugin code files), hooks,
 * and runtime constraints. Object keys and the capability list are sorted.
 */
export function pluginManifestSignaturePayload(manifest: object): Buffer {
  const captured = captureOwnedJson(manifest, nodeTypes.isProxy) as Record<string, unknown>;
  if (!captured || Array.isArray(captured) || typeof captured.name !== 'string' || typeof captured.version !== 'string'
    || (captured.capabilities !== undefined && (!Array.isArray(captured.capabilities) || captured.capabilities.some(value => typeof value !== 'string')))) {
    throw new Error('Invalid plugin signature manifest');
  }
  const { signature: _signature, ...unsigned } = captured;
  if (unsigned.codeDigests !== undefined) {
    unsigned.codeDigests = validateCodeDigestsShape(unsigned.codeDigests);
  }
  unsigned.capabilities = [...((captured.capabilities as readonly string[] | undefined) ?? [])].sort();
  const canonical = JSON.stringify(unsigned, (_key, value: unknown) => value !== null && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)) : value);
  if (canonical.length > 1_000_000) throw new Error('Plugin signature manifest exceeds its size limit');
  return Buffer.from('goodvibes-plugin-manifest:ed25519:v1\n' + canonical, 'utf8');
}

/**
 * Sign a plugin manifest with a publisher's Ed25519 private key (PEM).
 * When `options.pluginDir` is provided, computes sorted SHA-256 `codeDigests`
 * across all JS/TS/MJS/CJS files under `pluginDir` and signs them inside the
 * canonical Ed25519 payload.
 */
export function signPluginManifest<T extends SignablePluginManifest>(
  manifest: T,
  privateKeyPem: string,
  options: { readonly pluginDir?: string | undefined } = {},
): Omit<T, 'signature' | 'codeDigests'> & {
  readonly codeDigests?: Record<string, string> | undefined;
  readonly signature: string;
} {
  const key = createPrivateKey(privateKeyPem);
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new Error('An Ed25519 private key is required to sign a plugin manifest');
  }
  const captured = captureOwnedJson(manifest, nodeTypes.isProxy) as Record<string, unknown>;
  const { signature: _oldSignature, ...unsigned } = captured;
  if (options.pluginDir !== undefined) {
    const digests = computePluginCodeDigests(options.pluginDir, {
      main: typeof unsigned['main'] === 'string' ? unsigned['main'] : undefined,
    });
    if (Object.keys(digests).length === 0) {
      throw new Error('Cannot sign plugin code bundle: no JS/TS/MJS/CJS code files found under plugin directory');
    }
    unsigned['codeDigests'] = digests;
  } else if (unsigned['codeDigests'] !== undefined) {
    unsigned['codeDigests'] = validateCodeDigestsShape(unsigned['codeDigests']);
  }
  const payload = pluginManifestSignaturePayload(unsigned);
  const signature = sign(null, payload, key).toString('base64');
  return {
    ...(unsigned as Omit<T, 'signature' | 'codeDigests'>),
    ...(unsigned['codeDigests'] !== undefined
      ? { codeDigests: unsigned['codeDigests'] as Record<string, string> }
      : {}),
    signature,
  };
}

/** Verify a complete manifest (and on-disk code bytes when `codeDigests` are
 * present or required) with the publisher's PEM Ed25519 public key.
 * No private/shared signing secret is distributed to plugin consumers.
 *
 * Backwards compatibility:
 * - Signed code bundles (manifests containing `codeDigests`) ALWAYS require
 *   `options.pluginDir` and fail closed on any missing, tampered, extra unsigned
 *   JS/TS/MJS/CJS file, or escaping symlink; on pass, `codeVerified: true`.
 * - Legacy manifest-only signatures (without `codeDigests`) pass signature
 *   verification with `codeVerified: false` unless `options.requireCodeDigests`
 *   is `true`, in which case they are rejected.
 */
export function validatePluginSignature(
  manifest: SignablePluginManifest,
  publicKey?: string,
  options: PluginSignatureVerifyOptions = {},
): SignatureValidationResult {
  try {
    const captured = captureOwnedJson(manifest, nodeTypes.isProxy) as SignablePluginManifest;
    const signature = captured.signature;
    if (!signature || typeof signature !== 'string') {
      return { valid: false, codeVerified: false, reason: 'No signature field present in manifest' };
    }
    // Ed25519 signatures are exactly 64 bytes. Require canonical base64 so
    // malformed encodings are not silently truncated by Buffer's decoder.
    const decoded = Buffer.from(signature, 'base64');
    if (decoded.length !== 64 || decoded.toString('base64') !== signature) {
      return { valid: false, codeVerified: false, reason: 'Invalid Ed25519 signature encoding' };
    }
    if (!publicKey) {
      return { valid: false, codeVerified: false, reason: 'No verification key was supplied, so the signature cannot be verified' };
    }
    const key = createPublicKey(publicKey);
    if (key.asymmetricKeyType !== 'ed25519') {
      return { valid: false, codeVerified: false, reason: 'An Ed25519 public key is required' };
    }
    if (!verify(null, pluginManifestSignaturePayload(captured), key, decoded)) {
      return { valid: false, codeVerified: false, reason: 'Manifest signature mismatch' };
    }

    if (captured.codeDigests !== undefined) {
      if (!options.pluginDir && options.precomputedCodeDigests === undefined) {
        return {
          valid: false,
          codeVerified: false,
          reason: 'Signed manifest includes codeDigests but no plugin directory was provided for code verification',
        };
      }
      const codeCheck = verifyPluginCodeDigests(options.pluginDir ?? '', captured.codeDigests, {
        main: typeof captured.main === 'string' ? captured.main : undefined,
        ...(options.precomputedCodeDigests !== undefined
          ? { precomputedActualDigests: options.precomputedCodeDigests }
          : {}),
      });
      if (!codeCheck.valid) {
        return { valid: false, codeVerified: false, reason: codeCheck.reason };
      }
      return { valid: true, codeVerified: true, fingerprint: signature.slice(0, 16) };
    }

    if (options.requireCodeDigests) {
      return {
        valid: false,
        codeVerified: false,
        reason: 'Signed manifest does not include codeDigests; code-byte verification is required',
      };
    }

    return { valid: true, codeVerified: false, fingerprint: signature.slice(0, 16) };
  } catch {
    // Key/parser errors may quote input. Keep the verification result value-free.
    return { valid: false, codeVerified: false, reason: 'Invalid plugin manifest or verification key' };
  }
}

// ── Capability filtering by trust tier ───────────────────────────────────────

/**
 * Capabilities an untrusted plugin is granted: display and reading. Tools,
 * providers and hooks put a plugin in the model's loop or the event stream,
 * so they need the owner's `limited` decision.
 */
export const SAFE_CAPABILITIES: ReadonlyArray<PluginCapability> = [
  'register.panel',
  'filesystem.read',
] as const;

/**
 * filterCapabilitiesByTrust, Returns the subset of `requested` capabilities
 * that are permitted for the given trust tier.
 *
 * - `untrusted`: only SAFE_CAPABILITIES (panels, reading files)
 * - `limited`:   all capabilities except HIGH_RISK_CAPABILITIES (adds tools, providers, hooks)
 * - `trusted`:   all capabilities (HIGH_RISK_CAPABILITIES included)
 */
export function filterCapabilitiesByTrust(
  requested: ReadonlyArray<PluginCapability>,
  tier: PluginTrustTier,
): { permitted: PluginCapability[]; blocked: PluginCapability[]; reasons: Partial<Record<PluginCapability, string>> } {
  const permitted: PluginCapability[] = [];
  const blocked: PluginCapability[] = [];
  const reasons: Partial<Record<PluginCapability, string>> = {};

  for (const cap of requested) {
    if (tier === 'trusted') {
      permitted.push(cap);
    } else if (tier === 'limited') {
      if (isHighRiskCapability(cap)) {
        blocked.push(cap);
        reasons[cap] = `Capability '${cap}' needs trust tier 'trusted'; the plugin's tier is 'limited'`;
      } else {
        permitted.push(cap);
      }
    } else {
      // untrusted
      if ((SAFE_CAPABILITIES as ReadonlyArray<string>).includes(cap)) {
        permitted.push(cap);
      } else {
        blocked.push(cap);
        reasons[cap] = `Capability '${cap}' needs trust tier '${isHighRiskCapability(cap) ? 'trusted' : 'limited'}'; the plugin's tier is 'untrusted'`;
      }
    }
  }

  return { permitted, blocked, reasons };
}

// ── Trust Store ───────────────────────────────────────────────────────────────

/**
 * PluginTrustStore, In-memory trust registry for all plugins.
 *
 * Callers are responsible for persistence (serialise/deserialise via
 * `exportRecords` / `importRecords`). The PluginManager bridges this to
 * the plugins.json state file.
 */
export class PluginTrustStore {
  private readonly records = new Map<string, PluginTrustRecord>();

  /**
   * Returns the trust record for a plugin, or `undefined` if not yet assessed.
   * Callers should treat `undefined` as implicitly `untrusted`.
   */
  getRecord(pluginName: string): Readonly<PluginTrustRecord> | undefined {
    return this.records.get(pluginName);
  }

  /**
   * Returns the trust tier for a plugin.
   * Plugins without an explicit record are treated as `untrusted`.
   */
  getTier(pluginName: string): PluginTrustTier {
    return this.records.get(pluginName)?.tier ?? 'untrusted';
  }

  /**
   * The tier of one copy of a plugin: the record's tier when the record was
   * given to this copy (same directory, same content digest), else
   * `untrusted`. What runs is what was trusted.
   */
  tierFor(pluginName: string, copy: { readonly dir: string; readonly digest: string | null }): PluginTrustTier {
    const record = this.records.get(pluginName);
    if (!record) return 'untrusted';
    if (record.boundDir !== copy.dir || copy.digest === null || record.contentDigest !== copy.digest) return 'untrusted';
    return record.tier;
  }

  /**
   * A tier the owner set that {@link tierFor} does not apply to this copy, and
   * why: `unbound` (a record kept from before tiers were bound to a copy),
   * `moved` (it was given to a copy in another directory) or `files-changed`
   * (this copy's manifest or a file in its directory changed since, or cannot be read).
   * Undefined when there is no such tier: no record, an untrusted one, or one
   * that applies.
   */
  unappliedTier(pluginName: string, copy: { readonly dir: string; readonly digest: string | null }): PluginUnappliedTier | undefined {
    const record = this.records.get(pluginName);
    if (!record || record.tier === 'untrusted') return undefined;
    if (record.boundDir === undefined || record.contentDigest === undefined) return { tier: record.tier, why: 'unbound' };
    if (record.boundDir !== copy.dir) return { tier: record.tier, why: 'moved' };
    if (copy.digest === null || record.contentDigest !== copy.digest) return { tier: record.tier, why: 'files-changed' };
    return undefined;
  }

  /**
   * setTier, Explicitly assign a trust tier to a plugin.
   *
   * Intended for operator use via `/plugin trust`.
   * For the `trusted` tier, prefer `trustSigned()` which also validates the signature.
   */
  setTier(
    pluginName: string,
    tier: PluginTrustTier,
    options: { note?: string | undefined; boundDir?: string | undefined; contentDigest?: string | undefined } = {},
  ): PluginTrustRecord {
    const record: PluginTrustRecord = {
      pluginName,
      tier,
      updatedAt: Date.now(),
      grantedBy: 'operator',
      note: options.note,
      ...(options.boundDir !== undefined ? { boundDir: options.boundDir } : {}),
      ...(options.contentDigest !== undefined ? { contentDigest: options.contentDigest } : {}),
    };
    this.records.set(pluginName, record);
    logger.info(`[plugin-trust] ${pluginName}: tier set to '${tier}'${options.note ? `, ${options.note}` : ''}`);
    return record;
  }

  /**
   * trustSigned, Elevate a plugin to the `trusted` tier after verifying its
   * signed manifest (and code-byte digests when present or required).
   * Returns `{ ok: false, reason }` if validation fails.
   */
  trustSigned(
    pluginName: string,
    manifest: SignablePluginManifest,
    publicKey?: string,
    binding: {
      readonly boundDir?: string | undefined;
      readonly contentDigest?: string | undefined;
      readonly requireCodeDigests?: boolean | undefined;
      readonly precomputedCodeDigests?: Readonly<Record<string, string>> | undefined;
    } = {},
  ): { ok: true; record: PluginTrustRecord } | { ok: false; reason: string } {
    let captured: SignablePluginManifest;
    try { captured = captureOwnedJson(manifest, nodeTypes.isProxy) as SignablePluginManifest; }
    catch { return { ok: false, reason: 'Invalid plugin signature manifest' }; }
    if (captured.name !== pluginName) return { ok: false, reason: 'Signed manifest belongs to another plugin' };
    const validation = validatePluginSignature(captured, publicKey, {
      ...(binding.boundDir !== undefined ? { pluginDir: binding.boundDir } : {}),
      ...(binding.requireCodeDigests !== undefined ? { requireCodeDigests: binding.requireCodeDigests } : {}),
      ...(binding.precomputedCodeDigests !== undefined ? { precomputedCodeDigests: binding.precomputedCodeDigests } : {}),
    });
    if (!validation.valid) {
      logger.warn(`[plugin-trust] ${pluginName}: signature validation failed, ${validation.reason}`);
      return { ok: false, reason: validation.reason! };
    }

    const record: PluginTrustRecord = {
      pluginName,
      tier: 'trusted',
      updatedAt: Date.now(),
      grantedBy: 'signed-manifest',
      signatureFingerprint: validation.fingerprint,
      signatureAlgorithm: 'ed25519-v1',
      ...(validation.codeVerified !== undefined ? { codeVerified: validation.codeVerified } : {}),
      ...(binding.boundDir !== undefined ? { boundDir: binding.boundDir } : {}),
      ...(binding.contentDigest !== undefined ? { contentDigest: binding.contentDigest } : {}),
    };
    this.records.set(pluginName, record);
    logger.info(`[plugin-trust] ${pluginName}: elevated to 'trusted' via signed manifest (fingerprint=${validation.fingerprint}, codeVerified=${String(validation.codeVerified ?? false)})`);
    return { ok: true, record };
  }

  /**
   * verify, Verify the current signature on a plugin manifest (and code bytes
   * when `options.pluginDir` is supplied) without changing its tier.
   * Useful for `/plugin verify` inspection.
   */
  verify(
    manifest: SignablePluginManifest,
    publicKey?: string,
    options?: PluginSignatureVerifyOptions,
  ): SignatureValidationResult {
    return validatePluginSignature(manifest, publicKey, options);
  }

  /** Returns all trust records as an array. */
  getAllRecords(): ReadonlyArray<Readonly<PluginTrustRecord>> {
    return Array.from(this.records.values());
  }

  /** Export all records for persistence. */
  exportRecords(): Record<string, PluginTrustRecord> {
    const out: Record<string, PluginTrustRecord> = {};
    for (const [name, record] of this.records) {
      out[name] = { ...record };
    }
    return out;
  }

  /** Import records from persisted state. Merges into existing records. */
  importRecords(records: Record<string, PluginTrustRecord>): void {
    for (const [name, record] of Object.entries(records)) {
      // Prior HMAC-based records did not establish publisher identity with a
      // public key. They cannot retain an automatic signed-manifest grant.
      this.records.set(name, record.grantedBy === 'signed-manifest' && record.signatureAlgorithm !== 'ed25519-v1'
        ? { ...record, tier: 'untrusted', signatureFingerprint: undefined,
          note: 'Reverify an Ed25519 publisher signature before restoring signed-manifest trust.' }
        : { ...record });
    }
    logger.debug(`[plugin-trust] Imported ${Object.keys(records).length} trust record(s)`);
  }
}
