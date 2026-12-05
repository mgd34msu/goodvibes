/**
 * Pure ConfigManager reader helpers shared between the config barrel and lower-level
 * consumers (such as permissions) without importing the full config barrel.
 */
import type { ConfigManager } from './manager.js';
import type { GoodVibesConfig } from './schema.js';

export function getConfigSnapshot(configManager: Pick<ConfigManager, 'getRaw'>): Readonly<GoodVibesConfig> {
  return configManager.getRaw();
}

export function isAutoApproveEnabled(configManager: Pick<ConfigManager, 'get'>): boolean {
  return configManager.get('behavior.autoApprove');
}
