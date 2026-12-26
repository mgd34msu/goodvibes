import type { StoredPluginValue } from './validators.ts';

/** What plugins keep with `api.storage` where nothing stores it: it is there for as long as this is. */
export class ValuesInMemory {
  private readonly plugins = new Map<string, Map<string, StoredPluginValue>>();

  readonly hostStorageGet = (pluginId: string, key: string): StoredPluginValue | undefined => {
    const value = this.plugins.get(pluginId)?.get(key);
    // The bytes go to the plugin's thread and are not here any more then.
    return typeof value === 'object' ? new Uint8Array(value) : value;
  };

  readonly hostStorageSet = (pluginId: string, key: string, value: StoredPluginValue): void => {
    let own = this.plugins.get(pluginId);
    if (!own) this.plugins.set(pluginId, own = new Map<string, StoredPluginValue>());
    own.set(key, value);
  };

  readonly hostStorageDelete = (pluginId: string, key: string): boolean => this.plugins.get(pluginId)?.delete(key) ?? false;

  readonly hostStorageList = (pluginId: string, prefix = ''): readonly string[] =>
    [...(this.plugins.get(pluginId)?.keys() ?? [])].filter((key) => key.startsWith(prefix)).sort();
}
