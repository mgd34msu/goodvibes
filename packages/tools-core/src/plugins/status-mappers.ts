import { posix } from 'node:path';
import type { BundleRuntimeStatusEntry } from './bundle-activation.ts';
import { validateBundleManifest, type BundleManifestV1 } from './bundles.ts';
import { DEFAULT_ENTRY_CANDIDATES, isSafeRelativeEntry } from './confinement.ts';
import { oldOneRuns } from './not-running.ts';
import type { ActivePluginRecord, PluginRuntimeState, PluginRuntimeStatus } from './schema-zod.ts';
import {
  MAX_MANIFEST_BYTES,
  pickStricterMinRuntimeVersion,
  validatePluginManifest,
  type CapturedPluginDirectorySnapshot,
  type PluginTrustTier,
} from './trust.ts';

export const MAX_PLUGIN_REGISTRATIONS_PER_SURFACE = 64;
export const MAX_PLUGIN_EVENT_SUBSCRIPTIONS = 128;
export const MAX_PLUGIN_EVENT_NAME_CHARS = 128;
export const MAX_PLUGIN_DESCRIPTION_CHARS = 2_048;
export const MAX_PLUGIN_PANEL_ID_CHARS = 128;
export const MAX_PLUGIN_PANEL_TITLE_CHARS = 256;
export const MAX_PLUGIN_SELECTOR_ID_CHARS = 128;

export function isInvalidSelectorIdentifier(value: string): boolean {
  return (
    value.length === 0
    || value.length > MAX_PLUGIN_SELECTOR_ID_CHARS
    || /[\s:/\x00-\x1f\x7f]/.test(value)
  );
}

/**
 * Normalize an optional managed-policy plugin allowlist into a lowercased set.
 * Returns `undefined` when no allowlist is configured (all plugins eligible).
 * Returns an empty set when configured as `[]` (no plugins allowed).
 */
export function normalizeAllowedPluginsSet(
  allowedPlugins: readonly string[] | undefined,
): ReadonlySet<string> | undefined {
  if (allowedPlugins === undefined) return undefined;
  const set = new Set<string>();
  for (const raw of allowedPlugins) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim().toLowerCase();
    if (trimmed.length > 0) set.add(trimmed);
  }
  return set;
}

export function isBundleAllowedByPolicy(
  id: string,
  kind: string,
  allowedSet: ReadonlySet<string> | undefined,
): boolean {
  if (allowedSet === undefined) return true;
  const lowerId = id.trim().toLowerCase();
  const lowerKind = kind.trim().toLowerCase();
  return allowedSet.has(lowerId) || allowedSet.has(`${lowerKind}:${lowerId}`);
}

export function isLiveActive(active: ActivePluginRecord): boolean {
  return !active.unloadState.unloaded && !active.instance.disposed;
}

export function readBundleManifestFromSnapshot(
  snapshot: CapturedPluginDirectorySnapshot,
): { readonly ok: true; readonly manifest: BundleManifestV1; readonly raw: Record<string, unknown> } | { readonly ok: false; readonly reason: string } {
  const bytes = snapshot.fileContents['goodvibes-bundle.json'];
  if (!bytes) {
    if (Object.hasOwn(snapshot.files, 'goodvibes-bundle.json')) {
      return { ok: false, reason: `goodvibes-bundle.json exceeds ${MAX_MANIFEST_BYTES} byte limit.` };
    }
    return { ok: false, reason: 'Missing goodvibes-bundle.json in installed bundle directory.' };
  }
  if (bytes.byteLength > MAX_MANIFEST_BYTES) {
    return { ok: false, reason: `goodvibes-bundle.json exceeds ${MAX_MANIFEST_BYTES} byte limit.` };
  }
  try {
    const parsed = JSON.parse(bytes.toString('utf8')) as unknown;
    const validated = validateBundleManifest(parsed);
    if (!validated.ok) {
      return { ok: false, reason: `Invalid bundle manifest: ${validated.errors.join('; ')}` };
    }
    let effectiveManifest = validated.manifest;
    const manifestBytes = snapshot.fileContents['manifest.json'];
    if (manifestBytes !== undefined || snapshot.manifestDigest !== undefined) {
      if (!manifestBytes || manifestBytes.byteLength > MAX_MANIFEST_BYTES) {
        return { ok: false, reason: `manifest.json exceeds ${MAX_MANIFEST_BYTES} byte limit.` };
      }
      let parsedPluginManifest: unknown;
      try {
        parsedPluginManifest = JSON.parse(manifestBytes.toString('utf8')) as unknown;
      } catch (err) {
        return {
          ok: false,
          reason: `Failed to parse manifest.json: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      const validatedPlugin = validatePluginManifest(parsedPluginManifest);
      if (!validatedPlugin.ok) {
        return { ok: false, reason: `Invalid plugin manifest.json: ${validatedPlugin.errors.join('; ')}` };
      }
      const stricterMinRuntimeVersion = pickStricterMinRuntimeVersion(
        effectiveManifest.minRuntimeVersion,
        validatedPlugin.manifest.minRuntimeVersion,
      );
      if (stricterMinRuntimeVersion !== undefined && stricterMinRuntimeVersion !== effectiveManifest.minRuntimeVersion) {
        effectiveManifest = {
          ...effectiveManifest,
          minRuntimeVersion: stricterMinRuntimeVersion,
        };
      }
    }
    return { ok: true, manifest: effectiveManifest, raw: parsed as Record<string, unknown> };
  } catch (err) {
    return { ok: false, reason: `Failed to parse goodvibes-bundle.json: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export function resolvePluginEntryFileFromSnapshot(
  snapshot: CapturedPluginDirectorySnapshot,
  rawBundleManifest: Readonly<Record<string, unknown>>,
): { readonly ok: true; readonly entry: string } | { readonly ok: false; readonly reason: string } {
  // 1. Optional manifest.json `main` takes precedence when valid
  const manifestBytes = snapshot.fileContents['manifest.json'];
  if (manifestBytes !== undefined || snapshot.manifestDigest !== undefined) {
    if (!manifestBytes || manifestBytes.byteLength > MAX_MANIFEST_BYTES) {
      return { ok: false, reason: `manifest.json exceeds ${MAX_MANIFEST_BYTES} byte limit.` };
    }
    try {
      const parsed = JSON.parse(manifestBytes.toString('utf8')) as unknown;
      const validated = validatePluginManifest(parsed);
      if (!validated.ok) {
        return { ok: false, reason: `Invalid plugin manifest.json: ${validated.errors.join('; ')}` };
      }
      if (validated.manifest.main) {
        if (!isSafeRelativeEntry(validated.manifest.main)) {
          return { ok: false, reason: `Unsafe plugin main path "${validated.manifest.main}".` };
        }
        return { ok: true, entry: posix.normalize(validated.manifest.main.replaceAll('\\', '/')).replace(/^\.\//, '') };
      }
    } catch (err) {
      return { ok: false, reason: `Failed to parse manifest.json: ${err instanceof Error ? err.message : String(err)}` };
    }
  }

  // 2. Optional `entry` or `main` field inside goodvibes-bundle.json
  const rawEntry =
    typeof rawBundleManifest['entry'] === 'string'
      ? rawBundleManifest['entry'].trim()
      : typeof rawBundleManifest['main'] === 'string'
        ? rawBundleManifest['main'].trim()
        : undefined;
  if (rawEntry !== undefined && rawEntry.length > 0) {
    if (!isSafeRelativeEntry(rawEntry)) {
      return { ok: false, reason: `Unsafe bundle entry path "${rawEntry}".` };
    }
    return { ok: true, entry: posix.normalize(rawEntry.replaceAll('\\', '/')).replace(/^\.\//, '') };
  }

  // 3. Default entrypoint candidates present in the verified snapshot
  for (const cand of DEFAULT_ENTRY_CANDIDATES) {
    if (Object.hasOwn(snapshot.files, cand)) {
      return { ok: true, entry: cand };
    }
  }
  return { ok: true, entry: 'index.js' };
}

/** Of one that runs. When a newer version did not start, the row says that and why. */
export function buildActivePluginStatus(record: ActivePluginRecord): PluginRuntimeStatus {
  return {
    id: record.id,
    name: record.id,
    displayName: record.displayName,
    kind: 'plugin',
    version: record.version,
    trustTier: record.trustTier,
    state: record.newer ? 'error' : 'active',
    ...(record.newer ? { reason: oldOneRuns(record.newer.why), olderRuns: true } : {}),
    tools: record.tools.map((t) => t.name),
    commands: record.commands.map((c) => c.name),
    hooks: record.hooks.map((h) => h.pattern),
    providers: record.providers.map((p) => p.name),
    virtualModels: record.virtualModels.map((m) => m.id),
    gatewayMethods: record.gatewayMethods.map((g) => g.id),
    channels: record.channels.map((ch) => ch.id),
    panels: record.panels.map((p) => p.id),
    events: record.eventSubscriptions.map((e) => e.eventName),
  };
}

export function buildInactivePluginStatus(params: {
  readonly id: string;
  readonly displayName: string;
  readonly version: string;
  readonly trustTier: PluginTrustTier;
  readonly state: PluginRuntimeState;
  readonly reason?: string | undefined;
}): PluginRuntimeStatus {
  return {
    id: params.id,
    name: params.id,
    displayName: params.displayName,
    kind: 'plugin',
    version: params.version,
    trustTier: params.trustTier,
    state: params.state,
    ...(params.reason !== undefined ? { reason: params.reason } : {}),
    tools: [],
    commands: [],
    hooks: [],
    providers: [],
    virtualModels: [],
    gatewayMethods: [],
    channels: [],
    panels: [],
    events: [],
  };
}

export function mapBundleStatusToPluginStatus(entry: BundleRuntimeStatusEntry): PluginRuntimeStatus {
  return {
    id: entry.id,
    name: entry.name,
    ...(entry.displayName !== undefined ? { displayName: entry.displayName } : {}),
    kind: entry.kind,
    version: entry.version,
    trustTier: entry.trustTier,
    state: entry.state,
    ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
    ...(entry.olderRuns ? { olderRuns: true } : {}),
    tools: [],
    commands: [],
    hooks: entry.hooks,
  };
}
