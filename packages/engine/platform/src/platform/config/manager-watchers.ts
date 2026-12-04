/**
 * manager-watchers.ts — subscriptions, file watching, change hooks, lifetime
 * observers, ingestion notices, announce-once settings receipts, and write-act
 * scoping for ConfigManager.
 */

import { drainOwned } from '@goodvibes/judgment/decisions';
import type { SettingAct } from '@goodvibes/engine/daemon-api/control-routes';
import type { HookDispatcher } from '../hooks/index.js';
import type { HookEvent } from '../hooks/types.js';
import { FeatureAnnouncementStore, featureAnnouncementsPath } from '../runtime/feature-announcements.js';
import { summarizeError } from '../utils/error-display.js';
import { logger } from '../utils/logger.js';
import { reloadAndNotifyChanges, watchConfigFiles, type ConfigFileWatchHandle } from './config-file-watcher.js';
import { attachOwnedConfigHook } from './hook-attachment.js';
import type { HostSettings } from './host-settings.js';
import type { IngestionNoticeSink, SettingsIngestionNotice } from './manager-ingestion.js';
import { detachedConfigValue, type ConfigChangeCallback, type ConfigUnsubscribe } from './manager-types.js';
import type { ConfigKey, ConfigValue, GoodVibesConfig } from './schema.js';
import { readDotPath } from './shared-config-tier.js';

export interface ManagerNotificationsHost {
  readonly owner: object;
  readonly configDir: string;
  readonly configPath: string;
  readonly projectConfigPath: string | null;
  readonly sharedTierPath: string | null;
  readonly daemonTierPath: string | null;
  readonly readOnly: boolean;
  readonly diagnosticMode: 'default' | 'structural';
  readonly hostSettings: HostSettings;
  getDaemonHostSettingsPath(): string | null;
  getConfig(): GoodVibesConfig;
  get<K extends ConfigKey>(key: K): ConfigValue<K>;
  load(): void;
}

export class ManagerNotifications {
  readonly #host: ManagerNotificationsHost;
  #hookDispatcher: Pick<HookDispatcher, 'fire'> | null = null;
  readonly #invalidationListeners = new Set<() => void>();
  readonly #incarnationListeners = new Set<() => void>();
  readonly #listeners = new Map<string, Set<(newVal: unknown, oldVal: unknown) => void>>();
  #fileWatch: ConfigFileWatchHandle | null = null;
  #ingestionNotices: SettingsIngestionNotice[] = [];
  readonly #ingestionNoticeListeners = new Set<(notice: SettingsIngestionNotice) => void>();
  readonly #settingsAnnouncements: Array<{ readonly id: string; readonly text: string }> = [];
  readonly #settingsAnnouncementListeners = new Set<(announcement: { readonly id: string; readonly text: string }) => void>();
  #writeAct: SettingAct | undefined;

  constructor(host: ManagerNotificationsHost) {
    this.#host = host;
  }

  attachHookDispatcher(hookDispatcher: Pick<HookDispatcher, 'fire'> | null): () => void {
    return attachOwnedConfigHook(this.#host.owner, dispatcher => { this.#hookDispatcher = dispatcher; }, hookDispatcher);
  }

  onDidInvalidate(listener: () => void): () => void {
    this.#invalidationListeners.add(listener);
    return () => { this.#invalidationListeners.delete(listener); };
  }

  onDidChangeIncarnation(listener: () => void): () => void {
    this.#incarnationListeners.add(listener);
    return () => { this.#incarnationListeners.delete(listener); };
  }

  fireIncarnationListeners(): void {
    for (const listener of [...this.#incarnationListeners]) {
      try { listener(); } catch { /* A lifetime observer cannot defeat revocation. */ }
    }
  }

  fireInvalidationListeners(): void {
    for (const listener of [...this.#invalidationListeners]) {
      try { listener(); } catch { /* One subscriber must not defeat revocation. */ }
    }
  }

  subscribe<K extends ConfigKey>(key: K, cb: ConfigChangeCallback<K>): ConfigUnsubscribe {
    if (!this.#listeners.has(key)) {
      this.#listeners.set(key, new Set());
    }
    // Cast via unknown to avoid deeply-recursive ConfigValue<K> comparison that
    // exceeds TypeScript's stack depth on the 100-entry conditional type.
    const wrapped = (newVal: unknown, oldVal: unknown) => (cb as (n: unknown, o: unknown) => void)(newVal, oldVal);
    this.#listeners.get(key)?.add(wrapped);
    return () => {
      this.#listeners.get(key)?.delete(wrapped);
    };
  }

  watchConfigFiles(options: { intervalMs?: number } = {}): () => void {
    this.stopWatchingConfigFiles();
    const paths = [
      this.#host.configPath,
      this.#host.projectConfigPath,
      this.#host.sharedTierPath,
      this.#host.daemonTierPath,
      this.#host.getDaemonHostSettingsPath(),
    ].filter((p): p is string => typeof p === 'string' && p.length > 0);
    this.#fileWatch = watchConfigFiles(paths, () => this.#reloadFromDiskAndNotify(), options.intervalMs, this.#host.hostSettings.active);
    return () => this.stopWatchingConfigFiles();
  }

  flushConfigFileChanges(): void {
    this.#fileWatch?.poll();
  }

  stopWatchingConfigFiles(): void {
    this.#fileWatch?.stop();
    this.#fileWatch = null;
  }

  changedSinceBaseline(path: string): boolean {
    return this.#fileWatch?.changedSinceBaseline(path) ?? false;
  }

  acknowledgeFile(path: string): void {
    this.#fileWatch?.acknowledge(path);
  }

  pollFileWatch(): void {
    this.#fileWatch?.poll();
  }

  #reloadFromDiskAndNotify(): void {
    reloadAndNotifyChanges({
      // Registered host leaves notify inside load(), including failed reads.
      listenerKeys: [...this.#listeners.keys()].filter((key) => !this.#host.hostSettings.has(key)),
      get: (key) => this.#host.get(key as ConfigKey),
      load: () => this.#host.load(),
      notify: (key, oldValue, newValue) => {
        this.notifyListeners(key as ConfigKey, oldValue, newValue);
        this.emitConfigHook(key as ConfigKey, oldValue, newValue);
      },
    });
  }

  /** Notify synchronous subscribers of a key change. */
  notifyListeners(key: ConfigKey, oldValue: unknown, newValue: unknown): void {
    const set = this.#listeners.get(key);
    if (!set) return;
    for (const cb of set) {
      try {
        cb(detachedConfigValue(newValue), detachedConfigValue(oldValue));
      } catch (error) {
        logger.warn('Config listener failed during setting update', {
          key,
          error: summarizeError(error),
        });
      }
    }
  }

  /** Fire the Change:config hook for a config key change. */
  emitConfigHook(key: ConfigKey, previousValue: unknown, newValue: unknown): void {
    if (!this.#hookDispatcher) return;
    try {
      const event: HookEvent = {
        path: `Change:config:${key}`,
        phase: 'Change',
        category: 'config',
        specific: key,
        sessionId: '',
        timestamp: Date.now(),
        payload: { key, value: detachedConfigValue(newValue), previousValue: detachedConfigValue(previousValue) },
      };
      this.#hookDispatcher.fire(event).catch((error: unknown) => {
        logger.warn('[config] Change hook failed', {
          key,
          error: summarizeError(error),
        });
      });
    } catch (error) {
      logger.warn('[config] Change hook dispatch failed', {
        key,
        error: summarizeError(error),
      });
    }
  }

  notifyPersistedChange(key: ConfigKey, previous: unknown): void {
    const next = readDotPath(this.#host.getConfig(), key).value;
    // Preserve legacy explicit-write notifications, including same-value writes.
    this.notifyListeners(key, previous, next);
    this.emitConfigHook(key, previous, next);
  }

  withWriteAct<T>(act: SettingAct | undefined, write: () => T): T {
    const outer = this.#writeAct;
    this.#writeAct = act ?? outer;
    try { return write(); } finally { this.#writeAct = outer; }
  }

  writeAct(): SettingAct | undefined {
    return this.#writeAct;
  }

  getIngestionQuarantine(): readonly SettingsIngestionNotice[] {
    return this.#ingestionNotices;
  }

  clearIngestionNotices(): void {
    this.#ingestionNotices = [];
  }

  filterIngestionNotices(predicate: (notice: SettingsIngestionNotice) => boolean): void {
    this.#ingestionNotices = this.#ingestionNotices.filter(predicate);
  }

  subscribeIngestionNotices(listener: (notice: SettingsIngestionNotice) => void): () => void {
    this.#ingestionNoticeListeners.add(listener);
    return () => { this.#ingestionNoticeListeners.delete(listener); };
  }

  onSettingsAnnouncement(listener: (announcement: { readonly id: string; readonly text: string }) => void): () => void {
    for (const announcement of this.#settingsAnnouncements) {
      try { listener(announcement); } catch (error) { drainOwned(error); }
    }
    this.#settingsAnnouncementListeners.add(listener);
    return () => { this.#settingsAnnouncementListeners.delete(listener); };
  }

  recordIngestionNotice(notice: SettingsIngestionNotice): void {
    this.#ingestionNotices.push(notice);
    for (const listener of this.#ingestionNoticeListeners) {
      try { drainOwned(listener(Object.freeze({ ...notice }))); }
      catch (error) { drainOwned(error); } // A diagnostic observer cannot change settings admission.
    }
  }

  /** Where an ingestion notice is filed; see ./manager-ingestion.ts. */
  ingestionSink(): IngestionNoticeSink {
    return {
      diagnosticMode: this.#host.diagnosticMode,
      record: (entry) => { this.recordIngestionNotice(entry); },
      receipt: (id, text) => { this.migrationReceipt(id, text); },
      forgetReceipts: (selects) => {
        if (!this.#host.readOnly) {
          new FeatureAnnouncementStore(this.#announcementsPath()).forgetMatching(selects);
        }
      },
    };
  }

  /**
   * File a receipt against this config's own announce-once store; when this
   * call is the first to make it, it is also one of this process's settings
   * announcements (onSettingsAnnouncement).
   */
  migrationReceipt(id: string, text: string): void {
    if (this.#host.readOnly) return;
    if (!new FeatureAnnouncementStore(this.#announcementsPath()).record(id, text)) return;
    const announcement = Object.freeze({ id, text });
    this.#settingsAnnouncements.push(announcement);
    for (const listener of this.#settingsAnnouncementListeners) {
      try { listener(announcement); } catch (error) { drainOwned(error); }
    }
  }

  #announcementsPath(): string {
    return featureAnnouncementsPath({ getControlPlaneConfigDir: () => this.#host.configDir });
  }
}
