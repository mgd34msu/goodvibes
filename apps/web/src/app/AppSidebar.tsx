import type { RefObject } from 'react';
import {
  Archive,
  BookOpen,
  Briefcase,
  ChevronUp,
  Filter,
  GitBranch,
  Globe,
  Keyboard,
  LogOut,
  MessageSquare,
  PanelLeft,
  Pencil,
  Pin,
  Plus,
  Search,
  Settings,
  Smartphone,
  Sparkles,
  Trash2,
  User,
} from 'lucide-react';
import type { ClientRuntimeState, EnvironmentPoolRecord } from '@goodvibes/client-runtime';
import type { SessionRecord } from '@goodvibes/contracts';
import type { SettingsSection, UiTheme } from '../components/SettingsModal.tsx';
import { Spark } from '../components/Spark.tsx';
import type { Destination } from './routes-and-cluster.ts';

export interface AppSidebarProps {
  readonly sidebarOpen: boolean;
  readonly isNarrowViewport: boolean;
  readonly destination: Destination;
  readonly connection: ClientRuntimeState['connection'];
  readonly approvalsCount: number;
  readonly projects: ClientRuntimeState['projects'];
  readonly activeProjectName: string | undefined;
  readonly selectedProjectId: string;
  readonly onSelectProjectId: (id: string) => void;
  readonly newProjectPath: string;
  readonly onChangeNewProjectPath: (path: string) => void;
  readonly onAddProject: () => Promise<void>;
  readonly showArchived: boolean;
  readonly onToggleShowArchived: () => void;
  readonly archivedCount: number;
  readonly showFilterInput: boolean;
  readonly onToggleShowFilterInput: () => void;
  readonly filterText: string;
  readonly onChangeFilterText: (text: string) => void;
  readonly filteredSessions: readonly SessionRecord[];
  readonly activeSessionId: string | undefined;
  readonly renamingSessionId: string | null;
  readonly renameText: string;
  readonly onChangeRenameText: (text: string) => void;
  readonly onStartRename: (sessionId: string, currentTitle: string) => void;
  readonly onCommitRename: (sessionId: string) => Promise<void>;
  readonly onCancelRename: () => void;
  readonly onSelectSession: (sessionId: string) => void;
  readonly pinnedSet: ReadonlySet<string>;
  readonly archivedSet: ReadonlySet<string>;
  readonly onTogglePin: (sessionId: string) => void;
  readonly onForkSession: (sessionId: string) => Promise<void>;
  readonly onToggleArchive: (sessionId: string) => void;
  readonly onRequestDeleteSession: (sessionId: string) => void;
  readonly onToggleSidebar: () => void;
  readonly onNewChat: () => void;
  readonly onOpenPalette: () => void;
  readonly onNavigate: (dest: Destination) => void;
  readonly accountMenuOpen: boolean;
  readonly onToggleAccountMenu: () => void;
  readonly onCloseAccountMenu: () => void;
  readonly accountFooterRef: RefObject<HTMLDivElement | null>;
  readonly theme: UiTheme;
  readonly onSelectTheme: (theme: UiTheme) => void;
  readonly onToggleNeonTheme: () => void;
  readonly poolEnvironments: readonly EnvironmentPoolRecord[];
  readonly activeEnvId: string;
  readonly onSwitchPoolEnvironment: (envId: string) => void;
  readonly onOpenSettingsTab: (tab?: SettingsSection) => void;
  readonly onOpenShortcuts: () => void;
  readonly onSignOut: () => void;
}

const NAV_ITEMS = [
  ['chat', 'Chat', MessageSquare],
  ['work', 'Work', Briefcase],
  ['library', 'Library', BookOpen],
  ['personal', 'Personal', User],
  ['places', 'Places', Globe],
] as const;

export function AppSidebar(props: AppSidebarProps) {
  const {
    sidebarOpen,
    isNarrowViewport,
    destination,
    connection,
    approvalsCount,
    projects,
    activeProjectName,
    selectedProjectId,
    onSelectProjectId,
    newProjectPath,
    onChangeNewProjectPath,
    onAddProject,
    showArchived,
    onToggleShowArchived,
    archivedCount,
    showFilterInput,
    onToggleShowFilterInput,
    filterText,
    onChangeFilterText,
    filteredSessions,
    activeSessionId,
    renamingSessionId,
    renameText,
    onChangeRenameText,
    onStartRename,
    onCommitRename,
    onCancelRename,
    onSelectSession,
    pinnedSet,
    archivedSet,
    onTogglePin,
    onForkSession,
    onToggleArchive,
    onRequestDeleteSession,
    onToggleSidebar,
    onNewChat,
    onOpenPalette,
    onNavigate,
    accountMenuOpen,
    onToggleAccountMenu,
    onCloseAccountMenu,
    accountFooterRef,
    theme,
    onSelectTheme,
    onToggleNeonTheme,
    poolEnvironments,
    activeEnvId,
    onSwitchPoolEnvironment,
    onOpenSettingsTab,
    onOpenShortcuts,
    onSignOut,
  } = props;

  if (!sidebarOpen && isNarrowViewport) {
    return null;
  }

  return (
    <aside className={`gv-sidebar ${sidebarOpen ? '' : 'rail'}`} aria-label="Primary Navigation">
      {sidebarOpen ? (
        <>
          <div className="gv-brand">
            <span className="gv-brand-name">
              <Spark size={18} />
              <span>GoodVibes</span>
            </span>
            <div className="gv-brand-tools">
              <span className={`gv-pill gv-sr-pill ${connection === 'connected' ? 'gv-pill-ok' : ''}`}>
                {connection}
              </span>
              <button
                type="button"
                className="gv-icon-btn"
                title="Collapse sidebar (Ctrl+B)"
                aria-label="Collapse sidebar"
                onClick={onToggleSidebar}
              >
                <PanelLeft size={15} />
              </button>
            </div>
          </div>

          <div className="gv-dest-nav">
            <button type="button" className="gv-nav-item" onClick={onNewChat}>
              <span className="gv-row"><Plus size={15} /> New Chat</span>
            </button>
            <button
              type="button"
              className="gv-nav-item"
              title="Search / Command Palette (Ctrl+K)"
              onClick={onOpenPalette}
            >
              <span className="gv-row"><Search size={15} /> Search</span>
              <kbd className="gv-kbd">Ctrl K</kbd>
            </button>
          </div>

          <nav className="gv-dest-nav" style={{ marginTop: 4 }}>
            {NAV_ITEMS.map(([id, label, Icon]) => (
              <button
                key={id}
                type="button"
                className={`gv-nav-item ${destination === id ? 'active' : ''}`}
                aria-current={destination === id ? 'page' : undefined}
                onClick={() => onNavigate(id)}
              >
                <span className="gv-row"><Icon size={15} /> {label}</span>
                {id === 'work' && approvalsCount > 0 && (
                  <span className="gv-work-badge">
                    <span className="gv-work-badge-dot" />
                    {approvalsCount}
                  </span>
                )}
              </button>
            ))}
          </nav>

          <div className="gv-sidebar-workspace">
            {projects.length > 0 && (
              <select
                aria-label="Filter by project"
                className="gv-sidebar-workspace-select"
                value={selectedProjectId}
                onChange={(e) => onSelectProjectId(e.target.value)}
              >
                <option value="all">All Projects ({projects.length})</option>
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
            )}
            <div className="gv-sidebar-workspace-row">
              <input
                className="gv-input"
                style={{ flex: 1, minWidth: 0, padding: '4px 8px', fontSize: 12 }}
                placeholder="/path/to/repo"
                value={newProjectPath}
                onChange={(e) => onChangeNewProjectPath(e.target.value)}
              />
              <button
                type="button"
                className="gv-btn"
                style={{ padding: '4px 9px', fontSize: 12 }}
                onClick={() => void onAddProject()}
              >
                Add
              </button>
            </div>
          </div>

          <div className="gv-recent-header">
            <span className="gv-recent-label">
              {showArchived ? `Archived (${filteredSessions.length})` : 'Recent'}
            </span>
            <div className="gv-row" style={{ gap: 2 }}>
              <button
                type="button"
                className={`gv-icon-btn ${showFilterInput || filterText ? 'active' : ''}`}
                style={{ minWidth: 24, minHeight: 24, padding: 3 }}
                title="Filter chats"
                aria-label="Filter chats"
                onClick={onToggleShowFilterInput}
              >
                <Filter size={12} />
              </button>
              <button
                type="button"
                className={`gv-icon-btn ${showArchived ? 'active' : ''}`}
                style={{ minWidth: 24, minHeight: 24, padding: 3 }}
                title={showArchived ? 'Show active chats' : `Show archived chats (${archivedCount})`}
                aria-label={showArchived ? 'Show active chats' : 'Show archived chats'}
                onClick={onToggleShowArchived}
              >
                <Archive size={12} />
              </button>
            </div>
          </div>

          {(showFilterInput || filterText) && (
            <div style={{ padding: '0 4px 6px' }}>
              <input
                className="gv-input"
                style={{ width: '100%', padding: '4px 8px', fontSize: 12 }}
                placeholder="Filter chats..."
                value={filterText}
                onChange={(e) => onChangeFilterText(e.target.value)}
              />
            </div>
          )}

          <div className="gv-session-list">
            {filteredSessions.map((s) => (
              <div key={s.id} className={`gv-session-row ${s.id === activeSessionId && destination === 'chat' ? 'active' : ''}`}>
                {renamingSessionId === s.id ? (
                  <input
                    autoFocus
                    className="gv-input"
                    style={{ flex: 1, padding: '3px 6px', fontSize: 13 }}
                    value={renameText}
                    onChange={(e) => onChangeRenameText(e.target.value)}
                    onKeyDown={async (e) => {
                      if (e.key === 'Enter' && renameText.trim()) {
                        e.stopPropagation();
                        await onCommitRename(s.id);
                      } else if (e.key === 'Escape') {
                        e.stopPropagation();
                        onCancelRename();
                      }
                    }}
                    onBlur={onCancelRename}
                  />
                ) : (
                  <>
                    <button
                      type="button"
                      className="gv-session-select"
                      onClick={() => onSelectSession(s.id)}
                    >
                      <span className="gv-truncate">{s.title}</span>
                      {s.status === 'running' && <span className="gv-session-running-dot" title="Running" />}
                    </button>
                    <div className="gv-session-hover-actions">
                      <button
                        type="button"
                        className="gv-icon-btn"
                        title={pinnedSet.has(s.id) ? 'Unpin chat' : 'Pin chat'}
                        onClick={() => onTogglePin(s.id)}
                      >
                        <Pin size={11} />
                      </button>
                      <button
                        type="button"
                        className="gv-icon-btn"
                        title="Fork chat"
                        onClick={() => void onForkSession(s.id)}
                      >
                        <GitBranch size={11} />
                      </button>
                      <button
                        type="button"
                        className="gv-icon-btn"
                        title={archivedSet.has(s.id) ? 'Unarchive chat' : 'Archive chat'}
                        onClick={() => onToggleArchive(s.id)}
                      >
                        <Archive size={11} />
                      </button>
                      <button
                        type="button"
                        className="gv-icon-btn"
                        title="Rename chat"
                        onClick={() => onStartRename(s.id, s.title)}
                      >
                        <Pencil size={11} />
                      </button>
                      <button
                        type="button"
                        className="gv-icon-btn"
                        title="Delete chat"
                        onClick={() => onRequestDeleteSession(s.id)}
                      >
                        <Trash2 size={11} />
                      </button>
                    </div>
                  </>
                )}
              </div>
            ))}
          </div>
        </>
      ) : (
        <>
          <div className="gv-brand">
            <button
              type="button"
              className="gv-icon-btn"
              title="Expand sidebar (Ctrl+B)"
              aria-label="Expand sidebar"
              onClick={onToggleSidebar}
            >
              <Spark size={18} />
            </button>
          </div>
          <div className="gv-dest-nav">
            <button type="button" className="gv-nav-item" title="New Chat (Alt+N)" aria-label="New Chat" onClick={onNewChat}>
              <Plus size={16} />
            </button>
            <button type="button" className="gv-nav-item" title="Search (Ctrl+K)" aria-label="Search" onClick={onOpenPalette}>
              <Search size={16} />
            </button>
          </div>
          <nav className="gv-dest-nav" style={{ marginTop: 6 }}>
            {NAV_ITEMS.map(([id, label, Icon]) => (
              <button
                key={id}
                type="button"
                className={`gv-nav-item ${destination === id ? 'active' : ''}`}
                title={label}
                aria-label={label}
                aria-current={destination === id ? 'page' : undefined}
                onClick={() => onNavigate(id)}
              >
                <Icon size={16} />
                {id === 'work' && approvalsCount > 0 && <span className="gv-rail-badge" />}
              </button>
            ))}
          </nav>
          <div style={{ flex: 1 }} />
        </>
      )}

      <div className="gv-sidebar-footer" ref={accountFooterRef}>
        {accountMenuOpen && (
          <div className="gv-account-menu gv-glass" role="menu" aria-label="Account and appearance">
            <div className="gv-account-menu-head">
              GoodVibes v4 · {activeProjectName ?? 'Local Workspace'}
            </div>
            <button
              type="button"
              className="gv-nav-item"
              role="menuitem"
              onClick={() => {
                onCloseAccountMenu();
                onOpenSettingsTab();
              }}
            >
              <span className="gv-row"><Settings size={14} /> Settings</span>
              <kbd className="gv-kbd">Ctrl ,</kbd>
            </button>
            <button
              type="button"
              className="gv-nav-item"
              role="menuitem"
              onClick={() => {
                onCloseAccountMenu();
                onOpenSettingsTab('remote');
              }}
            >
              <span className="gv-row"><Smartphone size={14} /> Devices and pairing</span>
            </button>
            <button
              type="button"
              className="gv-nav-item"
              role="menuitem"
              onClick={() => {
                onCloseAccountMenu();
                onOpenShortcuts();
              }}
            >
              <span className="gv-row"><Keyboard size={14} /> Keyboard shortcuts</span>
              <kbd className="gv-kbd">?</kbd>
            </button>

            <div className="gv-account-menu-divider" />

            <div className="gv-account-menu-row">
              <span>Theme</span>
              <div className="gv-segmented" role="group" aria-label="Theme">
                {(['light', 'dark', 'auto'] as const).map((t) => (
                  <button
                    key={t}
                    type="button"
                    className={`gv-segmented-btn ${theme === t ? 'active' : ''}`}
                    onClick={() => onSelectTheme(t)}
                  >
                    {t[0]!.toUpperCase() + t.slice(1)}
                  </button>
                ))}
              </div>
            </div>
            <div className="gv-account-menu-row">
              <span className="gv-row" style={{ gap: 6 }}>
                <Sparkles size={13} style={{ color: theme === 'neon' ? 'var(--accent)' : 'var(--text-3)' }} />
                GoodVibes Neon
              </span>
              <button
                type="button"
                role="switch"
                aria-checked={theme === 'neon'}
                aria-label="Toggle GoodVibes Neon theme"
                className="gv-switch"
                onClick={onToggleNeonTheme}
              >
                <span className="gv-switch-thumb" />
              </button>
            </div>

            <div className="gv-account-menu-divider" />

            <div className="gv-account-status-row">
              <span className={`gv-dot ${connection === 'connected' ? 'done' : 'running'}`} />
              <span>
                Daemon {connection}
                {approvalsCount > 0 ? ` · ${approvalsCount} waiting` : ''}
              </span>
            </div>
            {poolEnvironments.length > 1 && (
              <>
                <div className="gv-account-menu-divider" />
                <div className="gv-account-menu-head" style={{ fontSize: 11 }}>
                  Hosts ({poolEnvironments.filter((e) => e.connected).length}/{poolEnvironments.length} live)
                </div>
                {poolEnvironments.map((env) => {
                  const isCurrent = env.environmentId === activeEnvId;
                  const blocked = env.powerState === 'sleeping' || env.powerState === 'offline';
                  return (
                    <button
                      key={env.environmentId}
                      type="button"
                      className={`gv-nav-item ${isCurrent ? 'active' : ''}`}
                      role="menuitem"
                      disabled={blocked || isCurrent}
                      onClick={() => {
                        onCloseAccountMenu();
                        onSwitchPoolEnvironment(env.environmentId);
                      }}
                    >
                      <span className="gv-row" style={{ gap: 6, minWidth: 0 }}>
                        <span className={`gv-dot ${env.connected ? 'done' : env.connection === 'disconnected' ? '' : 'running'}`} />
                        <span className="gv-truncate">{env.label ?? env.environmentId}</span>
                      </span>
                      <span className="gv-muted" style={{ fontSize: 11 }}>
                        {isCurrent ? 'active' : env.connection}
                      </span>
                    </button>
                  );
                })}
              </>
            )}
            <button
              type="button"
              className="gv-nav-item"
              role="menuitem"
              style={{ color: 'var(--bad)' }}
              onClick={() => {
                onCloseAccountMenu();
                onSignOut();
              }}
            >
              <span className="gv-row"><LogOut size={14} /> Sign out</span>
            </button>
          </div>
        )}

        <div className="gv-row" style={{ gap: 4 }}>
          <button
            type="button"
            className="gv-account-btn"
            style={{ flex: 1, minWidth: 0 }}
            aria-expanded={accountMenuOpen}
            aria-haspopup="menu"
            title="Account & Theme"
            onClick={onToggleAccountMenu}
          >
            <span className="gv-avatar">
              G
              <span className={`gv-avatar-dot ${connection === 'connected' ? 'connected' : 'connecting'}`} />
            </span>
            {sidebarOpen && (
              <>
                <span className="gv-truncate" style={{ flex: 1 }}>GoodVibes</span>
                <ChevronUp size={14} style={{ color: 'var(--text-3)' }} />
              </>
            )}
          </button>
          {sidebarOpen && (
            <button
              type="button"
              className="gv-icon-btn"
              title="Settings (Ctrl+,)"
              aria-label="Settings"
              onClick={() => onOpenSettingsTab()}
            >
              <Settings size={15} />
            </button>
          )}
        </div>
      </div>
    </aside>
  );
}
