import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { GitBranch, RefreshCw, X } from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import type { MessageRecord, SessionRecord } from '@goodvibes/contracts';
import { parseUnifiedDiff } from '../lib/diff-parser.ts';
import { computeLineDiff } from '../lib/line-diff.ts';
import { isTopmostModal, renderInModalPortal, useModalFocusTrap, useModalPortalTarget } from '../lib/modal-portal.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError } from '../lib/step-up-rpc.ts';

export const DEFAULT_VISIBLE_DIFF_ROWS = 800;

/**
 * Walk full ancestor + descendant lineage for a session so multi-level forks (`A -> B -> C`)
 * and cousins all appear together in the branch switcher & BranchCompareDrawer.
 */
export function collectBranchLineage(
  activeSession: SessionRecord | undefined,
  allSessions: readonly SessionRecord[],
): SessionRecord[] {
  if (!activeSession) return [];
  const byId = new Map<string, SessionRecord>();
  for (const s of allSessions) byId.set(s.id, s);

  // Walk upward to root ancestor (cycle-safe)
  let root = activeSession;
  const visitedAncestors = new Set<string>([root.id]);
  while (root.parentSessionId && !visitedAncestors.has(root.parentSessionId)) {
    const parent = byId.get(root.parentSessionId);
    if (!parent) break;
    visitedAncestors.add(parent.id);
    root = parent;
  }

  // BFS downward from root to collect full family tree
  const childrenByParent = new Map<string, SessionRecord[]>();
  for (const s of allSessions) {
    if (!s.parentSessionId) continue;
    const list = childrenByParent.get(s.parentSessionId) ?? [];
    list.push(s);
    childrenByParent.set(s.parentSessionId, list);
  }

  const family: SessionRecord[] = [];
  const seen = new Set<string>();
  const queue: SessionRecord[] = [root];
  while (queue.length > 0) {
    const current = queue.shift()!;
    if (seen.has(current.id)) continue;
    seen.add(current.id);
    family.push(current);
    for (const child of childrenByParent.get(current.id) ?? []) {
      if (!seen.has(child.id)) queue.push(child);
    }
  }
  return family.length > 1 ? family : [];
}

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

  const [mode, setMode] = useState<'chat' | 'git'>(initialMode);
  const [targetSessionId, setTargetSessionId] = useState<string>('');
  const [targetMessages, setTargetMessages] = useState<MessageRecord[]>([]);
  const [loadingChat, setLoadingChat] = useState(false);
  const [chatError, setChatError] = useState<string | null>(null);
  const [chatRefreshNonce, setChatRefreshNonce] = useState(0);
  const [showAllDiffRows, setShowAllDiffRows] = useState(false);

  const [gitBranches, setGitBranches] = useState<string[]>([]);
  const [currentGitBranch, setCurrentGitBranch] = useState('');
  const [baseRef, setBaseRef] = useState('');
  const [targetRef, setTargetRef] = useState('');
  const [gitDiffText, setGitDiffText] = useState('');
  const [loadingGit, setLoadingGit] = useState(false);
  const [diffRefreshNonce, setDiffRefreshNonce] = useState(0);
  const portalTarget = useModalPortalTarget();
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useModalFocusTrap({ open, backdropRef, dialogRef, portalTarget, layer: 'default' });

  const gitBranchesGenRef = useRef(0);
  const mountedRef = useRef(true);
  const activeClientRef = useRef<GoodVibesClient | null>(client);
  activeClientRef.current = client;
  const prevClientRef = useRef<GoodVibesClient | null>(client);
  const wasOpenRef = useRef(false);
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
      prevClientRef.current = client;
      gitBranchesGenRef.current += 1;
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
      setGitDiffText('');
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
    const sessionChanged = prevSessionIdRef.current !== activeSession?.id;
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
    if (!open) return;
    if (otherSiblings.length > 0) {
      setTargetSessionId((prev) =>
        prev && otherSiblings.some((b) => b.id === prev) ? prev : otherSiblings[0]!.id,
      );
    } else {
      setTargetSessionId('');
    }
  }, [open, otherSiblings]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        if (e.defaultPrevented || !isTopmostModal(dialogRef.current)) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, onClose]);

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
    void reqClient
      .call<{ messages: MessageRecord[] }>('session.detail', { sessionId: targetSessionId })
      .then((res) => {
        if (!cancelled && activeClientRef.current === reqClient) {
          setTargetMessages(res.messages ?? []);
          setChatError(null);
        }
      })
      .catch((err) => {
        if (!cancelled && activeClientRef.current === reqClient) {
          setTargetMessages([]);
          const msg = errMsg(err);
          setChatError(msg);
          if (!isStepUpCancelledError(err)) onNotify(msg, 'error');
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
      const res = await reqClient.call<{ current: string; branches: string[] }>('git.branches', { cwd: activeCwd });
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
      if (
        mountedRef.current
        && gitBranchesGenRef.current === gen
        && activeClientRef.current === reqClient
        && !isStepUpCancelledError(err)
      ) {
        onNotify(errMsg(err), 'error');
      }
    } finally {
      if (mountedRef.current && gitBranchesGenRef.current === gen && activeClientRef.current === reqClient) {
        setLoadingGit(false);
      }
    }
  }, [client, activeCwd, onNotify]);

  useEffect(() => {
    setBaseRef('');
    setTargetRef('');
    setGitDiffText('');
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
    if (!open || mode !== 'git' || !client || !activeCwd || !baseRef || !targetRef) {
      return undefined;
    }
    const reqClient = client;
    let cancelled = false;
    setLoadingGit(true);
    void reqClient
      .call<{ diff: string }>('git.diff', { cwd: activeCwd, baseRef, targetRef })
      .then((res) => {
        if (!cancelled && activeClientRef.current === reqClient) setGitDiffText(res.diff ?? '');
      })
      .catch((err) => {
        if (!cancelled && activeClientRef.current === reqClient) {
          setGitDiffText('');
          if (!isStepUpCancelledError(err)) onNotify(errMsg(err), 'error');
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
      msgs.map((m) => `[${m.role.toUpperCase()}] ${m.content}`).join('\n\n');
    return computeLineDiff(format(activeMessages), format(targetMessages));
  }, [activeMessages, targetMessages, loadingChat, chatError, otherSiblings.length, targetSessionId]);

  const visibleChatRows = useMemo(
    () => (showAllDiffRows ? chatDiff.rows : chatDiff.rows.slice(0, DEFAULT_VISIBLE_DIFF_ROWS)),
    [chatDiff.rows, showAllDiffRows],
  );
  const hiddenRowCount = Math.max(0, chatDiff.rows.length - visibleChatRows.length);

  const parsedGitFiles = useMemo(() => parseUnifiedDiff(gitDiffText), [gitDiffText]);

  if (!open) return null;

  const modal = (
    <div ref={backdropRef} className="gv-modal-backdrop" onClick={onClose}>
      <div ref={dialogRef} tabIndex={-1} className="gv-modal gv-branch-drawer" role="dialog" aria-modal="true" aria-label="Branch Comparison" onClick={(e) => e.stopPropagation()}>
        <div className="gv-row-between">
          <h3><GitBranch size={16} /> Compare Branches</h3>
          <div className="gv-row">
            {otherSiblings.length > 0 && (
              <button
                type="button"
                className={`gv-btn ${mode === 'chat' ? 'gv-btn-accent' : ''}`}
                onClick={() => setMode('chat')}
              >
                Chat Branches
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
              No sibling conversation branches found for this session. Fork from any message to compare chat branches, or switch to <strong>Git Branches</strong> above.
            </div>
          ) : (
            <>
              <div className="gv-row-between">
                <span className="gv-muted" style={{ fontSize: 12 }}>
                  Current: <strong>{activeSession?.title ?? 'Session'}</strong> vs
                </span>
                <div className="gv-row">
                  <select
                    aria-label="Comparison branch session"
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
                      Switch To Branch
                    </button>
                  )}
                </div>
              </div>
              {!loadingChat && chatError === null && (
                <div className="gv-row" style={{ fontSize: 12 }}>
                  <span className="gv-text-success">+{chatDiff.additions} lines</span>
                  <span className="gv-text-danger">-{chatDiff.deletions} lines</span>
                  {chatDiff.truncated && <span className="gv-pill gv-pill-warn">simplified diff (large transcript)</span>}
                </div>
              )}
              <div className="gv-branch-diff-scroll">
                {loadingChat ? (
                  <div className="gv-muted" style={{ padding: 12 }}>Loading branch transcript…</div>
                ) : chatError !== null ? (
                  <div className="gv-banner-warn gv-row-between" role="alert" style={{ margin: 8 }}>
                    <span>Failed to load branch transcript: {chatError}</span>
                    <button type="button" className="gv-btn" onClick={() => setChatRefreshNonce((n) => n + 1)}>
                      <RefreshCw size={12} /> Retry
                    </button>
                  </div>
                ) : chatDiff.rows.length === 0 ? (
                  <div className="gv-muted" style={{ padding: 12 }}>Transcripts are identical.</div>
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
                          Showing first {visibleChatRows.length.toLocaleString()} of {chatDiff.rows.length.toLocaleString()} diff lines.
                        </span>
                        <button type="button" className="gv-btn" onClick={() => setShowAllDiffRows(true)}>
                          Show remaining {hiddenRowCount.toLocaleString()} lines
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
              <select className="gv-select" aria-label="Base branch" value={baseRef} onChange={(e) => setBaseRef(e.target.value)}>
                {gitBranches.map((b) => <option key={b} value={b}>Base: {b}</option>)}
              </select>
              <span className="gv-muted">→</span>
              <select className="gv-select" aria-label="Target branch" value={targetRef} onChange={(e) => setTargetRef(e.target.value)}>
                {gitBranches.map((b) => <option key={b} value={b}>Target: {b}{b === currentGitBranch ? ' (HEAD)' : ''}</option>)}
              </select>
              <button type="button" className="gv-btn" onClick={() => void loadGitBranches()}>
                <RefreshCw size={12} /> Refresh
              </button>
            </div>
            <div className="gv-branch-diff-scroll" style={{ padding: 8 }}>
              {loadingGit ? (
                <div className="gv-muted">Loading git diff…</div>
              ) : parsedGitFiles.length === 0 ? (
                <div className="gv-muted">No differences between <code>{baseRef}</code> and <code>{targetRef}</code>.</div>
              ) : (
                parsedGitFiles.map((file) => (
                  <div key={file.path} className="gv-diff-file" style={{ marginBottom: 8 }}>
                    <div className="gv-diff-file-head">
                      <span className="gv-mono">{file.path}</span>
                      <span>
                        <span className="gv-text-success">+{file.additions}</span>{' '}
                        <span className="gv-text-danger">-{file.deletions}</span>
                      </span>
                    </div>
                    <div className="gv-diff-body">
                      {file.lines.map((line, i) => (
                        <div key={i} className={`gv-diff-line ${line.kind}`}>{line.text || ' '}</div>
                      ))}
                    </div>
                  </div>
                ))
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
  return renderInModalPortal(modal, portalTarget);
}
