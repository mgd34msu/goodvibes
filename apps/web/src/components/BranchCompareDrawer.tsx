import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { GitBranch, RefreshCw, X } from 'lucide-react';
import { branchName, type GoodVibesClient } from '@goodvibes/client-runtime';
import type { SessionRecord } from '@goodvibes/contracts';
import { isPasskeyMissing } from '../lib/sequential-passkey.ts';
import { listChangedFiles, withAllLines, type ChangedFile, type GitChanges } from '../lib/changed-files.ts';
import type { ClientStore } from '../lib/client-store.ts';
import { renderInModalPortal, useModalFocusTrap, useModalPortalTarget } from '../lib/modal-portal.ts';
import { lastActedAt, usePlaceState } from '../lib/page-state.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { unwrapStepUpRawClient } from '../lib/step-up-rpc.ts';
import { LIST_PAGE_ROWS, useStableCallback } from '../lib/use-paged-list.ts';
import { ComparedChats } from './ComparedChats.tsx';
import { DiffFileCard } from './DiffFileCard.tsx';
import { LoadMore } from './LoadMore.tsx';

/** The files that differ between two branches, and which ones these are. */
interface BranchDiff {
  readonly cwd: string;
  readonly baseRef: string;
  readonly targetRef: string;
  readonly files: readonly ChangedFile[];
}
const NO_DIFF: BranchDiff = { cwd: '', baseRef: '', targetRef: '', files: [] };

/** Where it was open when the app was loaded again, it doesn't ask for the passkey before somebody does something. */
const askerOf = (client: GoodVibesClient): GoodVibesClient => (lastActedAt() > 0 ? client : unwrapStepUpRawClient(client));
const problemOf = (err: unknown): string => (isPasskeyMissing(err) ? 'Over this connection, it is only shown with your passkey.' : errMsg(err));

export function BranchCompareDrawer(props: {
  readonly open: boolean;
  readonly initialMode?: 'chat' | 'git' | undefined;
  readonly onClose: () => void;
  readonly client: GoodVibesClient | null;
  readonly activeCwd: string;
  /** With a chat, which can be compared with its branches: where the messages of both are. */
  readonly store?: ClientStore | undefined;
  readonly activeSession?: SessionRecord | undefined;
  readonly branchSiblings?: readonly SessionRecord[] | undefined;
  readonly onSelectSession?: ((sessionId: string) => void) | undefined;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const {
    open,
    initialMode = 'chat',
    onClose,
    client,
    activeCwd,
    store,
    activeSession,
    branchSiblings = [],
    onSelectSession,
    onNotify,
  } = props;

  const [mode, setMode] = usePlaceState<'chat' | 'git'>(`compare.${initialMode}`, initialMode);
  const [chosenId, setChosenId] = usePlaceState(`compare.${initialMode}.with`, '');

  const [gitBranches, setGitBranches] = useState<string[]>([]);
  const [currentGitBranch, setCurrentGitBranch] = useState('');
  const [baseRef, setBaseRef] = usePlaceState(`compare.${initialMode}.from`, '');
  const [targetRef, setTargetRef] = usePlaceState(`compare.${initialMode}.to`, '');
  const [gitDiff, setGitDiff] = useState<BranchDiff>(NO_DIFF);
  const [gitError, setGitError] = useState('');
  const [collapsedFiles, setCollapsedFiles] = usePlaceState<Readonly<Record<string, boolean>>>(`compare.${initialMode}.closedFiles`, {});
  const [drawnFiles, setDrawnFiles] = useState(LIST_PAGE_ROWS);
  const [loadingGit, setLoadingGit] = useState(false);
  const [diffRefreshNonce, setDiffRefreshNonce] = useState(0);
  const portalTarget = useModalPortalTarget();
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useModalFocusTrap({ open, backdropRef, dialogRef, portalTarget, layer: 'default', onEscape: onClose });

  const gitBranchesGenRef = useRef(0);
  const mountedRef = useRef(true);
  const activeClientRef = useRef<GoodVibesClient | null>(client);
  activeClientRef.current = client;
  const prevClientRef = useRef<GoodVibesClient | null>(client);
  const wasOpenRef = useRef(open);
  const prevCwdRef = useRef(activeCwd);
  const prevSessionIdRef = useRef<string | undefined>(activeSession?.id);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      gitBranchesGenRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (prevClientRef.current !== client) {
      const isFirst = !prevClientRef.current;
      prevClientRef.current = client;
      gitBranchesGenRef.current += 1;
      if (isFirst) return;
      setMode(initialMode);
      setChosenId('');
      setGitBranches([]);
      setCurrentGitBranch('');
      setBaseRef('');
      setTargetRef('');
      setGitDiff(NO_DIFF);
      setGitError('');
      setLoadingGit(false);
    }
  }, [client, initialMode]);

  const otherSiblings = useMemo(
    () => branchSiblings.filter((b) => b.id !== activeSession?.id),
    [branchSiblings, activeSession?.id],
  );
  const other = otherSiblings.find(({ id }) => id === chosenId) ?? otherSiblings[0];
  const otherId = other?.id;
  // The first one is another one as soon as something is written elsewhere: the one that is shown stays
  useEffect(() => {
    if (open && otherId !== undefined) setChosenId(otherId);
  }, [open, otherId]);

  // Reset mode ONLY when the drawer transitions closed -> open or when the active session changes
  // (never on background `state.sessions` stream updates that create new `otherSiblings` array references).
  useEffect(() => {
    const opening = open && !wasOpenRef.current;
    const sessionChanged = prevSessionIdRef.current !== undefined && prevSessionIdRef.current !== activeSession?.id;
    wasOpenRef.current = open;
    prevSessionIdRef.current = activeSession?.id;
    if (!open) return;
    if (opening || sessionChanged) setMode(initialMode);
  }, [open, initialMode, activeSession?.id]);

  // Escape dismissal is routed centrally via `useModalFocusTrap({ onEscape: onClose })`

  const loadGitBranches = useCallback(async (): Promise<void> => {
    const reqClient = client;
    if (!reqClient || !activeCwd || activeClientRef.current !== reqClient) return;
    const gen = ++gitBranchesGenRef.current;
    setLoadingGit(true);
    try {
      const res = await askerOf(reqClient).call<{ current: string; branches: string[] }>('git.branches', { cwd: activeCwd });
      if (!mountedRef.current || gitBranchesGenRef.current !== gen || activeClientRef.current !== reqClient) return;
      const branches = res.branches ?? [];
      // Without a branch that is checked out it is the commit that is compared.
      const list = res.current && !branches.includes(res.current) ? [res.current, ...branches] : branches;
      setGitBranches(list);
      const current = res.current || list[0] || 'HEAD';
      setCurrentGitBranch(current);
      const fallbackBase = list.find((b) => b !== current) ?? current;
      setBaseRef((prev) => (prev && list.includes(prev) ? prev : fallbackBase));
      setTargetRef((prev) => (prev && list.includes(prev) ? prev : current));
      setDiffRefreshNonce((n) => n + 1);
    } catch (err) {
      if (mountedRef.current && gitBranchesGenRef.current === gen && activeClientRef.current === reqClient) {
        setGitError(problemOf(err));
        if (!isPasskeyMissing(err)) onNotify(errMsg(err), 'error');
      }
    } finally {
      if (mountedRef.current && gitBranchesGenRef.current === gen && activeClientRef.current === reqClient) {
        setLoadingGit(false);
      }
    }
  }, [client, activeCwd, onNotify]);

  useEffect(() => {
    if (prevCwdRef.current !== activeCwd) {
      prevCwdRef.current = activeCwd;
      setBaseRef('');
      setTargetRef('');
    }
    setGitDiff(NO_DIFF);
    setGitError('');
    if (open && mode === 'git') {
      void loadGitBranches();
    } else {
      setLoadingGit(false);
    }
    return () => {
      gitBranchesGenRef.current += 1;
      setLoadingGit(false);
    };
  }, [open, mode, activeCwd, loadGitBranches]);

  useEffect(() => {
    // Not before the branches are read: one that was chosen on the page before can be gone.
    if (!open || mode !== 'git' || !client || !activeCwd || !baseRef || !targetRef || diffRefreshNonce === 0) {
      return undefined;
    }
    const reqClient = client;
    let cancelled = false;
    setLoadingGit(true);
    setGitError('');
    void askerOf(reqClient)
      .call<GitChanges>('git.diff', { cwd: activeCwd, baseRef, targetRef })
      .then((res) => {
        if (cancelled || activeClientRef.current !== reqClient) return;
        setGitDiff({ cwd: activeCwd, baseRef, targetRef, files: listChangedFiles(res, [], 'head') });
        setDrawnFiles(LIST_PAGE_ROWS);
      })
      .catch((err) => {
        if (!cancelled && activeClientRef.current === reqClient) {
          setGitDiff(NO_DIFF);
          setGitError(problemOf(err));
        }
      })
      .finally(() => {
        if (!cancelled && activeClientRef.current === reqClient) setLoadingGit(false);
      });
    return () => {
      cancelled = true;
      setLoadingGit(false);
    };
  }, [open, mode, client, activeCwd, baseRef, targetRef, diffRefreshNonce, onNotify]);

  const toggleFile = useCallback((path: string): void => setCollapsedFiles((prev) => ({ ...prev, [path]: !prev[path] })), []);
  /** Gets the lines of a file that did not fit in with the others. */
  const loadFile = useStableCallback((path: string): void => {
    const file = gitDiff.files.find((one) => one.path === path);
    if (!client || !file) return;
    const { cwd, baseRef: from, targetRef: to } = gitDiff;
    client.call<GitChanges>('git.diff', { cwd, baseRef: from, targetRef: to, filePath: path, ...(file.oldPath ? { oldPath: file.oldPath } : {}) })
      .then((changes) => {
        const whole = withAllLines(file, changes);
        setGitDiff((prev) => ({ ...prev, files: prev.files.map((one) => (one === file ? whole : one)) }));
      })
      .catch((err: unknown) => onNotify(errMsg(err), 'error'));
  });

  if (!open) return null;

  const optionText = (ref: string): string => `${branchName(ref)}${ref === currentGitBranch && ref !== 'HEAD' ? ' (checked out)' : ''}`;
  const modal = (
    <div ref={backdropRef} className="gv-modal-backdrop" onClick={onClose}>
      <div ref={dialogRef} tabIndex={-1} className="gv-modal gv-branch-drawer" role="dialog" aria-modal="true" aria-label="Compare Branches" onClick={(e) => e.stopPropagation()}>
        <div className="gv-row-between">
          <h3><GitBranch size={16} /> Compare Branches</h3>
          <div className="gv-row">
            {otherSiblings.length > 0 && (
              <button
                type="button"
                className={`gv-btn ${mode === 'chat' ? 'gv-btn-accent' : ''}`}
                aria-pressed={mode === 'chat'}
                onClick={() => setMode('chat')}
              >
                Chats
              </button>
            )}
            <button
              type="button"
              className={`gv-btn ${mode === 'git' ? 'gv-btn-accent' : ''}`}
              aria-pressed={mode === 'git'}
              onClick={() => setMode('git')}
            >
              Git Branches
            </button>
            <button type="button" className="gv-icon-btn" aria-label="Close" onClick={onClose}>
              <X size={16} />
            </button>
          </div>
        </div>

        {mode === 'chat' ? (
          !other ? (
            <div className="gv-muted" style={{ padding: 16 }}>
              This chat has no branches yet. Fork it at a message, and you can compare the two here. <strong>Git Branches</strong> above compares those of the project.
            </div>
          ) : (
            <>
              <div className="gv-row-between">
                <span className="gv-muted" style={{ fontSize: 12 }}>
                  <strong>{activeSession?.title || 'This chat'}</strong> compared with
                </span>
                <div className="gv-row">
                  <select
                    aria-label="Chat to compare with"
                    className="gv-select"
                    value={other.id}
                    onChange={(e) => setChosenId(e.target.value)}
                  >
                    {otherSiblings.map((b) => (
                      <option key={b.id} value={b.id}>{b.title}</option>
                    ))}
                  </select>
                  {onSelectSession && (
                    <button
                      type="button"
                      className="gv-btn"
                      onClick={() => { onSelectSession(other.id); onClose(); }}
                    >
                      Open This Chat
                    </button>
                  )}
                </div>
              </div>
              {store && activeSession && <ComparedChats store={store} chatId={activeSession.id} otherId={other.id} />}
            </>
          )
        ) : (
          <>
            <div className="gv-row-wrap">
              <select className="gv-select" aria-label="From this branch" value={baseRef} onChange={(e) => setBaseRef(e.target.value)}>
                {gitBranches.map((b) => <option key={b} value={b}>From: {optionText(b)}</option>)}
              </select>
              <span className="gv-muted">→</span>
              <select className="gv-select" aria-label="To this branch" value={targetRef} onChange={(e) => setTargetRef(e.target.value)}>
                {gitBranches.map((b) => <option key={b} value={b}>To: {optionText(b)}</option>)}
              </select>
              <button type="button" className="gv-btn" onClick={() => void loadGitBranches()}>
                <RefreshCw size={12} /> Refresh
              </button>
            </div>
            <div className="gv-branch-diff-scroll" style={{ padding: 8 }}>
              {loadingGit ? (
                <div className="gv-muted">Loading the changes…</div>
              ) : gitError ? (
                <div className="gv-banner-warn" role="alert">{gitError}</div>
              ) : gitDiff.files.length === 0 ? (
                <div className="gv-muted">
                  {targetRef === 'HEAD' ? branchName(targetRef, true) : <code>{targetRef}</code>} has no changes that{' '}
                  {baseRef === 'HEAD' ? branchName(baseRef) : <code>{baseRef}</code>} doesn't have.
                </div>
              ) : (
                <div className="gv-dest-stack">
                  <div className="gv-muted">{gitDiff.files.length.toLocaleString()} changed file{gitDiff.files.length === 1 ? '' : 's'}</div>
                  {gitDiff.files.slice(0, drawnFiles).map((file) => (
                    <DiffFileCard
                      key={file.path}
                      file={file}
                      collapsed={Boolean(collapsedFiles[file.path])}
                      isCut={file.isCut}
                      onLoadLines={loadFile}
                      onToggleCollapse={toggleFile}
                    />
                  ))}
                  <LoadMore shown={drawnFiles} hasMore={drawnFiles < gitDiff.files.length} onMore={() => setDrawnFiles((n) => n + LIST_PAGE_ROWS)} />
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
  return renderInModalPortal(modal, portalTarget);
}
