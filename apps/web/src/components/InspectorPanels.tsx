import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  ExternalLink,
  GitCommitHorizontal,
  GitPullRequest,
  History,
  MessageSquarePlus,
  Monitor,
  Plus,
  RefreshCw,
  RotateCcw,
  Smartphone,
  Tablet,
  Terminal as TerminalIcon,
  Trash2,
  X,
} from 'lucide-react';
import type { ClientRuntimeState, GoodVibesClient } from '@goodvibes/client-runtime';
import { DRIVER_IDS, type DriverId } from '@goodvibes/contracts';
import { openExternalUrl } from '../lib/desktop-bridge.ts';
import { AnsiText } from '../lib/ansi-renderer.tsx';
import { parseUnifiedDiff, type ParsedDiffHunk } from '../lib/diff-parser.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { ConfirmDialog } from './Overlays.tsx';

export type InspectorTab = 'fleet' | 'git' | 'terminal' | 'preview';

interface GitStatusView {
  readonly branch: string;
  readonly dirty: boolean;
  readonly totalAdditions: number;
  readonly totalDeletions: number;
  readonly files: ReadonlyArray<{
    readonly path: string;
    readonly additions: number;
    readonly deletions: number;
    readonly status?: string;
    readonly indexStatus?: string;
    readonly worktreeStatus?: string;
  }>;
}

interface WorktreeView {
  readonly path: string;
  readonly branch: string;
  readonly isMain: boolean;
}

interface PullRequestView {
  readonly number: number;
  readonly title: string;
  readonly state: string;
  readonly url: string;
  readonly headBranch?: string;
}

interface PtyTabEntry {
  readonly ptyId: string;
  readonly label: string;
  readonly isNativePty: boolean;
}

export function InspectorPanels(props: {
  readonly client: GoodVibesClient;
  readonly state: ClientRuntimeState;
  readonly activeTab: InspectorTab;
  readonly onSelectTab: (tab: InspectorTab) => void;
  readonly activeCwd: string;
  readonly activeProjectId?: string | undefined;
  readonly activeSessionId?: string | undefined;
  readonly onClose: () => void;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
  readonly onSelectSession?: (sessionId: string) => void;
  readonly onSendToChat?: (text: string) => void;
}) {
  const {
    client,
    state,
    activeTab,
    onSelectTab,
    activeCwd,
    activeProjectId,
    activeSessionId,
    onClose,
    onNotify,
    onSelectSession,
    onSendToChat,
  } = props;

  // Fleet state
  const [showBgServices, setShowBgServices] = useState(false);
  const [fleetSteerById, setFleetSteerById] = useState<Record<string, string>>({});
  const [delegateTitle, setDelegateTitle] = useState('');
  const [delegatePrompt, setDelegatePrompt] = useState('');
  const [delegateDriver, setDelegateDriver] = useState<DriverId>('native');

  // Git / Diff / Worktree / PR state
  const [gitStatus, setGitStatus] = useState<GitStatusView | null>(null);
  const [gitDiff, setGitDiff] = useState('');
  const [diffMode, setDiffMode] = useState<'head' | 'unstaged' | 'staged'>('head');
  const [worktrees, setWorktrees] = useState<WorktreeView[]>([]);
  const [pullRequests, setPullRequests] = useState<PullRequestView[]>([]);
  const [collapsedFiles, setCollapsedFiles] = useState<Record<string, boolean>>({});
  const [confirmRevertFilePath, setConfirmRevertFilePath] = useState<string | null>(null);
  const [confirmRevertHunk, setConfirmRevertHunk] = useState<{ readonly filePath: string; readonly hunk: ParsedDiffHunk } | null>(null);
  const [commentingHunkId, setCommentingHunkId] = useState<string | null>(null);
  const [hunkCommentText, setHunkCommentText] = useState('');
  const [newBranch, setNewBranch] = useState('');
  const [commitMessage, setCommitMessage] = useState('');
  const [stageAllOnCommit, setStageAllOnCommit] = useState(true);
  const [ghRepo, setGhRepo] = useState('');
  const [prTitle, setPrTitle] = useState('');
  const [prHead, setPrHead] = useState('');
  const [prBase, setPrBase] = useState('main');
  const [ghChecks, setGhChecks] = useState<Array<{ name: string; status: string; conclusion?: string }>>([]);

  // Multi-tab PTY terminal state
  const [ptyTabs, setPtyTabs] = useState<PtyTabEntry[]>([]);
  const [activePtyId, setActivePtyId] = useState<string | null>(null);
  const [hydratedBuffers, setHydratedBuffers] = useState<Record<string, { readonly buffer: string; readonly snapshotTotalLen: number }>>({});
  const latestPtyTotalRef = useRef(state.ptyTotalLenById);
  latestPtyTotalRef.current = state.ptyTotalLenById;
  const [ptyInput, setPtyInput] = useState('');
  const [cmdHistory, setCmdHistory] = useState<string[]>([]);
  const [historyIdx, setHistoryIdx] = useState(-1);
  const [ptyCols, setPtyCols] = useState(110);
  const [ptyRows, setPtyRows] = useState(28);

  // Live Preview state
  const [selectedPreviewUrl, setSelectedPreviewUrl] = useState<string>('');
  const [previewNonce, setPreviewNonce] = useState(0);
  const [viewportMode, setViewportMode] = useState<'desktop' | 'tablet' | 'mobile'>('desktop');

  const refreshGit = async (modeOverride?: 'head' | 'unstaged' | 'staged'): Promise<void> => {
    if (!activeCwd) return;
    const effectiveMode = modeOverride ?? diffMode;
    try {
      const [s, d, wt] = await Promise.all([
        client.call<GitStatusView>('git.status', { cwd: activeCwd }),
        client.call<{ diff: string }>('git.diff', { cwd: activeCwd, mode: effectiveMode }),
        client.call<{ worktrees: WorktreeView[] }>('git.worktree.list', { cwd: activeCwd }),
      ]);
      setGitStatus(s);
      setGitDiff(d.diff);
      setWorktrees(wt.worktrees);
    } catch {
      setGitStatus(null);
      setGitDiff('');
      setWorktrees([]);
    }
  };

  useEffect(() => {
    if (state.connection !== 'connected') return;
    if (activeTab === 'git') void refreshGit();
    if (activeTab === 'terminal') {
      void client.call<{ sessions: Array<{ ptyId: string; shell: string; isNativePty: boolean }> }>('pty.list', {})
        .then((res) => {
          const mapped = res.sessions.map((s, i) => ({
            ptyId: s.ptyId,
            label: `Shell ${i + 1}`,
            isNativePty: s.isNativePty,
          }));
          setPtyTabs(mapped);
          if (!activePtyId && mapped[0]) setActivePtyId(mapped[0].ptyId);
        })
        .catch(() => {});
    }
  }, [activeTab, activeCwd, state.connection]);

  useEffect(() => {
    if (activeTab !== 'terminal' || !activePtyId || state.connection !== 'connected') return;
    let cancelled = false;
    void client.call<{ buffer: string }>('pty.buffer', { ptyId: activePtyId })
      .then((res) => {
        if (cancelled || typeof res.buffer !== 'string') return;
        const snapshotTotalLen = latestPtyTotalRef.current[activePtyId] ?? 0;
        setHydratedBuffers((prev) => ({ ...prev, [activePtyId]: { buffer: res.buffer, snapshotTotalLen } }));
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [activeTab, activePtyId, state.connection, client]);

  const activePtyOutput = useMemo(() => {
    if (!activePtyId) return '';
    const live = state.ptyOutputById[activePtyId] ?? '';
    const currentTotal = state.ptyTotalLenById[activePtyId] ?? live.length;
    const hydrated = hydratedBuffers[activePtyId];
    if (!hydrated) return live;
    const delta = Math.max(0, currentTotal - hydrated.snapshotTotalLen);
    if (delta === 0) return hydrated.buffer.slice(-64 * 1024);
    if (delta >= live.length) return live;
    return `${hydrated.buffer}${live.slice(live.length - delta)}`.slice(-64 * 1024);
  }, [activePtyId, state.ptyOutputById, state.ptyTotalLenById, hydratedBuffers]);

  const parsedDiffFiles = useMemo(() => parseUnifiedDiff(gitDiff), [gitDiff]);
  const visibleFleet = showBgServices ? state.fleet : state.fleet.filter((n) => !n.isBackgroundService);
  const checkpoints = activeSessionId ? (state.checkpointsBySession[activeSessionId] ?? []) : [];
  const safePreviews = state.previews.filter((p) => /^https?:\/\//i.test(p.url));
  const currentPreview = safePreviews.find((p) => p.url === selectedPreviewUrl) ?? safePreviews[0];

  const createPtyTab = async (): Promise<void> => {
    try {
      const res = await client.call<{ ptyId: string; isNativePty: boolean }>('pty.create', {
        cwd: activeCwd || '.',
        cols: ptyCols,
        rows: ptyRows,
      });
      const next: PtyTabEntry = {
        ptyId: res.ptyId,
        label: `Shell ${ptyTabs.length + 1}`,
        isNativePty: res.isNativePty,
      };
      setPtyTabs((prev) => [...prev, next]);
      setActivePtyId(res.ptyId);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), 'error');
    }
  };

  const killPtyTab = async (id: string): Promise<void> => {
    await client.call('pty.kill', { ptyId: id }).catch(() => {});
    setPtyTabs((prev) => {
      const remaining = prev.filter((t) => t.ptyId !== id);
      if (activePtyId === id) setActivePtyId(remaining[0]?.ptyId ?? null);
      return remaining;
    });
  };

  return (
    <aside className="gv-inspector" aria-label="Developer Cockpit">
      <div className="gv-tabs-bar">
        <div className="gv-tabs">
          {(['fleet', 'git', 'terminal', 'preview'] as const).map((tab) => (
            <button
              key={tab}
              type="button"
              className={`gv-tab ${activeTab === tab ? 'active' : ''}`}
              onClick={() => onSelectTab(tab)}
            >
              {tab === 'fleet' ? 'Fleet' : tab === 'git' ? 'Diff / Git' : tab === 'terminal' ? 'Terminal' : 'Preview'}
            </button>
          ))}
        </div>
        <button type="button" className="gv-icon-btn" title="Close inspector" onClick={onClose}>
          <X size={15} />
        </button>
      </div>

      <div className="gv-inspector-body">
        {activeTab === 'fleet' && (
          <>
            <div className="gv-row-between">
              <strong>Agent &amp; Harness Fleet</strong>
              <label className="gv-check-label">
                <input
                  type="checkbox"
                  checked={showBgServices}
                  onChange={(e) => setShowBgServices(e.target.checked)}
                />
                Background services
              </label>
            </div>

            {visibleFleet.length === 0 ? (
              <div className="gv-card gv-muted">
                No active subagents or open external harnesses. Always-on background services are hidden by default.
              </div>
            ) : (
              (() => {
                type FleetNode = (typeof visibleFleet)[number];
                const byId = new Map<string, FleetNode>(visibleFleet.map((n) => [n.id, n]));
                const childrenByParent = new Map<string, FleetNode[]>();
                const roots: FleetNode[] = [];
                for (const n of visibleFleet) {
                  if (n.parentId && byId.has(n.parentId)) {
                    const arr = childrenByParent.get(n.parentId) ?? [];
                    arr.push(n);
                    childrenByParent.set(n.parentId, arr);
                  } else {
                    roots.push(n);
                  }
                }
                const ordered: Array<{ node: FleetNode; depth: number }> = [];
                const walkTree = (list: readonly FleetNode[], depth: number, visited = new Set<string>()): void => {
                  for (const n of list) {
                    if (visited.has(n.id)) continue;
                    visited.add(n.id);
                    ordered.push({ node: n, depth });
                    const kids = childrenByParent.get(n.id);
                    if (kids) walkTree(kids, Math.min(depth + 1, 4), visited);
                  }
                };
                walkTree(roots, 0);
                return ordered.map(({ node, depth }) => (
                  <div key={node.id} className="gv-card" style={depth > 0 ? { marginLeft: depth * 14, borderLeft: '2px solid var(--accent)' } : undefined}>
                    <div className="gv-row-between">
                      <strong>{depth > 0 ? '↳ ' : ''}{node.label}</strong>
                      <span className="gv-pill">{node.status}</span>
                    </div>
                    <div className="gv-muted" style={{ fontSize: 12 }}>
                      {node.kind}{node.driverId ? ` · ${node.driverId}` : ''}
                    </div>
                    <div className="gv-row-wrap" style={{ gap: 6 }}>
                      {node.sessionId && onSelectSession && (
                        <button
                          type="button"
                          className="gv-btn"
                          onClick={() => onSelectSession(node.sessionId!)}
                        >
                          Open Session
                        </button>
                      )}
                      {node.status === 'running' && (
                        <button
                          type="button"
                          className="gv-btn gv-btn-danger"
                          onClick={() => void client.call('fleet.stop', { nodeId: node.id }).catch((e) => onNotify(errMsg(e), 'error'))}
                        >
                          Stop
                        </button>
                      )}
                    </div>
                    {node.status === 'running' && node.sessionId && (
                      <form
                        className="gv-row"
                        onSubmit={(e) => {
                          e.preventDefault();
                          const steerText = (fleetSteerById[node.id] ?? '').trim();
                          if (!steerText) return;
                          setFleetSteerById((p) => ({ ...p, [node.id]: '' }));
                          void client.call('turn.steer', { sessionId: node.sessionId!, content: steerText })
                            .then(() => onNotify(`Steered ${node.label}`, 'info'))
                            .catch((err) => onNotify(errMsg(err), 'error'));
                        }}
                      >
                        <input
                          className="gv-input"
                          style={{ flex: 1, fontSize: 12 }}
                          placeholder="Steer active subagent..."
                          value={fleetSteerById[node.id] ?? ''}
                          onChange={(e) => setFleetSteerById((p) => ({ ...p, [node.id]: e.target.value }))}
                        />
                        <button type="submit" className="gv-btn">Steer</button>
                      </form>
                    )}
                  </div>
                ));
              })()
            )}

            <div className="gv-card">
              <strong>Spawn Parallel Subagent</strong>
              <input
                className="gv-input"
                placeholder="Subagent task title..."
                value={delegateTitle}
                onChange={(e) => setDelegateTitle(e.target.value)}
              />
              <textarea
                className="gv-input"
                rows={3}
                placeholder="Prompt for child subagent..."
                value={delegatePrompt}
                onChange={(e) => setDelegatePrompt(e.target.value)}
              />
              <div className="gv-row-between">
                <select
                  className="gv-select"
                  value={delegateDriver}
                  onChange={(e) => setDelegateDriver(e.target.value as DriverId)}
                >
                  {DRIVER_IDS.filter((id) => id !== 'antigravity').map((id) => <option key={id} value={id}>{id}</option>)}
                </select>
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!activeProjectId || !delegateTitle.trim() || !delegatePrompt.trim()}
                  onClick={async () => {
                    if (!activeProjectId) return;
                    try {
                      await client.call('delegate.spawn', {
                        projectId: activeProjectId,
                        parentSessionId: activeSessionId,
                        title: delegateTitle.trim(),
                        prompt: delegatePrompt.trim(),
                        driverId: delegateDriver,
                      });
                      setDelegateTitle('');
                      setDelegatePrompt('');
                      onNotify('Subagent spawned in Fleet', 'success');
                    } catch (err) {
                      onNotify(err instanceof Error ? err.message : String(err), 'error');
                    }
                  }}
                >
                  Spawn Subagent
                </button>
              </div>
            </div>
          </>
        )}

        {activeTab === 'git' && (
          <>
            <div className="gv-card">
              <div className="gv-row-between">
                <strong>Branch: {gitStatus?.branch ?? '—'}</strong>
                <span style={{ fontSize: 12 }}>
                  <span className="gv-text-success">+{gitStatus?.totalAdditions ?? 0}</span>{' '}
                  <span className="gv-text-danger">-{gitStatus?.totalDeletions ?? 0}</span>
                </span>
              </div>
              <div className="gv-row-wrap">
                <button
                  type="button"
                  className="gv-btn"
                  onClick={async () => {
                    if (!activeSessionId || !activeCwd) return;
                    try {
                      await client.call('git.checkpoint.create', {
                        cwd: activeCwd,
                        sessionId: activeSessionId,
                        turnNumber: checkpoints.length + 1,
                      });
                      onNotify('Hidden Git checkpoint saved', 'success');
                    } catch (err) {
                      onNotify(err instanceof Error ? err.message : String(err), 'error');
                    }
                  }}
                >
                  <History size={13} /> Save Checkpoint
                </button>
                <button type="button" className="gv-btn" onClick={() => void refreshGit()}>
                  <RefreshCw size={13} /> Refresh
                </button>
              </div>
              <div className="gv-row-between">
                <label className="gv-check-label" style={{ fontSize: 12 }}>
                  <input type="checkbox" checked={stageAllOnCommit} onChange={(e) => setStageAllOnCommit(e.target.checked)} />
                  Stage all modified files on commit
                </label>
              </div>
              <div className="gv-row">
                <input
                  className="gv-input"
                  style={{ flex: 1 }}
                  placeholder="Commit message..."
                  value={commitMessage}
                  onChange={(e) => setCommitMessage(e.target.value)}
                />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!commitMessage.trim() || !activeCwd}
                  onClick={async () => {
                    try {
                      if (stageAllOnCommit) {
                        await client.call('git.stage', { cwd: activeCwd, paths: ['.'] });
                      }
                      await client.call('git.commit', { cwd: activeCwd, message: commitMessage.trim() });
                      setCommitMessage('');
                      await refreshGit();
                      onNotify(stageAllOnCommit ? 'Staged all & committed' : 'Committed staged changes', 'success');
                    } catch (err) {
                      onNotify(err instanceof Error ? err.message : String(err), 'error');
                    }
                  }}
                >
                  <GitCommitHorizontal size={13} /> Commit
                </button>
              </div>
            </div>

            {/* Parsed Diff Multibuffer */}
            <div className="gv-card">
              <div className="gv-row-between">
                <strong>Diff Multibuffer ({parsedDiffFiles.length} files)</strong>
                <div className="gv-row" style={{ gap: 4 }}>
                  {(['head', 'unstaged', 'staged'] as const).map((m) => (
                    <button
                      key={m}
                      type="button"
                      className={`gv-btn ${diffMode === m ? 'gv-btn-accent' : ''}`}
                      style={{ fontSize: 11, padding: '2px 7px' }}
                      onClick={() => { setDiffMode(m); void refreshGit(m); }}
                    >
                      {m === 'head' ? 'All' : m === 'unstaged' ? 'Unstaged' : 'Staged'}
                    </button>
                  ))}
                </div>
              </div>
              {parsedDiffFiles.length === 0 ? (
                <div className="gv-muted" style={{ fontSize: 12 }}>
                  {diffMode === 'staged' ? 'No staged changes.' : diffMode === 'unstaged' ? 'No unstaged changes.' : 'Working tree clean.'}
                </div>
              ) : (
                parsedDiffFiles.map((file) => {
                  const collapsed = Boolean(collapsedFiles[file.path]);
                  const fileSt = gitStatus?.files.find((f) => f.path === file.path);
                  const isStaged = Boolean(fileSt && fileSt.indexStatus && fileSt.indexStatus !== ' ' && fileSt.indexStatus !== '?');
                  const isUnstaged = Boolean(fileSt && fileSt.worktreeStatus && fileSt.worktreeStatus !== ' ');
                  return (
                    <div key={file.path} className="gv-diff-file">
                      <div className="gv-diff-file-head">
                        <button
                          type="button"
                          className="gv-diff-file-toggle"
                          onClick={() => setCollapsedFiles((p) => ({ ...p, [file.path]: !p[file.path] }))}
                        >
                          {collapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                          <span className="gv-mono">{file.path}</span>
                        </button>
                        <div className="gv-row">
                          {isStaged && <span className="gv-pill gv-pill-ok" style={{ fontSize: 10 }}>staged</span>}
                          {isUnstaged && <span className="gv-pill" style={{ fontSize: 10 }}>modified</span>}
                          <span className="gv-text-success" style={{ fontSize: 11 }}>+{file.additions}</span>
                          <span className="gv-text-danger" style={{ fontSize: 11 }}>-{file.deletions}</span>
                          <button
                            type="button"
                            className="gv-icon-btn"
                            title="Stage file"
                            onClick={async () => {
                              try {
                                await client.call('git.stage', { cwd: activeCwd, paths: [file.path] });
                                await refreshGit();
                                onNotify(`Staged ${file.path}`, 'info');
                              } catch (err) {
                                onNotify(errMsg(err), 'error');
                              }
                            }}
                          >
                            +
                          </button>
                          <button
                            type="button"
                            className="gv-icon-btn"
                            title="Unstage file"
                            onClick={async () => {
                              try {
                                await client.call('git.unstage', { cwd: activeCwd, paths: [file.path] });
                                await refreshGit();
                                onNotify(`Unstaged ${file.path}`, 'info');
                              } catch (err) {
                                onNotify(errMsg(err), 'error');
                              }
                            }}
                          >
                            −
                          </button>
                          <button
                            type="button"
                            className="gv-icon-btn"
                            title="Revert file"
                            onClick={() => setConfirmRevertFilePath(file.path)}
                          >
                            <RotateCcw size={11} />
                          </button>
                        </div>
                      </div>
                      {!collapsed && (
                        <div className="gv-diff-body">
                          {file.hunks.length > 0 ? (
                            file.hunks.map((hunk) => (
                              <div key={hunk.id}>
                                <div className="gv-diff-line hunk gv-row-between" style={{ paddingRight: 6 }}>
                                  <span>{hunk.header}</span>
                                  <span className="gv-row" style={{ gap: 4 }}>
                                    {diffMode === 'unstaged' && (
                                      <button
                                        type="button"
                                        className="gv-icon-btn"
                                        title="Stage this hunk"
                                        onClick={async () => {
                                          try {
                                            await client.call('git.stageHunk', { cwd: activeCwd, patch: hunk.patch });
                                            await refreshGit();
                                            onNotify(`Staged hunk in ${file.path}`, 'info');
                                          } catch (err) {
                                            onNotify(errMsg(err), 'error');
                                          }
                                        }}
                                      >
                                        +
                                      </button>
                                    )}
                                    {diffMode === 'staged' && (
                                      <button
                                        type="button"
                                        className="gv-icon-btn"
                                        title="Unstage this hunk"
                                        onClick={async () => {
                                          try {
                                            await client.call('git.unstageHunk', { cwd: activeCwd, patch: hunk.patch });
                                            await refreshGit();
                                            onNotify(`Unstaged hunk in ${file.path}`, 'info');
                                          } catch (err) {
                                            onNotify(errMsg(err), 'error');
                                          }
                                        }}
                                      >
                                        −
                                      </button>
                                    )}
                                    {onSendToChat && (
                                      <button
                                        type="button"
                                        className="gv-icon-btn"
                                        title="Add inline review comment to chat"
                                        onClick={() => {
                                          setCommentingHunkId(commentingHunkId === hunk.id ? null : hunk.id);
                                          setHunkCommentText('');
                                        }}
                                      >
                                        <MessageSquarePlus size={11} />
                                      </button>
                                    )}
                                    {diffMode !== 'staged' && (
                                      <button
                                        type="button"
                                        className="gv-icon-btn"
                                        title="Revert this hunk"
                                        onClick={() => setConfirmRevertHunk({ filePath: file.path, hunk })}
                                      >
                                        <RotateCcw size={11} />
                                      </button>
                                    )}
                                  </span>
                                </div>
                                {commentingHunkId === hunk.id && (
                                  <div className="gv-row" style={{ padding: '6px 8px', background: 'var(--bg-elevated, rgba(255,255,255,0.03))' }}>
                                    <input
                                      autoFocus
                                      className="gv-input"
                                      style={{ flex: 1, fontSize: 12 }}
                                      placeholder={`Review comment for ${file.path}:${hunk.newStart}...`}
                                      value={hunkCommentText}
                                      onChange={(e) => setHunkCommentText(e.target.value)}
                                      onKeyDown={(e) => {
                                        if (e.key === 'Escape') {
                                          setCommentingHunkId(null);
                                        } else if (e.key === 'Enter' && hunkCommentText.trim()) {
                                          const excerpt = hunk.lines.slice(0, 8).map((l) => l.text).join('\n');
                                          onSendToChat?.(`Review comment on \`${file.path}:${hunk.newStart}\` (${hunk.header}):\n\`\`\`diff\n${excerpt}\n\`\`\`\n${hunkCommentText.trim()}`);
                                          setCommentingHunkId(null);
                                          setHunkCommentText('');
                                          onNotify(`Sent review comment for ${file.path}:${hunk.newStart}`, 'success');
                                        }
                                      }}
                                    />
                                    <button
                                      type="button"
                                      className="gv-btn gv-btn-accent"
                                      disabled={!hunkCommentText.trim()}
                                      onClick={() => {
                                        const excerpt = hunk.lines.slice(0, 8).map((l) => l.text).join('\n');
                                        onSendToChat?.(`Review comment on \`${file.path}:${hunk.newStart}\` (${hunk.header}):\n\`\`\`diff\n${excerpt}\n\`\`\`\n${hunkCommentText.trim()}`);
                                        setCommentingHunkId(null);
                                        setHunkCommentText('');
                                        onNotify(`Sent review comment for ${file.path}:${hunk.newStart}`, 'success');
                                      }}
                                    >
                                      Send
                                    </button>
                                  </div>
                                )}
                                {hunk.lines.map((line, i) => (
                                  <div key={i} className={`gv-diff-line ${line.kind}`}>{line.text || ' '}</div>
                                ))}
                              </div>
                            ))
                          ) : (
                            file.lines.map((line, i) => (
                              <div key={i} className={`gv-diff-line ${line.kind}`}>{line.text || ' '}</div>
                            ))
                          )}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>

            {/* Worktrees */}
            <div className="gv-card">
              <strong>Worktrees ({worktrees.length})</strong>
              {worktrees.map((wt) => (
                <div key={wt.path} className="gv-row-between" style={{ fontSize: 12 }}>
                  <span className="gv-truncate">
                    <strong>{wt.branch}</strong> {wt.isMain ? '(main)' : ''} · <code>{wt.path}</code>
                  </span>
                  {!wt.isMain && (
                    <button
                      type="button"
                      className="gv-icon-btn"
                      title="Remove worktree"
                      onClick={async () => {
                        try {
                          await client.call('git.worktree.remove', { repoRoot: activeCwd, worktreePath: wt.path });
                          await refreshGit();
                          onNotify(`Removed worktree ${wt.branch}`, 'info');
                        } catch (err) {
                          onNotify(errMsg(err), 'error');
                        }
                      }}
                    >
                      <Trash2 size={12} />
                    </button>
                  )}
                </div>
              ))}
              <div className="gv-row">
                <input
                  className="gv-input"
                  style={{ flex: 1 }}
                  placeholder="feat/new-branch"
                  value={newBranch}
                  onChange={(e) => setNewBranch(e.target.value)}
                />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  onClick={async () => {
                    if (!newBranch.trim() || !activeCwd) return;
                    const safe = newBranch.trim().replace(/[^a-zA-Z0-9._/-]/g, '-');
                    try {
                      await client.call('git.worktree.create', {
                        repoRoot: activeCwd,
                        branchName: safe,
                        worktreePath: `${activeCwd}/../wt-${safe.replace(/\//g, '-')}`,
                      });
                      setNewBranch('');
                      await refreshGit();
                      onNotify(`Created worktree ${safe}`, 'success');
                    } catch (err) {
                      onNotify(errMsg(err), 'error');
                    }
                  }}
                >
                  <Plus size={13} /> Add
                </button>
              </div>
            </div>

            {/* Hidden Checkpoints */}
            {checkpoints.length > 0 && (
              <div className="gv-card">
                <strong>Hidden Checkpoints ({checkpoints.length})</strong>
                {checkpoints.map((cp) => (
                  <div key={cp.id} className="gv-row-between" style={{ fontSize: 12 }}>
                    <span>{cp.label} · <code>{cp.commitSha.slice(0, 8)}</code></span>
                    <button
                      type="button"
                      className="gv-btn"
                      onClick={async () => {
                        try {
                          await client.call('git.checkpoint.restore', { cwd: activeCwd, checkpoint: cp });
                          await refreshGit();
                          onNotify(`Restored checkpoint ${cp.commitSha.slice(0, 8)}`, 'success');
                        } catch (err) {
                          onNotify(errMsg(err), 'error');
                        }
                      }}
                    >
                      Restore
                    </button>
                  </div>
                ))}
              </div>
            )}

            {/* GitHub PRs */}
            <div className="gv-card">
              <div className="gv-row-between">
                <strong><GitPullRequest size={13} /> GitHub PRs</strong>
                <div className="gv-row">
                  <input
                    className="gv-input"
                    style={{ width: 145 }}
                    placeholder="owner/repo"
                    value={ghRepo}
                    onChange={(e) => setGhRepo(e.target.value)}
                  />
                  <button
                    type="button"
                    className="gv-btn"
                    onClick={async () => {
                      const [owner, repo] = ghRepo.trim().split('/');
                      if (!owner || !repo) return;
                      try {
                        const res = await client.call<{ pullRequests: PullRequestView[] }>('github.pr.list', { owner, repo });
                        setPullRequests(res.pullRequests ?? []);
                      } catch (err) {
                        onNotify(errMsg(err), 'error');
                      }
                    }}
                  >
                    Load
                  </button>
                  <button
                    type="button"
                    className="gv-btn"
                    onClick={async () => {
                      const [owner, repo] = ghRepo.trim().split('/');
                      if (!owner || !repo) return;
                      try {
                        const res = await client.call<{ checks: typeof ghChecks }>('github.checks', {
                          owner,
                          repo,
                          ref: gitStatus?.branch || 'HEAD',
                        });
                        setGhChecks(res.checks ?? []);
                        onNotify(`Loaded ${(res.checks ?? []).length} CI check(s)`, 'info');
                      } catch (err) {
                        onNotify(errMsg(err), 'error');
                      }
                    }}
                  >
                    Checks
                  </button>
                </div>
              </div>
              <div className="gv-row-wrap">
                <input className="gv-input" style={{ flex: 1, minWidth: 120 }} placeholder="PR title..." value={prTitle} onChange={(e) => setPrTitle(e.target.value)} />
                <input className="gv-input" style={{ width: 95 }} placeholder="head" value={prHead} onChange={(e) => setPrHead(e.target.value)} />
                <input className="gv-input" style={{ width: 70 }} placeholder="base" value={prBase} onChange={(e) => setPrBase(e.target.value)} />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!ghRepo.includes('/') || !prTitle.trim()}
                  onClick={async () => {
                    const [owner, repo] = ghRepo.trim().split('/');
                    if (!owner || !repo) return;
                    try {
                      await client.call('github.pr.create', {
                        owner,
                        repo,
                        title: prTitle.trim(),
                        head: prHead.trim() || gitStatus?.branch || 'HEAD',
                        base: prBase.trim() || 'main',
                      });
                      setPrTitle('');
                      const res = await client.call<{ pullRequests: PullRequestView[] }>('github.pr.list', { owner, repo });
                      setPullRequests(res.pullRequests ?? []);
                      onNotify('Created GitHub pull request', 'success');
                    } catch (err) {
                      onNotify(errMsg(err), 'error');
                    }
                  }}
                >
                  Create PR
                </button>
              </div>
              {ghChecks.length > 0 && (
                <div className="gv-row-wrap" style={{ fontSize: 11 }}>
                  {ghChecks.map((c, idx) => (
                    <span key={idx} className={`gv-pill ${c.conclusion === 'success' ? 'gv-pill-ok' : ''}`}>
                      {c.name}: {c.conclusion ?? c.status}
                    </span>
                  ))}
                </div>
              )}
              {pullRequests.map((pr) => (
                <div key={pr.number} className="gv-row-between" style={{ fontSize: 12 }}>
                  <span>#{pr.number} {pr.title}</span>
                  <button type="button" className="gv-icon-btn" onClick={() => void openExternalUrl(pr.url)}>
                    <ExternalLink size={12} />
                  </button>
                </div>
              ))}
            </div>
          </>
        )}

        {activeTab === 'terminal' && (
          <>
            <div className="gv-row-wrap">
              <button type="button" className="gv-btn gv-btn-accent" onClick={() => void createPtyTab()}>
                <TerminalIcon size={13} /> New Tab
              </button>
              {activePtyId && (
                <>
                  {([
                    ['Ctrl+C', '\u0003'],
                    ['Ctrl+D', '\u0004'],
                    ['Ctrl+L', '\u000c'],
                    ['Tab', '\t'],
                    ['Esc', '\u001b'],
                  ] as const).map(([label, seq]) => (
                    <button
                      key={label}
                      type="button"
                      className="gv-btn"
                      title={`Send ${label}`}
                      onClick={() => void client.call('pty.write', { ptyId: activePtyId, data: seq }).catch((e) => onNotify(errMsg(e), 'error'))}
                    >
                      {label}
                    </button>
                  ))}
                  <button
                    type="button"
                    className="gv-btn"
                    title="Resize PTY"
                    onClick={() => {
                      const nextCols = ptyCols === 110 ? 140 : 110;
                      setPtyCols(nextCols);
                      setPtyRows(28);
                      void client.call('pty.resize', { ptyId: activePtyId, cols: nextCols, rows: 28 }).catch((e) => onNotify(errMsg(e), 'error'));
                    }}
                  >
                    {ptyCols}×{ptyRows}
                  </button>
                  {onSendToChat && (
                    <button
                      type="button"
                      className="gv-btn"
                      onClick={() => {
                        const out = activePtyOutput.slice(-2000);
                        if (out) onSendToChat(`Terminal output:\n\`\`\`\n${out}\n\`\`\``);
                      }}
                    >
                      Send to Chat
                    </button>
                  )}
                  <button type="button" className="gv-btn gv-btn-danger" onClick={() => void killPtyTab(activePtyId)}>
                    Kill
                  </button>
                </>
              )}
            </div>

            {ptyTabs.length > 0 && (
              <div className="gv-row-wrap">
                {ptyTabs.map((t) => (
                  <button
                    key={t.ptyId}
                    type="button"
                    className={`gv-pill ${t.ptyId === activePtyId ? 'active' : ''}`}
                    onClick={() => setActivePtyId(t.ptyId)}
                  >
                    {t.label} {t.isNativePty ? '(PTY)' : ''}
                  </button>
                ))}
              </div>
            )}

            <pre className="gv-code gv-terminal-out">
              {activePtyId
                ? (
                  <AnsiText
                    text={activePtyOutput || 'Shell started — type a command below...'}
                  />
                )
                : 'Click "New Tab" to open a real kernel PTY terminal.'}
            </pre>

            {activePtyId && (
              <form
                className="gv-row"
                onSubmit={async (e) => {
                  e.preventDefault();
                  const cmd = ptyInput;
                  try {
                    await client.call('pty.write', { ptyId: activePtyId, data: `${cmd}\n` });
                    if (cmd.trim()) {
                      setCmdHistory((prev) => [cmd, ...prev.slice(0, 49)]);
                      setHistoryIdx(-1);
                    }
                    setPtyInput('');
                  } catch (err) {
                    onNotify(errMsg(err), 'error');
                  }
                }}
              >
                <input
                  className="gv-input gv-mono"
                  style={{ flex: 1 }}
                  placeholder="$ command (Up/Down history)..."
                  value={ptyInput}
                  onChange={(e) => setPtyInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'ArrowUp' && cmdHistory.length > 0) {
                      e.preventDefault();
                      const next = Math.min(cmdHistory.length - 1, historyIdx + 1);
                      setHistoryIdx(next);
                      setPtyInput(cmdHistory[next] ?? '');
                    } else if (e.key === 'ArrowDown') {
                      e.preventDefault();
                      const next = historyIdx - 1;
                      setHistoryIdx(next);
                      setPtyInput(next >= 0 ? (cmdHistory[next] ?? '') : '');
                    }
                  }}
                />
                <button type="submit" className="gv-btn">Run</button>
              </form>
            )}
          </>
        )}

        {activeTab === 'preview' && (
          <>
            <div className="gv-row-between">
              <strong>Live Preview</strong>
              <div className="gv-row">
                <button type="button" className={`gv-icon-btn ${viewportMode === 'desktop' ? 'active' : ''}`} title="Desktop viewport" onClick={() => setViewportMode('desktop')}>
                  <Monitor size={14} />
                </button>
                <button type="button" className={`gv-icon-btn ${viewportMode === 'tablet' ? 'active' : ''}`} title="Tablet viewport" onClick={() => setViewportMode('tablet')}>
                  <Tablet size={14} />
                </button>
                <button type="button" className={`gv-icon-btn ${viewportMode === 'mobile' ? 'active' : ''}`} title="Mobile viewport" onClick={() => setViewportMode('mobile')}>
                  <Smartphone size={14} />
                </button>
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  onClick={() => void client.call('preview.scan', {}).catch((e) => onNotify(errMsg(e), 'error'))}
                >
                  Scan Ports
                </button>
              </div>
            </div>

            {safePreviews.length === 0 ? (
              <div className="gv-card gv-muted">
                No local dev servers detected yet. Start Vite/Next/Bun dev server and click Scan Ports.
              </div>
            ) : (
              <>
                <div className="gv-row">
                  <select
                    className="gv-select"
                    style={{ flex: 1 }}
                    value={currentPreview?.url ?? ''}
                    onChange={(e) => setSelectedPreviewUrl(e.target.value)}
                  >
                    {safePreviews.map((p) => (
                      <option key={p.id} value={p.url}>{p.title} ({p.url})</option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="gv-icon-btn"
                    title="Reload preview"
                    onClick={() => setPreviewNonce((n) => n + 1)}
                  >
                    <RefreshCw size={14} />
                  </button>
                  {currentPreview && (
                    <button
                      type="button"
                      className="gv-icon-btn"
                      title="Open in external browser"
                      onClick={() => void openExternalUrl(currentPreview.url)}
                    >
                      <ExternalLink size={14} />
                    </button>
                  )}
                </div>
                {currentPreview && (
                  <div className={`gv-preview-frame-wrap ${viewportMode}`}>
                    <iframe
                      key={`${currentPreview.url}-${previewNonce}`}
                      title={currentPreview.title}
                      src={currentPreview.url}
                      sandbox="allow-scripts allow-forms"
                      className="gv-preview-iframe"
                    />
                  </div>
                )}
              </>
            )}
          </>
        )}
      </div>

      <ConfirmDialog
        open={confirmRevertFilePath !== null}
        title="Revert File Changes"
        message={`Discard all unstaged working-tree edits in "${confirmRevertFilePath ?? ''}" and restore from HEAD?`}
        confirmLabel="Revert File"
        danger
        onCancel={() => setConfirmRevertFilePath(null)}
        onConfirm={async () => {
          const filePath = confirmRevertFilePath;
          setConfirmRevertFilePath(null);
          if (!filePath) return;
          try {
            await client.call('git.revertFile', { cwd: activeCwd, filePath });
            await refreshGit();
            onNotify(`Reverted ${filePath}`, 'info');
          } catch (err) {
            onNotify(errMsg(err), 'error');
          }
        }}
      />

      <ConfirmDialog
        open={confirmRevertHunk !== null}
        title="Revert Diff Hunk"
        message={confirmRevertHunk ? `Reverse-apply hunk ${confirmRevertHunk.hunk.header} in "${confirmRevertHunk.filePath}"?\n\n${confirmRevertHunk.hunk.lines.slice(0, 6).map((l) => l.text).join('\n')}` : ''}
        confirmLabel="Revert Hunk"
        danger
        onCancel={() => setConfirmRevertHunk(null)}
        onConfirm={async () => {
          const pending = confirmRevertHunk;
          setConfirmRevertHunk(null);
          if (!pending) return;
          try {
            await client.call('git.revertHunk', { cwd: activeCwd, patch: pending.hunk.patch });
            await refreshGit();
            onNotify(`Reverted hunk in ${pending.filePath}`, 'info');
          } catch (err) {
            onNotify(errMsg(err), 'error');
          }
        }}
      />
    </aside>
  );
}
