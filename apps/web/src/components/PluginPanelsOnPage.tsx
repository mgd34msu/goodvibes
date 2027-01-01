/** The panels of plugins on a page, one at a time: which one it is, and what it shows. */
import { Suspense, useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { lazy } from '../lib/lazy-part.ts';
import { panelKeyOf, type PluginPanels } from '../lib/use-plugin-panels.ts';
import { ConfirmDialog } from './Overlays.tsx';
import type { PluginPanelDangerRequest } from './PluginPanelRenderer.tsx';

const OpenedPluginPanels = lazy(() =>
  import('./PluginPanelRenderer.tsx').then((m) => ({ default: m.OpenedPluginPanels })),
);

export function PluginPanelChoice({ plugins: { panels, openKey, panel, isLoading, refresh }, isConnected, onSelect }: {
  readonly plugins: PluginPanels;
  readonly isConnected: boolean;
  readonly onSelect: (panelKey: string) => void;
}) {
  return (
    <>
      {panels !== undefined && panels.length > 0 && (
        <select
          data-opens-panel
          aria-label="Page"
          className="gv-select"
          value={openKey}
          onChange={(e) => onSelect(e.target.value)}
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
    </>
  );
}

export function OpenPluginPanel({ plugins, client }: {
  readonly plugins: PluginPanels;
  readonly client: GoodVibesClient | null;
}) {
  const { place: { folder }, panels, openKey, panel, isLoading, error, invoke } = plugins;
  const [confirmDanger, setConfirmDanger] = useState<PluginPanelDangerRequest | null>(null);
  useEffect(() => () => setConfirmDanger(null), [client, folder, openKey]);

  return (
    <>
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
    </>
  );
}

/** On the pages Work and Places, those that their plugins made for them. */
export default function PluginPanelsTab({ plugins, client, isConnected, onSelect }: {
  readonly plugins: PluginPanels;
  readonly client: GoodVibesClient | null;
  readonly isConnected: boolean;
  readonly onSelect: (panelKey: string) => void;
}) {
  return (
    <div className="gv-dest-stack">
      <div className="gv-row-wrap">
        <PluginPanelChoice plugins={plugins} isConnected={isConnected} onSelect={onSelect} />
      </div>
      <OpenPluginPanel plugins={plugins} client={client} />
    </div>
  );
}
