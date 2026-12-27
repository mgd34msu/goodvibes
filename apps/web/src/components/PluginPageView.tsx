import { Suspense, useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { ClientRuntimeState, GoodVibesClient } from '@goodvibes/client-runtime';
import { lazy } from '../lib/lazy-part.ts';
import { panelKeyOf, usePluginPanels } from '../lib/use-plugin-panels.ts';
import { ConfirmDialog } from './Overlays.tsx';
import type { PluginPanelDangerRequest } from './PluginPanelRenderer.tsx';

const OpenedPluginPanels = lazy(() =>
  import('./PluginPanelRenderer.tsx').then((m) => ({ default: m.OpenedPluginPanels })),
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
  const plugins = usePluginPanels({
    client,
    isShown: isConnected,
    wantedKey: activePluginPageKey,
    isPageFirst: true,
    width: 120,
    height: 40,
    onNotify,
  });
  const { panels, openKey, panel, isLoading, error, refresh, invoke } = plugins;
  const [confirmDanger, setConfirmDanger] = useState<PluginPanelDangerRequest | null>(null);
  useEffect(() => () => setConfirmDanger(null), [client, openKey]);

  const select = useRef(onSelectPluginPageKey);
  select.current = onSelectPluginPageKey;
  useEffect(() => {
    if (!activePluginPageKey && openKey) select.current(openKey);
  }, [activePluginPageKey, openKey]);

  return (
    <section className="gv-dest-root" data-plugin-page-view="true" aria-label="Pages of Plugins">
      <div className="gv-dest-stack">
        <div className="gv-row-between" style={{ gap: 8, flexWrap: 'wrap' }}>
          <div>
            <h2 style={{ margin: 0, fontSize: 18 }}>Pages of Plugins</h2>
            <div className="gv-muted" style={{ fontSize: 12 }}>
              What your plugins show, one at a time on the whole page.
            </div>
          </div>
          <div className="gv-row" style={{ gap: 8, flexWrap: 'wrap' }}>
            {panels !== undefined && panels.length > 0 && (
              <select
                data-opens-panel
                aria-label="Page"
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
            No plugin shows a panel now. You install and load plugins in the settings, under Plugins.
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

        {(panel || Boolean(panels?.length)) && (
          <Suspense fallback={panel && <div className="gv-card gv-muted">Loading the page…</div>}>
            <OpenedPluginPanels plugins={plugins} client={client} onRequestDangerAction={setConfirmDanger} />
          </Suspense>
        )}
      </div>

      <ConfirmDialog
        open={confirmDanger !== null}
        title={`${confirmDanger?.label ?? 'Run it'}?`}
        message="The plugin says that this may delete or change something for good."
        confirmLabel={confirmDanger?.label ?? 'Run it'}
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
