import { Suspense, memo, useEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import {
  Archive,
  BookOpen,
  Briefcase,
  ChevronUp,
  Filter,
  FolderInput,
  GitBranch,
  Globe,
  CircleHelp,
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
import {
  listedProjects, SECRET_WANTED, secretPromptIn, takeProjectOffList, type ClientRuntimeState, type EnvironmentPoolRecord, type ProgramRpcCall,
} from '@goodvibes/client-runtime';
import type { PluginText, ProjectRecord, SessionRecord } from '@goodvibes/contracts';
import { ImportButton } from '../components/ImportButton.tsx';
import { ShortcutHint } from '../components/ShortcutHint.tsx';
import type { SettingsSection } from '../components/SettingsModal.tsx';
import { Spark } from '../components/Spark.tsx';
import { useCarrying } from '../lib/drag-row.ts';
import { useKeptIds } from '../lib/remembered-ids.ts';
import { lazy } from '../lib/lazy-part.ts';
import { useNewNames, type NewNames, type Renamed } from '../lib/rename-drafts.ts';
import { useOwner } from '../lib/owner-state.ts';
import { fitAbove } from '../lib/plugin-ui-state.ts';
import { hasDestination, mayDoEverything, type Reach } from '../lib/rights.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isInputMethodKey } from '../lib/safe-browser.ts';
import { ALT_KEY, MOD_KEY } from '../lib/shortcut-registry.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import type { UiTheme } from '../lib/themes.ts';
import { useWithKey } from '../lib/touch-keyboard.ts';
import { useStableCallback } from '../lib/use-paged-list.ts';
import type { Destination } from './routes-and-cluster.ts';
import { ChatRows, MoveChatMenu, NewProject, ProjectFolder, SidebarPart } from './SidebarProjects.tsx';

const AppAccountMenu = lazy(() =>
  import('./AppAccountMenu.tsx').then((m) => ({ default: m.AppAccountMenu })),
);

const AssistantPlace = lazy(() =>
  import('../components/AssistantPlace.tsx').then((m) => ({ default: m.AssistantPlace })),
);

export interface AppSidebarProps extends Reach {
  readonly sidebarOpen: boolean;
  readonly isNarrowViewport: boolean;
  readonly destination: Destination;
  readonly connection: ClientRuntimeState['connection'];
  readonly approvalsCount: number;
  readonly projects: ClientRuntimeState['projects'];
  readonly activeProjectName: string | undefined;
  readonly newProjectPath: string;
  readonly onChangeNewProjectPath: (path: string) => void;
  readonly connectionId: string;
  readonly callRpc: ProgramRpcCall;
  readonly onNotify: (message: string, tone?: 'info' | 'success' | 'error') => void;
  readonly onMoveSession: (sessionId: string, projectId: string) => void;
  readonly showArchived: boolean;
  readonly onToggleShowArchived: () => void;
  readonly archivedCount: number;
  readonly showFilterInput: boolean;
  readonly onToggleShowFilterInput: () => void;
  readonly filterText: string;
  readonly onChangeFilterText: (text: string) => void;
  readonly sessions: readonly SessionRecord[];
  /** The archived ones or the others, as far as they fit the filter: those that are pinned, then the newest. */
  readonly filteredSessions: readonly SessionRecord[];
  readonly secretPrompts: ClientRuntimeState['pendingSecretPrompts'];
  readonly activeSessionId: string | undefined;
  /** The open chat is the assistant's, which is in no list. */
  readonly isAssistantsChat?: boolean;
  readonly onRename: (sessionId: string, title: string) => Promise<Renamed>;
  readonly onSelectSession: (sessionId: string) => void;
  readonly pinnedSet: ReadonlySet<string>;
  readonly archivedSet: ReadonlySet<string>;
  readonly onTogglePin: (sessionId: string) => void;
  readonly onForkSession: (sessionId: string) => Promise<void>;
  readonly onToggleArchive: (sessionId: string) => void;
  readonly onRequestDeleteSession: (sessionId: string) => void;
  readonly onToggleSidebar: () => void;
  /** In the project of the open chat, unless another one is given. */
  readonly onNewChat: (projectId?: string) => void;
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
  /** What is typed as its new name, while that is being changed. */
  readonly newName: string | undefined;
  readonly isPinned: boolean;
  readonly isArchived: boolean;
  /** Its agent waits for a secret. */
  readonly isSecretWanted: boolean;
  /** It is on its way to another project. */
  readonly isCarried: boolean;
  /** Both only where there is another project it can go to. */
  readonly onCarry: ((e: PointerEvent<HTMLElement>, session: SessionRecord) => void) | undefined;
  readonly onMove: ((session: SessionRecord, button: HTMLElement) => void) | undefined;
  readonly onBeginName: (sessionId: string, title: string) => void;
  readonly onTypeName: (sessionId: string, text: string) => void;
  readonly onSaveName: (sessionId: string) => void;
  readonly onLeaveName: (sessionId: string) => void;
  readonly onDropName: (sessionId: string) => void;
  readonly onSelectSession: (sessionId: string) => void;
  readonly onTogglePin: (sessionId: string) => void;
  readonly onForkSession: (sessionId: string) => void;
  readonly onToggleArchive: (sessionId: string) => void;
  readonly onRequestDeleteSession: (sessionId: string) => void;
}

function NameField({ text, takesFocus, onType, onSave, onLeave, onDrop }: {
  readonly text: string;
  readonly takesFocus: boolean;
  readonly onType: (text: string) => void;
  readonly onSave: () => void;
  readonly onLeave: () => void;
  readonly onDrop: () => void;
}) {
  const field = useRef<HTMLInputElement>(null);
  const hasFocus = useRef(takesFocus);
  const leave = useStableCallback(onLeave);
  useEffect(() => {
    const { current: input } = field;
    // The list can be put away while the field is in use. Nobody is told then that it has lost the focus.
    return () => { if (hasFocus.current && input?.isConnected === false) leave(); };
  }, [leave]);
  return (
    <input
      ref={field}
      autoFocus={takesFocus}
      data-kept
      className="gv-input"
      style={{ flex: 1, padding: '3px 6px', fontSize: 13 }}
      aria-label="Name of the chat"
      value={text}
      onChange={(e) => onType(e.target.value)}
      onKeyDown={(e) => {
        if (isInputMethodKey(e)) return;
        if (e.key === 'Enter' && text.trim()) {
          e.stopPropagation();
          onSave();
        } else if (e.key === 'Escape') {
          e.stopPropagation();
          onDrop();
        }
      }}
      onFocus={() => { hasFocus.current = true; }}
      onBlur={() => {
        hasFocus.current = false;
        onLeave();
      }}
    />
  );
}

/** The longest two taps of a double tap are apart. */
const DOUBLE_TAP_MS = 500;

/** What the mark of a chat says in which a card is open. */
const ANSWER_WANTED = 'Waits for your answer';

const SidebarSessionRow = memo(function SidebarSessionRow(props: SidebarSessionRowProps) {
  const {
    session: s,
    isActive,
    newName,
    isPinned,
    isArchived,
    isSecretWanted,
    isCarried,
    onCarry,
    onMove,
    onBeginName,
    onTypeName,
    onSaveName,
    onLeaveName,
    onDropName,
    onSelectSession,
    onTogglePin,
    onForkSession,
    onToggleArchive,
    onRequestDeleteSession,
  } = props;
  const pressedBy = useRef('');
  const tappedOpenAt = useRef(-Infinity);
  /** A name that could not be saved comes back with its row, for example after filtering. It must not take the focus then. */
  const isNamedHere = useRef(false);
  /** A key on a button makes a click as well: that one has no number. */
  const isTap = (e: MouseEvent): boolean => pressedBy.current === 'touch' && e.detail > 0;
  /** A finger makes the row count as hovered. Its buttons must not come up under it then, so the styles look at this too. */
  const notePointer = ({ currentTarget, pointerType }: PointerEvent<HTMLElement>): void => {
    pressedBy.current = pointerType;
    currentTarget.dataset['pointer'] = pointerType;
  };
  const openChat = (e: MouseEvent): void => {
    if (isTap(e)) tappedOpenAt.current = e.timeStamp;
    onSelectSession(s.id);
  };
  /** A finger presses a button of the open chat only, and not with the second tap that opened it. */
  const handleActionTap = (e: MouseEvent): void => {
    if (!isTap(e)) return;
    if (isActive && e.timeStamp - tappedOpenAt.current > DOUBLE_TAP_MS) return;
    e.stopPropagation();
    if (!isActive) openChat(e);
  };

  return (
    <div
      className={`gv-session-row ${isActive ? 'active' : ''} ${isCarried ? 'carried' : ''}`}
      onPointerEnter={notePointer}
      onPointerDownCapture={notePointer}
    >
      {newName !== undefined ? (
        <NameField
          text={newName}
          takesFocus={isNamedHere.current}
          onType={(text) => onTypeName(s.id, text)}
          onSave={() => onSaveName(s.id)}
          onLeave={() => onLeaveName(s.id)}
          onDrop={() => onDropName(s.id)}
        />
      ) : (
        <>
          <button
            type="button"
            className="gv-session-select"
            aria-current={isActive ? 'page' : undefined}
            onPointerDown={onCarry && ((e) => onCarry(e, s))}
            onClick={openChat}
          >
            <span className="gv-truncate">{s.title}</span>
            {isSecretWanted
              ? <span className="gv-session-waiting" title={SECRET_WANTED}><KeyRound size={11} role="img" aria-label={SECRET_WANTED} /></span>
              : s.status === 'waiting_approval'
                ? <span className="gv-session-waiting" title={ANSWER_WANTED}><CircleHelp size={11} role="img" aria-label={ANSWER_WANTED} /></span>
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
            {onMove && (
              <button
                type="button"
                className="gv-icon-btn"
                title="Move chat to a project"
                onClick={(e) => onMove(s, e.currentTarget)}
              >
                <FolderInput size={11} />
              </button>
            )}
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
              onClick={() => {
                isNamedHere.current = true;
                onBeginName(s.id, s.title);
              }}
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

/** The chats: the pinned ones, those of each project, and the newest of all. Only a chat that changed is drawn again. */
function SidebarChats(props: AppSidebarProps & { readonly newNames: NewNames }) {
  const { sessions, filteredSessions, pinnedSet, archivedSet, showArchived, showFilterInput, filterText, newNames } = props;
  const projects = listedProjects(props.projects);
  const isEverythingHere = mayDoEverything(props.rights);
  const list = useRef<HTMLDivElement>(null);
  const [closedParts, setPartClosed] = useKeptIds('gv_sidebar_closed_parts');
  const [openProjects, setProjectOpen] = useKeptIds('gv_sidebar_open_projects');
  const [isAdding, setIsAdding] = useState(false);
  const [moving, setMoving] = useState<{ readonly chat: SessionRecord; readonly button: HTMLElement }>();
  const { carried, shownBy, onPress } = useCarrying<SessionRecord>(list, (chat, projectId) => {
    if (chat.projectId !== projectId) props.onMoveSession(chat.id, projectId);
  });
  const onMove = useStableCallback((chat: SessionRecord, button: HTMLElement) => setMoving({ chat, button }));
  const takeOffList = (project: ProjectRecord): void => void takeProjectOffList(props.callRpc, project).then(
    (said) => props.onNotify(`${said} To bring it back, add ${project.path} again.`, 'success'),
    (err: unknown) => { if (!isStepUpCancelledError(err)) props.onNotify(errMsg(err), 'error'); },
  );

  const isFiltered = filterText !== '';
  const pinned = useMemo(() => sessions
    .filter(({ id }) => pinnedSet.has(id) && !archivedSet.has(id))
    .sort((a, b) => b.updatedAt - a.updatedAt), [sessions, pinnedSet, archivedSet]);
  // What is looked for is found here whether it is pinned or not.
  const recent = useMemo(
    () => (isFiltered || showArchived ? filteredSessions : filteredSessions.filter(({ id }) => !pinnedSet.has(id))),
    [filteredSessions, isFiltered, showArchived, pinnedSet],
  );

  const part = (id: string) => ({
    isOpen: !closedParts.has(id),
    onToggle: () => setPartClosed(id, !closedParts.has(id)),
  });
  const actions = {
    onBeginName: useStableCallback(newNames.begin),
    onTypeName: useStableCallback(newNames.type),
    onSaveName: useStableCallback((id: string) => void newNames.save(id)),
    onLeaveName: useStableCallback(newNames.leave),
    onDropName: useStableCallback(newNames.drop),
    onSelectSession: useStableCallback(props.onSelectSession),
    onTogglePin: useStableCallback(props.onTogglePin),
    onForkSession: useStableCallback((id: string) => void props.onForkSession(id)),
    onToggleArchive: useStableCallback(props.onToggleArchive),
    onRequestDeleteSession: useStableCallback(props.onRequestDeleteSession),
  };
  const canMove = (s: SessionRecord): boolean => isEverythingHere && projects.some(({ id }) => id !== s.projectId);
  const rowOf = (s: SessionRecord): ReactNode => (
    <SidebarSessionRow
      key={s.id}
      session={s}
      onCarry={canMove(s) ? onPress : undefined}
      onMove={canMove(s) ? onMove : undefined}
      isActive={s.id === props.activeSessionId && props.destination === 'chat'}
      newName={newNames.names[s.id]?.text}
      isPinned={pinnedSet.has(s.id)}
      isArchived={archivedSet.has(s.id)}
      isSecretWanted={secretPromptIn(props.secretPrompts, s.id) !== undefined}
      isCarried={carried?.row.id === s.id}
      {...actions}
    />
  );

  return (
    <div className="gv-session-list" ref={list}>
      {pinned.length > 0 && (
        <SidebarPart label="Pinned" {...part('pinned')}>
          <ChatRows chats={pinned} rowOf={rowOf} />
        </SidebarPart>
      )}

      {(isEverythingHere || projects.length > 0) && (
        <SidebarPart
          label="Projects"
          {...part('projects')}
          tools={isEverythingHere && (
            <button
              type="button"
              className={`gv-icon-btn ${isAdding ? 'active' : ''}`}
              title="Add a project"
              aria-label="Add a project"
              aria-expanded={isAdding}
              onClick={() => {
                setIsAdding(!isAdding);
                setPartClosed('projects', false);
              }}
            >
              <Plus size={13} />
            </button>
          )}
        >
          {isEverythingHere && (isAdding || projects.length === 0) && (
            <NewProject
              path={props.newProjectPath}
              takesFocus={isAdding}
              projects={projects}
              connectionId={props.connectionId}
              callRpc={props.callRpc}
              onChange={props.onChangeNewProjectPath}
              onAdded={(id) => {
                setIsAdding(false);
                setProjectOpen(id, true);
              }}
              onClose={() => setIsAdding(false)}
              onNotify={props.onNotify}
            />
          )}
          {projects.map((project) => (
            <ProjectFolder
              key={project.id}
              project={project}
              isOpen={openProjects.has(project.id)}
              isTarget={carried?.over === project.id && carried.row.projectId !== project.id}
              onToggle={() => setProjectOpen(project.id, !openProjects.has(project.id))}
              onNewChat={() => {
                setProjectOpen(project.id, true);
                props.onNewChat(project.id);
              }}
              onTakeOffList={isEverythingHere ? () => takeOffList(project) : undefined}
              sessions={sessions}
              pinnedSet={pinnedSet}
              archivedSet={archivedSet}
              rowOf={rowOf}
            />
          ))}
        </SidebarPart>
      )}

      <SidebarPart
        label={showArchived ? `Archived (${filteredSessions.length})` : 'Recent'}
        {...part('recent')}
        tools={(
          <>
            <button
              type="button"
              className={`gv-icon-btn ${showFilterInput || isFiltered ? 'active' : ''}`}
              title="Filter chats"
              aria-label="Filter chats"
              aria-expanded={showFilterInput || isFiltered}
              onClick={() => {
                props.onToggleShowFilterInput();
                setPartClosed('recent', false);
              }}
            >
              <Filter size={12} />
            </button>
            <button
              type="button"
              className={`gv-icon-btn ${showArchived ? 'active' : ''}`}
              title={showArchived ? 'Show active chats' : `Show archived chats (${props.archivedCount})`}
              aria-label={showArchived ? 'Show active chats' : 'Show archived chats'}
              onClick={() => {
                props.onToggleShowArchived();
                setPartClosed('recent', false);
              }}
            >
              <Archive size={12} />
            </button>
          </>
        )}
      >
        {(showFilterInput || isFiltered) && (
          <div style={{ padding: '0 4px 6px' }}>
            <input
              className="gv-input"
              style={{ width: '100%', padding: '4px 8px', fontSize: 12 }}
              placeholder="Filter chats..."
              aria-label="Filter chats"
              value={filterText}
              onChange={(e) => props.onChangeFilterText(e.target.value)}
            />
          </div>
        )}
        <ChatRows chats={recent} rowOf={rowOf} />
      </SidebarPart>

      {moving && (
        <MoveChatMenu
          chat={moving.chat}
          projects={projects}
          anchor={moving.button}
          onMove={(projectId) => props.onMoveSession(moving.chat.id, projectId)}
          onClose={() => setMoving(undefined)}
        />
      )}
      {carried && createPortal(
        <div ref={shownBy} className="gv-carried-chat gv-truncate" aria-hidden="true">{carried.row.title}</div>,
        document.body,
      )}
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
    activeProjectName,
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
  const newNames = useNewNames(props.onRename);
  const withKey = useWithKey();
  const owner = useOwner();
  const ownerName = owner?.details?.displayName?.trim() || 'GoodVibes';
  // The bar at the top has no room for them on a phone.
  const fromPlugins = [
    ...(!isNarrowViewport && fitAbove(pluginLines) ? [] : pluginLines).map((line) => ({ ...line, kind: 'line' })),
    ...pluginWidgets.map((widget) => ({ ...widget, kind: 'widget' })),
  ];

  const hasAssistant = hasDestination(props, 'assistant');
  const isAssistantOpen = destination === 'assistant' || (destination === 'chat' && props.isAssistantsChat === true);
  const { activeSessionId, isAssistantsChat, sessions, archivedSet, onSelectSession } = props;
  /** The user's own chat that was open last. */
  const lastChat = useRef<string>(undefined);
  useEffect(() => { if (activeSessionId && !isAssistantsChat) lastChat.current = activeSessionId; }, [activeSessionId, isAssistantsChat]);
  const goTo = (id: Destination): void => {
    if (id !== 'chat' || !isAssistantsChat) {
      onNavigate(id);
      return;
    }
    // The chat that is open is the assistant's, which has a place of its own
    const chat = sessions.find((one) => one.id === lastChat.current)
      ?? sessions.reduce<SessionRecord | undefined>((newest, one) => (one.agent || archivedSet.has(one.id) || (newest && newest.updatedAt >= one.updatedAt) ? newest : one), undefined);
    if (chat) onSelectSession(chat.id);
    else onNewChat();
  };

  if (!sidebarOpen && isNarrowViewport) {
    return null;
  }

  const navItems = NAV_ITEMS.filter(([id]) => hasDestination(props, id));
  const isOpen = (id: Destination): boolean => destination === id && !(id === 'chat' && isAssistantOpen);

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
              <button
                type="button"
                className="gv-icon-btn"
                title={withKey('Collapse sidebar', `${MOD_KEY}+B`)}
                aria-label="Collapse sidebar"
                onClick={onToggleSidebar}
              >
                <PanelLeft size={15} />
              </button>
            </div>
          </div>

          <div className="gv-dest-nav">
            <button type="button" className="gv-nav-item" onClick={() => onNewChat()}>
              <span className="gv-row"><Plus size={15} /> New Chat</span>
            </button>
            <button
              type="button"
              className="gv-nav-item"
              title={withKey('Search and actions', `${MOD_KEY}+K`)}
              onClick={onOpenPalette}
            >
              <span className="gv-row"><Search size={15} /> Search</span>
              <ShortcutHint>{`${MOD_KEY} K`}</ShortcutHint>
            </button>
          </div>

          <nav className="gv-dest-nav" style={{ marginTop: 4 }}>
            {navItems.map(([id, label, Icon]) => (
              <button
                key={id}
                type="button"
                className={`gv-nav-item ${isOpen(id) ? 'active' : ''}`}
                aria-current={isOpen(id) ? 'page' : undefined}
                onClick={() => goTo(id)}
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

          <div className="gv-dest-nav">
            <ImportButton className="gv-nav-item" iconSize={15} />
          </div>

          {hasAssistant && (
            <Suspense fallback={null}>
              <AssistantPlace where="sidebar" isActive={isAssistantOpen} />
            </Suspense>
          )}
          <SidebarChats {...props} newNames={newNames} />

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
              title={withKey('Expand sidebar', `${MOD_KEY}+B`)}
              aria-label="Expand sidebar"
              onClick={onToggleSidebar}
            >
              <Spark size={18} />
            </button>
          </div>
          <div className="gv-dest-nav">
            <button type="button" className="gv-nav-item" title={withKey('New Chat', `${ALT_KEY}+N`)} aria-label="New Chat" onClick={() => onNewChat()}>
              <Plus size={16} />
            </button>
            <button type="button" className="gv-nav-item" title={withKey('Search', `${MOD_KEY}+K`)} aria-label="Search" onClick={onOpenPalette}>
              <Search size={16} />
            </button>
            {hasAssistant && <Suspense fallback={null}><AssistantPlace where="rail" isActive={isAssistantOpen} /></Suspense>}
          </div>
          <nav className="gv-dest-nav" style={{ marginTop: 6 }}>
            {navItems.map(([id, label, Icon]) => (
              <button
                key={id}
                type="button"
                className={`gv-nav-item ${isOpen(id) ? 'active' : ''}`}
                title={label}
                aria-label={label}
                aria-current={isOpen(id) ? 'page' : undefined}
                onClick={() => goTo(id)}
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
              modulesOff={props.modulesOff}
              activeProjectName={activeProjectName}
              connection={connection}
              approvalsCount={approvalsCount}
              theme={theme}
              poolEnvironments={poolEnvironments}
              activeEnvId={activeEnvId}
              onClose={onCloseAccountMenu}
              onOpenProfile={() => onNavigate('profile')}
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
              {owner?.picture
                ? <img src={owner.picture} alt="" style={{ width: 26, height: 26, borderRadius: '50%', objectFit: 'cover' }} />
                : [...ownerName][0]?.toUpperCase()}
              <span className={`gv-avatar-dot ${connection === 'connected' ? 'connected' : 'connecting'}`} />
            </span>
            {sidebarOpen && (
              <>
                <span className="gv-truncate" style={{ flex: 1 }}>{ownerName}</span>
                <ChevronUp size={14} style={{ color: 'var(--text-3)' }} />
              </>
            )}
          </button>
          {sidebarOpen && (
            <button
              type="button"
              className="gv-icon-btn"
              title={withKey('Settings', `${MOD_KEY}+,`)}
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
