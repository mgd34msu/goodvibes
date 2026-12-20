import { useCallback, useEffect, useState } from 'react';
import type { InspectorTab } from '../components/InspectorPanels.tsx';
import {
  safeGetSessionStorage,
  safeRemoveSessionStorage,
  safeSetSessionStorage,
} from './safe-browser.ts';
import { parsePluginPageDeepLink } from './work-deeplink.ts';

export const PLUGIN_UI_STATE_KEY_PREFIX = 'gv_plugin_ui_state:';

const VALID_INSPECTOR_TABS = new Set<string>(['fleet', 'git', 'terminal', 'preview', 'plugins']);

export interface PersistedPluginUiState {
  readonly inspectorTab?: InspectorTab | undefined;
  readonly selectedPluginPanelKey?: string | undefined;
  readonly activePluginPageKey?: string | undefined;
}

export interface PluginStatusEntry {
  readonly pluginId: string;
  readonly key: string;
  readonly text: string;
}

export interface PluginWidgetEntry {
  readonly pluginId: string;
  readonly id: string;
  readonly content: string;
}

export type ParsedPluginNotifyEvent =
  | {
    readonly kind: 'notify';
    readonly pluginId: string;
    readonly message: string;
    readonly tone: 'info' | 'success' | 'error';
  }
  | {
    readonly kind: 'status';
    readonly pluginId: string;
    readonly key: string;
    readonly text: string;
  }
  | {
    readonly kind: 'widget';
    readonly pluginId: string;
    readonly id: string;
    readonly content: string;
  };

export function pluginUiStateStorageKey(hostId: string): string {
  const clean = hostId.trim();
  return `${PLUGIN_UI_STATE_KEY_PREFIX}${clean || 'default'}`;
}

function sanitizePanelKey(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 260 || /[\s\x00-\x1f\x7f]/.test(trimmed)) return undefined;
  return trimmed;
}

export function loadPluginUiState(hostId: string): PersistedPluginUiState {
  const raw = safeGetSessionStorage(pluginUiStateStorageKey(hostId));
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const rec = parsed as Record<string, unknown>;
    const rawTab = typeof rec['inspectorTab'] === 'string' ? rec['inspectorTab'].trim() : '';
    const inspectorTab = VALID_INSPECTOR_TABS.has(rawTab) ? (rawTab as InspectorTab) : undefined;
    const selectedPluginPanelKey = sanitizePanelKey(rec['selectedPluginPanelKey']);
    const activePluginPageKey = sanitizePanelKey(rec['activePluginPageKey']);
    return {
      ...(inspectorTab ? { inspectorTab } : {}),
      ...(selectedPluginPanelKey ? { selectedPluginPanelKey } : {}),
      ...(activePluginPageKey ? { activePluginPageKey } : {}),
    };
  } catch {
    return {};
  }
}

export function savePluginUiState(
  hostId: string,
  patch: Partial<PersistedPluginUiState>,
): PersistedPluginUiState {
  const current = loadPluginUiState(hostId);
  const nextInspectorTab = patch.inspectorTab !== undefined
    ? (VALID_INSPECTOR_TABS.has(patch.inspectorTab) ? patch.inspectorTab : undefined)
    : current.inspectorTab;
  const nextSelectedPanel = patch.selectedPluginPanelKey !== undefined
    ? sanitizePanelKey(patch.selectedPluginPanelKey)
    : current.selectedPluginPanelKey;
  const nextActivePage = patch.activePluginPageKey !== undefined
    ? sanitizePanelKey(patch.activePluginPageKey)
    : current.activePluginPageKey;

  const merged: PersistedPluginUiState = {
    ...(nextInspectorTab ? { inspectorTab: nextInspectorTab } : {}),
    ...(nextSelectedPanel ? { selectedPluginPanelKey: nextSelectedPanel } : {}),
    ...(nextActivePage ? { activePluginPageKey: nextActivePage } : {}),
  };

  if (
    merged.inspectorTab === undefined
    && merged.selectedPluginPanelKey === undefined
    && merged.activePluginPageKey === undefined
  ) {
    safeRemoveSessionStorage(pluginUiStateStorageKey(hostId));
    return {};
  }
  safeSetSessionStorage(pluginUiStateStorageKey(hostId), JSON.stringify(merged));
  return merged;
}

export function clearPluginUiState(hostId?: string): void {
  if (typeof hostId === 'string' && hostId.trim().length > 0) {
    safeRemoveSessionStorage(pluginUiStateStorageKey(hostId));
    return;
  }
  safeRemoveSessionStorage(pluginUiStateStorageKey('default'));
  try {
    const storage = typeof window !== 'undefined' ? window.sessionStorage : undefined;
    if (!storage) return;
    const toRemove: string[] = [];
    for (let i = 0; i < storage.length; i += 1) {
      const k = storage.key(i);
      if (k && k.startsWith(PLUGIN_UI_STATE_KEY_PREFIX)) {
        toRemove.push(k);
      }
    }
    for (const k of toRemove) {
      storage.removeItem(k);
    }
  } catch {
    // Restricted storage contexts
  }
}

export function parsePluginNotifyEvent(rawEv: Readonly<Record<string, unknown>>): ParsedPluginNotifyEvent | null {
  const pluginId = typeof rawEv['pluginId'] === 'string' && rawEv['pluginId'].trim()
    ? rawEv['pluginId'].trim()
    : 'plugin';
  const rawKind = typeof rawEv['kind'] === 'string' ? rawEv['kind'].trim().toLowerCase() : 'notify';

  if (rawKind === 'status') {
    const key = typeof rawEv['key'] === 'string' ? rawEv['key'].trim() : '';
    if (!key) return null;
    const text = typeof rawEv['message'] === 'string'
      ? rawEv['message'].trim()
      : typeof rawEv['text'] === 'string'
        ? rawEv['text'].trim()
        : '';
    return { kind: 'status', pluginId, key, text };
  }

  if (rawKind === 'widget') {
    const id = typeof rawEv['key'] === 'string' && rawEv['key'].trim()
      ? rawEv['key'].trim()
      : typeof rawEv['id'] === 'string' && rawEv['id'].trim()
        ? rawEv['id'].trim()
        : '';
    if (!id) return null;
    const content = typeof rawEv['message'] === 'string'
      ? rawEv['message']
      : typeof rawEv['content'] === 'string'
        ? rawEv['content']
        : '';
    return { kind: 'widget', pluginId, id, content };
  }

  const message = typeof rawEv['message'] === 'string' ? rawEv['message'].trim() : '';
  if (!message) return null;
  const level = typeof rawEv['level'] === 'string' ? rawEv['level'].trim().toLowerCase() : 'info';
  const tone: 'info' | 'success' | 'error' = level === 'error'
    ? 'error'
    : level === 'success'
      ? 'success'
      : 'info';
  return { kind: 'notify', pluginId, message, tone };
}

export function applyPluginStatusUpdate(
  prev: readonly PluginStatusEntry[],
  update: { readonly pluginId: string; readonly key: string; readonly text: string },
): readonly PluginStatusEntry[] {
  const filtered = prev.filter((item) => !(item.pluginId === update.pluginId && item.key === update.key));
  if (!update.text.trim()) return filtered;
  return [...filtered, { pluginId: update.pluginId, key: update.key, text: update.text.trim() }];
}

export function applyPluginWidgetUpdate(
  prev: readonly PluginWidgetEntry[],
  update: { readonly pluginId: string; readonly id: string; readonly content: string },
): readonly PluginWidgetEntry[] {
  const filtered = prev.filter((item) => !(item.pluginId === update.pluginId && item.id === update.id));
  if (!update.content.trim()) return filtered;
  return [...filtered, { pluginId: update.pluginId, id: update.id, content: update.content }];
}

function getInitialHostId(): string {
  return safeGetSessionStorage('gv_env_id')?.trim() || 'default';
}

export function usePluginUiPersistence() {
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>(() => {
    const saved = loadPluginUiState(getInitialHostId());
    return saved.inspectorTab ?? 'fleet';
  });
  const [selectedPluginPanelKey, setSelectedPluginPanelKey] = useState<string>(() => {
    const saved = loadPluginUiState(getInitialHostId());
    return saved.selectedPluginPanelKey ?? '';
  });
  const [activePluginPageKey, setActivePluginPageKey] = useState<string>(() => {
    const hashKey = typeof window !== 'undefined' ? parsePluginPageDeepLink(window.location.hash) : undefined;
    if (hashKey) return hashKey;
    const saved = loadPluginUiState(getInitialHostId());
    return saved.activePluginPageKey ?? '';
  });

  const resetPluginUiState = useCallback((): void => {
    setInspectorTab('fleet');
    setSelectedPluginPanelKey('');
    setActivePluginPageKey('');
  }, []);

  const restorePluginUiState = useCallback((hostId: string): void => {
    const saved = loadPluginUiState(hostId);
    if (saved.inspectorTab) setInspectorTab(saved.inspectorTab);
    if (saved.selectedPluginPanelKey) setSelectedPluginPanelKey(saved.selectedPluginPanelKey);
    const hashKey = typeof window !== 'undefined' ? parsePluginPageDeepLink(window.location.hash) : undefined;
    if (hashKey) {
      setActivePluginPageKey(hashKey);
    } else if (saved.activePluginPageKey) {
      setActivePluginPageKey(saved.activePluginPageKey);
    }
  }, []);

  return {
    inspectorTab,
    setInspectorTab,
    selectedPluginPanelKey,
    setSelectedPluginPanelKey,
    activePluginPageKey,
    setActivePluginPageKey,
    resetPluginUiState,
    restorePluginUiState,
  };
}

export function usePersistPluginUiState(
  activeEnvId: string,
  signedOut: boolean,
  values: PersistedPluginUiState,
): void {
  const { inspectorTab, selectedPluginPanelKey, activePluginPageKey } = values;
  useEffect(() => {
    if (signedOut) return;
    if (
      (inspectorTab === undefined || inspectorTab === 'fleet')
      && !selectedPluginPanelKey
      && !activePluginPageKey
    ) {
      return;
    }
    savePluginUiState(activeEnvId, {
      ...(inspectorTab ? { inspectorTab } : {}),
      ...(selectedPluginPanelKey ? { selectedPluginPanelKey } : {}),
      ...(activePluginPageKey ? { activePluginPageKey } : {}),
    });
  }, [activeEnvId, signedOut, inspectorTab, selectedPluginPanelKey, activePluginPageKey]);
}
