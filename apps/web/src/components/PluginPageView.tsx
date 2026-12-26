import { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { ClientRuntimeState, GoodVibesClient } from '@goodvibes/client-runtime';
import { normalizeHttpBaseUrl } from '../app/routes-and-cluster.ts';
import { lazy } from '../lib/lazy-part.ts';
import { panelKeyOf, usePluginPanels } from '../lib/use-plugin-panels.ts';
import { ConfirmDialog } from './Overlays.tsx';
import type { PluginPanelDangerRequest } from './PluginPanelRenderer.tsx';

const PluginPanelRenderer = lazy(() =>
  import('./PluginPanelRenderer.tsx').then((m) => ({ default: m.PluginPanelRenderer })),
);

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

  const isConnected = client !== null && state.connection === 'connected';
  const { panels, openKey, panel, remade, isLoading, error, runningActionId, refresh, invoke } = usePluginPanels({
    client,
    isShown: isConnected,
    wantedKey: activePluginPageKey,
    isPageFirst: true,
    width: 120,
    height: 40,
    onNotify,
  });
  const [confirmDanger, setConfirmDanger] = useState<PluginPanelDangerRequest | null>(null);
  useEffect(() => setConfirmDanger(null), [client, openKey]);

  const select = useRef(onSelectPluginPageKey);
  select.current = onSelectPluginPageKey;
  useEffect(() => {
    if (!activePluginPageKey && openKey) select.current(openKey);
  }, [activePluginPageKey, openKey]);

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
            {panels !== undefined && panels.length > 0 && (
              <select
                aria-label="Select plugin page"
                className="gv-select"
                value={openKey}
                onChange={(e) => onSelectPluginPageKey(e.target.value)}
              >
                {panels.map((p) => {
                  const key = panelKeyOf(p);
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
              onClick={refresh}
              disabled={!isConnected || isLoading}
            >
              <RefreshCw size={13} /> {isLoading && panel ? 'Refreshing…' : 'Refresh'}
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

        {panels?.length === 0 && !isLoading && !panel && (
          <div className="gv-card gv-muted">
            No sandboxed plugin panels are currently registered. Install or reload plugins in Settings &rarr; Plugins &amp; Bundles.
          </div>
        )}

        {isLoading && !panel && (
          <div className="gv-card gv-muted">Loading the page…</div>
        )}

        {error && (
          <div className="gv-banner-warn" role="alert" style={{ fontSize: 12 }}>
            {error}
          </div>
        )}

        {panel && (
          <Suspense fallback={<div className="gv-card gv-muted">Loading the page…</div>}>
            <PluginPanelRenderer
              key={openKey}
              panel={panel}
              remade={remade}
              client={client}
              httpBaseUrl={httpBaseUrl}
              invokingActionId={runningActionId}
              onInvokeAction={invoke}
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
          if (target) void invoke(target.panelId, target.actionId);
        }}
      />
    </section>
  );
}
