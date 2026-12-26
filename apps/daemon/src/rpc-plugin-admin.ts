import { existsSync, lstatSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import type { ModuleContext } from '@goodvibes/contracts';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import type { ManagedPolicy } from '@goodvibes/policy';
import {
  pinnedHttpRequestAnyAddress,
  readBoundedTextStream,
  removeTreeSync,
  resolveSafePublicDestination,
} from '@goodvibes/sandbox';
import {
  computeEd25519SpkiFingerprint,
  computePluginDirectorySnapshot,
  fetchAndVerifyBundle,
  installVerifiedBundle,
  KNOWN_BUNDLE_TRUST_KINDS,
  listInstalledBundles,
  MAX_MANIFEST_BYTES,
  MAX_MARKETPLACE_INDEX_BYTES,
  parseMarketplaceIndex,
  PLUGIN_NAME_RE,
  planBundleActivation,
  PluginTrustStore,
  readRegularFileNoFollow,
  removePluginFolders,
  resolveEffectiveRuntimeTrustTier,
  SHA256_HEX_RE,
  uninstallBundle,
  unpackBundleArchive,
  validateBundleManifest,
  validatePluginManifest,
  validatePluginSignature,
  type BundleKind,
  type GovernedMarketplaceIndex,
  type InstalledBundleReceipt,
  type PinnedBundleSource,
  type PluginPanelRenderResult,
  type PluginStructuredPanelContent,
  type PluginTrustTier,
} from '@goodvibes/tools-core';
import type { DaemonContext } from './daemon-context.ts';
import type { PanelTables } from './panel-tables.ts';

const CATALOG_FETCH_TIMEOUT_MS = 30_000;
const CATALOG_SEQUENCES_SETTING_KEY = 'plugins.catalog.sequences';
const BUNDLE_KIND_SCHEMA = z.enum(['plugin', 'skill', 'hook-pack', 'policy-pack']);
const KNOWN_KIND_SET: ReadonlySet<string> = new Set<string>(KNOWN_BUNDLE_TRUST_KINDS);

function splitQualifiedPluginId(rawId: string): { readonly kind?: BundleKind | undefined; readonly bareId: string } {
  const trimmed = rawId.trim();
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx > 0) {
    const prefix = trimmed.slice(0, colonIdx);
    const rest = trimmed.slice(colonIdx + 1);
    if (KNOWN_KIND_SET.has(prefix) && rest.length > 0) {
      return { kind: prefix as BundleKind, bareId: rest };
    }
  }
  return { bareId: trimmed };
}

/**
 * Extract enterprise managed-policy plugin allowlist from
 * `managedPolicy.lockedSettings['plugins.allowed']` (or alias `'plugins.allowlist'`).
 * Returns `undefined` when no allowlist is configured, or a normalized string array
 * (failing closed to `[]` if locked to a non-array value).
 */
export function extractManagedAllowedPlugins(
  managedPolicy: ManagedPolicy | null | undefined,
): readonly string[] | undefined {
  const locked = managedPolicy?.lockedSettings;
  if (!locked) return undefined;
  const raw = Object.hasOwn(locked, 'plugins.allowed')
    ? locked['plugins.allowed']
    : Object.hasOwn(locked, 'plugins.allowlist')
      ? locked['plugins.allowlist']
      : undefined;
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    return [];
  }
  const normalized: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (trimmed.length > 0) normalized.push(trimmed);
  }
  return normalized;
}

/**
 * Evaluate whether a plugin/bundle identity is permitted by an optional allowlist.
 * Matches either bare ID (`my-plugin`) or kind-qualified ID (`plugin:my-plugin`), case-insensitively.
 */
export function isPluginAllowedByAllowlist(
  id: string,
  allowedPlugins: readonly string[] | undefined,
  kind?: string,
): boolean {
  if (allowedPlugins === undefined) return true;
  const allowSet = new Set(allowedPlugins.map((entry) => entry.trim().toLowerCase()).filter((s) => s.length > 0));
  const split = splitQualifiedPluginId(id);
  const lowerBare = split.bareId.toLowerCase();
  const effectiveKind = (kind ?? split.kind ?? 'plugin').trim().toLowerCase();
  if (allowSet.has(lowerBare)) return true;
  if (allowSet.has(`${effectiveKind}:${lowerBare}`)) return true;
  return false;
}

/**
 * Emit a `plugin.changed` live notification to all non-peer, non-continuation WS/SSE sessions.
 */
export function emitPluginChangedEvent(
  daemon: DaemonContext,
  reason: string,
  pluginId?: string,
): void {
  const id = pluginId?.trim().replace(/^plugin:/, '');
  daemon.auth?.broadcastCustomEvent?.({
    type: 'plugin.changed',
    reason,
    ...(id ? { pluginId: id } : {}),
    timestamp: typeof daemon.clockNow === 'function' ? daemon.clockNow() : Date.now(),
  });
}

/**
 * Another one for another content. An app fetches a plugin's style sheet once, and the page of a panel without it each
 * time it is made.
 */
export function styleSheetVersion(styleSheet: string): string {
  return Bun.hash(styleSheet).toString(36);
}

/**
 * Sanitize a `PluginPanelRenderResult` for JSON-RPC return (`plugins.renderPanel`):
 * preserves all declarative widget fields (`metrics`, `table`, `markdown`, `progress`,
 * `form`, `tabs`, `sections`, `actions`, `title`, `text`) while stripping raw `uiHtml`
 * so untrusted HTML is served strictly through the opaque-origin HTTP route.
 * The rows of a long table that are not needed at once stay in `tables`.
 */
export function sanitizeRenderedPanelForRpc(rendered: PluginPanelRenderResult, tables: PanelTables): Record<string, unknown> {
  const rawStructured = rendered.structured;
  const hasUiHtml = Boolean(rawStructured?.uiHtml && rawStructured.uiHtml.trim().length > 0);
  let safeStructured: Omit<PluginStructuredPanelContent, 'uiHtml'> | undefined;
  if (rawStructured !== undefined) {
    const { uiHtml: _strippedUiHtml, table, ...rest } = rawStructured;
    if (table || Object.keys(rest).length > 0) {
      safeStructured = { ...rest, ...(table ? { table: tables.firstPart(rendered.pluginId, table) } : {}) };
    }
  }
  return {
    ok: true,
    pluginId: rendered.pluginId,
    id: rendered.id,
    title: rendered.title,
    ...(rendered.slot !== undefined ? { slot: rendered.slot } : {}),
    ...(rendered.description !== undefined ? { description: rendered.description } : {}),
    content: rendered.content,
    ...(safeStructured !== undefined ? { structured: safeStructured } : {}),
    hasActions: rendered.hasActions,
    ...(hasUiHtml
      ? {
          hasUiHtml: true,
          uiHtmlUrl: `/api/plugins/panel-html/${encodeURIComponent(rendered.pluginId)}/${encodeURIComponent(rendered.id)}`,
          ...(rendered.styleSheet !== undefined ? { styleSheetVersion: styleSheetVersion(rendered.styleSheet) } : {}),
        }
      : {}),
    width: rendered.width,
    height: rendered.height,
  };
}

function readLockedStringArraySetting(
  managedPolicy: ManagedPolicy | null,
  key: string,
): readonly string[] | undefined {
  const locked = managedPolicy?.lockedSettings;
  if (!locked || !Object.hasOwn(locked, key)) return undefined;
  const raw = locked[key];
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((v): v is string => typeof v === 'string')
    .map((v) => v.trim())
    .filter((v) => v.length > 0);
}

function readLockedBooleanSetting(
  managedPolicy: ManagedPolicy | null,
  key: string,
): boolean | undefined {
  const locked = managedPolicy?.lockedSettings;
  if (!locked || !Object.hasOwn(locked, key)) return undefined;
  const raw = locked[key];
  return typeof raw === 'boolean' ? raw : undefined;
}

function resolveInstalledBundleMatch(
  ecosystemDir: string,
  rawId: string,
  explicitKind?: BundleKind,
): { readonly receipt: InstalledBundleReceipt | undefined; readonly ambiguousKinds?: readonly BundleKind[] | undefined } {
  const split = splitQualifiedPluginId(rawId);
  const effectiveKind = explicitKind ?? split.kind;
  const installed = listInstalledBundles(ecosystemDir);
  if (effectiveKind !== undefined) {
    const found = installed.find((b) => b.id === split.bareId && b.kind === effectiveKind);
    return { receipt: found };
  }
  const matches = installed.filter(
    (b) => b.id === split.bareId || `${b.kind}-${b.id}` === rawId || `${b.kind}:${b.id}` === rawId,
  );
  if (matches.length > 1) {
    return { receipt: undefined, ambiguousKinds: matches.map((m) => m.kind) };
  }
  return { receipt: matches[0] };
}

function verifyUnpackedManifestSignature(
  files: ReadonlyMap<string, Uint8Array>,
  publicKeyPem: string,
  requireCodeDigests: boolean,
): ReturnType<typeof validatePluginSignature> {
  const stageRoot = mkdtempSync(join(tmpdir(), 'gv-plugin-sigcheck-'));
  try {
    for (const [relPath, bytes] of files.entries()) {
      const dest = resolve(stageRoot, relPath);
      const rel = relative(stageRoot, dest);
      if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || isAbsolute(rel)) {
        return { valid: false, reason: `Unsafe bundle path "${relPath}"`, codeVerified: false };
      }
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      writeFileSync(dest, bytes);
    }
    return validatePluginSignature(stageRoot, publicKeyPem, { requireCodeDigests });
  } finally {
    removeTreeSync(stageRoot);
  }
}

export function registerPluginAdminRpcs(ctx: ModuleContext, daemon: DaemonContext): void {
  const {
    allowThirdPartyPlugins,
    managedPolicy,
    sink,
    pluginHost,
  } = daemon;

  const getEcosystemDir = (): string => {
    if (typeof daemon.dataDir !== 'string' || daemon.dataDir.trim().length === 0) {
      throw new Error('GoodVibes was started without a folder for its data, so it can keep no plugins.');
    }
    return join(daemon.dataDir, 'ecosystem');
  };
  const getTrustStore = (): PluginTrustStore => {
    if (typeof daemon.dataDir !== 'string' || daemon.dataDir.trim().length === 0) {
      throw new Error('GoodVibes was started without a folder for its data, so it can keep no plugins.');
    }
    return new PluginTrustStore(join(daemon.dataDir, 'plugin-trust.json'));
  };
  const allowedPlugins = extractManagedAllowedPlugins(managedPolicy);

  const assertThirdPartyPolicyAllows = (operation: string, pluginId?: string, kind?: string): void => {
    if (!allowThirdPartyPlugins || managedPolicy?.limits?.allowThirdPartyPlugins === false) {
      throw new Error(
        `Managed policy (${managedPolicy?.organization ?? 'enterprise'}) prohibits third-party plugins (${operation}).`,
      );
    }
    if (pluginId !== undefined && !isPluginAllowedByAllowlist(pluginId, allowedPlugins, kind)) {
      throw new Error(
        `Managed policy (${managedPolicy?.organization ?? 'enterprise'}) plugins.allowed allowlist prohibits "${pluginId}" (${operation}).`,
      );
    }
  };

  const resolveCatalogVerifyPolicy = (opts?: {
    readonly requireSigned?: boolean | undefined;
    readonly trustedPublisherFingerprints?: readonly string[] | undefined;
  }): {
    readonly requireSigned: boolean;
    readonly trustedPublisherFingerprints?: readonly string[] | undefined;
  } => {
    const lockedRequireSigned = readLockedBooleanSetting(managedPolicy, 'plugins.catalog.requireSigned');
    const requireSigned = lockedRequireSigned === true ? true : Boolean(opts?.requireSigned);

    const lockedFingerprints = readLockedStringArraySetting(
      managedPolicy,
      'plugins.catalog.trustedPublisherFingerprints',
    );
    if (lockedFingerprints !== undefined) {
      return { requireSigned, trustedPublisherFingerprints: lockedFingerprints };
    }
    if (opts?.trustedPublisherFingerprints !== undefined) {
      return { requireSigned, trustedPublisherFingerprints: opts.trustedPublisherFingerprints };
    }
    const savedFingerprints = sink.getSetting<unknown>('plugins.catalog.trustedPublisherFingerprints', undefined);
    if (Array.isArray(savedFingerprints)) {
      const clean = savedFingerprints
        .filter((v): v is string => typeof v === 'string')
        .map((v) => v.trim())
        .filter((v) => v.length > 0);
      if (clean.length > 0) {
        return { requireSigned, trustedPublisherFingerprints: clean };
      }
    }
    return { requireSigned };
  };

  const readStoredCatalogSequences = (): Record<string, number> => {
    const raw = sink.getSetting<unknown>(CATALOG_SEQUENCES_SETTING_KEY, {});
    const out: Record<string, number> = {};
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        if (typeof v === 'number' && Number.isInteger(v) && v >= 1) {
          out[k] = v;
        }
      }
    }
    return out;
  };

  const parseAndRecordCatalog = (
    rawParsed: unknown,
    opts?: {
      readonly requireSigned?: boolean | undefined;
      readonly trustedPublisherFingerprints?: readonly string[] | undefined;
      readonly minSequence?: number | undefined;
    },
  ): GovernedMarketplaceIndex => {
    const verifyPolicy = resolveCatalogVerifyPolicy(opts);
    const storedSeqs = readStoredCatalogSequences();
    const peekCatalogId =
      rawParsed && typeof rawParsed === 'object' && !Array.isArray(rawParsed)
      && typeof (rawParsed as Record<string, unknown>)['catalogId'] === 'string'
        ? ((rawParsed as Record<string, unknown>)['catalogId'] as string).trim()
        : undefined;
    const storedFloor = peekCatalogId ? (storedSeqs[peekCatalogId] ?? 0) : 0;
    const callerFloor = opts?.minSequence ?? 0;
    const effectiveMinSequence = Math.max(storedFloor, callerFloor);

    const parsed = parseMarketplaceIndex(rawParsed, {
      requireSigned: verifyPolicy.requireSigned,
      ...(verifyPolicy.trustedPublisherFingerprints !== undefined
        ? { trustedPublisherFingerprints: verifyPolicy.trustedPublisherFingerprints }
        : {}),
      ...(effectiveMinSequence > 0 ? { minSequence: effectiveMinSequence } : {}),
      nowMs: daemon.clockNow(),
    });

    if (parsed.version === 2) {
      const prev = storedSeqs[parsed.catalogId] ?? 0;
      if (parsed.sequence > prev) {
        sink.setSetting(CATALOG_SEQUENCES_SETTING_KEY, {
          ...storedSeqs,
          [parsed.catalogId]: parsed.sequence,
        });
      }
    }
    return parsed;
  };

  // 1. plugins.bundles.list
  ctx.registerRpc({
    method: 'plugins.bundles.list',
    riskClass: 'admin',
    description: 'List installed third-party plugin and capability bundles with live trust and runtime status',
    inputSchema: z.object({}).optional(),
    handler: async () => {
      const ecosystemDir = getEcosystemDir();
      const trustStore = getTrustStore();
      const installed = listInstalledBundles(ecosystemDir);
      const statuses = pluginHost.getStatus();
      return {
        allowThirdPartyPlugins,
        ...(allowedPlugins !== undefined ? { allowedPlugins } : {}),
        bundles: installed.map((bundle) => {
          const trust = trustStore.tierFor(bundle.id, bundle.installDir, undefined, bundle.kind);
          const runtime = statuses.find((s) => s.id === bundle.id && (s.kind ?? 'plugin') === bundle.kind);
          return {
            ...bundle,
            effectiveTrustTier: trust.effectiveTier,
            ...(trust.unappliedTier !== undefined ? { unappliedTier: trust.unappliedTier } : {}),
            ...(trust.record?.grantedBy !== undefined ? { grantedBy: trust.record.grantedBy } : {}),
            ...(trust.record?.codeVerified !== undefined ? { codeVerified: trust.record.codeVerified } : {}),
            ...(runtime !== undefined
              ? {
                  runtimeState: runtime.state,
                  ...(runtime.reason !== undefined ? { runtimeReason: runtime.reason } : {}),
                }
              : {}),
            allowedByPolicy: allowThirdPartyPlugins && isPluginAllowedByAllowlist(bundle.id, allowedPlugins, bundle.kind),
          };
        }),
      };
    },
  });

  // 2. plugins.catalog.browse
  ctx.registerRpc({
    method: 'plugins.catalog.browse',
    riskClass: 'admin',
    description: 'Fetch or parse a governed plugin marketplace catalog with v2 Ed25519 signature verification and SSRF-pinned HTTPS',
    inputSchema: z.object({
      url: z.string().trim().min(1).optional(),
      path: z.string().trim().min(1).optional(),
      location: z.string().trim().min(1).optional(),
      rawIndex: z.unknown().optional(),
      requireSigned: z.boolean().optional(),
      trustedPublisherFingerprints: z.array(z.string().trim().min(1)).optional(),
      minSequence: z.number().int().min(1).optional(),
    }),
    handler: async (p, call) => {
      assertThirdPartyPolicyAllows('plugins.catalog.browse');

      let rawParsed: unknown;
      if (p.rawIndex !== undefined) {
        rawParsed = p.rawIndex;
      } else {
        const target = p.url ?? p.path ?? p.location;
        if (!target) {
          throw new Error('plugins.catalog.browse requires "url", "path", "location", or "rawIndex".');
        }
        const isHttp = /^https?:\/\//i.test(target);
        if (p.url !== undefined && !isHttp) {
          throw new Error('plugins.catalog.browse "url" must be an https:// URL.');
        }
        if (isHttp) {
          // Strict SSRF-pinned HTTPS via @goodvibes/sandbox (blocks HTTP, loopback, RFC1918, cloud metadata, DNS rebinding)
          const signal = AbortSignal.any([AbortSignal.timeout(CATALOG_FETCH_TIMEOUT_MS), ...(call ? [call.signal] : [])]);
          const dest = await resolveSafePublicDestination(target, undefined, { requireHttps: true, signal });
          const resp = await pinnedHttpRequestAnyAddress(dest.url, dest.addresses, {
            method: 'GET',
            headers: {
              accept: 'application/json',
              'user-agent': `GoodVibes-Catalog/${GOODVIBES_VERSION}`,
            },
            signal,
          });
          if (resp.status >= 300 && resp.status < 400) {
            await resp.body?.cancel().catch(() => {});
            throw new Error(`HTTP redirects are not allowed for marketplace catalog fetches (HTTP ${resp.status}).`);
          }
          if (!resp.ok) {
            await resp.body?.cancel().catch(() => {});
            throw new Error(`Failed to fetch marketplace catalog: HTTP ${resp.status}`);
          }
          const bounded = await readBoundedTextStream(resp, MAX_MARKETPLACE_INDEX_BYTES);
          if (bounded.truncated) {
            throw new Error(`Marketplace catalog exceeded ${MAX_MARKETPLACE_INDEX_BYTES} byte limit.`);
          }
          try {
            rawParsed = JSON.parse(bounded.text);
          } catch {
            throw new Error('Marketplace catalog response is not valid JSON.');
          }
        } else {
          const absPath = resolve(target);
          let fileText: string;
          try {
            fileText = readRegularFileNoFollow(absPath, MAX_MARKETPLACE_INDEX_BYTES).toString('utf8');
          } catch (err) {
            throw new Error(`Unable to read catalog file: ${err instanceof Error ? err.message : String(err)}`);
          }
          try {
            rawParsed = JSON.parse(fileText);
          } catch {
            throw new Error('Catalog file is not valid JSON.');
          }
        }
      }

      const index = parseAndRecordCatalog(rawParsed, {
        requireSigned: p.requireSigned,
        trustedPublisherFingerprints: p.trustedPublisherFingerprints,
        minSequence: p.minSequence,
      });

      const installedMap = new Map<string, string>();
      for (const b of listInstalledBundles(getEcosystemDir())) {
        installedMap.set(`${b.kind}:${b.id}`, b.version);
      }

      return {
        ok: true,
        version: index.version,
        signed: index.version === 2,
        ...(index.version === 2
          ? {
              catalogId: index.catalogId,
              sequence: index.sequence,
              publishedAt: index.publishedAt,
              expiresAt: index.expiresAt,
              publisherKeyFingerprint: index.publisherKeyFingerprint,
            }
          : {}),
        index,
        bundles: index.bundles.map((entry) => ({
          ...entry,
          allowedByPolicy: isPluginAllowedByAllowlist(entry.id, allowedPlugins, entry.kind),
          ...(installedMap.has(`${entry.kind}:${entry.id}`)
            ? { installedVersion: installedMap.get(`${entry.kind}:${entry.id}`) }
            : {}),
        })),
      };
    },
  });

  // 3. plugins.bundles.install
  ctx.registerRpc({
    method: 'plugins.bundles.install',
    riskClass: 'admin',
    description: 'Verify SHA-256 digest and optional v2 catalog/Ed25519 signature, install bundle as untrusted, reload host, and broadcast plugin.changed',
    inputSchema: z.object({
      source: z.object({
        kind: z.enum(['file', 'url', 'git']),
        location: z.string().trim().min(1),
        sha256: z.string().trim().regex(/^[0-9a-fA-F]{64}$/, 'sha256 must be a 64-character hex digest'),
        ref: z.string().trim().min(1).optional(),
      }).optional(),
      kind: z.enum(['file', 'url', 'git']).optional(),
      location: z.string().trim().min(1).optional(),
      url: z.string().trim().min(1).optional(),
      sha256: z.string().trim().regex(/^[0-9a-fA-F]{64}$/).optional(),
      ref: z.string().trim().min(1).optional(),
      bundleId: z.string().trim().min(1).optional(),
      catalogIndex: z.unknown().optional(),
      trustedPublisherFingerprints: z.array(z.string().trim().min(1)).optional(),
      publicKeyPem: z.string().trim().min(1).optional(),
      requireManifestSignature: z.boolean().optional(),
      previewOnly: z.boolean().optional(),
    }),
    handler: async (p) => {
      assertThirdPartyPolicyAllows('plugins.bundles.install');

      let resolvedSource: PinnedBundleSource | undefined;
      let expectedBundleId = p.bundleId;
      let expectedManifestPubkeyFingerprint: string | undefined;

      if (p.catalogIndex !== undefined) {
        const verifiedCatalog = parseAndRecordCatalog(p.catalogIndex, {
          requireSigned: true,
          trustedPublisherFingerprints: p.trustedPublisherFingerprints,
        });
        const targetSha = (p.source?.sha256 ?? p.sha256)?.trim().toLowerCase();
        const entry = verifiedCatalog.bundles.find((b) => {
          if (expectedBundleId && b.id !== expectedBundleId) return false;
          if (targetSha && b.source.sha256.toLowerCase() !== targetSha) return false;
          return Boolean(expectedBundleId || targetSha);
        });
        if (!entry) {
          throw new Error(
            `Bundle "${expectedBundleId ?? targetSha ?? '(unspecified)'}" not found in verified v2 catalog.`,
          );
        }
        resolvedSource = entry.source;
        expectedBundleId = entry.id;
        expectedManifestPubkeyFingerprint = entry.manifestPubkeyFingerprint;
      } else if (p.source !== undefined) {
        resolvedSource = {
          kind: p.source.kind,
          location: p.source.location,
          sha256: p.source.sha256.trim().toLowerCase(),
          ...(p.source.ref !== undefined ? { ref: p.source.ref } : {}),
        };
      } else {
        const loc = p.location ?? p.url;
        const sha = p.sha256?.trim().toLowerCase();
        if (!loc || !sha || !SHA256_HEX_RE.test(sha)) {
          throw new Error('plugins.bundles.install requires a pinned source with location and 64-hex sha256 (or a verified catalogIndex + bundleId).');
        }
        const inferredKind: 'file' | 'url' | 'git' = p.kind ?? (p.ref ? 'git' : /^https?:\/\//i.test(loc) ? 'url' : 'file');
        resolvedSource = {
          kind: inferredKind,
          location: loc,
          sha256: sha,
          ...(p.ref !== undefined ? { ref: p.ref } : {}),
        };
      }

      if (resolvedSource.kind === 'file') {
        const absFile = resolve(resolvedSource.location);
        let st: ReturnType<typeof lstatSync>;
        try {
          st = lstatSync(absFile);
        } catch (err) {
          throw new Error(`Bundle file not accessible: ${err instanceof Error ? err.message : String(err)}`);
        }
        if (st.isSymbolicLink() || !st.isFile()) {
          throw new Error('Refused symlinked or non-regular local bundle file.');
        }
        resolvedSource = { ...resolvedSource, location: absFile };
      }

      // Fetch and verify exact 64-hex SHA-256 digest (strict SSRF-pinned HTTPS for remote sources; never allow localhost bypass)
      const verified = await fetchAndVerifyBundle(resolvedSource, { allowLocalhostUrl: false });
      const unpacked = unpackBundleArchive(verified.bytes);

      if (expectedBundleId !== undefined && unpacked.manifest.id !== expectedBundleId) {
        throw new Error(
          `Bundle manifest ID mismatch: expected "${expectedBundleId}", archive contains "${unpacked.manifest.id}".`,
        );
      }

      // Enforce managed policy plugins.allowed allowlist against the unpacked manifest ID/kind BEFORE writing to disk
      assertThirdPartyPolicyAllows('plugins.bundles.install', unpacked.manifest.id, unpacked.manifest.kind);

      // Verify Ed25519 manifest signature when requested, when catalog pins manifestPubkeyFingerprint, or when publicKeyPem is provided
      let manifestSignatureVerified = false;
      if ((p.requireManifestSignature === true || expectedManifestPubkeyFingerprint !== undefined) && !p.publicKeyPem) {
        throw new Error(
          expectedManifestPubkeyFingerprint !== undefined
            ? `publicKeyPem is required because the signed catalog pins manifestPubkeyFingerprint (${expectedManifestPubkeyFingerprint}).`
            : 'publicKeyPem is required when requireManifestSignature is true.',
        );
      }
      if (p.publicKeyPem) {
        if (expectedManifestPubkeyFingerprint !== undefined) {
          const actualSpkiFp = computeEd25519SpkiFingerprint(p.publicKeyPem);
          if (actualSpkiFp !== expectedManifestPubkeyFingerprint) {
            throw new Error(
              `Manifest public key fingerprint mismatch (catalog expects ${expectedManifestPubkeyFingerprint}, got ${actualSpkiFp}).`,
            );
          }
        }
        const sigCheck = verifyUnpackedManifestSignature(unpacked.files, p.publicKeyPem, true);
        if (!sigCheck.valid) {
          throw new Error(
            `Bundle "${unpacked.manifest.id}" failed Ed25519 manifest signature verification: ${sigCheck.reason ?? 'invalid signature'}.`,
          );
        }
        manifestSignatureVerified = true;
      }

      // Security invariant: newly installed bundles ALWAYS start at 'untrusted' (quarantined until explicit trust grant)
      const trustTier: PluginTrustTier = 'untrusted';
      const plan = planBundleActivation(unpacked.manifest, { trustTier });
      if (p.previewOnly === true) {
        return {
          ok: true,
          preview: true,
          sha256: verified.sha256,
          manifestSignatureVerified,
          plan,
        };
      }

      const receipt = installVerifiedBundle({
        unpacked,
        source: resolvedSource,
        sha256: verified.sha256,
        ecosystemDir: getEcosystemDir(),
        trustTier,
      });

      const plugins = await pluginHost.reload([`${receipt.kind}:${receipt.id}`]);
      emitPluginChangedEvent(daemon, 'install', receipt.id);

      return {
        ok: true,
        installed: true,
        manifestSignatureVerified,
        receipt,
        plan,
        activeVmCount: pluginHost.activeVmCount,
        plugins,
      };
    },
  });

  // 4. plugins.bundles.uninstall
  ctx.registerRpc({
    method: 'plugins.bundles.uninstall',
    riskClass: 'admin',
    description: 'Unload and remove an installed plugin or capability bundle, revoke its trust, and broadcast plugin.changed',
    inputSchema: z.object({
      id: z.string().trim().min(1),
      kind: BUNDLE_KIND_SCHEMA.optional(),
    }),
    handler: async (p) => {
      const ecosystemDir = getEcosystemDir();
      const trustStore = getTrustStore();
      const split = splitQualifiedPluginId(p.id);
      const matchRes = resolveInstalledBundleMatch(ecosystemDir, p.id, p.kind);
      if (matchRes.ambiguousKinds && matchRes.ambiguousKinds.length > 1) {
        throw new Error(
          `Multiple installed bundles match "${p.id}" (${matchRes.ambiguousKinds.join(', ')}); specify "kind".`,
        );
      }
      const matched = matchRes.receipt;
      const effectiveKind = matched?.kind ?? p.kind ?? split.kind;
      const targetId = matched?.id ?? split.bareId;

      const key = effectiveKind ? `${effectiveKind}:${targetId}` : targetId;
      await pluginHost.unloadPlugin(key);

      const removed = uninstallBundle(ecosystemDir, targetId, {
        ...(effectiveKind !== undefined ? { kind: effectiveKind } : {}),
        trustStore,
      });
      if (removed && (effectiveKind === undefined || effectiveKind === 'plugin')) {
        pluginHost.clearPluginStorage(targetId);
      }
      // A plugin that is installed again starts without them, also while they are still being deleted.
      if (removed && effectiveKind !== undefined) void removePluginFolders(daemon.dataDir, effectiveKind, targetId).catch(() => {});
      const plugins = await pluginHost.reload(removed ? [] : [key]);
      if (removed) {
        if (!listInstalledBundles(ecosystemDir).some(({ id }) => id === targetId)) pluginHost.clearLog(targetId);
        emitPluginChangedEvent(daemon, 'uninstall', targetId);
      }

      return {
        ok: true,
        removed,
        id: targetId,
        ...(effectiveKind !== undefined ? { kind: effectiveKind } : {}),
        activeVmCount: pluginHost.activeVmCount,
        plugins,
      };
    },
  });

  // 5. plugins.trust.list
  ctx.registerRpc({
    method: 'plugins.trust.list',
    riskClass: 'admin',
    description: 'List content-bound plugin trust records and effective trust tiers across installed bundles',
    inputSchema: z.object({}).optional(),
    handler: async () => {
      const ecosystemDir = getEcosystemDir();
      const trustStore = getTrustStore();
      const records = trustStore.list();
      const installed = listInstalledBundles(ecosystemDir);
      const allowUnverifiedTrusted = pluginHost.allowUnverifiedTrusted;
      return {
        records: records.map((rec) => {
          const resolved = trustStore.tierFor(rec.pluginName, rec.boundDir, undefined, rec.kind);
          const effectiveTier = resolveEffectiveRuntimeTrustTier(resolved, allowUnverifiedTrusted);
          return {
            ...rec,
            effectiveTier,
            ...(resolved.unappliedTier !== undefined ? { unappliedTier: resolved.unappliedTier } : {}),
          };
        }),
        bundles: installed.map((bundle) => {
          const resolved = trustStore.tierFor(bundle.id, bundle.installDir, undefined, bundle.kind);
          const effectiveTier = resolveEffectiveRuntimeTrustTier(resolved, allowUnverifiedTrusted);
          return {
            id: bundle.id,
            kind: bundle.kind,
            version: bundle.version,
            effectiveTier,
            ...(resolved.unappliedTier !== undefined ? { unappliedTier: resolved.unappliedTier } : {}),
            ...(resolved.record?.grantedBy !== undefined ? { grantedBy: resolved.record.grantedBy } : {}),
            ...(resolved.record?.codeVerified !== undefined ? { codeVerified: resolved.record.codeVerified } : {}),
            ...(resolved.record?.operatorConfirmed !== undefined ? { operatorConfirmed: resolved.record.operatorConfirmed } : {}),
          };
        }),
      };
    },
  });

  // 6. plugins.trust.set
  ctx.registerRpc({
    method: 'plugins.trust.set',
    riskClass: 'admin',
    description: 'Set content-bound trust tier for an installed plugin/bundle (requires Ed25519 signature or explicit confirmed: true for trusted), reload host, and broadcast plugin.changed',
    inputSchema: z.object({
      id: z.string().trim().min(1),
      tier: z.enum(['untrusted', 'limited', 'trusted']),
      kind: BUNDLE_KIND_SCHEMA.optional(),
      publicKeyPem: z.string().trim().min(1).optional(),
      confirmed: z.boolean().optional(),
    }),
    handler: async (p) => {
      const ecosystemDir = getEcosystemDir();
      const trustStore = getTrustStore();
      const split = splitQualifiedPluginId(p.id);
      if (!PLUGIN_NAME_RE.test(split.bareId)) {
        throw new Error(`Invalid plugin id "${p.id}".`);
      }
      const matchRes = resolveInstalledBundleMatch(ecosystemDir, p.id, p.kind);
      if (matchRes.ambiguousKinds && matchRes.ambiguousKinds.length > 1) {
        throw new Error(
          `Multiple installed bundles match "${p.id}" (${matchRes.ambiguousKinds.join(', ')}); specify "kind".`,
        );
      }
      const installed = matchRes.receipt;
      const effectiveKind = installed?.kind ?? p.kind ?? split.kind;

      if (p.tier !== 'untrusted') {
        assertThirdPartyPolicyAllows(`plugins.trust.set(${p.tier})`, split.bareId, effectiveKind);
        if (!installed) {
          throw new Error(`Cannot grant "${p.tier}" trust: bundle "${p.id}" is not installed.`);
        }
      }

      let mainFile: string | undefined;
      let manifestName: string | undefined;
      if (installed) {
        const manifestPath = join(installed.installDir, 'manifest.json');
        if (existsSync(manifestPath)) {
          let parsedJson: unknown;
          try {
            parsedJson = JSON.parse(readRegularFileNoFollow(manifestPath, MAX_MANIFEST_BYTES).toString('utf8'));
          } catch (err) {
            throw new Error(
              `Malformed manifest.json for "${installed.id}": ${err instanceof Error ? err.message : String(err)}`,
            );
          }
          const validated = validatePluginManifest(parsedJson);
          if (!validated.ok) {
            throw new Error(`Invalid manifest.json for "${installed.id}": ${validated.errors.join('; ')}`);
          }
          manifestName = validated.manifest.name;
          if (manifestName !== installed.id) {
            throw new Error(
              `Refused setting trust for "${installed.id}": manifest.json name "${manifestName}" does not match bundle id.`,
            );
          }
          mainFile = validated.manifest.main;
        }
      }

      let grantedBy: 'operator' | 'signed-manifest' = 'operator';
      let signatureFingerprint: string | undefined;
      let codeVerified: boolean | undefined;
      let operatorConfirmed: boolean | undefined;
      let verifiedSnapshot: ReturnType<typeof validatePluginSignature>['snapshot'];
      let verifiedAggregateDigest: string | undefined;

      if (p.tier === 'trusted') {
        let signatureVerified = false;
        if (p.publicKeyPem) {
          if (!installed) {
            throw new Error(`Cannot verify signature: bundle "${p.id}" is not installed.`);
          }
          if (manifestName !== installed.id) {
            throw new Error(
              `Refused granting "trusted" to "${installed.id}": valid manifest.json with name "${installed.id}" is required for signed-manifest trust.`,
            );
          }
          const sigRes = validatePluginSignature(installed.installDir, p.publicKeyPem, {
            requireCodeDigests: true,
          });
          if (!sigRes.valid || !sigRes.aggregateDigest) {
            throw new Error(
              `Refused granting "trusted" to "${installed.id}": Ed25519 signature verification failed (${sigRes.reason ?? 'invalid signature'}).`,
            );
          }
          signatureVerified = true;
          grantedBy = 'signed-manifest';
          signatureFingerprint = sigRes.signatureFingerprint;
          codeVerified = sigRes.codeVerified;
          verifiedSnapshot = sigRes.snapshot;
          verifiedAggregateDigest = sigRes.aggregateDigest;
        }
        if (!signatureVerified && p.confirmed !== true) {
          throw new Error(
            `Refused escalating "${split.bareId}" to "trusted" tier without Ed25519 signature verification (publicKeyPem) or explicit confirmed: true acknowledgement.`,
          );
        }
        if (!signatureVerified && p.confirmed === true) {
          codeVerified = false;
          operatorConfirmed = true;
        }
      }

      const trustKey = effectiveKind ? `${effectiveKind}:${split.bareId}` : split.bareId;
      const record = trustStore.setTrust(trustKey, p.tier, {
        ...(effectiveKind !== undefined ? { kind: effectiveKind } : {}),
        ...(installed ? { pluginDir: installed.installDir } : {}),
        ...(mainFile !== undefined ? { mainFile } : {}),
        ...(verifiedSnapshot !== undefined ? { snapshot: verifiedSnapshot } : {}),
        ...(verifiedAggregateDigest !== undefined ? { expectedAggregateDigest: verifiedAggregateDigest } : {}),
        grantedBy,
        ...(signatureFingerprint !== undefined ? { signatureFingerprint } : {}),
        ...(codeVerified !== undefined ? { codeVerified } : {}),
        ...(operatorConfirmed !== undefined ? { operatorConfirmed } : {}),
      });

      const plugins = await pluginHost.reload([trustKey]);
      emitPluginChangedEvent(daemon, 'trust.set', split.bareId);

      return {
        ok: true,
        record,
        activeVmCount: pluginHost.activeVmCount,
        plugins,
      };
    },
  });

  // 7. plugins.trust.revoke
  ctx.registerRpc({
    method: 'plugins.trust.revoke',
    riskClass: 'admin',
    description: 'Unload a plugin/bundle, revoke its content-bound trust record, reload host, and broadcast plugin.changed',
    inputSchema: z.object({
      id: z.string().trim().min(1),
      kind: BUNDLE_KIND_SCHEMA.optional(),
    }),
    handler: async (p) => {
      const trustStore = getTrustStore();
      const split = splitQualifiedPluginId(p.id);
      const effectiveKind = p.kind ?? split.kind;
      const revoked = trustStore.revoke(split.bareId, effectiveKind);

      const key = effectiveKind ? `${effectiveKind}:${split.bareId}` : split.bareId;
      await pluginHost.unloadPlugin(key);
      const plugins = await pluginHost.reload([key]);
      emitPluginChangedEvent(daemon, 'trust.revoke', split.bareId);

      return {
        ok: true,
        revoked,
        id: split.bareId,
        ...(effectiveKind !== undefined ? { kind: effectiveKind } : {}),
        activeVmCount: pluginHost.activeVmCount,
        plugins,
      };
    },
  });

  // 8. plugins.verify
  ctx.registerRpc({
    method: 'plugins.verify',
    riskClass: 'admin',
    description: 'Verify an installed plugin/bundle manifest, directory SHA-256 digest, trust binding, and optional Ed25519 signature',
    inputSchema: z.object({
      id: z.string().trim().min(1),
      kind: BUNDLE_KIND_SCHEMA.optional(),
      publicKeyPem: z.string().trim().min(1).optional(),
      requireCodeDigests: z.boolean().optional(),
    }),
    handler: async (p) => {
      const ecosystemDir = getEcosystemDir();
      const trustStore = getTrustStore();
      const matchRes = resolveInstalledBundleMatch(ecosystemDir, p.id, p.kind);
      if (matchRes.ambiguousKinds && matchRes.ambiguousKinds.length > 1) {
        throw new Error(
          `Multiple installed bundles match "${p.id}" (${matchRes.ambiguousKinds.join(', ')}); specify "kind".`,
        );
      }
      const installed = matchRes.receipt;
      if (!installed) {
        throw new Error(`Bundle "${p.id}" is not installed.`);
      }

      const manifestErrors: string[] = [];
      let bundleManifestValid = false;
      let pluginManifestValid: boolean | undefined;
      let hasManifestSignature = false;
      let mainFile: string | undefined;

      const bundlePath = join(installed.installDir, 'goodvibes-bundle.json');
      if (existsSync(bundlePath)) {
        try {
          const parsedBundleRaw: unknown = JSON.parse(
            readRegularFileNoFollow(bundlePath, MAX_MANIFEST_BYTES).toString('utf8'),
          );
          const bRes = validateBundleManifest(parsedBundleRaw);
          if (bRes.ok) {
            bundleManifestValid = true;
            if (bRes.manifest.id !== installed.id || bRes.manifest.kind !== installed.kind) {
              bundleManifestValid = false;
              manifestErrors.push(
                `goodvibes-bundle.json identity (${bRes.manifest.kind}:${bRes.manifest.id}) does not match installed receipt (${installed.kind}:${installed.id}).`,
              );
            }
          } else {
            manifestErrors.push(...bRes.errors.map((e) => `goodvibes-bundle.json: ${e}`));
          }
        } catch (err) {
          manifestErrors.push(`goodvibes-bundle.json: ${err instanceof Error ? err.message : String(err)}`);
        }
      } else {
        manifestErrors.push('Missing goodvibes-bundle.json');
      }

      const pluginManifestPath = join(installed.installDir, 'manifest.json');
      if (existsSync(pluginManifestPath)) {
        try {
          const parsedPluginRaw: unknown = JSON.parse(
            readRegularFileNoFollow(pluginManifestPath, MAX_MANIFEST_BYTES).toString('utf8'),
          );
          const pRes = validatePluginManifest(parsedPluginRaw);
          if (pRes.ok) {
            pluginManifestValid = true;
            mainFile = pRes.manifest.main;
            hasManifestSignature = Boolean(pRes.manifest.signature);
            if (pRes.manifest.name !== installed.id) {
              pluginManifestValid = false;
              manifestErrors.push(
                `manifest.json name "${pRes.manifest.name}" does not match installed bundle id "${installed.id}".`,
              );
            }
          } else {
            pluginManifestValid = false;
            manifestErrors.push(...pRes.errors.map((e) => `manifest.json: ${e}`));
          }
        } catch (err) {
          pluginManifestValid = false;
          manifestErrors.push(`manifest.json: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      const snapshot = computePluginDirectorySnapshot(installed.installDir, mainFile ?? 'index.js');
      const trust = trustStore.tierForSnapshot(installed.id, snapshot, installed.kind);

      let signature: ReturnType<typeof validatePluginSignature> | undefined;
      let publicKeyFingerprint: string | undefined;
      if (p.publicKeyPem !== undefined) {
        try {
          publicKeyFingerprint = computeEd25519SpkiFingerprint(p.publicKeyPem);
        } catch {
          // Leave fingerprint undefined; validatePluginSignature reports key error cleanly
        }
        signature = validatePluginSignature(installed.installDir, p.publicKeyPem, {
          requireCodeDigests: p.requireCodeDigests ?? true,
        });
      }

      const valid =
        bundleManifestValid
        && (pluginManifestValid === undefined || pluginManifestValid)
        && manifestErrors.length === 0
        && (signature === undefined || signature.valid);

      return {
        ok: true,
        valid,
        id: installed.id,
        kind: installed.kind,
        version: installed.version,
        bundleManifestValid,
        ...(pluginManifestValid !== undefined ? { pluginManifestValid } : {}),
        hasManifestSignature,
        ...(manifestErrors.length > 0 ? { manifestErrors } : {}),
        digest: {
          aggregateDigest: snapshot.aggregateDigest,
          fileCount: Object.keys(snapshot.files).length,
          ...(snapshot.manifestDigest !== undefined ? { manifestDigest: snapshot.manifestDigest } : {}),
        },
        trust: {
          effectiveTier: trust.effectiveTier,
          ...(trust.unappliedTier !== undefined ? { unappliedTier: trust.unappliedTier } : {}),
          ...(trust.record !== undefined
            ? {
                storedTier: trust.record.tier,
                grantedBy: trust.record.grantedBy,
                codeVerified: trust.record.codeVerified === true,
                ...(trust.record.signatureFingerprint !== undefined
                  ? { signatureFingerprint: trust.record.signatureFingerprint }
                  : {}),
              }
            : {}),
        },
        ...(signature !== undefined
          ? {
              signature: {
                valid: signature.valid,
                codeVerified: signature.codeVerified,
                ...(signature.reason !== undefined ? { reason: signature.reason } : {}),
                ...(signature.signatureFingerprint !== undefined
                  ? { signatureFingerprint: signature.signatureFingerprint }
                  : {}),
                ...(signature.aggregateDigest !== undefined
                  ? { aggregateDigest: signature.aggregateDigest }
                  : {}),
              },
            }
          : {}),
        ...(publicKeyFingerprint !== undefined ? { publicKeyFingerprint } : {}),
      };
    },
  });
}
