/**
 * Plugin capability manifest validation and resolution.
 *
 * Implements deny-by-default capability enforcement:
 * 1. Parse raw manifest capabilities (unknown → typed)
 * 2. Validate that each requested capability is a known capability
 * 3. Run the runtime's capability policy to grant or deny each capability
 * 4. Return a resolved PluginCapabilityManifest
 */

import { logger } from '../../utils/logger.js';
import {
  ALL_CAPABILITIES,
  HIGH_RISK_CAPABILITIES,
  type PluginCapability,
  type PluginCapabilityManifest,
  type PluginManifestV2,
} from './types.js';
import { type PluginTrustTier, filterCapabilitiesByTrust } from './trust.js';

/**
 * Default capability policy: grant all valid capabilities.
 *
 * Callers can supply a stricter policy to resolveCapabilityManifest.
 */
function defaultPolicy(_pluginName: string, _capability: PluginCapability): boolean {
  return true;
}

/**
 * Returns whether a string value is a known PluginCapability.
 */
function isKnownCapability(value: string): value is PluginCapability {
  return (ALL_CAPABILITIES as ReadonlyArray<string>).includes(value);
}

/**
 * resolveCapabilityManifest, Parse and resolve the capability manifest for a
 * plugin, applying the runtime's capability policy and trust-tier constraints.
 *
 * Evaluation order:
 *   1. Unknown capability strings are filtered out (warn + ignore).
 *   2. Trust-tier constraints are applied, high-risk capabilities flagged
 *      unless the plugin has the `trusted` tier.
 *   3. The runtime capability policy callback is applied to the remaining set.
 *
 * @param pluginName - Plugin name (for logging).
 * @param manifest   - The raw plugin manifest (may have `capabilities` array).
 * @param policy     - Capability grant/deny callback. Defaults to permissive.
 * @param trustTier  - Effective trust tier for this plugin. Defaults to 'untrusted'.
 * @returns A fully-resolved PluginCapabilityManifest.
 */
export function resolveCapabilityManifest(
  pluginName: string,
  manifest: PluginManifestV2,
  policy: (name: string, cap: PluginCapability) => boolean = defaultPolicy,
  trustTier: PluginTrustTier = 'untrusted',
): PluginCapabilityManifest {
  const rawRequested = manifest.capabilities ?? [];

  // Validate and filter unknown capability strings.
  const requested: PluginCapability[] = [];
  for (const raw of rawRequested) {
    if (isKnownCapability(raw)) {
      requested.push(raw);
    } else {
      logger.warn(
        `[plugin-lifecycle:${pluginName}] Unknown capability '${raw}', ignored`,
      );
    }
  }

  // Apply trust-tier constraints before the policy callback.
  const trustResult = filterCapabilitiesByTrust(requested, trustTier);
  if (trustResult.blocked.length > 0) {
    logger.warn(
      `[plugin-lifecycle:${pluginName}] Capabilities requested above trust tier '${trustTier}':` +
      ` [${trustResult.blocked.join(', ')}] (withheld from the granted set)`,
    );
  }

  // Only the trust-permitted capabilities proceed to policy evaluation.
  const afterTrust = trustResult.permitted;

  const granted: PluginCapability[] = [];
  const denied: PluginCapability[] = [...trustResult.blocked];
  const denialReasons: Partial<Record<PluginCapability, string>> = { ...trustResult.reasons };

  for (const cap of afterTrust) {
    if (policy(pluginName, cap)) {
      granted.push(cap);
    } else {
      denied.push(cap);
      denialReasons[cap] = `Capability '${cap}' denied by runtime policy`;
      logger.warn(
        `[plugin-lifecycle:${pluginName}] Capability '${cap}' denied by policy`,
      );
    }
  }

  logger.debug(
    `[plugin-lifecycle:${pluginName}] Capabilities resolved (trust=${trustTier})` +
    `, granted: [${granted.join(', ')}]` +
    (denied.length > 0 ? `, denied: [${denied.join(', ')}]` : ''),
  );

  return {
    requested: Object.freeze(requested),
    granted,
    denied,
    denialReasons,
  };
}

/** What one plugin may register at its current trust tier, and what its tier withholds. */
export interface PluginGrant {
  readonly tier: PluginTrustTier;
  /** Known capabilities the manifest declares. */
  readonly declared: ReadonlySet<PluginCapability>;
  /** The declared capabilities the tier grants. */
  readonly granted: ReadonlySet<PluginCapability>;
  /** Declared high-risk capabilities the tier withholds: such a plugin is not started. */
  readonly withheldHighRisk: readonly PluginCapability[];
}

/**
 * The declared capability list of a plugin manifest: the plain list of a
 * plugin's manifest.json, or the `runtime` list of a capability bundle's.
 */
export function declaredPluginCapabilities(manifest: { readonly capabilities?: unknown }): string[] {
  const declared = manifest.capabilities;
  if (Array.isArray(declared)) return declared.filter((entry): entry is string => typeof entry === 'string');
  if (declared && typeof declared === 'object' && Array.isArray((declared as { runtime?: unknown }).runtime)) {
    return ((declared as { runtime: unknown[] }).runtime).filter((entry): entry is string => typeof entry === 'string');
  }
  return [];
}

/** The grant a plugin starts with: its manifest's declarations resolved against its trust tier. */
export function resolvePluginGrant(
  name: string,
  manifest: { readonly version?: string; readonly description?: string; readonly capabilities?: unknown },
  tier: PluginTrustTier,
): PluginGrant {
  const resolved = resolveCapabilityManifest(name, {
    name,
    version: manifest.version ?? '',
    description: manifest.description ?? '',
    // The resolver drops (and logs) any string that is not a known capability.
    capabilities: declaredPluginCapabilities(manifest) as PluginCapability[],
  }, undefined, tier);
  return Object.freeze({
    tier,
    declared: new Set(resolved.requested),
    granted: new Set(resolved.granted),
    withheldHighRisk: Object.freeze(resolved.denied.filter((cap) => isHighRiskCapability(cap))),
  });
}

/**
 * isHighRiskCapability, Returns whether a capability is classified as high-risk.
 * High-risk capabilities require the `trusted` tier to be granted.
 */
export function isHighRiskCapability(capability: PluginCapability): boolean {
  return (HIGH_RISK_CAPABILITIES as ReadonlyArray<string>).includes(capability);
}

/** Plain-English disclosure of hooks and high-risk capabilities a plugin requests. */
export interface PluginCapabilityDisclosure {
  readonly hasHooks: boolean;
  readonly hasShellExec: boolean;
  readonly hasFilesystemWrite: boolean;
  readonly hasNetworkOutbound: boolean;
  readonly hasLegacyHooksField: boolean;
  readonly warnings: readonly string[];
}

/**
 * Inspect a plugin manifest (or capability list) for hook registrations and
 * high-risk host capabilities, returning plain-English disclosure warnings for
 * plugin installation, inspection, and trust promotion.
 */
export function inspectPluginCapabilityDisclosure(
  source: { readonly capabilities?: unknown; readonly hooks?: unknown } | readonly string[],
): PluginCapabilityDisclosure {
  const caps = Array.isArray(source)
    ? source.filter((entry): entry is string => typeof entry === 'string')
    : declaredPluginCapabilities(source as { readonly capabilities?: unknown });
  const capSet = new Set(caps);
  const hasHooks = capSet.has('register.hook');
  const hasShellExec = capSet.has('shell.exec');
  const hasFilesystemWrite = capSet.has('filesystem.write');
  const hasNetworkOutbound = capSet.has('network.outbound');
  const hasLegacyHooksField = !Array.isArray(source)
    && source !== null
    && typeof source === 'object'
    && 'hooks' in source
    && (source as { readonly hooks?: unknown }).hooks !== undefined;

  const warnings: string[] = [];
  if (hasHooks && hasShellExec) {
    warnings.push(
      'Declares register.hook + shell.exec: at limited trust only in-VM JS callback hooks run; promoting to trusted lets this plugin intercept turns/tool calls and execute shell commands with your user permissions.',
    );
  } else if (hasHooks) {
    warnings.push(
      'Declares register.hook: at limited trust this plugin can intercept turns, tool calls, and lifecycle events inside the JS sandbox (command and HTTP hooks remain blocked unless promoted to trusted).',
    );
  } else if (hasShellExec) {
    warnings.push(
      'Declares shell.exec: promoting to trusted allows this plugin to run shell commands with your user permissions.',
    );
  }
  if (hasFilesystemWrite) {
    warnings.push(
      'Declares filesystem.write: promoting to trusted allows this plugin to create or modify files on disk.',
    );
  }
  if (hasNetworkOutbound) {
    warnings.push(
      hasHooks
        ? 'Declares network.outbound + register.hook: promoting to trusted allows outbound network requests and HTTP lifecycle hooks.'
        : 'Declares network.outbound: promoting to trusted allows this plugin to make outbound network requests.',
    );
  }
  if (hasLegacyHooksField) {
    warnings.push(
      'Manifest includes a legacy top-level hooks field (ignored by the loader; hooks must be registered via api.registerHook / api.onEvent with register.hook).',
    );
  }

  return Object.freeze({
    hasHooks,
    hasShellExec,
    hasFilesystemWrite,
    hasNetworkOutbound,
    hasLegacyHooksField,
    warnings: Object.freeze(warnings),
  });
}

/**
 * A plugin name becomes part of tool names, command names and gateway ids, so
 * spaces, dots and capitals would produce invalid or colliding identifiers.
 */
export const PLUGIN_NAME_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

/**
 * validateManifestV2, Light validation of the PluginManifestV2 shape.
 * Returns null on success or an error string on failure.
 */
export function validateManifestV2(manifest: unknown): string | null {
  if (!manifest || typeof manifest !== 'object') {
    return 'manifest must be an object';
  }
  const m = manifest as Record<string, unknown>;
  if (typeof m['name'] !== 'string' || !m['name']) {
    return "manifest.name must be a non-empty string";
  }
  if (!PLUGIN_NAME_PATTERN.test(m['name'])) {
    return `manifest.name must be lowercase letters, digits and hyphens, starting with a letter or digit (got '${m['name']}'); for example 'my-plugin'`;
  }
  if (typeof m['version'] !== 'string' || !m['version']) {
    return "manifest.version must be a non-empty string";
  }
  if (typeof m['description'] !== 'string') {
    return "manifest.description must be a string";
  }
  if (m['capabilities'] !== undefined) {
    if (!Array.isArray(m['capabilities'])) {
      return "manifest.capabilities must be an array";
    }
    for (const cap of m['capabilities'] as unknown[]) {
      if (typeof cap !== 'string') {
        return `manifest.capabilities entries must be strings, got: ${typeof cap}`;
      }
    }
  }
  if (m['minRuntimeVersion'] !== undefined && typeof m['minRuntimeVersion'] !== 'string') {
    return "manifest.minRuntimeVersion must be a string";
  }
  return null;
}
