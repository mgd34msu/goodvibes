import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { Download, Search, Trash2, X } from 'lucide-react';
import {
  additionalFoldersText,
  ConversationList,
  conversationTitle,
  lastUsedText,
  type ConversationListView,
  type ConversationRow,
  type GoodVibesClient,
} from '@goodvibes/client-runtime';
import type { ProjectRecord } from '@goodvibes/contracts';
import { renderInModalPortal, useModalFocusTrap, useModalPortalTarget } from '../lib/modal-portal.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';
import { useStableCallback } from '../lib/use-paged-list.ts';
import { ListEnd } from './ListEnd.tsx';
import { ConfirmDialog } from './Overlays.tsx';

/** What the list shows first: the folder of a project, else all; one program, else all. */
export interface ImportStart {
  readonly projectId?: string | undefined;
  readonly program?: string | undefined;
}

const NOTHING_YET: ConversationListView = { rows: [], programs: [], isAsking: true, isAnswered: false, hasMore: false };
const plural = (count: number): string => `${count} ${count === 1 ? 'conversation' : 'conversations'}`;
const canImport = (row: ConversationRow): boolean => !row.sessionId && !row.isFolderGone;

/** The conversations the other programs have, to import some and go on in them. */
export function ImportConversations(props: {
  readonly client: GoodVibesClient;
  readonly projects: readonly ProjectRecord[];
  readonly start: ImportStart;
  readonly onClose: () => void;
  readonly onOpenSession: (sessionId: string) => void;
  readonly onNotify: (message: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const { client, projects, start, onClose, onOpenSession, onNotify } = props;
  const [view, setView] = useState(NOTHING_YET);
  const [projectId, setProjectId] = useState(start.projectId);
  const [program, setProgram] = useState(start.program);
  const [search, setSearch] = useState('');
  const [picked, setPicked] = useState<ReadonlyMap<string, ConversationRow>>(new Map());
  const [importing, setImporting] = useState<ReadonlySet<string>>(new Set());
  const [failures, setFailures] = useState<ReadonlyMap<string, string>>(new Map());
  const [deleting, setDeleting] = useState<ConversationRow | undefined>(undefined);
  const isOpen = useRef(true);

  const list = useMemo(
    () => new ConversationList((method, params, options) => client.call(method, params, options), setView),
    [client],
  );
  useEffect(() => {
    isOpen.current = true;
    return () => {
      isOpen.current = false;
      list.close();
    };
  }, [list]);
  const cwd = projects.find(({ id }) => id === projectId)?.path;
  useEffect(() => list.show({ cwd, program, search }), [list, cwd, program, search]);

  const portalTarget = useModalPortalTarget();
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useModalFocusTrap({ open: true, backdropRef, dialogRef, portalTarget, layer: 'default', onEscape: onClose });

  const importRows = async (rows: readonly ConversationRow[], opens: boolean): Promise<void> => {
    const keys = new Set(rows.map(({ key }) => key));
    setImporting((known) => new Set([...known, ...keys]));
    setFailures((known) => new Map([...known].filter(([key]) => !keys.has(key))));
    setPicked((known) => new Map([...known].filter(([key]) => !keys.has(key))));
    // It goes on when this screen is closed.
    const { imported, failed } = await list.import(rows);
    setImporting((known) => new Set([...known].filter((key) => !keys.has(key))));
    setFailures((known) => new Map([...known, ...failed.map(({ row, reason }) => [row.key, reason] as const)]));
    const [first] = imported;
    if (opens && first && isOpen.current) {
      onOpenSession(first.sessionId);
      return;
    }
    if (failed.length === 0) onNotify(`Imported ${plural(imported.length)}`, 'success');
    else if (failed.length === 1 && rows.length === 1) onNotify(`"${conversationTitle(failed[0]!.row)}" could not be imported: ${failed[0]!.reason}`, 'error');
    else onNotify(`Imported ${imported.length} of ${rows.length}. The list says why the others failed.`, 'error');
  };

  const press = useStableCallback((row: ConversationRow) => {
    if (row.sessionId) onOpenSession(row.sessionId);
    else if (canImport(row)) void importRows([row], true);
  });
  const pick = useStableCallback((row: ConversationRow, isPicked: boolean) => {
    setPicked((known) => {
      const next = new Map(known);
      if (isPicked) next.set(row.key, row);
      else next.delete(row.key);
      return next;
    });
  });
  const askToDelete = useStableCallback((row: ConversationRow) => setDeleting(row));

  const remove = async (row: ConversationRow): Promise<void> => {
    setDeleting(undefined);
    try {
      await list.delete(row);
      setPicked((known) => new Map([...known].filter(([key]) => key !== row.key)));
      onNotify(`Deleted "${conversationTitle(row)}" in ${row.source.name}`, 'info');
    } catch (err) {
      if (!isStepUpCancelledError(err)) onNotify(errMsg(err), 'error');
    }
  };

  const { rows, programs, hasMore } = view;
  const asking = programs.filter(({ isAsking }) => isAsking).map(({ name }) => name);
  const missing = programs.filter(({ isNotInstalled }) => isNotInstalled).map(({ name }) => name);
  const pickable = rows.filter((row) => canImport(row) && !importing.has(row.key));
  const isAllPicked = pickable.length > 0 && pickable.every(({ key }) => picked.has(key));

  return renderInModalPortal(
    <div ref={backdropRef} className="gv-modal-backdrop gv-import-backdrop" onClick={onClose}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="gv-modal gv-import-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Import conversations"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="gv-row-between">
          <h3><Download size={16} /> Import conversations</h3>
          <button type="button" className="gv-icon-btn" aria-label="Close" onClick={onClose}><X size={16} /></button>
        </div>

        <div className="gv-import-choices">
          <label className="gv-import-search">
            <Search size={14} aria-hidden="true" />
            <input
              className="gv-palette-input"
              type="search"
              aria-label="Search titles and folders"
              placeholder="Search titles and folders"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </label>
          <select className="gv-select" aria-label="Folder" value={projectId ?? ''} onChange={(e) => setProjectId(e.target.value || undefined)}>
            <option value="">All folders</option>
            {projects.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select>
          <select className="gv-select" aria-label="Program" value={program ?? ''} onChange={(e) => setProgram(e.target.value || undefined)}>
            <option value="">All programs</option>
            {programs.map(({ key, name }) => <option key={key} value={key}>{name}</option>)}
          </select>
        </div>

        {view.problem && (
          <div className="gv-row-between gv-import-problem" role="status">
            <span>{view.problem}</span>
            <button type="button" className="gv-btn" onClick={() => list.again()}>Try again</button>
          </div>
        )}
        {programs.map(({ key, problem }) => problem && (
          <div key={key} className="gv-row-between gv-import-problem" role="status">
            <span>{problem}</span>
            <button type="button" className="gv-btn" onClick={() => list.again(key)}>Try again</button>
          </div>
        ))}
        {missing.length > 0 && <div className="gv-muted gv-import-missing">Not installed: {missing.join(', ')}</div>}

        <div className="gv-import-list">
          {rows.map((row) => (
            <ImportRow
              key={row.key}
              row={row}
              isPicked={picked.has(row.key)}
              isImporting={importing.has(row.key)}
              failure={failures.get(row.key)}
              onPress={press}
              onPick={pick}
              onDelete={askToDelete}
            />
          ))}
          {view.isAsking && (
            <div className="gv-muted gv-import-note" role="status">
              {asking.length > 0 ? `Asking ${asking.join(', ')}…` : 'Asking the programs…'}
            </div>
          )}
          {!view.isAsking && rows.length === 0 && view.isAnswered && (
            <div className="gv-muted gv-import-note">
              {search.trim() ? 'No conversation fits this search.' : projectId ? 'No conversations in this folder.' : 'No conversations.'}
              {projectId && (
                <button type="button" className="gv-btn" onClick={() => setProjectId(undefined)}>Look in all folders</button>
              )}
            </div>
          )}
          {!view.isAsking && <ListEnd shown={rows.length} hasMore={hasMore} onMore={() => list.more()} />}
        </div>

        {(pickable.length > 0 || picked.size > 0) && (
          <div className="gv-row-between gv-import-foot">
            <label className="gv-check-label">
              <input
                type="checkbox"
                checked={isAllPicked}
                onChange={() => setPicked(isAllPicked ? new Map() : new Map([...picked, ...pickable.map((row) => [row.key, row] as const)]))}
              />
              {picked.size > 0 ? `${picked.size} selected` : 'Select all shown'}
            </label>
            <button
              type="button"
              className="gv-btn gv-btn-accent"
              disabled={picked.size === 0}
              onClick={() => void importRows([...picked.values()], false)}
            >
              {picked.size > 0 ? `Import ${picked.size}` : 'Import'}
            </button>
          </div>
        )}

        {deleting && (
          <ConfirmDialog
            open
            title={`Delete in ${deleting.source.name}?`}
            message={`${deleting.source.name} deletes "${conversationTitle(deleting)}" for good.`}
            confirmLabel="Delete"
            danger
            onCancel={() => setDeleting(undefined)}
            onConfirm={() => void remove(deleting)}
          />
        )}
      </div>
    </div>,
    portalTarget,
  );
}

const ImportRow = memo(function ImportRow(props: {
  readonly row: ConversationRow;
  readonly isPicked: boolean;
  readonly isImporting: boolean;
  readonly failure: string | undefined;
  readonly onPress: (row: ConversationRow) => void;
  readonly onPick: (row: ConversationRow, isPicked: boolean) => void;
  readonly onDelete: (row: ConversationRow) => void;
}) {
  const { row, isPicked, isImporting, failure, onPress, onPick, onDelete } = props;
  const title = conversationTitle(row);
  const folders = additionalFoldersText(row);
  const isOffered = canImport(row) && !isImporting;
  const note = row.sessionId ? 'Already here'
    : row.isFolderGone ? 'Its folder no longer exists'
      : row.isWithoutHistory ? 'What was said in it cannot be shown here' : undefined;
  return (
    <div className="gv-import-row">
      <label className="gv-import-pick">
        <input
          type="checkbox"
          aria-label={`Select ${title}`}
          checked={isPicked}
          disabled={!isOffered}
          onChange={(e) => onPick(row, e.target.checked)}
        />
      </label>
      <button
        type="button"
        className="gv-import-main"
        disabled={isImporting || (row.isFolderGone && !row.sessionId)}
        onClick={() => onPress(row)}
      >
        <span className="gv-import-text">
          <span className="gv-truncate">{title}</span>
          <span className="gv-import-about gv-muted">
            <span>{row.source.name}</span>
            {row.lastUsedAt !== undefined && <span title={new Date(row.lastUsedAt).toLocaleString()}>{lastUsedText(row.lastUsedAt)}</span>}
            <span className="gv-truncate gv-import-folder" title={row.cwd}><bdi>{row.cwd}</bdi></span>
          </span>
          {folders && <span className="gv-import-about gv-muted">{folders}</span>}
          {note && <span className="gv-import-about gv-muted">{note}</span>}
          {failure && <span className="gv-import-about gv-text-danger">Not imported: {failure}</span>}
        </span>
        {(isImporting || row.sessionId || !row.isFolderGone) && (
          <span className="gv-import-action">{isImporting ? 'Importing…' : row.sessionId ? 'Open' : 'Import'}</span>
        )}
      </button>
      {row.canDelete && !row.sessionId && (
        <button type="button" className="gv-icon-btn" title={`Delete in ${row.source.name}`} aria-label={`Delete ${title} in ${row.source.name}`} disabled={isImporting} onClick={() => onDelete(row)}>
          <Trash2 size={14} />
        </button>
      )}
    </div>
  );
});
