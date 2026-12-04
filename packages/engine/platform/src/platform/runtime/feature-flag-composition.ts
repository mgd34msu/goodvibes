/**
 * feature-flag-composition.ts, the ONE way a runtime composition gets its
 * feature-flag manager.
 *
 * Both compositions need the identical three steps: take the caller's manager
 * when it owns one, otherwise build one and load gate states from the domain
 * settings keys AND keep the live `config.set` bridge attached, then point the
 * process tracer at `telemetry.otelMode`. Written once here so the daemon-grade
 * `createRuntimeServices` and the pure-client `createClientRuntimeServices`
 * cannot drift on the "who owns the manager" rule, the subtle half, because
 * loading + bridging a manager the caller already wired would double-bind it.
 */

import type { ConfigManager } from '../config/manager.js';
import { createFeatureFlagManager, type FeatureFlagManager } from './feature-flags/index.js';
import { bindFeatureSettingsBridge, deriveFeatureStates } from './feature-flags/feature-settings.js';
import { installComposedTelemetry } from './telemetry/index.js';

/** Config-subscription teardown for the managers this module created. */
const bridgeTeardowns = new WeakMap<FeatureFlagManager, () => void>();

/**
 * Detach the settings bridge that `resolveRuntimeFeatureFlags` attached to a
 * manager it created, so a disposed runtime no longer stays reachable from the
 * config manager's subscriptions. A manager the caller supplied is left alone.
 */
export function disposeRuntimeFeatureFlags(featureFlags: FeatureFlagManager): void {
  const teardown = bridgeTeardowns.get(featureFlags);
  if (teardown === undefined) return;
  bridgeTeardowns.delete(featureFlags);
  teardown();
}

export interface RuntimeFeatureFlagOptions {
  readonly configManager: ConfigManager;
  /** The caller's manager. Present ⇒ used as-is (the caller already loaded and bridged it). */
  readonly featureFlags?: FeatureFlagManager | undefined;
  /**
   * Record spans in-process while `telemetry.otelMode` is left at its default:
   * a daemon serves the telemetry traces routes, which list nothing unless the
   * process records spans. A mode set in any settings file wins, `off` included.
   */
  readonly recordTracesUnlessSet?: boolean | undefined;
}

/**
 * Resolve the feature-flag manager for a runtime composition, wiring the
 * settings bridge and telemetry exactly once.
 */
export function resolveRuntimeFeatureFlags(options: RuntimeFeatureFlagOptions): FeatureFlagManager {
  const featureFlags = options.featureFlags ?? createFeatureFlagManager();
  if (options.featureFlags === undefined) {
    // Gate states derive from domain settings keys; the bridge keeps live
    // config.set changes flowing. Wired only for a manager this call owns.
    const flags = deriveFeatureStates(options.configManager);
    if (options.recordTracesUnlessSet === true && !options.configManager.isExplicitlySet('telemetry.otelMode')) {
      flags['otel-foundation'] = 'enabled';
    }
    featureFlags.loadFromConfig({ flags });
    bridgeTeardowns.set(featureFlags, bindFeatureSettingsBridge(options.configManager, featureFlags));
  }
  installComposedTelemetry(featureFlags, options.configManager); // telemetry.otelMode + user OTLP settings -> the process tracer, live meter exporter, and optional log exporter
  return featureFlags;
}
