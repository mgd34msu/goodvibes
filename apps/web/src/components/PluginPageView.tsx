import { useEffect, useRef } from 'react';
import type { ClientRuntimeState, GoodVibesClient } from '@goodvibes/client-runtime';
import { panelPlaceOf, usePluginPanels } from '../lib/use-plugin-panels.ts';
import { OpenPluginPanel, PluginPanelChoice } from './PluginPanelsOnPage.tsx';

export interface PluginPageViewProps {
  readonly client: GoodVibesClient | null;
  readonly state: ClientRuntimeState;
  /** The chat that is open. The pages work in its folder. */
  readonly activeSessionId?: string | undefined;
  readonly activePluginPageKey: string;
  readonly onSelectPluginPageKey: (panelKey: string) => void;
  readonly onOpenPluginSettings?: (() => void) | undefined;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}

export function PluginPageView(props: PluginPageViewProps) {
  const {
    client,
    state,
    activeSessionId,
    activePluginPageKey,
    onSelectPluginPageKey,
    onOpenPluginSettings,
    onNotify,
  } = props;

  const isConnected = client !== null && state.connection === 'connected';
  const plugins = usePluginPanels({
    client,
    isShown: isConnected,
    place: panelPlaceOf(state, { sessionId: activeSessionId }),
    wantedKey: activePluginPageKey,
    isPageFirst: true,
    width: 120,
    height: 40,
    onNotify,
  });
  const { panels, openKey, panel, isLoading } = plugins;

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
            <PluginPanelChoice plugins={plugins} isConnected={isConnected} onSelect={onSelectPluginPageKey} />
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

        <OpenPluginPanel plugins={plugins} client={client} />
      </div>
    </section>
  );
}
