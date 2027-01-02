/** The parts of the list in the sidebar, and the projects in it: folders that open to show their chats and take chats that are put down on them. */
import { Suspense, useMemo, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, Ellipsis, Folder, FolderOpen, ListX, Plus } from 'lucide-react';
import { ABOUT_UNLISTING, addProject, isRefused, unlistProject, type ProgramRpcCall } from '@goodvibes/client-runtime';
import type { ProjectRecord, SessionRecord } from '@goodvibes/contracts';
import { LoadMore } from '../components/LoadMore.tsx';
import { PLACE_ATTRIBUTE } from '../lib/drag-row.ts';
import { lazy } from '../lib/lazy-part.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { LIST_PAGE_ROWS } from '../lib/use-paged-list.ts';

const OptionsMenu = lazy(() =>
  import('../components/OptionsMenu.tsx').then((m) => ({ default: m.OptionsMenu })),
);

/** A heading that opens and closes what is below it. */
export function SidebarPart({ label, isOpen, onToggle, tools, children }: {
  readonly label: string;
  readonly isOpen: boolean;
  readonly onToggle: () => void;
  readonly tools?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <section className="gv-side-part" aria-label={label}>
      <div className="gv-recent-header">
        <button type="button" className="gv-recent-label" aria-expanded={isOpen} onClick={onToggle}>
          {label}
          <ChevronDown size={12} aria-hidden="true" />
        </button>
        {tools && <div className="gv-row" style={{ gap: 2 }}>{tools}</div>}
      </div>
      {isOpen && children}
    </section>
  );
}

/** Chats, the first ones at once and more when their end is scrolled to. */
export function ChatRows({ chats, rowOf }: {
  readonly chats: readonly SessionRecord[];
  readonly rowOf: (chat: SessionRecord) => ReactNode;
}) {
  const [drawn, setDrawn] = useState(LIST_PAGE_ROWS);
  return (
    <>
      {chats.slice(0, drawn).map(rowOf)}
      <LoadMore shown={drawn} hasMore={drawn < chats.length} onMore={() => setDrawn((n) => n + LIST_PAGE_ROWS)} />
    </>
  );
}

/** The chats of a project that aren't archived: those that are pinned, then the newest. */
function ProjectChats({ project, sessions, pinnedSet, archivedSet, rowOf }: {
  readonly project: ProjectRecord;
  readonly sessions: readonly SessionRecord[];
  readonly pinnedSet: ReadonlySet<string>;
  readonly archivedSet: ReadonlySet<string>;
  readonly rowOf: (chat: SessionRecord) => ReactNode;
}) {
  const chats = useMemo(() => sessions
    .filter(({ id, projectId }) => projectId === project.id && !archivedSet.has(id))
    .sort((a, b) => Number(pinnedSet.has(b.id)) - Number(pinnedSet.has(a.id)) || b.updatedAt - a.updatedAt), [sessions, project.id, pinnedSet, archivedSet]);
  return (
    <div className="gv-project-chats" role="group" aria-label={`Chats in ${project.name}`}>
      {chats.length === 0 ? <div className="gv-project-empty">No chats yet</div> : <ChatRows chats={chats} rowOf={rowOf} />}
    </div>
  );
}

export function ProjectFolder({ project, isOpen, isTarget, onToggle, onNewChat, onMenu, ...chats }: {
  readonly project: ProjectRecord;
  readonly isOpen: boolean;
  /** A chat of another project is held over it. */
  readonly isTarget: boolean;
  readonly onToggle: () => void;
  readonly onNewChat: () => void;
  readonly onMenu: ((button: HTMLElement) => void) | undefined;
  readonly sessions: readonly SessionRecord[];
  readonly pinnedSet: ReadonlySet<string>;
  readonly archivedSet: ReadonlySet<string>;
  readonly rowOf: (chat: SessionRecord) => ReactNode;
}) {
  const Icon = isOpen ? FolderOpen : Folder;
  return (
    <div className={`gv-project ${isTarget ? 'target' : ''}`} {...{ [PLACE_ATTRIBUTE]: project.id }}>
      <div className="gv-project-head">
        <button type="button" className="gv-nav-item" title={project.path} aria-expanded={isOpen} onClick={onToggle}>
          <span className="gv-row" style={{ minWidth: 0 }}><Icon size={15} style={{ flex: 'none' }} /> <span className="gv-truncate">{project.name}</span></span>
        </button>
        {onMenu && (
          <button type="button" className="gv-icon-btn" title={`More for ${project.name}`} aria-label={`More for ${project.name}`} aria-haspopup="dialog" onClick={(e) => onMenu(e.currentTarget)}>
            <Ellipsis size={13} />
          </button>
        )}
        <button type="button" className="gv-icon-btn" title={`New chat in ${project.name}`} aria-label={`New chat in ${project.name}`} onClick={onNewChat}>
          <Plus size={13} />
        </button>
      </div>
      {isOpen && <ProjectChats project={project} {...chats} />}
    </div>
  );
}

/** The field for the folder of a new project. A folder that isn't there is only made with a button of its own. */
export function NewProject({ path, takesFocus, projects, connectionId, callRpc, onChange, onAdded, onClose, onNotify }: {
  readonly path: string;
  readonly takesFocus: boolean;
  readonly projects: readonly ProjectRecord[];
  readonly connectionId: string;
  readonly callRpc: ProgramRpcCall;
  readonly onChange: (path: string) => void;
  readonly onAdded: (projectId: string) => void;
  readonly onClose: () => void;
  readonly onNotify: (message: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const [missing, setMissing] = useState<{ readonly path: string; readonly why: string }>();
  const typed = path.trim();
  const now = useRef({ connectionId, typed });
  now.current = { connectionId, typed };

  const add = async (createFolder?: true): Promise<void> => {
    if (!typed) return;
    const isSameConnection = (): boolean => now.current.connectionId === connectionId;
    setMissing(undefined);
    try {
      const { id } = await addProject(callRpc, typed, createFolder);
      if (!isSameConnection()) return;
      if (now.current.typed === typed) onChange('');
      onNotify(projects.some((project) => project.id === id) ? 'This project is in the list already.' : 'The project was added.', 'success');
      onAdded(id);
    } catch (err) {
      if (!isSameConnection() || isStepUpCancelledError(err)) return;
      if (isRefused(err, 'NO_FOLDER')) setMissing({ path: typed, why: errMsg(err) });
      else onNotify(errMsg(err), 'error');
    }
  };

  return (
    <>
      <form className="gv-new-project" onSubmit={(e) => { e.preventDefault(); void add(); }}>
        <input
          className="gv-input"
          autoFocus={takesFocus}
          placeholder="Folder of a project"
          aria-label="Folder of a project"
          value={path}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== 'Escape' || !takesFocus) return;
            e.stopPropagation();
            onClose();
          }}
        />
        <button type="submit" className="gv-btn">Add</button>
      </form>
      {missing?.path === typed && (
        <div className="gv-new-project" role="alert" style={{ flexWrap: 'wrap' }}>
          <span className="gv-text-danger" style={{ flexBasis: '100%', fontSize: 12, overflowWrap: 'anywhere' }}>{missing.why}</span>
          <button type="button" className="gv-btn" onClick={() => void add(true)}>Create Folder</button>
        </div>
      )}
    </>
  );
}

/** What can be done with a project besides opening it. */
export function ProjectMenu({ project, anchor, callRpc, onNotify, onClose }: {
  readonly project: ProjectRecord;
  readonly anchor: HTMLElement;
  readonly callRpc: ProgramRpcCall;
  readonly onNotify: (message: string, tone?: 'info' | 'success' | 'error') => void;
  readonly onClose: () => void;
}) {
  return (
    <Suspense fallback={null}>
      <OptionsMenu title={project.name} anchor={anchor} onClose={onClose}>
        <button
          type="button"
          className="gv-option-row"
          onClick={() => {
            onClose();
            unlistProject(callRpc, project).then(
              (said) => onNotify(said, 'success'),
              (err: unknown) => { if (!isStepUpCancelledError(err)) onNotify(errMsg(err), 'error'); },
            );
          }}
        >
          <ListX size={15} style={{ flex: 'none' }} />
          <span className="gv-option-text">
            <span>Take It Off the List</span>
            <small className="gv-muted">{ABOUT_UNLISTING}</small>
          </span>
        </button>
      </OptionsMenu>
    </Suspense>
  );
}

/** The projects to choose one from, for a finger and for the keyboard, which can't carry a chat to its folder. */
export function MoveChatMenu({ chat, projects, anchor, onMove, onClose }: {
  readonly chat: SessionRecord;
  readonly projects: readonly ProjectRecord[];
  readonly anchor: HTMLElement;
  readonly onMove: (projectId: string) => void;
  readonly onClose: () => void;
}) {
  return (
    <Suspense fallback={null}>
      <OptionsMenu title="Move to a project" anchor={anchor} onClose={onClose}>
        {projects.map(({ id, name, path }) => {
          const isHere = id === chat.projectId;
          return (
            <button
              key={id}
              type="button"
              className={`gv-option-row ${isHere ? 'blocked' : ''}`}
              disabled={isHere}
              onClick={() => {
                onClose();
                onMove(id);
              }}
            >
              {isHere ? <FolderOpen size={15} style={{ flex: 'none' }} /> : <Folder size={15} style={{ flex: 'none' }} />}
              <span className="gv-option-text">
                <span>{name}{isHere && <span className="gv-muted"> · the chat is here</span>}</span>
                <small className="gv-muted">{path}</small>
              </span>
            </button>
          );
        })}
      </OptionsMenu>
    </Suspense>
  );
}
