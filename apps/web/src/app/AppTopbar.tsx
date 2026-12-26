import { Suspense } from 'react';
import {
  Download,
  FileCode2,
  PanelLeft,
  PanelRight,
  RefreshCw,
  Search,
  SquarePlus,
  WifiOff,
} from 'lucide-react';
import type { ConnectionState } from '@goodvibes/client-runtime';
import type { AutonomyLevel, ProjectRecord, SessionRecord } from '@goodvibes/contracts';
import type { InspectorTab } from '../components/InspectorPanels.tsx';
import { isDesktopShell, isTauriDesktop, openNewDesktopWindow } from '../lib/desktop-bridge.ts';
import { lazy } from '../lib/lazy-part.ts';
import type { PluginStatusEntry } from '../lib/plugin-ui-state.ts';
import { applyPwaUpdate, promptPwaInstall, usePwaState } from '../lib/pwa.ts';
import { mayDoEverything, type Rights } from '../lib/rights.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import type { Destination } from './routes-and-cluster.ts';

const AutonomySlider = lazy(() =>
  import('../components/AutonomySlider.tsx').then((m) => ({ default: m.AutonomySlider })),
);
const DesktopHostSwitcher = lazy(() =>
  import('../components/DesktopHostSwitcher.tsx').then((m) => ({ default: m.DesktopHostSwitcher })),
);

export interface AppTopbarProps {
  readonly hostMountKey: string;
  readonly rights?: Rights;
  readonly destination: Destination;
  readonly activeSession: SessionRecord | undefined;
  readonly activeProject: ProjectRecord | undefined;
  readonly connection: ConnectionState;
  readonly autonomyLevel: AutonomyLevel;
  readonly activeFleetCount: number;
  readonly inspectorOpen: boolean;
  readonly pluginStatuses?: readonly PluginStatusEntry[] | undefined;
  readonly onToggleSidebar: () => void;
  readonly onChangeAutonomy: (level: AutonomyLevel) => Promise<void>;
  readonly onOpenPalette: () => void;
  readonly onOpenArtifacts: () => void;
  readonly onOpenInspector: (tab?: InspectorTab) => void;
  readonly onToggleInspector: () => void;
  readonly onNotify: (message: string, tone?: 'info' | 'success' | 'error') => void;
}

export function AppTopbar(props: AppTopbarProps) {
  const {
    hostMountKey,
    rights,
    destination,
    activeSession,
    activeProject,
    connection,
    autonomyLevel,
    activeFleetCount,
    inspectorOpen,
    pluginStatuses,
    onToggleSidebar,
    onChangeAutonomy,
    onOpenPalette,
    onOpenArtifacts,
    onOpenInspector,
    onToggleInspector,
    onNotify,
  } = props;
  const pwa = usePwaState();

  return (
    <header className="gv-topbar">
      <div className="gv-topbar-group">
        <button
          type="button"
          className="gv-icon-btn"
          title="Toggle sidebar (Ctrl+B)"
          aria-label="Toggle sidebar"
          onClick={onToggleSidebar}
        >
          <PanelLeft size={16} />
        </button>
        <span className="gv-topbar-title gv-truncate">
          {destination === 'chat'
            ? (activeSession?.title ?? 'GoodVibes')
            : destination[0]!.toUpperCase() + destination.slice(1)}
        </span>
        {activeProject && <span className="gv-pill gv-topbar-secondary">{activeProject.name}</span>}
        {activeSession?.branchName && <span className="gv-pill gv-topbar-secondary">{activeSession.branchName}</span>}
        {pluginStatuses && pluginStatuses.length > 0 && (
          <div className="gv-row" data-plugin-status-slot="true" style={{ gap: 4 }}>
            {pluginStatuses.map((st) => (
              <span
                key={`${st.pluginId}:${st.key}`}
                className="gv-pill gv-topbar-secondary"
                data-plugin-status-key={`${st.pluginId}:${st.key}`}
                title={`${st.pluginId} · ${st.key}: ${st.text}`}
              >
                {st.key}: {st.text}
              </span>
            ))}
          </div>
        )}
      </div>

      <div className="gv-topbar-group">
        {!pwa.online && (
          <span className="gv-pill gv-pill-warn" role="status" aria-label="Browser offline">
            <WifiOff size={12} /> <span className="gv-topbar-word">Offline</span>
          </span>
        )}
        {pwa.updateAvailable && (
          <button
            type="button"
            className="gv-btn gv-btn-primary"
            style={{ padding: '4px 8px', fontSize: 12 }}
            title={isTauriDesktop()
              ? 'Start the app again with the version of GoodVibes that is installed now'
              : 'Load the page again with the new version of GoodVibes'}
            onClick={() => { applyPwaUpdate((why) => onNotify(why, 'info')).catch((err: unknown) => onNotify(errMsg(err), 'error')); }}
          >
            <RefreshCw size={12} /> <span className="gv-topbar-word">Update</span>
          </button>
        )}
        {pwa.canInstall && !pwa.installed && !isTauriDesktop() && (
          <button
            type="button"
            className="gv-btn gv-btn-ghost"
            style={{ padding: '4px 8px', fontSize: 12 }}
            title="Install GoodVibes as an app"
            onClick={() => void promptPwaInstall()}
          >
            <Download size={12} /> <span className="gv-topbar-word">Install</span>
          </button>
        )}
        <Suspense fallback={<span className="gv-autonomy-badge">{autonomyLevel === 'yolo' ? 'YOLO!' : `Auto: ${autonomyLevel}`}</span>}>
          <AutonomySlider
            key={hostMountKey}
            hostEpoch={hostMountKey}
            value={autonomyLevel}
            variant="compact"
            disabled={connection !== 'connected' || !mayDoEverything(rights)}
            onChange={onChangeAutonomy}
          />
        </Suspense>
        <button
          type="button"
          className="gv-icon-btn gv-topbar-secondary"
          title="Search and actions (Ctrl+K)"
          aria-label="Search and actions"
          onClick={onOpenPalette}
        >
          <Search size={15} />
        </button>
        <button
          type="button"
          className="gv-icon-btn gv-topbar-secondary"
          title="Files of this chat (Ctrl+Shift+A)"
          aria-label="Files of this chat"
          onClick={onOpenArtifacts}
        >
          <FileCode2 size={15} />
        </button>
        <button
          type="button"
          className="gv-btn gv-btn-ghost gv-topbar-secondary"
          style={{ padding: '4px 8px', fontSize: 12 }}
          onClick={() => onOpenInspector('fleet')}
        >
          Fleet{activeFleetCount > 0 ? ` · ${activeFleetCount}` : ''}
        </button>
        {isDesktopShell() && (
          <>
            <Suspense fallback={null}>
              <DesktopHostSwitcher />
            </Suspense>
            <button
              type="button"
              className="gv-icon-btn"
              title="Open new window"
              aria-label="Open new window"
              onClick={() => void openNewDesktopWindow(`#/${destination}`)}
            >
              <SquarePlus size={15} />
            </button>
          </>
        )}
        <button
          type="button"
          className={`gv-icon-btn ${inspectorOpen ? 'active' : ''}`}
          title="Side panel (Ctrl+J)"
          aria-label="Side panel"
          aria-pressed={inspectorOpen}
          onClick={onToggleInspector}
        >
          <PanelRight size={16} />
        </button>
      </div>
    </header>
  );
}
