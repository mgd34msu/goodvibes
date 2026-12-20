import {
  FileCode2,
  PanelLeft,
  PanelRight,
  Search,
  SquarePlus,
} from 'lucide-react';
import type { ConnectionState } from '@goodvibes/client-runtime';
import type { AutonomyLevel, ProjectRecord, SessionRecord } from '@goodvibes/contracts';
import { AutonomySlider } from '../components/AutonomySlider.tsx';
import type { InspectorTab } from '../components/InspectorPanels.tsx';
import { isTauriDesktop, openNewDesktopWindow } from '../lib/desktop-bridge.ts';
import type { Destination } from './routes-and-cluster.ts';

export interface AppTopbarProps {
  readonly hostMountKey: string;
  readonly destination: Destination;
  readonly activeSession: SessionRecord | undefined;
  readonly activeProject: ProjectRecord | undefined;
  readonly connection: ConnectionState;
  readonly autonomyLevel: AutonomyLevel;
  readonly activeFleetCount: number;
  readonly inspectorOpen: boolean;
  readonly onToggleSidebar: () => void;
  readonly onChangeAutonomy: (level: AutonomyLevel) => Promise<void>;
  readonly onOpenPalette: () => void;
  readonly onOpenArtifacts: () => void;
  readonly onOpenInspector: (tab?: InspectorTab) => void;
  readonly onToggleInspector: () => void;
}

export function AppTopbar(props: AppTopbarProps) {
  const {
    hostMountKey,
    destination,
    activeSession,
    activeProject,
    connection,
    autonomyLevel,
    activeFleetCount,
    inspectorOpen,
    onToggleSidebar,
    onChangeAutonomy,
    onOpenPalette,
    onOpenArtifacts,
    onOpenInspector,
    onToggleInspector,
  } = props;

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
      </div>

      <div className="gv-topbar-group">
        <AutonomySlider
          key={hostMountKey}
          hostEpoch={hostMountKey}
          value={autonomyLevel}
          variant="compact"
          disabled={connection !== 'connected'}
          onChange={onChangeAutonomy}
        />
        <button
          type="button"
          className="gv-icon-btn gv-topbar-secondary"
          title="Command Palette (Ctrl+K)"
          aria-label="Search commands"
          onClick={onOpenPalette}
        >
          <Search size={15} />
        </button>
        <button
          type="button"
          className="gv-icon-btn gv-topbar-secondary"
          title="Session Artifacts (Ctrl+Shift+A)"
          aria-label="Session Artifacts"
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
        {isTauriDesktop() && (
          <button
            type="button"
            className="gv-icon-btn"
            title="Open new window"
            aria-label="Open new window"
            onClick={() => void openNewDesktopWindow(`#/${destination}`)}
          >
            <SquarePlus size={15} />
          </button>
        )}
        <button
          type="button"
          className={`gv-icon-btn ${inspectorOpen ? 'active' : ''}`}
          title="Toggle Developer Cockpit (Ctrl+J)"
          aria-label="Toggle Developer Cockpit"
          onClick={onToggleInspector}
        >
          <PanelRight size={16} />
        </button>
      </div>
    </header>
  );
}
