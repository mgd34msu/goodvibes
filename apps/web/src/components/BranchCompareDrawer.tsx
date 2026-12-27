import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { GitBranch, RefreshCw, X } from 'lucide-react';
import { computeLineDiff, whyNotDone, type GoodVibesClient } from '@goodvibes/client-runtime';
import type { MessageRecord, SessionRecord } from '@goodvibes/contracts';
import { shownMessage } from '@goodvibes/contracts/message-files';
import { isPasskeyMissing } from '../lib/asking-in-turn.ts';
import { collectBranchLineage } from '../lib/branch-lineage.ts';
import { listChangedFiles, withAllLines, type ChangedFile, type GitChanges } from '../lib/changed-files.ts';
import { renderInModalPortal, useModalFocusTrap, useModalPortalTarget } from '../lib/modal-portal.ts';
import { lastActedAt, usePlaceState } from '../lib/page-place.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { unwrapStepUpRawClient } from '../lib/step-up-rpc.ts';
import { LIST_PAGE_ROWS, useStableCallback } from '../lib/use-paged-list.ts';
import { DiffFileCard } from './DiffFileCard.tsx';
import { ListEnd } from './ListEnd.tsx';

export { collectBranchLineage };
export const DEFAULT_VISIBLE_DIFF_ROWS = 800;
const SPEAKERS = { user: 'You', assistant: 'Agent', system: 'System' };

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
  readonly activeSession?: SessionRecord | undefined;
  readonly activeMessages?: readonly MessageRecord[] | undefined;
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
    activeSession,
    activeMessages = [],
    branchSiblings = [],
    onSelectSession,
    onNotify,
  } = props;

  const [mode, setMode] = usePlaceState<'chat' | 'git'>(`compare.${initialMode}`, initialMode);
  const [targetSessionId, setTargetSessionId] = usePlaceState(`compare.${initialMode}.with`, '');
  const [targetMessages, setTargetMessages] = useState<MessageRecord[]>([]);
  const [loadingChat, setLoadingChat] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);
  const [chatRefreshNonce, setChatRefreshNonce] = useState(0);
  const [showAllDiffRows, setShowAllDiffRows] = useState(false);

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
      setShowAllDiffRows(false);
      setTargetSessionId('');
      setTargetMessages([]);
      setLoadingChat(false);
      setChatError(null);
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

  // Reset mode & expanded diff ONLY when the drawer transitions closed -> open or when the active session changes
  // (never on background `state.sessions` stream updates that create new `otherSiblings` array references).
  useEffect(() => {
    const opening = open && !wasOpenRef.current;
    const sessionChanged = prevSessionIdRef.current !== undefined && prevSessionIdRef.current !== activeSession?.id;
    wasOpenRef.current = open;
    prevSessionIdRef.current = activeSession?.id;
    if (!open) return;
    if (opening || sessionChanged) {
      setMode(initialMode);
      setShowAllDiffRows(false);
    }
  }, [open, initialMode, activeSession?.id]);

  // Keep selected comparison target valid as sibling sessions arrive/change without touching `mode` or `showAllDiffRows`
  useEffect(() => {
    const [first] = otherSiblings;
    if (!open || !first) return;
    setTargetSessionId((prev) => (otherSiblings.some((b) => b.id === prev) ? prev : first.id));
  }, [open, otherSiblings]);

  // Escape dismissal is routed centrally via `useModalFocusTrap({ onEscape: onClose })`

  useEffect(() => {
    if (!open || mode !== 'chat' || !client || !targetSessionId) {
      setTargetMessages([]);
      setLoadingChat(false);
      setChatError(null);
      return undefined;
    }
    const reqClient = client;
    let cancelled = false;
    setShowAllDiffRows(false);
    setTargetMessages([]);
    setChatError(null);
    setLoadingChat(true);
    void askerOf(reqClient)
      .call<{ messages: MessageRecord[] }>('session.detail', { sessionId: targetSessionId, filesUpTo: 0 })
      .then((res) => {
        if (!cancelled && activeClientRef.current === reqClient) {
          setTargetMessages(res.messages ?? []);
          setChatError(null);
        }
      })
      .catch((err) => {
        if (!cancelled && activeClientRef.current === reqClient) {
          setTargetMessages([]);
          const msg = problemOf(err);
          setChatError(msg);
          if (!isPasskeyMissing(err)) onNotify(msg, 'error');
        }
      })
      .finally(() => {
        if (!cancelled && activeClientRef.current === reqClient) {
          setLoadingChat(false);
        }
      });
    return () => {
      cancelled = true;
      setLoadingChat(false);
    };
  }, [open, mode, client, targetSessionId, chatRefreshNonce, onNotify]);

  const loadGitBranches = useCallback(async (): Promise<void> => {
    const reqClient = client;
    if (!reqClient || !activeCwd || activeClientRef.current !== reqClient) return;
    const gen = ++gitBranchesGenRef.current;
    setLoadingGit(true);
    try {
      const res = await askerOf(reqClient).call<{ current: string; branches: string[] }>('git.branches', { cwd: activeCwd });
      if (!mountedRef.current || gitBranchesGenRef.current !== gen || activeClientRef.current !== reqClient) return;
      const list = res.branches ?? [];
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

  const chatDiff = useMemo(() => {
    if (loadingChat || chatError !== null || otherSiblings.length === 0 || !targetSessionId) {
      return { rows: [], additions: 0, deletions: 0, truncated: false };
    }
    const format = (msgs: readonly MessageRecord[]): string =>
      msgs.map((m) => `${SPEAKERS[m.role]}: ${shownMessage(m)}`).join('\n\n');
    return computeLineDiff(format(activeMessages), format(targetMessages));
  }, [activeMessages, targetMessages, loadingChat, chatError, otherSiblings.length, targetSessionId]);

  const visibleChatRows = useMemo(
    () => (showAllDiffRows ? chatDiff.rows : chatDiff.rows.slice(0, DEFAULT_VISIBLE_DIFF_ROWS)),
    [chatDiff.rows, showAllDiffRows],
  );
  const hiddenRowCount = Math.max(0, chatDiff.rows.length - visibleChatRows.length);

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
                onClick={() => setMode('chat')}
              >
                Chats
              </button>
            )}
            <button
              type="button"
              className={`gv-btn ${mode === 'git' ? 'gv-btn-accent' : ''}`}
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
          otherSiblings.length === 0 ? (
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
                    value={targetSessionId}
                    onChange={(e) => setTargetSessionId(e.target.value)}
                  >
                    {otherSiblings.map((b) => (
                      <option key={b.id} value={b.id}>{b.title}</option>
                    ))}
                  </select>
                  {targetSessionId && onSelectSession && (
                    <button
                      type="button"
                      className="gv-btn"
                      onClick={() => { onSelectSession(targetSessionId); onClose(); }}
                    >
                      Open This Chat
                    </button>
                  )}
                </div>
              </div>
              {!loadingChat && chatError === null && (
                <div className="gv-row" style={{ fontSize: 12 }}>
                  <span className="gv-text-success">+{chatDiff.additions} lines</span>
                  <span className="gv-text-danger">-{chatDiff.deletions} lines</span>
                  {chatDiff.truncated && <span className="gv-muted">The chats are too long to match line by line: all between the first and the last difference is shown as changed.</span>}
                </div>
              )}
              <div className="gv-branch-diff-scroll">
                {loadingChat ? (
                  <div className="gv-muted" style={{ padding: 12 }}>Loading the other chat…</div>
                ) : chatError !== null ? (
                  <div className="gv-banner-warn gv-row-between" role="alert" style={{ margin: 8 }}>
                    <span>{whyNotDone('The other chat could not be loaded', chatError)}</span>
                    <button type="button" className="gv-btn" onClick={() => setChatRefreshNonce((n) => n + 1)}>
                      <RefreshCw size={12} /> Retry
                    </button>
                  </div>
                ) : chatDiff.rows.length === 0 ? (
                  <div className="gv-muted" style={{ padding: 12 }}>Both chats say the same.</div>
                ) : (
                  <>
                    {visibleChatRows.map((row, idx) => (
                      <div key={idx} className={`gv-diff-line ${row.kind === 'add' ? 'add' : row.kind === 'del' ? 'del' : ''}`}>
                        {row.kind === 'add' ? '+ ' : row.kind === 'del' ? '- ' : '  '}
                        {row.text || ' '}
                      </div>
                    ))}
                    {hiddenRowCount > 0 && (
                      <div className="gv-row-between" style={{ padding: 10, borderTop: '1px solid var(--border)' }}>
                        <span className="gv-muted">
                          The first {visibleChatRows.length.toLocaleString()} of {chatDiff.rows.length.toLocaleString()} lines
                        </span>
                        <button type="button" className="gv-btn" onClick={() => setShowAllDiffRows(true)}>
                          Show the other {hiddenRowCount.toLocaleString()}
                        </button>
                      </div>
                    )}
                  </>
                )}
              </div>
            </>
          )
        ) : (
          <>
            <div className="gv-row-wrap">
              <select className="gv-select" aria-label="From this branch" value={baseRef} onChange={(e) => setBaseRef(e.target.value)}>
                {gitBranches.map((b) => <option key={b} value={b}>From: {b}{b === currentGitBranch ? ' (checked out)' : ''}</option>)}
              </select>
              <span className="gv-muted">→</span>
              <select className="gv-select" aria-label="To this branch" value={targetRef} onChange={(e) => setTargetRef(e.target.value)}>
                {gitBranches.map((b) => <option key={b} value={b}>To: {b}{b === currentGitBranch ? ' (checked out)' : ''}</option>)}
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
                <div className="gv-muted"><code>{targetRef}</code> has no changes that <code>{baseRef}</code> doesn't have.</div>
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
                  <ListEnd shown={drawnFiles} hasMore={drawnFiles < gitDiff.files.length} onMore={() => setDrawnFiles((n) => n + LIST_PAGE_ROWS)} />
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
