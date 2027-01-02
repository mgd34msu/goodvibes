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
import type { PluginText, SessionRecord } from '@goodvibes/contracts';
import type { InspectorTab } from '../components/InspectorPanels.tsx';
import { isDesktopShell, isTauriDesktop, openNewDesktopWindow } from '../lib/desktop-bridge.ts';
import { lazy, useIsServiceAway } from '../lib/lazy-part.ts';
import { pluginLinesAbove } from '../lib/plugin-ui-state.ts';
import { applyPwaUpdate, promptPwaInstall, usePwaState } from '../lib/pwa.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { MOD_KEY } from '../lib/shortcut-registry.ts';
import { useWithKey } from '../lib/touch-keyboard.ts';
import type { Destination } from './routes-and-cluster.ts';

const DesktopHostSwitcher = lazy(() =>
  import('../components/DesktopHostSwitcher.tsx').then((m) => ({ default: m.DesktopHostSwitcher })),
);
const AssistantInBar = lazy(() => import('../components/AssistantPlace.tsx').then((m) => ({ default: m.AssistantInBar })));

export interface AppTopbarProps {
  readonly destination: Destination;
  /** The service is connected, or has answered that it doesn't let this page in. */
  readonly isReached: boolean;
  readonly activeSession: SessionRecord | undefined;
  /** Its project, or the computer it is on when that is another one. */
  readonly activePlace: { readonly name: string } | undefined;
  readonly activeFleetCount: number;
  readonly inspectorOpen: boolean;
  readonly pluginLines?: readonly PluginText[] | undefined;
  readonly onToggleSidebar: () => void;
  readonly onOpenPalette: () => void;
  readonly onOpenArtifacts: () => void;
  readonly onOpenInspector: (tab?: InspectorTab) => void;
  readonly onToggleInspector: () => void;
  readonly onNotify: (message: string, tone?: 'info' | 'success' | 'error') => void;
}

export function AppTopbar(props: AppTopbarProps) {
  const {
    destination,
    isReached,
    activeSession,
    activePlace,
    activeFleetCount,
    inspectorOpen,
    pluginLines = [],
    onToggleSidebar,
    onOpenPalette,
    onOpenArtifacts,
    onOpenInspector,
    onToggleInspector,
    onNotify,
  } = props;
  const pwa = usePwaState();
  const isAway = useIsServiceAway();
  /** The service can be on this computer, or in the same network. Then it doesn't need the internet. */
  const isOffline = isAway || (!pwa.online && !isReached);
  const withKey = useWithKey();
  const title = destination === 'chat'
    ? (activeSession?.title ?? 'GoodVibes')
    : destination[0]!.toUpperCase() + destination.slice(1);
  /** Its chat or its list is open: then this is its head, which on a phone has no room for the side panel. */
  const isAssistant = destination === 'assistant' || (destination === 'chat' && activeSession?.assistant === true);

  return (
    <header className="gv-topbar">
      <div className="gv-topbar-group">
        <button
          type="button"
          className="gv-icon-btn"
          title={withKey('Toggle sidebar', `${MOD_KEY}+B`)}
          aria-label="Toggle sidebar"
          onClick={onToggleSidebar}
        >
          <PanelLeft size={16} />
        </button>
        <div className="gv-topbar-names">
          {isAssistant ? <Suspense fallback={null}><AssistantInBar shows="who" /></Suspense> : (
            <>
              <span className="gv-topbar-title gv-truncate" title={title}>{title}</span>
              {activePlace && <span className="gv-pill gv-topbar-secondary" title={activePlace.name}>{activePlace.name}</span>}
              {activeSession?.branchName && <span className="gv-pill gv-topbar-secondary" title={activeSession.branchName}>{activeSession.branchName}</span>}
            </>
          )}
          {pluginLinesAbove(pluginLines).map(({ pluginId, key, text }) => (
            <span
              key={`${pluginId}:${key}`}
              className="gv-pill gv-topbar-secondary"
              data-plugin-status-key={`${pluginId}:${key}`}
              title={`${pluginId} · ${text}`}
            >
              {text}
            </span>
          ))}
        </div>
      </div>

      <div className="gv-topbar-group">
        {isOffline && (
          <span className="gv-pill gv-pill-warn" role="status" aria-label="Offline" title="GoodVibes can't be reached">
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
      </div>

      <div className="gv-topbar-group">
        <Suspense fallback={null}>
          <AssistantInBar shows={isAssistant ? 'tools' : 'place'} isListOpen={destination === 'assistant'} />
        </Suspense>
        <button
          type="button"
          className="gv-icon-btn gv-topbar-secondary"
          title={withKey('Search and actions', `${MOD_KEY}+K`)}
          aria-label="Search and actions"
          onClick={onOpenPalette}
        >
          <Search size={15} />
        </button>
        <button
          type="button"
          className="gv-icon-btn gv-topbar-secondary"
          title={withKey('Files of this chat', `${MOD_KEY}+Shift+A`)}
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
              onClick={() => { openNewDesktopWindow(`#/${destination}`).catch((err: unknown) => onNotify(errMsg(err), 'error')); }}
            >
              <SquarePlus size={15} />
            </button>
          </>
        )}
        <button
          type="button"
          className={`gv-icon-btn ${inspectorOpen ? 'active' : ''} ${isAssistant ? 'gv-topbar-secondary' : ''}`}
          title={withKey('Side panel', `${MOD_KEY}+J`)}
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
