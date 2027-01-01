import { createHash, createPublicKey, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto';
import type { BundleKind } from '@goodvibes/plugin-sdk';
import {
  canonicalJsonBuffer,
  isHighRiskCapability,
  isPluginCapability,
  PLUGIN_NAME_RE,
  type PluginCapability,
} from './trust.ts';

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const CATALOG_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const BASE64_RE = /^[A-Za-z0-9+/=]+$/;
const ALLOWED_BUNDLE_KINDS = new Set<string>(['plugin', 'skill', 'hook-pack', 'policy-pack']);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CATALOG_SIGNATURE_OMIT_KEYS = new Set(['signatureEd25519']);

export interface PinnedBundleSource {
  readonly kind: 'file' | 'url' | 'git';
  readonly location: string;
  readonly sha256: string;
  readonly ref?: string | undefined;
}

export interface PinnedMarketplaceIndexEntry {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly kind: BundleKind;
  readonly description: string;
  readonly source: PinnedBundleSource;
  /** Optional 64-hex SHA-256 SPKI DER fingerprint of the bundle author's Ed25519 manifest key. */
  readonly manifestPubkeyFingerprint?: string | undefined;
  readonly capabilities: {
    readonly runtime: readonly PluginCapability[];
    readonly toolCount: number;
    readonly hookCount: number;
    readonly configDomainCount: number;
    readonly channelCount: number;
    readonly highRisk: boolean;
  };
}

export interface GovernedMarketplaceIndexV1 {
  readonly version: 1;
  readonly bundles: readonly PinnedMarketplaceIndexEntry[];
}

export interface GovernedMarketplaceIndexV2 {
  readonly version: 2;
  readonly catalogId: string;
  readonly sequence: number;
  readonly publishedAt: string;
  readonly expiresAt: string;
  /** 64-hex lowercase SHA-256 digest of the publisher Ed25519 SPKI DER public key. */
  readonly publisherKeyFingerprint: string;
  readonly publisherPublicKeyPem: string;
  /** Base64-encoded Ed25519 signature over the canonical JSON of the v2 catalog excluding `signatureEd25519`. */
  readonly signatureEd25519: string;
  readonly bundles: readonly PinnedMarketplaceIndexEntry[];
}

export type GovernedMarketplaceIndex = GovernedMarketplaceIndexV1 | GovernedMarketplaceIndexV2;

export interface SignMarketplaceIndexV2Input {
  readonly catalogId: string;
  readonly sequence: number;
  readonly publishedAt?: string | undefined;
  readonly expiresAt: string;
  readonly bundles: readonly PinnedMarketplaceIndexEntry[];
  readonly privateKeyPem: string;
  readonly publicKeyPem?: string | undefined;
}

export interface VerifyMarketplaceIndexV2Options {
  readonly trustedPublisherFingerprints?: readonly string[] | undefined;
  readonly minSequence?: number | undefined;
  readonly nowMs?: number | undefined;
}

export interface VerifyMarketplaceIndexV2Result {
  readonly valid: boolean;
  readonly reason?: string | undefined;
  readonly catalogId?: string | undefined;
  readonly sequence?: number | undefined;
  readonly publisherKeyFingerprint?: string | undefined;
  readonly expiresAt?: string | undefined;
}

export interface ParseMarketplaceIndexOptions extends VerifyMarketplaceIndexV2Options {
  /** When true, refuse unsigned v1 indexes and require a cryptographically verified v2 catalog. */
  readonly requireSigned?: boolean | undefined;
}

function sanitizeCatalogDisplayText(text: string): string {
  return text
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '');
}

function hasForbiddenKeysDeep(value: unknown, depth = 0): boolean {
  if (depth > 16 || value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) {
    return value.some((item) => hasForbiddenKeysDeep(item, depth + 1));
  }
  const obj = value as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_KEYS.has(key)) return true;
    if (hasForbiddenKeysDeep(obj[key], depth + 1)) return true;
  }
  return false;
}

function normalizeFingerprintInput(fp: string): string {
  const trimmed = fp.trim().toLowerCase();
  return trimmed.startsWith('sha256:') ? trimmed.slice('sha256:'.length) : trimmed;
}

function parseIsoTimestampMs(raw: unknown): { readonly ok: true; readonly iso: string; readonly ms: number } | { readonly ok: false } {
  if (typeof raw !== 'string') return { ok: false };
  const trimmed = raw.trim();
  if (!trimmed || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(trimmed)) {
    return { ok: false };
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return { ok: false };
  return { ok: true, iso: trimmed, ms };
}

/**
 * Compute the 64-hex lowercase SHA-256 fingerprint of an Ed25519 SPKI DER public key.
 * Rejects non-Ed25519 or malformed PEM inputs.
 */
export function computeEd25519SpkiFingerprint(publicKeyPem: string): string {
  const keyObj = createPublicKey(publicKeyPem);
  if (keyObj.asymmetricKeyType !== 'ed25519') {
    throw new Error(`Expected Ed25519 public key, received "${String(keyObj.asymmetricKeyType ?? 'unknown')}".`);
  }
  const der = keyObj.export({ type: 'spki', format: 'der' });
  return createHash('sha256').update(der).digest('hex');
}

function parseMarketplaceBundleEntries(rawBundles: readonly unknown[]): PinnedMarketplaceIndexEntry[] {
  const bundles: PinnedMarketplaceIndexEntry[] = [];
  for (const [idx, entry] of rawBundles.entries()) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`Marketplace bundle entry #${idx} must be an object.`);
    }
    const e = entry as Record<string, unknown>;
    const id = typeof e['id'] === 'string' ? e['id'].trim() : '';
    const name = typeof e['name'] === 'string' ? sanitizeCatalogDisplayText(e['name'].trim()) : '';
    const version = typeof e['version'] === 'string' ? e['version'].trim() : '';
    const kind = typeof e['kind'] === 'string' ? e['kind'].trim() : '';
    const description = typeof e['description'] === 'string' ? sanitizeCatalogDisplayText(e['description'].trim()) : '';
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

    let manifestPubkeyFingerprint: string | undefined;
    if (e['manifestPubkeyFingerprint'] !== undefined) {
      if (typeof e['manifestPubkeyFingerprint'] !== 'string') {
        throw new Error(`Marketplace entry "${id}" manifestPubkeyFingerprint must be a 64-hex SHA-256 string.`);
      }
      const normFp = e['manifestPubkeyFingerprint'].trim().toLowerCase();
      if (!SHA256_HEX_RE.test(normFp)) {
        throw new Error(`Marketplace entry "${id}" manifestPubkeyFingerprint must be a 64-hex lowercase SHA-256 string.`);
      }
      manifestPubkeyFingerprint = normFp;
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
      ...(manifestPubkeyFingerprint !== undefined ? { manifestPubkeyFingerprint } : {}),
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
  return bundles;
}

/**
 * Construct and sign a v2 governed marketplace catalog using Ed25519 over canonical JSON.
 */
export function signMarketplaceIndexV2(input: SignMarketplaceIndexV2Input): GovernedMarketplaceIndexV2 {
  const catalogId = typeof input.catalogId === 'string' ? input.catalogId.trim() : '';
  if (!CATALOG_ID_RE.test(catalogId)) {
    throw new Error(`Invalid catalogId "${String(input.catalogId)}": must match ${CATALOG_ID_RE.source}.`);
  }
  if (!Number.isInteger(input.sequence) || input.sequence < 1) {
    throw new Error(`Catalog sequence must be a positive integer (got ${String(input.sequence)}).`);
  }
  const published = parseIsoTimestampMs(input.publishedAt ?? new Date().toISOString());
  if (!published.ok) {
    throw new Error('Catalog publishedAt must be a valid ISO-8601 timestamp.');
  }
  const expires = parseIsoTimestampMs(input.expiresAt);
  if (!expires.ok) {
    throw new Error('Catalog expiresAt must be a valid ISO-8601 timestamp.');
  }
  if (expires.ms <= published.ms) {
    throw new Error('Catalog expiresAt must be strictly after publishedAt.');
  }

  const derivedPubKey = createPublicKey(input.privateKeyPem);
  if (derivedPubKey.asymmetricKeyType !== 'ed25519') {
    throw new Error(`Catalog signing requires an Ed25519 private key (got "${String(derivedPubKey.asymmetricKeyType ?? 'unknown')}").`);
  }
  const derivedPem = derivedPubKey.export({ type: 'spki', format: 'pem' }).toString().trim();
  const publisherPublicKeyPem = input.publicKeyPem ? input.publicKeyPem.trim() : derivedPem;
  const derivedFingerprint = computeEd25519SpkiFingerprint(derivedPem);
  const publisherKeyFingerprint = computeEd25519SpkiFingerprint(publisherPublicKeyPem);
  if (publisherKeyFingerprint !== derivedFingerprint) {
    throw new Error('Provided publicKeyPem does not match privateKeyPem.');
  }

  const bundles = parseMarketplaceBundleEntries(input.bundles);

  const unsigned: Omit<GovernedMarketplaceIndexV2, 'signatureEd25519'> = {
    version: 2,
    catalogId,
    sequence: input.sequence,
    publishedAt: published.iso,
    expiresAt: expires.iso,
    publisherKeyFingerprint,
    publisherPublicKeyPem,
    bundles,
  };

  const payload = canonicalJsonBuffer(unsigned as Readonly<Record<string, unknown>>, CATALOG_SIGNATURE_OMIT_KEYS);
  const signatureEd25519 = cryptoSign(null, payload, input.privateKeyPem).toString('base64');

  return {
    ...unsigned,
    signatureEd25519,
  };
}

/**
 * Cryptographically verify a v2 signed marketplace catalog (Ed25519 canonical JSON,
 * SPKI DER key fingerprint binding, optional trusted publisher pin list, expiration,
 * and anti-rollback `minSequence` monotonicity check).
 */
export function verifyMarketplaceIndexV2(
  index: GovernedMarketplaceIndexV2 | Readonly<Record<string, unknown>>,
  opts?: VerifyMarketplaceIndexV2Options,
): VerifyMarketplaceIndexV2Result {
  if (!index || typeof index !== 'object' || Array.isArray(index)) {
    return { valid: false, reason: 'Catalog v2 must be a JSON object.' };
  }
  if (hasForbiddenKeysDeep(index)) {
    return { valid: false, reason: 'Catalog v2 contains forbidden prototype pollution keys.' };
  }
  const rec = index as Record<string, unknown>;
  if (rec['version'] !== 2) {
    return { valid: false, reason: `Expected catalog version 2, got ${String(rec['version'])}.` };
  }
  const catalogId = typeof rec['catalogId'] === 'string' ? rec['catalogId'].trim() : '';
  if (!CATALOG_ID_RE.test(catalogId)) {
    return { valid: false, reason: 'Catalog v2 missing valid catalogId.' };
  }
  const sequence = rec['sequence'];
  if (typeof sequence !== 'number' || !Number.isInteger(sequence) || sequence < 1) {
    return { valid: false, reason: 'Catalog v2 sequence must be a positive integer.' };
  }
  const published = parseIsoTimestampMs(rec['publishedAt']);
  if (!published.ok) {
    return { valid: false, reason: 'Catalog v2 missing valid ISO-8601 publishedAt.' };
  }
  const expires = parseIsoTimestampMs(rec['expiresAt']);
  if (!expires.ok) {
    return { valid: false, reason: 'Catalog v2 missing valid ISO-8601 expiresAt.' };
  }
  if (expires.ms <= published.ms) {
    return { valid: false, reason: 'Catalog v2 expiresAt must be strictly after publishedAt.' };
  }
  const declaredFp = typeof rec['publisherKeyFingerprint'] === 'string'
    ? rec['publisherKeyFingerprint'].trim().toLowerCase()
    : '';
  if (!SHA256_HEX_RE.test(declaredFp)) {
    return { valid: false, reason: 'Catalog v2 publisherKeyFingerprint must be a 64-hex lowercase SHA-256 string.' };
  }
  const pubKeyPem = typeof rec['publisherPublicKeyPem'] === 'string' ? rec['publisherPublicKeyPem'].trim() : '';
  if (!pubKeyPem) {
    return { valid: false, reason: 'Catalog v2 missing publisherPublicKeyPem.' };
  }
  const sigRaw = typeof rec['signatureEd25519'] === 'string' ? rec['signatureEd25519'].trim() : '';
  if (!sigRaw || !BASE64_RE.test(sigRaw)) {
    return { valid: false, reason: 'Catalog v2 missing valid base64 signatureEd25519.' };
  }
  if (!Array.isArray(rec['bundles'])) {
    return { valid: false, reason: 'Catalog v2 missing bundles array.' };
  }

  // 1. Verify SPKI DER fingerprint matches embedded Ed25519 public key PEM
  let actualFp: string;
  try {
    actualFp = computeEd25519SpkiFingerprint(pubKeyPem);
  } catch (err) {
    return {
      valid: false,
      reason: `Invalid publisherPublicKeyPem: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (actualFp !== declaredFp) {
    return {
      valid: false,
      reason: `Publisher key fingerprint mismatch (declared ${declaredFp}, computed ${actualFp}).`,
    };
  }

  // 2. Enforce trusted publisher key allowlist when configured
  if (opts?.trustedPublisherFingerprints !== undefined) {
    const trusted = new Set(opts.trustedPublisherFingerprints.map(normalizeFingerprintInput).filter((s) => SHA256_HEX_RE.test(s)));
    if (!trusted.has(actualFp)) {
      return {
        valid: false,
        reason: `Its publisher is none of those you trust. The fingerprint of their key is ${actualFp}.`,
      };
    }
  }

  // 3. Enforce expiration timestamp
  const nowMs = opts?.nowMs ?? Date.now();
  if (!Number.isFinite(nowMs)) {
    return { valid: false, reason: 'Invalid verification clock timestamp.' };
  }
  if (nowMs >= expires.ms) {
    return {
      valid: false,
      reason: `It expired at ${expires.iso}. Its publisher has to offer a newer one.`,
    };
  }

  // 4. Enforce anti-rollback sequence floor
  if (opts?.minSequence !== undefined) {
    if (!Number.isInteger(opts.minSequence) || opts.minSequence < 0) {
      return { valid: false, reason: `Invalid minSequence "${String(opts.minSequence)}".` };
    }
    if (sequence < opts.minSequence) {
      return {
        valid: false,
        reason: `It is an older one: its number is ${sequence}, and the newest known is ${opts.minSequence}.`,
      };
    }
  }

  // 5. Verify Ed25519 signature over canonical JSON of the FULL raw object (minus signatureEd25519)
  let verifiedSig = false;
  try {
    const payload = canonicalJsonBuffer(rec, CATALOG_SIGNATURE_OMIT_KEYS);
    verifiedSig = cryptoVerify(null, payload, pubKeyPem, Buffer.from(sigRaw, 'base64'));
  } catch (err) {
    return {
      valid: false,
      reason: `Ed25519 verification error: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!verifiedSig) {
    return { valid: false, reason: 'Its signature is not right. It was changed after its publisher signed it.' };
  }

  return {
    valid: true,
    catalogId,
    sequence,
    publisherKeyFingerprint: actualFp,
    expiresAt: expires.iso,
  };
}

/**
 * Governed marketplace index parser supporting v1 (unsigned dev/test) and v2 (Ed25519 signed).
 * Structurally requires 64-hex `source.sha256` AND full capability summary on every entry,
 * and strictly verifies Ed25519 signature, publisher fingerprint, expiry, and anti-rollback
 * sequence on v2 catalogs (or refuses v1 when `opts.requireSigned === true`).
 */
export function parseMarketplaceIndex(
  raw: unknown,
  opts?: ParseMarketplaceIndexOptions,
): GovernedMarketplaceIndex {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('This is no catalog of plugins: one is a JSON object.');
  }
  if (hasForbiddenKeysDeep(raw)) {
    throw new Error('Marketplace index contains forbidden prototype keys.');
  }
  const rec = raw as Record<string, unknown>;
  const version = rec['version'];
  if ((version !== 1 && version !== 2) || !Array.isArray(rec['bundles'])) {
    throw new Error('This is no catalog of plugins: one has a "version" of 1 or 2 and a list "bundles".');
  }

  if (version === 1) {
    if (
      opts?.requireSigned
      || opts?.trustedPublisherFingerprints !== undefined
      || (opts?.minSequence !== undefined && opts.minSequence > 0)
    ) {
      throw new Error("This catalog is refused. It isn't signed, and only signed ones are accepted.");
    }
    const bundles = parseMarketplaceBundleEntries(rec['bundles'] as unknown[]);
    return { version: 1, bundles };
  }

  // v2: validate bundle entries AND strictly verify Ed25519 signature + policy options
  const bundles = parseMarketplaceBundleEntries(rec['bundles'] as unknown[]);
  const verified = verifyMarketplaceIndexV2(rec, opts);
  if (!verified.valid) {
    throw new Error(`This catalog is refused. ${verified.reason ?? ''}`.trimEnd());
  }
  return {
    version: 2,
    catalogId: verified.catalogId!,
    sequence: verified.sequence!,
    publishedAt: (rec['publishedAt'] as string).trim(),
    expiresAt: verified.expiresAt!,
    publisherKeyFingerprint: verified.publisherKeyFingerprint!,
    publisherPublicKeyPem: (rec['publisherPublicKeyPem'] as string).trim(),
    signatureEd25519: (rec['signatureEd25519'] as string).trim(),
    bundles,
  };
}
