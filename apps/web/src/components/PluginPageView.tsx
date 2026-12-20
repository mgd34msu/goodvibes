import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { ClientRuntimeState, GoodVibesClient } from '@goodvibes/client-runtime';
import { normalizeHttpBaseUrl } from '../app/routes-and-cluster.ts';
import { errMsg, isRpcNotFound } from '../lib/rpc-helpers.ts';
import { ConfirmDialog } from './Overlays.tsx';
import type {
  PluginPanelDangerRequest,
  PluginPanelDescriptor,
  PluginPanelSlot,
  RenderedPluginPanel,
} from './PluginPanelRenderer.tsx';

const PluginPanelRenderer = lazy(() =>
  import('./PluginPanelRenderer.tsx').then((m) => ({ default: m.PluginPanelRenderer })),
);

const VALID_SLOTS = new Set<string>(['inspector', 'page', 'work', 'places']);

interface RawPluginPanelEntry {
  readonly pluginId: string;
  readonly panelId?: string | undefined;
  readonly id?: string | undefined;
  readonly title: string;
  readonly slot?: string | undefined;
  readonly pageSlot?: string | undefined;
  readonly description?: string | undefined;
  readonly hasActions?: boolean | undefined;
  readonly hasUiHtml?: boolean | undefined;
}

function normalizeSlot(raw: string | undefined): PluginPanelSlot | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().toLowerCase();
  return VALID_SLOTS.has(trimmed) ? (trimmed as PluginPanelSlot) : undefined;
}

async function fetchPluginPagePanels(reqClient: GoodVibesClient): Promise<readonly PluginPanelDescriptor[]> {
  try {
    const res = await reqClient.call<{ readonly panels?: readonly RawPluginPanelEntry[] | undefined }>('plugins.listPanels', {});
    return (Array.isArray(res?.panels) ? res.panels : []).map((p) => {
      const slot = normalizeSlot(p.slot ?? p.pageSlot);
      const pageSlot = normalizeSlot(p.pageSlot);
      return {
        pluginId: p.pluginId,
        id: p.panelId ?? p.id ?? '',
        title: p.title,
        ...(slot ? { slot } : {}),
        ...(pageSlot ? { pageSlot } : {}),
        ...(p.description ? { description: p.description } : {}),
        ...(p.hasActions !== undefined ? { hasActions: p.hasActions } : {}),
        ...(p.hasUiHtml !== undefined ? { hasUiHtml: p.hasUiHtml } : {}),
      };
    });
  } catch (err) {
    if (!isRpcNotFound(err)) throw err;
    const legacy = await reqClient.call<{ readonly surfaces?: { readonly panels?: readonly RawPluginPanelEntry[] | undefined } | undefined }>('plugins.list', {});
    return (Array.isArray(legacy?.surfaces?.panels) ? legacy.surfaces.panels : []).map((p) => {
      const slot = normalizeSlot(p.slot ?? p.pageSlot);
      const pageSlot = normalizeSlot(p.pageSlot);
      return {
        pluginId: p.pluginId,
        id: p.panelId ?? p.id ?? '',
        title: p.title,
        ...(slot ? { slot } : {}),
        ...(pageSlot ? { pageSlot } : {}),
        ...(p.description ? { description: p.description } : {}),
        ...(p.hasActions !== undefined ? { hasActions: p.hasActions } : {}),
        ...(p.hasUiHtml !== undefined ? { hasUiHtml: p.hasUiHtml } : {}),
      };
    });
  }
}

export interface PluginPageViewProps {
  readonly client: GoodVibesClient | null;
  readonly state: ClientRuntimeState;
  readonly activePluginPageKey: string;
  readonly onSelectPluginPageKey: (panelKey: string) => void;
  readonly onOpenPluginSettings?: (() => void) | undefined;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}

export function PluginPageView(props: PluginPageViewProps) {
  const {
    client,
    state,
    activePluginPageKey,
    onSelectPluginPageKey,
    onOpenPluginSettings,
    onNotify,
  } = props;

  const [panels, setPanels] = useState<readonly PluginPanelDescriptor[]>([]);
  const [renderedPanel, setRenderedPanel] = useState<RenderedPluginPanel | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [invokingActionId, setInvokingActionId] = useState<string | null>(null);
  const [confirmDanger, setConfirmDanger] = useState<PluginPanelDangerRequest | null>(null);

  const mountedRef = useRef(true);
  const hostGenRef = useRef(0);
  const renderGenRef = useRef(0);
  const activeClientRef = useRef<GoodVibesClient | null>(client);
  activeClientRef.current = client;
  const activeKeyRef = useRef(activePluginPageKey);
  activeKeyRef.current = activePluginPageKey;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      hostGenRef.current += 1;
      renderGenRef.current += 1;
    };
  }, []);

  useEffect(() => {
    hostGenRef.current += 1;
    renderGenRef.current += 1;
    setPanels([]);
    setRenderedPanel(null);
    setError(null);
    setLoading(false);
    setInvokingActionId(null);
    setConfirmDanger(null);
  }, [client]);

  const orderedPanels = useMemo(() => {
    const pageSlotPanels = panels.filter((p) => p.slot === 'page' || p.pageSlot === 'page');
    const otherPanels = panels.filter((p) => p.slot !== 'page' && p.pageSlot !== 'page');
    return [...pageSlotPanels, ...otherPanels];
  }, [panels]);

  const effectivePanelKey = useMemo(() => {
    if (activePluginPageKey && orderedPanels.some((p) => `${p.pluginId}:${p.id}` === activePluginPageKey)) {
      return activePluginPageKey;
    }
    if (activePluginPageKey && orderedPanels.length === 0) {
      return activePluginPageKey;
    }
    const firstPage = orderedPanels.find((p) => p.slot === 'page' || p.pageSlot === 'page') ?? orderedPanels[0];
    return firstPage ? `${firstPage.pluginId}:${firstPage.id}` : '';
  }, [activePluginPageKey, orderedPanels]);

  const loadRenderedPanel = useCallback(async (panelKey: string): Promise<void> => {
    const reqClient = activeClientRef.current;
    const reqHostGen = hostGenRef.current;
    const reqRenderGen = ++renderGenRef.current;
    if (!reqClient || !panelKey) {
      setRenderedPanel(null);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const rendered = await reqClient.call<RenderedPluginPanel>('plugins.renderPanel', {
        panelId: panelKey,
        width: 120,
        height: 40,
      });
      if (!mountedRef.current || activeClientRef.current !== reqClient || hostGenRef.current !== reqHostGen || renderGenRef.current !== reqRenderGen) {
        return;
      }
      setRenderedPanel(rendered);
    } catch (err) {
      if (!mountedRef.current || activeClientRef.current !== reqClient || hostGenRef.current !== reqHostGen || renderGenRef.current !== reqRenderGen) {
        return;
      }
      setRenderedPanel(null);
      setError(errMsg(err));
    } finally {
      if (mountedRef.current && activeClientRef.current === reqClient && hostGenRef.current === reqHostGen && renderGenRef.current === reqRenderGen) {
        setLoading(false);
      }
    }
  }, []);

  const refreshPanels = useCallback(async (): Promise<void> => {
    const reqClient = activeClientRef.current;
    const reqHostGen = hostGenRef.current;
    if (!reqClient) return;
    try {
      const nextPanels = await fetchPluginPagePanels(reqClient);
      if (!mountedRef.current || activeClientRef.current !== reqClient || hostGenRef.current !== reqHostGen) return;
      setPanels(nextPanels);
      const currentKey = activeKeyRef.current;
      if (currentKey && nextPanels.some((p) => `${p.pluginId}:${p.id}` === currentKey)) {
        void loadRenderedPanel(currentKey);
      } else if (!currentKey && nextPanels.length > 0) {
        const preferred = nextPanels.find((p) => p.slot === 'page' || p.pageSlot === 'page') ?? nextPanels[0]!;
        const nextKey = `${preferred.pluginId}:${preferred.id}`;
        onSelectPluginPageKey(nextKey);
      } else if (currentKey && nextPanels.length === 0) {
        setRenderedPanel(null);
      }
    } catch (err) {
      if (!mountedRef.current || activeClientRef.current !== reqClient || hostGenRef.current !== reqHostGen) return;
      setPanels([]);
      setError(errMsg(err));
    }
  }, [loadRenderedPanel, onSelectPluginPageKey]);

  useEffect(() => {
    if (!client || state.connection !== 'connected') return undefined;
    void refreshPanels();
    const unsub = typeof client.subscribeEvents === 'function'
      ? client.subscribeEvents((env) => {
          const rawEv = (env as { event?: Record<string, unknown> })?.event;
          if (rawEv && rawEv['type'] === 'plugin.changed') {
            void refreshPanels();
          }
        })
      : undefined;
    return () => {
      unsub?.();
    };
  }, [client, state.connection, refreshPanels]);

  useEffect(() => {
    if (!client || state.connection !== 'connected') return;
    if (!effectivePanelKey) {
      setRenderedPanel(null);
      setError(null);
      return;
    }
    void loadRenderedPanel(effectivePanelKey);
  }, [client, state.connection, effectivePanelKey, loadRenderedPanel]);

  const invokePanelAction = useCallback(async (
    panelKey: string,
    actionId: string,
    payload?: unknown,
  ): Promise<void> => {
    const reqClient = activeClientRef.current;
    const reqHostGen = hostGenRef.current;
    if (!reqClient || !panelKey || !actionId || invokingActionId !== null) return;
    setInvokingActionId(actionId);
    setError(null);
    try {
      const res = await reqClient.call<{ readonly ok?: boolean | undefined; readonly message?: string | undefined }>(
        'plugins.invokePanelAction',
        {
          panelId: panelKey,
          actionId,
          ...(payload !== undefined ? { payload } : {}),
        },
      );
      if (!mountedRef.current || activeClientRef.current !== reqClient || hostGenRef.current !== reqHostGen) return;
      if (res && typeof res === 'object' && typeof res.message === 'string' && res.message.trim()) {
        onNotify(res.message.trim(), 'info');
      }
      await loadRenderedPanel(panelKey);
    } catch (err) {
      if (!mountedRef.current || activeClientRef.current !== reqClient || hostGenRef.current !== reqHostGen) return;
      const msg = errMsg(err);
      setError(msg);
      onNotify(msg, 'error');
    } finally {
      if (mountedRef.current && activeClientRef.current === reqClient && hostGenRef.current === reqHostGen) {
        setInvokingActionId(null);
      }
    }
  }, [invokingActionId, loadRenderedPanel, onNotify]);

  const httpBaseUrl = useMemo(() => {
    const raw = client?.getActiveRoute?.()?.httpBaseUrl ?? client?.getActiveRoute?.()?.url ?? '';
    return raw ? normalizeHttpBaseUrl(raw) : undefined;
  }, [client]);

  return (
    <section className="gv-dest-view" data-plugin-page-view="true" aria-label="Plugin Pages">
      <div className="gv-dest-stack" style={{ padding: 16, maxWidth: 1120, margin: '0 auto', width: '100%' }}>
        <div className="gv-row-between" style={{ gap: 8, flexWrap: 'wrap' }}>
          <div>
            <h2 style={{ margin: 0, fontSize: 18 }}>Plugin Pages</h2>
            <div className="gv-muted" style={{ fontSize: 12 }}>
              Sandboxed plugin full-page surfaces (<code>#/plugins/&lt;pluginId&gt;:&lt;panelId&gt;</code>)
            </div>
          </div>
          <div className="gv-row" style={{ gap: 8 }}>
            {orderedPanels.length > 0 && (
              <select
                aria-label="Select plugin page"
                className="gv-select"
                value={effectivePanelKey}
                onChange={(e) => onSelectPluginPageKey(e.target.value)}
              >
                {orderedPanels.map((p) => {
                  const key = `${p.pluginId}:${p.id}`;
                  const slotTag = p.slot === 'page' || p.pageSlot === 'page' ? ' [page]' : '';
                  return (
                    <option key={key} value={key}>
                      {p.title} ({p.pluginId}){slotTag}
                    </option>
                  );
                })}
              </select>
            )}
            <button
              type="button"
              className="gv-btn"
              onClick={() => void refreshPanels()}
              disabled={!client || state.connection !== 'connected'}
            >
              <RefreshCw size={13} /> Refresh
            </button>
            {onOpenPluginSettings && (
              <button
                type="button"
                className="gv-btn gv-btn-ghost"
                onClick={onOpenPluginSettings}
              >
                Manage Plugins
              </button>
            )}
          </div>
        </div>

        {orderedPanels.length === 0 && !loading && !renderedPanel && (
          <div className="gv-card gv-muted">
            No sandboxed plugin panels are currently registered. Install or reload plugins in Settings &rarr; Plugins &amp; Bundles.
          </div>
        )}

        {loading && (
          <div className="gv-card gv-muted">Rendering plugin page…</div>
        )}

        {error && (
          <div className="gv-banner-warn" role="alert" style={{ fontSize: 12 }}>
            {error}
          </div>
        )}

        {renderedPanel && !loading && (
          <Suspense fallback={<div className="gv-card gv-muted">Loading plugin renderer…</div>}>
            <PluginPanelRenderer
              panel={renderedPanel}
              client={client}
              httpBaseUrl={httpBaseUrl}
              invokingActionId={invokingActionId}
              onInvokeAction={invokePanelAction}
              onRequestDangerAction={setConfirmDanger}
            />
          </Suspense>
        )}
      </div>

      <ConfirmDialog
        open={confirmDanger !== null}
        title="Run Destructive Plugin Action?"
        message={`Execute destructive plugin action "${confirmDanger?.label ?? ''}" in panel "${confirmDanger?.panelId ?? ''}"?`}
        confirmLabel={confirmDanger?.label ?? 'Run Action'}
        danger
        onCancel={() => setConfirmDanger(null)}
        onConfirm={() => {
          const target = confirmDanger;
          setConfirmDanger(null);
          if (target) void invokePanelAction(target.panelId, target.actionId);
        }}
      />
    </section>
  );
}
