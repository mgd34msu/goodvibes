import { Suspense, memo, useRef, useState, type MouseEvent, type RefObject } from 'react';
import {
  Archive,
  BookOpen,
  Briefcase,
  ChevronUp,
  Filter,
  GitBranch,
  Globe,
  KeyRound,
  MessageSquare,
  PanelLeft,
  Pencil,
  Pin,
  Plus,
  Search,
  Settings,
  Trash2,
  User,
} from 'lucide-react';
import { SECRET_WANTED, secretPromptIn, type ClientRuntimeState, type EnvironmentPoolRecord } from '@goodvibes/client-runtime';
import type { PluginText, SessionRecord } from '@goodvibes/contracts';
import { ImportButton } from '../components/ImportButton.tsx';
import { ListEnd } from '../components/ListEnd.tsx';
import type { SettingsSection, UiTheme } from '../components/SettingsModal.tsx';
import { Spark } from '../components/Spark.tsx';
import { lazy } from '../lib/lazy-part.ts';
import { fitAbove } from '../lib/plugin-ui-state.ts';
import { hasDestination, mayDoEverything, type Rights } from '../lib/rights.ts';
import { isInputMethodKey } from '../lib/safe-browser.ts';
import { LIST_PAGE_ROWS, useStableCallback } from '../lib/use-paged-list.ts';
import type { Destination } from './routes-and-cluster.ts';

const AppAccountMenu = lazy(() =>
  import('./AppAccountMenu.tsx').then((m) => ({ default: m.AppAccountMenu })),
);

export interface AppSidebarProps {
  readonly sidebarOpen: boolean;
  readonly isNarrowViewport: boolean;
  readonly rights?: Rights;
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
  readonly secretPrompts: ClientRuntimeState['pendingSecretPrompts'];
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
  readonly pluginLines?: readonly PluginText[] | undefined;
  readonly pluginWidgets?: readonly PluginText[] | undefined;
}

interface SidebarSessionRowProps {
  readonly session: SessionRecord;
  readonly isActive: boolean;
  readonly isRenaming: boolean;
  readonly renameText: string;
  readonly isPinned: boolean;
  readonly isArchived: boolean;
  /** Its agent waits for a secret. */
  readonly isSecretWanted: boolean;
  readonly onChangeRenameText: (text: string) => void;
  readonly onStartRename: (sessionId: string, currentTitle: string) => void;
  readonly onCommitRename: (sessionId: string) => void;
  readonly onCancelRename: () => void;
  readonly onSelectSession: (sessionId: string) => void;
  readonly onTogglePin: (sessionId: string) => void;
  readonly onForkSession: (sessionId: string) => void;
  readonly onToggleArchive: (sessionId: string) => void;
  readonly onRequestDeleteSession: (sessionId: string) => void;
}

/** The longest two taps of a double tap are apart. */
const DOUBLE_TAP_MS = 500;

const SidebarSessionRow = memo(function SidebarSessionRow(props: SidebarSessionRowProps) {
  const {
    session: s,
    isActive,
    isRenaming,
    renameText,
    isPinned,
    isArchived,
    isSecretWanted,
    onChangeRenameText,
    onStartRename,
    onCommitRename,
    onCancelRename,
    onSelectSession,
    onTogglePin,
    onForkSession,
    onToggleArchive,
    onRequestDeleteSession,
  } = props;
  const pressedBy = useRef('');
  const tappedOpenAt = useRef(-Infinity);
  const openChat = (e: MouseEvent): void => {
    if (pressedBy.current === 'touch') tappedOpenAt.current = e.timeStamp;
    onSelectSession(s.id);
  };
  /** A finger presses a button of the open chat only, and not with the second tap that opened it. */
  const handleActionTap = (e: MouseEvent): void => {
    if (pressedBy.current !== 'touch') return;
    if (isActive && e.timeStamp - tappedOpenAt.current > DOUBLE_TAP_MS) return;
    e.stopPropagation();
    if (!isActive) openChat(e);
  };

  return (
    <div
      className={`gv-session-row ${isActive ? 'active' : ''}`}
      onPointerDownCapture={(e) => { pressedBy.current = e.pointerType; }}
    >
      {isRenaming ? (
        <input
          autoFocus
          className="gv-input"
          style={{ flex: 1, padding: '3px 6px', fontSize: 13 }}
          value={renameText}
          onChange={(e) => onChangeRenameText(e.target.value)}
          onKeyDown={(e) => {
            if (isInputMethodKey(e)) return;
            if (e.key === 'Enter' && renameText.trim()) {
              e.stopPropagation();
              onCommitRename(s.id);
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
            onClick={openChat}
          >
            <span className="gv-truncate">{s.title}</span>
            {isSecretWanted
              ? <span className="gv-session-waiting" title={SECRET_WANTED}><KeyRound size={11} role="img" aria-label={SECRET_WANTED} /></span>
              : s.status === 'running' && <span className="gv-session-running-dot" title="Running" />}
          </button>
          <div className="gv-session-hover-actions" role="group" aria-label={`Actions for ${s.title}`} onClickCapture={handleActionTap}>
            <button
              type="button"
              className="gv-icon-btn"
              title={isPinned ? 'Unpin chat' : 'Pin chat'}
              onClick={() => onTogglePin(s.id)}
            >
              <Pin size={11} />
            </button>
            <button
              type="button"
              className="gv-icon-btn"
              title="Fork chat"
              onClick={() => onForkSession(s.id)}
            >
              <GitBranch size={11} />
            </button>
            <button
              type="button"
              className="gv-icon-btn"
              title={isArchived ? 'Unarchive chat' : 'Archive chat'}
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
  );
});

/** The chats, the first ones at once and more when their end is scrolled to. Only a chat that changed is drawn again. */
function SidebarSessionList(props: AppSidebarProps) {
  const [drawn, setDrawn] = useState(LIST_PAGE_ROWS);
  const { filteredSessions, renamingSessionId } = props;
  const actions = {
    onChangeRenameText: useStableCallback(props.onChangeRenameText),
    onStartRename: useStableCallback(props.onStartRename),
    onCommitRename: useStableCallback((id: string) => void props.onCommitRename(id)),
    onCancelRename: useStableCallback(props.onCancelRename),
    onSelectSession: useStableCallback(props.onSelectSession),
    onTogglePin: useStableCallback(props.onTogglePin),
    onForkSession: useStableCallback((id: string) => void props.onForkSession(id)),
    onToggleArchive: useStableCallback(props.onToggleArchive),
    onRequestDeleteSession: useStableCallback(props.onRequestDeleteSession),
  };
  return (
    <div className="gv-session-list">
      {filteredSessions.slice(0, drawn).map((s) => (
        <SidebarSessionRow
          key={s.id}
          session={s}
          isActive={s.id === props.activeSessionId && props.destination === 'chat'}
          isRenaming={renamingSessionId === s.id}
          renameText={renamingSessionId === s.id ? props.renameText : ''}
          isPinned={props.pinnedSet.has(s.id)}
          isArchived={props.archivedSet.has(s.id)}
          isSecretWanted={secretPromptIn(props.secretPrompts, s.id) !== undefined}
          {...actions}
        />
      ))}
      <ListEnd shown={drawn} hasMore={drawn < filteredSessions.length} onMore={() => setDrawn((n) => n + LIST_PAGE_ROWS)} />
    </div>
  );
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
    rights,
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
    pluginLines = [],
    pluginWidgets = [],
  } = props;
  const [widgetsCollapsed, setWidgetsCollapsed] = useState(false);
  // The bar at the top has no room for them on a phone.
  const fromPlugins = [
    ...(!isNarrowViewport && fitAbove(pluginLines) ? [] : pluginLines).map((line) => ({ ...line, kind: 'line' })),
    ...pluginWidgets.map((widget) => ({ ...widget, kind: 'widget' })),
  ];

  if (!sidebarOpen && isNarrowViewport) {
    return null;
  }

  const navItems = NAV_ITEMS.filter(([id]) => hasDestination(rights, id));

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
              title="Search and actions (Ctrl+K)"
              onClick={onOpenPalette}
            >
              <span className="gv-row"><Search size={15} /> Search</span>
              <kbd className="gv-kbd">Ctrl K</kbd>
            </button>
          </div>

          <nav className="gv-dest-nav" style={{ marginTop: 4 }}>
            {navItems.map(([id, label, Icon]) => (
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
            {mayDoEverything(rights) && (
              <div className="gv-sidebar-workspace-row">
                <input
                  className="gv-input"
                  style={{ flex: 1, minWidth: 0, padding: '4px 8px', fontSize: 12 }}
                  placeholder="Folder of a project"
                  aria-label="Folder of a project"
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
            )}
            <ImportButton className="gv-nav-item" iconSize={15} />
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

          <SidebarSessionList {...props} />

          {fromPlugins.length > 0 && (
            <section
              className="gv-card"
              data-plugin-widget-slot="true"
              aria-label="From plugins"
              style={{ margin: '6px 8px', padding: 8, gap: 6 }}
            >
              <button
                type="button"
                className="gv-row-between"
                style={{ width: '100%', background: 'none', border: 0, color: 'inherit', padding: 0, cursor: 'pointer', fontSize: 11 }}
                aria-expanded={!widgetsCollapsed}
                onClick={() => setWidgetsCollapsed((v) => !v)}
              >
                <strong>From plugins ({fromPlugins.length})</strong>
                <span className="gv-muted">{widgetsCollapsed ? 'Show' : 'Hide'}</span>
              </button>
              {!widgetsCollapsed && fromPlugins.map(({ pluginId, key, text, kind }) => (
                <div
                  key={`${kind}:${pluginId}:${key}`}
                  data-plugin-widget-id={`${pluginId}:${key}`}
                  style={{ fontSize: 11, borderTop: '1px solid var(--line)', paddingTop: 4 }}
                >
                  <div className="gv-row-between">
                    <strong>{key}</strong>
                    <span className="gv-muted">{pluginId}</span>
                  </div>
                  <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{text}</div>
                </div>
              ))}
            </section>
          )}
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
            {navItems.map(([id, label, Icon]) => (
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
          <Suspense fallback={null}>
            <AppAccountMenu
              rights={rights}
              activeProjectName={activeProjectName}
              connection={connection}
              approvalsCount={approvalsCount}
              theme={theme}
              poolEnvironments={poolEnvironments}
              activeEnvId={activeEnvId}
              onClose={onCloseAccountMenu}
              onOpenSettingsTab={onOpenSettingsTab}
              onOpenShortcuts={onOpenShortcuts}
              onSelectTheme={onSelectTheme}
              onToggleNeonTheme={onToggleNeonTheme}
              onSwitchPoolEnvironment={onSwitchPoolEnvironment}
              onSignOut={onSignOut}
            />
          </Suspense>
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
