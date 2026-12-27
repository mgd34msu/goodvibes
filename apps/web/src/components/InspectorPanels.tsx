import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AppWindow,
  ExternalLink,
  FolderOpen,
  GitBranch,
  History,
  Monitor,
  Plus,
  Radio,
  RefreshCw,
  Smartphone,
  Tablet,
  Terminal as TerminalIcon,
  Trash2,
  X,
} from 'lucide-react';
import {
  AGENT_WORDS,
  describeLeftAlone,
  elsewhereLine,
  fleetNodeStatus,
  nameOfProgram,
  newIdempotencyKey,
  stateWords,
  type ClientRuntimeState,
  type GoodVibesClient,
  type RestoreAnswer,
} from '@goodvibes/client-runtime';
import { DRIVER_IDS, firstChars, isBranchName, toBranchName, type DriverId, type StageResult } from '@goodvibes/contracts';
import { normalizeHttpBaseUrl } from '../app/routes-and-cluster.ts';
import { listChangedFiles, withAllLines, type ChangedFile, type GitChanges, type GitFileState } from '../lib/changed-files.ts';
import { closeDesktopPreviewWindow, openDesktopPreviewWindow, openExternalUrl, revealInFileManager } from '../lib/desktop-actions.ts';
import { isDesktopShell, isLoopbackHostName, parseSafeDaemonUrl } from '../lib/desktop-bridge.ts';
import type { ParsedDiffHunk } from '../lib/diff-parser.ts';
import { emptiedSince } from '../lib/typed-text.ts';
import { fenced } from '../lib/fenced.ts';
import { folderCommits } from '../lib/folder-commits.ts';
import { useFollowing } from '../lib/following.ts';
import { lazy } from '../lib/lazy-part.ts';
import {
  buildPreviewTunnelWsUrl,
  extractPreviewTargetPort,
  mintPreviewTunnelTicket,
  openPreviewTunnelClient,
  resolveDaemonBaseUrlForPreviewTunnel,
  resolvePreviewTunnelUrl,
  type PreviewTunnelClientHandle,
  type PreviewTunnelState,
} from '../lib/preview-tunnel-client.ts';
import { useOtherMachines } from '../lib/machines.ts';
import { hasInspectorTab, mayDoEverything, mayWorkInProjects } from '../lib/rights.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError, resolveClientAuthToken, unwrapStepUpRawClient } from '../lib/step-up-rpc.ts';
import { LIST_PAGE_ROWS } from '../lib/use-paged-list.ts';
import { panelKeyOf, usePluginPanels } from '../lib/use-plugin-panels.ts';
import { CommitBox } from './CommitBox.tsx';
import { DiffFileCard } from './DiffFileCard.tsx';
import { ForgeCards } from './ForgeCards.tsx';
import { ListEnd } from './ListEnd.tsx';
import { MachineChoice, MachinesLine } from './MachineChoice.tsx';
import { McpServerPages } from './McpServerPages.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { FramedPreview, RelayedPreview } from './PreviewPage.tsx';
import { RemoveWorktreeDialog, type WorktreeToRemove } from './RemoveWorktreeDialog.tsx';
import { Tab } from './Tab.tsx';
import type { PluginPanelDangerRequest } from './PluginPanelRenderer.tsx';

const BranchCompareDrawer = lazy(() =>
  import('./BranchCompareDrawer.tsx').then((m) => ({ default: m.BranchCompareDrawer })),
);
const PluginPanelRenderer = lazy(() =>
  import('./PluginPanelRenderer.tsx').then((m) => ({ default: m.PluginPanelRenderer })),
);
const XtermTerminal = lazy(() =>
  import('./XtermTerminal.tsx').then((m) => ({ default: m.XtermTerminal })),
);
const SessionOpsPanel = lazy(() =>
  import('./SessionOpsPanel.tsx').then((m) => ({ default: m.SessionOpsPanel })),
);

export type InspectorTab = 'fleet' | 'git' | 'terminal' | 'preview' | 'plugins' | 'ops';

interface GitStatusView {
  readonly branch: string;
  /** Empty before the first commit. */
  readonly headSha?: string;
  readonly dirty: boolean;
  readonly totalAdditions: number;
  readonly totalDeletions: number;
  readonly files: ReadonlyArray<GitFileState & { readonly additions: number; readonly deletions: number }>;
}

interface GitChangesView extends GitChanges {
  readonly mode: 'head' | 'unstaged' | 'staged';
  readonly status: readonly GitFileState[];
}

interface WorktreeView {
  readonly path: string;
  readonly branch: string;
  readonly isMain: boolean;
}

/** What `pty.list` says of a terminal, and `pty.create` of a new one. */
interface PtySessionView {
  readonly ptyId: string;
  readonly number: number;
  readonly isNativePty: boolean;
  readonly running: boolean;
  /** Once it has ended by itself. */
  readonly exitCode?: number;
}

interface PtyTabEntry extends PtySessionView {
  readonly label: string;
}
const terminalTab = (terminal: PtySessionView): PtyTabEntry => ({ ...terminal, label: `Shell ${terminal.number}` });

/** So many lines of a part go along with a comment on it. The agent reads the rest itself: a new file is one part. */
const COMMENTED_LINES = 200;

/** Keeps what is shown when the same comes again, so that nothing is drawn anew. */
const unlessSame = <T,>(next: T) => (shown: T | null): T => (shown !== null && JSON.stringify(shown) === JSON.stringify(next) ? shown : next);

export function InspectorPanels(props: {
  readonly client: GoodVibesClient;
  readonly hostId?: string | undefined;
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
  readonly initialPluginPanelKey?: string | undefined;
  readonly onSelectPluginPanelKey?: ((key: string) => void) | undefined;
  readonly onOpenPluginPage?: ((panelKey: string) => void) | undefined;
  /** Goes up when the user has decided whether they trust a folder. */
  readonly trustChanges?: number | undefined;
  readonly onTrustFolder?: ((folder: string) => Promise<void>) | undefined;
}) {
  const {
    client,
    hostId = 'default',
    state,
    onSelectTab,
    activeCwd,
    activeProjectId,
    activeSessionId,
    onClose,
    onNotify,
    onSelectSession,
    onSendToChat,
    initialPluginPanelKey,
    onSelectPluginPanelKey,
    onOpenPluginPage,
    trustChanges = 0,
    onTrustFolder,
  } = props;
  const { rights } = state;
  const isEverythingHere = mayDoEverything(rights);
  const mayWork = mayWorkInProjects(rights);
  const activeTab = hasInspectorTab(rights, props.activeTab) ? props.activeTab : 'fleet';
  const notifyRpcErr = (err: unknown): void => {
    if (!isStepUpCancelledError(err)) onNotify(errMsg(err), 'error');
  };

  // Fleet state
  const [showBgServices, setShowBgServices] = useState(false);
  const [fleetSteerById, setFleetSteerById] = useState<Record<string, string>>({});
  const [steeringNodeIds, setSteeringNodeIds] = useState<Record<string, boolean>>({});
  const steeringNodeIdsRef = useRef<Set<string>>(new Set());
  const [fleetControlBusyById, setFleetControlBusyById] = useState<Record<string, 'pause' | 'resume'>>({});
  const fleetControlBusyRef = useRef<Set<string>>(new Set());
  const [delegateTitle, setDelegateTitle] = useState('');
  const [delegatePrompt, setDelegatePrompt] = useState('');
  const [delegateDriver, setDelegateDriver] = useState<DriverId>('native');
  const [delegateTargetNodeId, setDelegateTargetNodeId] = useState('');
  const [delegateRequiredCaps, setDelegateRequiredCaps] = useState('');
  const [delegateFallbackLocal, setDelegateFallbackLocal] = useState(true);
  const otherMachines = useOtherMachines(client, state.connection === 'connected', state.listChanges?.machines, activeTab === 'fleet');
  const [spawningDelegate, setSpawningDelegate] = useState(false);
  const spawningDelegateRef = useRef(false);
  const [confirmStopFleetNode, setConfirmStopFleetNode] = useState<{ readonly nodeId: string; readonly label: string } | null>(null);

  // Git / Diff / Worktree / PR state
  const [gitStatus, setGitStatus] = useState<GitStatusView | null>(null);
  /** What changed in `mode`, with the state of the files at that moment. Null until it is here. */
  const [gitChanges, setGitChanges] = useState<GitChangesView | null>(null);
  const [gitChangesError, setGitChangesError] = useState('');
  const [diffMode, setDiffMode] = useState<'head' | 'unstaged' | 'staged'>('head');
  const [worktrees, setWorktrees] = useState<WorktreeView[]>([]);
  const [collapsedFiles, setCollapsedFiles] = useState<Record<string, boolean>>({});
  const [confirmRevertFilePath, setConfirmRevertFilePath] = useState<{ readonly filePath: string; readonly oldPath?: string; readonly cwd: string } | null>(null);
  const [confirmRevertHunk, setConfirmRevertHunk] = useState<{ readonly filePath: string; readonly hunk: ParsedDiffHunk; readonly cwd: string } | null>(null);
  /** How many of the changed files have a comment being written. */
  const [commentsOpen, setCommentsOpen] = useState(0);
  const [confirmRemoveWorktree, setConfirmRemoveWorktree] = useState<WorktreeToRemove | null>(null);
  const [confirmRestoreCheckpoint, setConfirmRestoreCheckpoint] = useState<{
    readonly checkpoint: ClientRuntimeState['checkpointsBySession'][string][number];
    readonly cwd: string;
    readonly sessionCwd: string;
  } | null>(null);
  const [savingCheckpoint, setSavingCheckpoint] = useState(false);
  const savingCheckpointRef = useRef(false);
  const [creatingWorktree, setCreatingWorktree] = useState(false);
  const creatingWorktreeRef = useRef(false);
  const [newBranch, setNewBranch] = useState('');
  const [commitMessage, setCommitMessage] = useState('');
  const [stageAllOnCommit, setStageAllOnCommit] = useState(true);
  const [branchCompareOpen, setBranchCompareOpen] = useState(false);

  // Multi-tab PTY terminal state
  const [ptyTabs, setPtyTabs] = useState<PtyTabEntry[]>([]);
  const ptyTabsRef = useRef<PtyTabEntry[]>(ptyTabs);
  ptyTabsRef.current = ptyTabs;
  const [activePtyId, setActivePtyId] = useState<string | null>(null);
  const [ptyProblem, setPtyProblem] = useState('');
  const [creatingPty, setCreatingPty] = useState(false);
  const creatingPtyRef = useRef(false);
  const [confirmKillPty, setConfirmKillPty] = useState<{ readonly ptyId: string; readonly label: string } | null>(null);

  // Live Preview state
  const [look, setLook] = useState<'running' | 'done' | 'failed'>('running');
  const lookRef = useRef(0);
  const [selectedPreviewUrl, setSelectedPreviewUrl] = useState<string>('');
  const [previewNonce, setPreviewNonce] = useState(0);
  const [previewWindowOpen, setPreviewWindowOpen] = useState(false);
  const [viewportMode, setViewportMode] = useState<'desktop' | 'tablet' | 'mobile'>('desktop');
  const [tunnelState, setTunnelState] = useState<PreviewTunnelState | 'idle'>('idle');
  const [tunnelPort, setTunnelPort] = useState<number | null>(null);
  const [tunnelBytesRx, setTunnelBytesRx] = useState(0);
  const [tunnelProbeExcerpt, setTunnelProbeExcerpt] = useState('');
  const [tunnelError, setTunnelError] = useState<string | null>(null);
  const tunnelHandleRef = useRef<PreviewTunnelClientHandle | null>(null);
  const tunnelGenRef = useRef(0);

  // Plugin Panels state
  const [selectedPluginPanelKey, setSelectedPluginPanelKey] = useState<string>(() => initialPluginPanelKey ?? '');
  const [confirmPluginAction, setConfirmPluginAction] = useState<PluginPanelDangerRequest | null>(null);
  const activeCwdRef = useRef(activeCwd);
  activeCwdRef.current = activeCwd;
  const prevCwdRef = useRef(activeCwd);

  const gitReqGenRef = useRef(0);

  const closePreviewTunnel = (): void => {
    tunnelGenRef.current += 1;
    const handle = tunnelHandleRef.current;
    tunnelHandleRef.current = null;
    if (handle) {
      handle.close(1000, 'Closed by inspector');
    }
    setTunnelState('idle');
    setTunnelPort(null);
    setTunnelBytesRx(0);
    setTunnelProbeExcerpt('');
    setTunnelError(null);
  };

  const mountedRef = useRef(true);
  const prevClientRef = useRef<GoodVibesClient>(client);
  const activeClientRef = useRef<GoodVibesClient>(client);
  activeClientRef.current = client;
  const panelHostGenRef = useRef(0);
  const clientHostKeyRef = useRef<{ client: GoodVibesClient; key: number }>({ client, key: 0 });
  if (clientHostKeyRef.current.client !== client) {
    clientHostKeyRef.current = { client, key: clientHostKeyRef.current.key + 1 };
  }
  const clientHostKey = clientHostKeyRef.current.key;
  const hostChangedSinceEffect = prevClientRef.current !== client;
  const isCurrentHost = (reqClient: GoodVibesClient, reqHostGen: number): boolean =>
    mountedRef.current && activeClientRef.current === reqClient && panelHostGenRef.current === reqHostGen;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      panelHostGenRef.current += 1;
      gitReqGenRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (prevClientRef.current !== client) {
      prevClientRef.current = client;
      panelHostGenRef.current += 1;
      // Host switched: tear down any open PreviewTunnel WS and reset host-scoped inspector state
      closePreviewTunnel();
      setSelectedPreviewUrl('');
      setSelectedPluginPanelKey('');
      setConfirmPluginAction(null);
      setPtyTabs([]);
      setActivePtyId(null);
      creatingPtyRef.current = false;
      setCreatingPty(false);
      setConfirmKillPty(null);
      steeringNodeIdsRef.current.clear();
      setSteeringNodeIds({});
      fleetControlBusyRef.current.clear();
      setFleetControlBusyById({});
      setDelegateTargetNodeId('');
      setDelegateRequiredCaps('');
      setDelegateFallbackLocal(true);
      spawningDelegateRef.current = false;
      setSpawningDelegate(false);
      setConfirmStopFleetNode(null);
      savingCheckpointRef.current = false;
      setSavingCheckpoint(false);
      creatingWorktreeRef.current = false;
      setCreatingWorktree(false);
      gitReqGenRef.current += 1;
      setGitStatus(null);
      setGitChanges(null);
      setGitChangesError('');
      setWorktrees([]);
      setConfirmRevertFilePath(null);
      setConfirmRevertHunk(null);
      setConfirmRemoveWorktree(null);
      setConfirmRestoreCheckpoint(null);
    }
    return () => {
      tunnelGenRef.current += 1;
      tunnelHandleRef.current?.close(1000, 'Inspector host changed or unmounted');
      tunnelHandleRef.current = null;
    };
  }, [client]);

  // Reset workspace-scoped destructive confirmations and stale Git/PR state whenever activeCwd changes (M2).
  useEffect(() => {
    if (prevCwdRef.current !== activeCwd) {
      prevCwdRef.current = activeCwd;
      gitReqGenRef.current += 1;
      setConfirmRevertFilePath(null);
      setConfirmRevertHunk(null);
      setConfirmRemoveWorktree(null);
      setConfirmRestoreCheckpoint(null);
      setGitStatus(null);
      setGitChanges(null);
      setGitChangesError('');
      setWorktrees([]);
    }
  }, [activeCwd]);

  useEffect(() => {
    setConfirmPluginAction(null);
  }, [selectedPluginPanelKey]);

  const readGit = async (mode: 'head' | 'unstaged' | 'staged', isByItself: boolean): Promise<void> => {
    const reqCwd = activeCwd;
    if (!reqCwd) {
      setGitStatus(null);
      setGitChanges(null);
      setGitChangesError('No project folder is open.');
      setWorktrees([]);
      return;
    }
    const reqClient = client;
    const reqHostGen = panelHostGenRef.current;
    const reqGen = isByItself ? gitReqGenRef.current : ++gitReqGenRef.current;
    if (mayWork && !isByItself) void folderCommits(reqClient, reqCwd).load();
    const from: Pick<GoodVibesClient, 'call'> = isByItself ? unwrapStepUpRawClient(reqClient) : reqClient;
    try {
      const [s, d, wt] = await Promise.all([
        from.call<GitStatusView>('git.status', { cwd: reqCwd }),
        from.call<GitChanges>('git.diff', { cwd: reqCwd, mode, newFiles: true }),
        from.call<{ worktrees: WorktreeView[] }>('git.worktree.list', { cwd: reqCwd }),
      ]);
      if (reqGen !== gitReqGenRef.current || activeClientRef.current !== reqClient || panelHostGenRef.current !== reqHostGen || activeCwdRef.current !== reqCwd) return;
      const status = s && typeof s === 'object' ? s : null;
      setGitStatus(status);
      setGitChanges(unlessSame<GitChangesView>({
        mode,
        diff: typeof d?.diff === 'string' ? d.diff : '',
        ...(Array.isArray(d?.counts) ? { counts: d.counts } : {}),
        ...(Array.isArray(d?.unreadable) ? { unreadable: d.unreadable } : {}),
        status: Array.isArray(status?.files) ? status.files : [],
      }));
      setGitChangesError('');
      setWorktrees(Array.isArray(wt?.worktrees) ? wt.worktrees : []);
    } catch (err) {
      if (isByItself || reqGen !== gitReqGenRef.current || activeClientRef.current !== reqClient || panelHostGenRef.current !== reqHostGen || activeCwdRef.current !== reqCwd) return;
      const text = errMsg(err);
      setGitStatus(null);
      setGitChanges(null);
      setGitChangesError(/not a git repository/i.test(text) ? 'This folder is not in a Git repository.' : text);
      setWorktrees([]);
    }
  };
  const diffModeRef = useRef(diffMode);
  diffModeRef.current = diffMode;
  const askedGitRef = useRef(Promise.resolve());
  const refreshGit = (mode = diffMode): Promise<void> => {
    askedGitRef.current = readGit(mode, false);
    return askedGitRef.current;
  };
  const isConnected = state.connection === 'connected';
  // What an agent has done in this folder since. The apps tell of what they did in Git themselves.
  const workHere = useMemo(() => {
    const folderOf = new Map(state.projects.map(({ id, path }) => [id, path]));
    return state.sessions.filter((s) => (s.worktreePath ?? folderOf.get(s.projectId)) === activeCwd).map(({ id, status }) => {
      const tools = state.messagesBySession[id]?.at(-1)?.tools ?? [];
      return `${id} ${status} ${tools.filter(({ finishedAt }) => finishedAt).length}`;
    }).join();
  }, [activeCwd, state.messagesBySession, state.projects, state.sessions]);
  useFollowing(`${workHere} ${state.listChanges?.git}`, {
    isShown: activeTab === 'git' && isConnected,
    // What is being written about a part, or asked about it, stays beside that part.
    isHeld: commentsOpen > 0 || confirmRevertHunk !== null || confirmRevertFilePath !== null,
  }, async () => {
    await askedGitRef.current;
    await readGit(diffModeRef.current, true);
  });

  const listTerminals = async (from: Pick<GoodVibesClient, 'call'>): Promise<void> => {
    const { sessions } = await from.call<{ readonly sessions: readonly PtySessionView[] }>('pty.list', {});
    if (activeClientRef.current !== client) return;
    setPtyTabs(sessions.map(terminalTab));
    setPtyProblem('');
    setActivePtyId((prev) => (sessions.some(({ ptyId }) => ptyId === prev) ? prev : (sessions[0]?.ptyId ?? null)));
  };
  useFollowing(String(state.listChanges?.terminals), { isShown: activeTab === 'terminal' && isConnected }, () => listTerminals(unwrapStepUpRawClient(client)));

  useEffect(() => {
    if (!isConnected) return undefined;
    if (activeTab === 'git') void refreshGit();
    if (activeTab === 'terminal') {
      void listTerminals(client).catch((err: unknown) => {
        if (activeClientRef.current !== client) return;
        setPtyProblem(isStepUpCancelledError(err) ? 'The open terminals are shown once you have used your passkey.' : errMsg(err));
      });
    }
    return () => {
      gitReqGenRef.current += 1;
    };
  }, [activeTab, activeCwd, isConnected, client]);

  /** Looks for dev servers. Those found come with the state. */
  const lookForServers = useCallback(async (from: Pick<GoodVibesClient, 'call'>): Promise<void> => {
    const isLast = ++lookRef.current;
    setLook('running');
    let ended: typeof look = 'failed';
    try {
      await from.call('preview.scan', {});
      ended = 'done';
    } finally {
      if (isLast === lookRef.current) setLook(ended);
    }
  }, []);
  useEffect(() => {
    // Opening the page doesn't ask for a passkey, the page says then that it hasn't looked. "Look Again" asks for it.
    if (activeTab === 'preview' && state.connection === 'connected') void lookForServers(unwrapStepUpRawClient(client)).catch(() => {});
  }, [activeTab, client, lookForServers, state.connection]);

  const pluginPanels = usePluginPanels({
    client,
    isShown: activeTab === 'plugins' && state.connection === 'connected' && !hostChangedSinceEffect,
    wantedKey: selectedPluginPanelKey,
    width: 80,
    height: 24,
    onNotify,
  });
  const openPanelKey = pluginPanels.openKey;
  const selectPluginPanel = (nextKey: string): void => {
    setSelectedPluginPanelKey(nextKey);
    onSelectPluginPanelKey?.(nextKey);
  };
  const latestSelect = useRef(selectPluginPanel);
  latestSelect.current = selectPluginPanel;
  useEffect(() => {
    if (openPanelKey && openPanelKey !== selectedPluginPanelKey) latestSelect.current(openPanelKey);
  }, [openPanelKey, selectedPluginPanelKey]);

  const changedFiles = useMemo(
    () => (gitChanges ? listChangedFiles(gitChanges, gitChanges.status, gitChanges.mode) : []),
    [gitChanges],
  );
  const changedFilesRef = useRef(changedFiles);
  changedFilesRef.current = changedFiles;
  const gitChangesRef = useRef(gitChanges);
  gitChangesRef.current = gitChanges;
  const [drawnFiles, setDrawnFiles] = useState(LIST_PAGE_ROWS);
  useEffect(() => setDrawnFiles(LIST_PAGE_ROWS), [activeCwd, diffMode]);
  /** The files that did not fit in with the others and were asked for by themselves. */
  const [loadedFiles, setLoadedFiles] = useState<ReadonlyMap<string, ChangedFile>>(new Map());
  const loadedFilesRef = useRef(loadedFiles);
  loadedFilesRef.current = loadedFiles;
  useEffect(() => setLoadedFiles(new Map()), [client, activeCwd, gitChanges?.mode]);
  const refreshGitRef = useRef(refreshGit);
  refreshGitRef.current = refreshGit;
  const onSendToChatRef = useRef(onSendToChat);
  onSendToChatRef.current = onSendToChat;
  const onNotifyRef = useRef(onNotify);
  onNotifyRef.current = onNotify;

  const handleToggleCollapseDiffFile = useCallback((filePath: string) => {
    setCollapsedFiles((p) => ({ ...p, [filePath]: !p[filePath] }));
  }, []);

  const handleStageDiffFile = useCallback((filePath: string) => {
    const reqClient = activeClientRef.current;
    const reqHostGen = panelHostGenRef.current;
    const cwd = activeCwdRef.current;
    void (async () => {
      try {
        const paths = changedFilesRef.current.find((f) => f.path === filePath)?.toStage ?? [];
        const { leftOut } = await reqClient.call<StageResult>('git.stage', { cwd, paths: paths.length > 0 ? paths : [filePath] });
        if (!isCurrentHost(reqClient, reqHostGen)) return;
        await refreshGitRef.current();
        if (!isCurrentHost(reqClient, reqHostGen)) return;
        onNotifyRef.current(leftOut ? `Staged ${filePath}. ${leftOut}` : `Staged ${filePath}`, 'info');
      } catch (err) {
        if (isCurrentHost(reqClient, reqHostGen) && !isStepUpCancelledError(err)) {
          onNotifyRef.current(errMsg(err), 'error');
        }
      }
    })();
  }, []);

  const handleUnstageDiffFile = useCallback((filePath: string) => {
    const reqClient = activeClientRef.current;
    const reqHostGen = panelHostGenRef.current;
    const cwd = activeCwdRef.current;
    void (async () => {
      try {
        const paths = changedFilesRef.current.find((f) => f.path === filePath)?.toUnstage ?? [];
        await reqClient.call('git.unstage', { cwd, paths: paths.length > 0 ? paths : [filePath] });
        if (!isCurrentHost(reqClient, reqHostGen)) return;
        await refreshGitRef.current();
        if (!isCurrentHost(reqClient, reqHostGen)) return;
        onNotifyRef.current(`Unstaged ${filePath}`, 'info');
      } catch (err) {
        if (isCurrentHost(reqClient, reqHostGen) && !isStepUpCancelledError(err)) {
          onNotifyRef.current(errMsg(err), 'error');
        }
      }
    })();
  }, []);

  const loadDiffFile = useCallback((filePath: string, isByItself: boolean) => {
    const reqClient = activeClientRef.current;
    const reqHostGen = panelHostGenRef.current;
    const of = gitChangesRef.current;
    const file = changedFilesRef.current.find((f) => f.path === filePath);
    if (!of || !file) return;
    const from: Pick<GoodVibesClient, 'call'> = isByItself ? unwrapStepUpRawClient(reqClient) : reqClient;
    void from.call<GitChanges>('git.diff', {
      cwd: activeCwdRef.current, mode: of.mode, newFiles: true, filePath, ...(file.oldPath ? { oldPath: file.oldPath } : {}),
    })
      .then((changes) => {
        if (!isCurrentHost(reqClient, reqHostGen) || gitChangesRef.current !== of) return;
        setLoadedFiles((prev) => new Map(prev).set(filePath, withAllLines(file, changes)));
      })
      .catch((err: unknown) => {
        if (!isByItself && isCurrentHost(reqClient, reqHostGen) && !isStepUpCancelledError(err)) onNotifyRef.current(errMsg(err), 'error');
      });
  }, []);
  const handleLoadDiffFile = useCallback((filePath: string) => loadDiffFile(filePath, false), [loadDiffFile]);
  // Those that are open stay open when the changes are others, and get their new lines a moment later.
  useEffect(() => {
    for (const path of loadedFilesRef.current.keys()) loadDiffFile(path, true);
  }, [gitChanges, loadDiffFile]);

  const handleRequestRevertDiffFile = useCallback((filePath: string) => {
    const cwd = activeCwdRef.current;
    const file = changedFilesRef.current.find((f) => f.path === filePath);
    if (file?.isNew) {
      onNotifyRef.current(`${filePath} is new, so Git has no copy to go back to. Delete the file yourself if you don't want it.`, 'info');
    } else if (cwd) {
      setConfirmRevertFilePath({ filePath, cwd, ...(file?.oldPath ? { oldPath: file.oldPath } : {}) });
    }
  }, []);

  const handleStageDiffHunk = useCallback((filePath: string, hunk: ParsedDiffHunk) => {
    const reqClient = activeClientRef.current;
    const reqHostGen = panelHostGenRef.current;
    const cwd = activeCwdRef.current;
    void (async () => {
      try {
        await reqClient.call('git.stageHunk', { cwd, patch: hunk.patch });
        if (!isCurrentHost(reqClient, reqHostGen)) return;
        await refreshGitRef.current();
        if (!isCurrentHost(reqClient, reqHostGen)) return;
        onNotifyRef.current(`Staged this part of ${filePath}`, 'info');
      } catch (err) {
        if (isCurrentHost(reqClient, reqHostGen) && !isStepUpCancelledError(err)) {
          onNotifyRef.current(errMsg(err), 'error');
        }
      }
    })();
  }, []);

  const handleUnstageDiffHunk = useCallback((filePath: string, hunk: ParsedDiffHunk) => {
    const reqClient = activeClientRef.current;
    const reqHostGen = panelHostGenRef.current;
    const cwd = activeCwdRef.current;
    void (async () => {
      try {
        await reqClient.call('git.unstageHunk', { cwd, patch: hunk.patch });
        if (!isCurrentHost(reqClient, reqHostGen)) return;
        await refreshGitRef.current();
        if (!isCurrentHost(reqClient, reqHostGen)) return;
        onNotifyRef.current(`Unstaged this part of ${filePath}`, 'info');
      } catch (err) {
        if (isCurrentHost(reqClient, reqHostGen) && !isStepUpCancelledError(err)) {
          onNotifyRef.current(errMsg(err), 'error');
        }
      }
    })();
  }, []);

  const handleRequestRevertDiffHunk = useCallback((filePath: string, hunk: ParsedDiffHunk) => {
    const cwd = activeCwdRef.current;
    if (cwd) setConfirmRevertHunk({ filePath, hunk, cwd });
  }, []);

  const handleSendHunkComment = useCallback((filePath: string, hunk: ParsedDiffHunk, comment: string) => {
    const lines = hunk.lines.slice(0, COMMENTED_LINES).map((l) => l.text).join('\n');
    const left = hunk.lines.length - COMMENTED_LINES;
    onSendToChatRef.current?.([
      `Review comment on \`${filePath}:${hunk.newStart}\` (${hunk.header}):`,
      fenced(lines, 'diff'),
      ...(left > 0 ? [`(The first ${COMMENTED_LINES} lines of this part. The file has the other ${left.toLocaleString('en-US')}.)`] : []),
      comment,
    ].join('\n'));
  }, []);
  const visibleFleet = showBgServices ? state.fleet : state.fleet.filter((n) => !n.isBackgroundService);
  const checkpoints = activeSessionId ? (state.checkpointsBySession[activeSessionId] ?? []) : [];
  const safePreviews = state.previews.filter((p) => /^https?:\/\//i.test(p.url));
  const currentPreview = safePreviews.find((p) => p.url === selectedPreviewUrl) ?? safePreviews[0];
  const currentPreviewTarget = currentPreview ? extractPreviewTargetPort(currentPreview.url) : null;
  const resolvedPreview = currentPreview ? resolvePreviewTunnelUrl(client, currentPreview.url) : null;
  const effectivePreviewUrl = resolvedPreview?.url ?? currentPreview?.url ?? '';
  const isRelayedPreview = resolvedPreview?.mode === 'relay-fetch';
  const externalPreviewUrl = (() => {
    if (!effectivePreviewUrl || isRelayedPreview) return '';
    if (resolvedPreview?.tunneled && effectivePreviewUrl.startsWith('/')) {
      const base = resolveDaemonBaseUrlForPreviewTunnel(client);
      if (!base) return '';
      try {
        return new URL(effectivePreviewUrl.replace(/^\/+/, ''), `${base.replace(/\/+$/, '')}/`).toString();
      } catch {
        return '';
      }
    }
    return effectivePreviewUrl;
  })();

  const openTunnelForCurrentPreview = async (): Promise<void> => {
    if (!currentPreview || !currentPreviewTarget) return;
    const reqClient = client;
    const reqHostGen = panelHostGenRef.current;
    closePreviewTunnel();
    const gen = ++tunnelGenRef.current;
    const daemonBaseUrl = resolveDaemonBaseUrlForPreviewTunnel(reqClient);
    if (!daemonBaseUrl) {
      const msg = "Over a relay the port can't be checked. The preview itself comes over the relay.";
      setTunnelError(msg);
      onNotify(msg, 'info');
      return;
    }
    let wsUrl: string;
    try {
      wsUrl = buildPreviewTunnelWsUrl(daemonBaseUrl, currentPreviewTarget.port, { host: currentPreviewTarget.host });
    } catch (err) {
      setTunnelError(errMsg(err));
      notifyRpcErr(err);
      return;
    }
    setTunnelState('connecting');
    setTunnelPort(currentPreviewTarget.port);
    setTunnelBytesRx(0);
    setTunnelProbeExcerpt('');
    setTunnelError(null);

    const token = resolveClientAuthToken(reqClient);
    const ticket = token ? await mintPreviewTunnelTicket(daemonBaseUrl, token) : undefined;
    if (tunnelGenRef.current !== gen || !isCurrentHost(reqClient, reqHostGen)) return;

    const decoder = new TextDecoder();
    try {
      const handle = openPreviewTunnelClient(
        wsUrl,
        {
          onOpen: () => {
            if (tunnelGenRef.current !== gen || !isCurrentHost(reqClient, reqHostGen)) return;
            setTunnelState('open');
            onNotify(`${currentPreviewTarget.host}:${currentPreviewTarget.port} can be reached`, 'success');
          },
          onData: (chunk) => {
            if (tunnelGenRef.current !== gen || !isCurrentHost(reqClient, reqHostGen)) return;
            const text = typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
            const chunkBytes = typeof chunk === 'string' ? new TextEncoder().encode(chunk).byteLength : chunk.byteLength;
            setTunnelBytesRx((prev) => prev + chunkBytes);
            if (text) {
              setTunnelProbeExcerpt((prev) => firstChars(prev + text, 600));
            }
          },
          onError: (err) => {
            if (tunnelGenRef.current !== gen || !isCurrentHost(reqClient, reqHostGen)) return;
            setTunnelError(err.message);
          },
          onClose: (code, reason) => {
            if (tunnelGenRef.current !== gen || !isCurrentHost(reqClient, reqHostGen)) return;
            tunnelHandleRef.current = null;
            setTunnelState('closed');
            if (code !== 1000 && reason) {
              setTunnelError(`The connection was closed: ${reason} (${code})`);
            }
          },
        },
        ticket ? { ticket } : undefined,
      );
      tunnelHandleRef.current = handle;
    } catch (err) {
      if (tunnelGenRef.current !== gen || !isCurrentHost(reqClient, reqHostGen)) return;
      setTunnelState('closed');
      setTunnelError(errMsg(err));
      notifyRpcErr(err);
    }
  };

  const createPtyTab = async (): Promise<void> => {
    if (creatingPtyRef.current) return;
    const reqClient = client;
    const reqHostGen = panelHostGenRef.current;
    creatingPtyRef.current = true;
    setCreatingPty(true);
    try {
      const res = await reqClient.call<PtySessionView>('pty.create', {
        cwd: activeCwd || '.',
        cols: 100,
        rows: 28,
      });
      if (!isCurrentHost(reqClient, reqHostGen)) return;
      setPtyTabs((prev) => [...prev.filter(({ ptyId }) => ptyId !== res.ptyId), terminalTab(res)]);
      setPtyProblem('');
      setActivePtyId(res.ptyId);
    } catch (err) {
      if (!isCurrentHost(reqClient, reqHostGen)) return;
      onNotify(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      if (isCurrentHost(reqClient, reqHostGen)) {
        creatingPtyRef.current = false;
        setCreatingPty(false);
      }
    }
  };

  const activePty = ptyTabs.find((t) => t.ptyId === activePtyId);
  const killPtyTab = async (id: string): Promise<void> => {
    const reqClient = client;
    const reqHostGen = panelHostGenRef.current;
    try {
      await reqClient.call('pty.kill', { ptyId: id });
    } catch (err) {
      if (!isCurrentHost(reqClient, reqHostGen)) return;
      if (!isStepUpCancelledError(err)) notifyRpcErr(err);
      return;
    }
    if (!isCurrentHost(reqClient, reqHostGen)) return;
    const fallbackId = ptyTabsRef.current.find((t) => t.ptyId !== id)?.ptyId ?? null;
    setPtyTabs((prev) => prev.filter((t) => t.ptyId !== id));
    setActivePtyId((cur) => (cur === id ? fallbackId : cur));
  };

  return (
    <aside className="gv-inspector" aria-label="Side panel">
      <div className="gv-tabs-bar">
        <div className="gv-tabs">
          {(['fleet', 'git', 'terminal', 'preview', 'plugins', 'ops'] as const).filter((tab) => hasInspectorTab(rights, tab)).map((tab) => (
            <button
              key={tab}
              type="button"
              className={`gv-tab ${activeTab === tab ? 'active' : ''}`}
              onClick={() => onSelectTab(tab)}
            >
              {tab === 'fleet'
                ? 'Fleet'
                : tab === 'git'
                  ? 'Diff / Git'
                  : tab === 'terminal'
                    ? 'Terminal'
                    : tab === 'preview'
                      ? 'Preview'
                      : tab === 'ops'
                        ? 'Chat'
                        : `Plugins${pluginPanels.panels?.length ? ` (${pluginPanels.panels.length})` : ''}`}
            </button>
          ))}
        </div>
        <button type="button" className="gv-icon-btn" title="Close the side panel" aria-label="Close the side panel" onClick={onClose}>
          <X size={15} />
        </button>
      </div>

      <div className="gv-inspector-body">
        {activeTab === 'fleet' && (
          <>
            <div className="gv-row-between">
              <strong>Agents at Work</strong>
              {isEverythingHere && (
                <label className="gv-check-label">
                  <input
                    type="checkbox"
                    checked={showBgServices}
                    onChange={(e) => setShowBgServices(e.target.checked)}
                  />
                  Background services
                </label>
              )}
            </div>

            {visibleFleet.length === 0 ? (
              <div className="gv-card gv-muted">
                No agent is working.{showBgServices || !isEverythingHere ? '' : ' What GoodVibes itself runs in the background is behind “Background services”.'}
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
                      <div className="gv-row" style={{ gap: 4 }}>
                        {node.hostNodeId && (
                          <span className="gv-pill" data-remote-node={node.hostNodeId}>
                            on {otherMachines.nameOf(node.hostNodeId)}
                          </span>
                        )}
                        <span className="gv-pill">{stateWords(fleetNodeStatus(state, node))}</span>
                      </div>
                    </div>
                    <div className="gv-muted" style={{ fontSize: 12 }}>
                      {AGENT_WORDS[node.kind]}{node.driverId ? ` · ${nameOfProgram(node.driverId)}` : ''}
                    </div>
                    {node.sessionId && elsewhereLine(state, node.sessionId) && (
                      <div role="status" style={{ fontSize: 12 }}>{elsewhereLine(state, node.sessionId)}</div>
                    )}
                    <div className="gv-row-wrap" style={{ gap: 6 }}>
                      {node.sessionId && onSelectSession && (
                        <button
                          type="button"
                          className="gv-btn"
                          onClick={() => onSelectSession(node.sessionId!)}
                        >
                          Open Chat
                        </button>
                      )}
                      {/* A program started elsewhere is only watched: nothing here can pause or stop it. */}
                      {mayWork && node.status === 'running' && !(node.id.startsWith('obs_') && node.kind === 'external-harness') && (
                        <>
                          <button
                            type="button"
                            className="gv-btn"
                            disabled={Boolean(fleetControlBusyById[node.id])}
                            onClick={() => {
                              if (fleetControlBusyRef.current.has(node.id)) return;
                              const reqClient = client;
                              const reqHostGen = panelHostGenRef.current;
                              const targetId = node.id;
                              const targetLabel = node.label;
                              fleetControlBusyRef.current.add(targetId);
                              setFleetControlBusyById((p) => ({ ...p, [targetId]: 'pause' }));
                              void reqClient.call('fleet.pause', { nodeId: targetId })
                                .then(() => {
                                  // The card says how far an agent on another machine has come.
                                  if (isCurrentHost(reqClient, reqHostGen) && !node.hostNodeId) {
                                    onNotify(`Paused ${targetLabel}`, 'info');
                                  }
                                })
                                .catch((err) => {
                                  if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                                })
                                .finally(() => {
                                  if (isCurrentHost(reqClient, reqHostGen)) {
                                    fleetControlBusyRef.current.delete(targetId);
                                    setFleetControlBusyById((p) => {
                                      const next = { ...p };
                                      delete next[targetId];
                                      return next;
                                    });
                                  }
                                });
                            }}
                          >
                            {fleetControlBusyById[node.id] === 'pause' ? 'Pausing…' : 'Pause'}
                          </button>
                          <button
                            type="button"
                            className="gv-btn gv-btn-danger"
                            onClick={() => setConfirmStopFleetNode({ nodeId: node.id, label: node.label })}
                          >
                            Stop
                          </button>
                        </>
                      )}
                      {mayWork && node.status === 'waiting' && (
                        <button
                          type="button"
                          className="gv-btn gv-btn-accent"
                          disabled={Boolean(fleetControlBusyById[node.id])}
                          onClick={() => {
                            if (fleetControlBusyRef.current.has(node.id)) return;
                            const reqClient = client;
                            const reqHostGen = panelHostGenRef.current;
                            const targetId = node.id;
                            const targetLabel = node.label;
                            fleetControlBusyRef.current.add(targetId);
                            setFleetControlBusyById((p) => ({ ...p, [targetId]: 'resume' }));
                            void reqClient.call('fleet.resume', { nodeId: targetId })
                              .then(() => {
                                if (isCurrentHost(reqClient, reqHostGen) && !node.hostNodeId) {
                                  onNotify(`Resumed ${targetLabel}`, 'success');
                                }
                              })
                              .catch((err) => {
                                if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                              })
                              .finally(() => {
                                if (isCurrentHost(reqClient, reqHostGen)) {
                                  fleetControlBusyRef.current.delete(targetId);
                                  setFleetControlBusyById((p) => {
                                    const next = { ...p };
                                    delete next[targetId];
                                    return next;
                                  });
                                }
                              });
                          }}
                        >
                          {fleetControlBusyById[node.id] === 'resume' ? 'Resuming…' : 'Resume'}
                        </button>
                      )}
                    </div>
                    {node.status === 'running' && (node.sessionId || node.hostNodeId) && (
                      <form
                        className="gv-row"
                        onSubmit={(e) => {
                          e.preventDefault();
                          const written = fleetSteerById[node.id] ?? '';
                          const steerText = written.trim();
                          if (!steerText || steeringNodeIdsRef.current.has(node.id)) return;
                          const emptied = emptiedSince();
                          const reqClient = client;
                          const reqHostGen = panelHostGenRef.current;
                          const targetNodeId = node.id;
                          const targetLabel = node.label;
                          steeringNodeIdsRef.current.add(targetNodeId);
                          setSteeringNodeIds((p) => ({ ...p, [targetNodeId]: true }));
                          const sendKey = newIdempotencyKey();
                          void (node.hostNodeId
                            ? reqClient.call('fleet.steer', { nodeId: node.id, message: steerText }, sendKey)
                            : reqClient.call('turn.steer', { sessionId: node.sessionId!, content: steerText }, sendKey)
                          ).then(() => {
                              if (isCurrentHost(reqClient, reqHostGen)) {
                                setFleetSteerById((p) => ({ ...p, [targetNodeId]: emptied(written)(p[targetNodeId] ?? '') }));
                                onNotify(`Sent to ${targetLabel}`, 'info');
                              }
                            })
                            .catch((err) => {
                              if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
                            })
                            .finally(() => {
                              if (isCurrentHost(reqClient, reqHostGen)) {
                                steeringNodeIdsRef.current.delete(targetNodeId);
                                setSteeringNodeIds((p) => {
                                  const next = { ...p };
                                  delete next[targetNodeId];
                                  return next;
                                });
                              }
                            });
                        }}
                      >
                        <input
                          className="gv-input"
                          style={{ flex: 1, fontSize: 12 }}
                          aria-label={`Message to ${node.label}`}
                          placeholder="Tell this agent something now"
                          value={fleetSteerById[node.id] ?? ''}
                          onChange={(e) => setFleetSteerById((p) => ({ ...p, [node.id]: e.target.value }))}
                        />
                        <button type="submit" className="gv-btn" disabled={Boolean(steeringNodeIds[node.id]) || !(fleetSteerById[node.id] ?? '').trim()}>
                          {steeringNodeIds[node.id] ? 'Sending…' : 'Send Now'}
                        </button>
                      </form>
                    )}
                  </div>
                ));
              })()
            )}

            <div className="gv-card">
              <strong>New Agent Beside This Chat</strong>
              <input
                className="gv-input"
                placeholder="Title of its task"
                value={delegateTitle}
                onChange={(e) => setDelegateTitle(e.target.value)}
              />
              <textarea
                className="gv-input"
                rows={3}
                placeholder="What it is to do"
                value={delegatePrompt}
                onChange={(e) => setDelegatePrompt(e.target.value)}
              />
              <MachinesLine {...otherMachines} />
              {otherMachines.machines.length > 0 && (
                <div className="gv-row-wrap" style={{ gap: 6 }} data-testid="delegate-cluster-placement">
                  <MachineChoice label="Machine of the new agent" machines={otherMachines.machines} value={delegateTargetNodeId} onChange={setDelegateTargetNodeId} />
                  <input
                    className="gv-input"
                    style={{ flex: '1 1 210px', minWidth: 0 }}
                    aria-label="What its machine needs"
                    placeholder="What it needs, such as gpu"
                    value={delegateRequiredCaps}
                    onChange={(e) => setDelegateRequiredCaps(e.target.value)}
                  />
                  {(delegateTargetNodeId || delegateRequiredCaps.trim()) && (
                    <label className="gv-check-label" style={{ fontSize: 11 }}>
                      <input
                        type="checkbox"
                        aria-label="The new agent runs here if no such machine is free"
                        checked={delegateFallbackLocal}
                        onChange={(e) => setDelegateFallbackLocal(e.target.checked)}
                      />
                      Runs here if no such machine is free
                    </label>
                  )}
                </div>
              )}
              <div className="gv-row-between">
                <select
                  className="gv-select"
                  aria-label="Program of the new agent"
                  value={delegateDriver}
                  onChange={(e) => setDelegateDriver(e.target.value as DriverId)}
                >
                  {DRIVER_IDS.map((id) => <option key={id} value={id}>{nameOfProgram(id)}</option>)}
                </select>
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={spawningDelegate || !activeProjectId || !delegateTitle.trim() || !delegatePrompt.trim()}
                  onClick={async () => {
                    if (!activeProjectId || spawningDelegateRef.current) return;
                    const reqClient = client;
                    const reqHostGen = panelHostGenRef.current;
                    const parsedCaps = delegateRequiredCaps
                      .split(',')
                      .map((c) => c.trim())
                      .filter((c) => c.length > 0);
                    const placement = otherMachines.machines.length > 0 && (delegateTargetNodeId || parsedCaps.length > 0)
                      ? {
                          ...(delegateTargetNodeId ? { nodeId: delegateTargetNodeId } : {}),
                          ...(parsedCaps.length > 0 ? { requiredCapabilities: parsedCaps } : {}),
                          fallbackLocal: delegateFallbackLocal,
                        }
                      : undefined;
                    spawningDelegateRef.current = true;
                    setSpawningDelegate(true);
                    const emptied = emptiedSince();
                    try {
                      const { whyHere } = await reqClient.call<{ whyHere?: string }>('delegate.spawn', {
                        projectId: activeProjectId,
                        parentSessionId: activeSessionId,
                        title: delegateTitle.trim(),
                        prompt: delegatePrompt.trim(),
                        driverId: delegateDriver,
                        ...(placement ? { placement } : {}),
                      });
                      if (!isCurrentHost(reqClient, reqHostGen)) return;
                      setDelegateTitle(emptied(delegateTitle));
                      setDelegatePrompt(emptied(delegatePrompt));
                      setDelegateTargetNodeId(emptied(delegateTargetNodeId));
                      setDelegateRequiredCaps(emptied(delegateRequiredCaps));
                      setDelegateFallbackLocal((now) => now || now === delegateFallbackLocal);
                      onNotify(whyHere ?? 'The new agent has started', 'success');
                    } catch (err) {
                      if (!isCurrentHost(reqClient, reqHostGen)) return;
                      onNotify(err instanceof Error ? err.message : String(err), 'error');
                    } finally {
                      if (isCurrentHost(reqClient, reqHostGen)) {
                        spawningDelegateRef.current = false;
                        setSpawningDelegate(false);
                      }
                    }
                  }}
                >
                  {spawningDelegate ? 'Starting…' : 'Start Agent'}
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
                  <span className="gv-text-success">+{changedFiles.reduce((sum, file) => sum + file.additions, 0)}</span>{' '}
                  <span className="gv-text-danger">-{changedFiles.reduce((sum, file) => sum + file.deletions, 0)}</span>
                </span>
              </div>
              <div className="gv-row-wrap">
                <button
                  type="button"
                  className="gv-btn"
                  disabled={savingCheckpoint || !activeSessionId || !activeCwd}
                  onClick={async () => {
                    if (!activeSessionId || !activeCwd || savingCheckpointRef.current) return;
                    const reqClient = client;
                    const reqHostGen = panelHostGenRef.current;
                    savingCheckpointRef.current = true;
                    setSavingCheckpoint(true);
                    try {
                      await reqClient.call('git.checkpoint.create', {
                        cwd: activeCwd,
                        sessionId: activeSessionId,
                        turnNumber: checkpoints.length + 1,
                      });
                      if (!isCurrentHost(reqClient, reqHostGen)) return;
                      onNotify('Checkpoint saved', 'success');
                    } catch (err) {
                      if (!isCurrentHost(reqClient, reqHostGen)) return;
                      onNotify(err instanceof Error ? err.message : String(err), 'error');
                    } finally {
                      if (isCurrentHost(reqClient, reqHostGen)) {
                        savingCheckpointRef.current = false;
                        setSavingCheckpoint(false);
                      }
                    }
                  }}
                >
                  <History size={13} /> {savingCheckpoint ? 'Saving…' : 'Save Checkpoint'}
                </button>
                <button type="button" className="gv-btn" onClick={() => setBranchCompareOpen(true)}>
                  <GitBranch size={13} /> Compare Branches
                </button>
                <button type="button" className="gv-btn" onClick={() => void refreshGit()}>
                  <RefreshCw size={13} /> Refresh
                </button>
              </div>
              {activeCwd && mayWork && (
                <CommitBox
                  key={activeCwd}
                  client={client}
                  cwd={activeCwd}
                  message={commitMessage}
                  onMessage={setCommitMessage}
                  stageAll={stageAllOnCommit}
                  onStageAll={setStageAllOnCommit}
                  trustChanges={trustChanges}
                  onTrustFolder={isEverythingHere ? onTrustFolder : undefined}
                  onChanged={() => void refreshGit()}
                  onNotify={onNotify}
                />
              )}
            </div>

            {/* Parsed Diff Multibuffer */}
            <div className="gv-card">
              <div className="gv-row-between">
                <strong>Changed Files{gitChanges ? ` (${changedFiles.length.toLocaleString()})` : ''}</strong>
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
              {gitChanges === null || changedFiles.length === 0 ? (
                <div className="gv-muted" style={{ fontSize: 12 }}>
                  {gitChanges === null
                    ? gitChangesError || 'Loading changes…'
                    : gitChanges.mode === 'staged' ? 'Nothing is staged.' : gitChanges.mode === 'unstaged' ? 'All changes are staged.' : 'Nothing was changed since the last commit.'}
                </div>
              ) : (
                changedFiles.slice(0, drawnFiles).map((changed) => {
                  const file = (changed.isCut ? loadedFiles.get(changed.path) : undefined) ?? changed;
                  return (
                    <DiffFileCard
                      key={file.path}
                      file={file}
                      collapsed={Boolean(collapsedFiles[file.path])}
                      diffMode={gitChanges.mode}
                      isStaged={file.isStaged}
                      isUnstaged={file.isUnstaged}
                      isNew={file.isNew}
                      isCut={file.isCut}
                      onLoadLines={handleLoadDiffFile}
                      onCommenting={setCommentsOpen}
                      hasSendToChat={Boolean(onSendToChat)}
                      workspaceRoot={activeCwd}
                      onNotify={onNotify}
                      onToggleCollapse={handleToggleCollapseDiffFile}
                      onStageFile={mayWork ? handleStageDiffFile : undefined}
                      onUnstageFile={mayWork ? handleUnstageDiffFile : undefined}
                      onRevertFile={mayWork ? handleRequestRevertDiffFile : undefined}
                      onStageHunk={mayWork ? handleStageDiffHunk : undefined}
                      onUnstageHunk={mayWork ? handleUnstageDiffHunk : undefined}
                      onRevertHunk={mayWork ? handleRequestRevertDiffHunk : undefined}
                      onSendHunkComment={onSendToChat ? handleSendHunkComment : undefined}
                    />
                  );
                })
              )}
              <ListEnd shown={drawnFiles} hasMore={drawnFiles < changedFiles.length} onMore={() => setDrawnFiles((n) => n + LIST_PAGE_ROWS)} />
            </div>

            {/* Worktrees */}
            <div className="gv-card">
              <strong>Worktrees ({worktrees.length})</strong>
              {worktrees.map((wt) => (
                <div key={wt.path} className="gv-row-between" style={{ fontSize: 12 }}>
                  <span className="gv-truncate">
                    <strong>{wt.branch}</strong> {wt.isMain ? '(main)' : ''} · <code>{wt.path}</code>
                  </span>
                  <div className="gv-row" style={{ gap: 4 }}>
                    {isDesktopShell() && (
                      <button
                        type="button"
                        className="gv-icon-btn"
                        title="Show in the file manager"
                        aria-label={`Show the worktree ${wt.branch} in the file manager`}
                        onClick={() => {
                          void revealInFileManager(wt.path, wt.path).then((ok) => {
                            if (!ok) onNotify('This folder is not on this computer', 'error');
                          });
                        }}
                      >
                        <FolderOpen size={12} />
                      </button>
                    )}
                    {!wt.isMain && isEverythingHere && (
                      <button
                        type="button"
                        className="gv-icon-btn"
                        title="Remove worktree"
                        aria-label={`Remove worktree ${wt.branch}`}
                        onClick={() => activeCwd && setConfirmRemoveWorktree({ path: wt.path, branch: wt.branch, cwd: activeCwd })}
                      >
                        <Trash2 size={12} />
                      </button>
                    )}
                  </div>
                </div>
              ))}
              {isEverythingHere && (
                <div className="gv-row-wrap">
                  <input
                    className="gv-input"
                    style={{ flex: '1 1 220px', minWidth: 0 }}
                    aria-label="Name of the new branch"
                    placeholder="New branch, such as fix/login"
                    value={newBranch}
                    onChange={(e) => setNewBranch(e.target.value)}
                  />
                  <button
                    type="button"
                    className="gv-btn gv-btn-accent"
                    disabled={creatingWorktree || !isBranchName(toBranchName(newBranch)) || !activeCwd}
                    onClick={async () => {
                      const safe = toBranchName(newBranch);
                      if (!isBranchName(safe) || !activeCwd || creatingWorktreeRef.current) return;
                      const reqClient = client;
                      const reqHostGen = panelHostGenRef.current;
                      const reqCwd = activeCwd;
                      creatingWorktreeRef.current = true;
                      setCreatingWorktree(true);
                      const emptied = emptiedSince();
                      try {
                        await reqClient.call('git.worktree.create', { repoRoot: reqCwd, branchName: safe });
                        if (!isCurrentHost(reqClient, reqHostGen)) return;
                        setNewBranch(emptied(newBranch));
                        await refreshGit();
                        if (!isCurrentHost(reqClient, reqHostGen)) return;
                        onNotify(`The worktree ${safe} was made`, 'success');
                      } catch (err) {
                        if (!isCurrentHost(reqClient, reqHostGen)) return;
                        notifyRpcErr(err);
                      } finally {
                        if (isCurrentHost(reqClient, reqHostGen)) {
                          creatingWorktreeRef.current = false;
                          setCreatingWorktree(false);
                        }
                      }
                    }}
                  >
                    <Plus size={13} /> {creatingWorktree ? 'Adding…' : 'Add'}
                  </button>
                </div>
              )}
            </div>

            {/* Hidden Checkpoints */}
            {checkpoints.length > 0 && (
              <div className="gv-card">
                <strong>Checkpoints of This Chat ({checkpoints.length})</strong>
                {checkpoints.map((cp) => (
                  <div key={cp.id} className="gv-row-between" style={{ fontSize: 12, gap: 6 }}>
                    <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                      {cp.label} · {new Date(cp.createdAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })} · <code>{cp.commitSha.slice(0, 8)}</code>
                      {cp.repoPath && <div className="gv-muted gv-mono">{cp.repoPath}</div>}
                    </span>
                    {isEverythingHere && (
                      <button
                        type="button"
                        className="gv-btn"
                        style={{ flex: 'none' }}
                        onClick={() => {
                          const targetCwd = cp.repoPath ?? activeCwd;
                          if (targetCwd) {
                            setConfirmRestoreCheckpoint({ checkpoint: cp, cwd: targetCwd, sessionCwd: activeCwd });
                          }
                        }}
                      >
                        Go Back to It
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}

            {isEverythingHere && (
              <ForgeCards
                client={client}
                isConnected={state.connection === 'connected'}
                hostId={hostId}
                cwd={activeCwd}
                changes={gitStatus?.branch}
                onNotify={onNotify}
              />
            )}
          </>
        )}

        {activeTab === 'terminal' && (
          <>
            <div className="gv-row-wrap">
              <button type="button" className="gv-btn gv-btn-accent" disabled={creatingPty} onClick={() => void createPtyTab()}>
                <TerminalIcon size={13} /> {creatingPty ? 'Opening…' : 'New Terminal'}
              </button>
              {ptyTabs.map((t) => (
                <button
                  key={t.ptyId}
                  type="button"
                  className={`gv-pill ${t.ptyId === activePtyId ? 'active' : ''}`}
                  onClick={() => setActivePtyId(t.ptyId)}
                >
                  {t.label}{t.running ? '' : ' (ended)'}
                </button>
              ))}
            </div>

            {activePtyId && !hostChangedSinceEffect ? (
              <Suspense fallback={<div className="gv-lazy-fallback">Loading the terminal…</div>}>
                <XtermTerminal
                  key={`${clientHostKey}:${activePtyId}`}
                  client={client}
                  ptyId={activePtyId}
                  isNativePty={activePty?.isNativePty}
                  exitCode={activePty?.exitCode}
                  onNotify={onNotify}
                  onSendToChat={onSendToChat}
                  onKill={(ptyId) => {
                    if (activePty?.running) setConfirmKillPty({ ptyId, label: activePty.label });
                    else void killPtyTab(ptyId);
                  }}
                />
              </Suspense>
            ) : (
              <div className="gv-card gv-muted">
                {ptyProblem || 'No terminal is open. “New Terminal” opens one in the folder of this project.'}
              </div>
            )}
          </>
        )}

        {activeTab === 'preview' && (
          <>
            <div className="gv-row-between">
              <strong>Preview</strong>
              <div className="gv-row">
                <button type="button" className={`gv-icon-btn ${viewportMode === 'desktop' ? 'active' : ''}`} title="Full width" aria-label="Full width" onClick={() => setViewportMode('desktop')}>
                  <Monitor size={14} />
                </button>
                <button type="button" className={`gv-icon-btn ${viewportMode === 'tablet' ? 'active' : ''}`} title="Width of a tablet" aria-label="Width of a tablet" onClick={() => setViewportMode('tablet')}>
                  <Tablet size={14} />
                </button>
                <button type="button" className={`gv-icon-btn ${viewportMode === 'mobile' ? 'active' : ''}`} title="Width of a phone" aria-label="Width of a phone" onClick={() => setViewportMode('mobile')}>
                  <Smartphone size={14} />
                </button>
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  onClick={() => {
                    const reqClient = client;
                    const reqHostGen = panelHostGenRef.current;
                    void lookForServers(reqClient).catch((e: unknown) => {
                      if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(e);
                    });
                  }}
                >
                  Look Again
                </button>
              </div>
            </div>

            {safePreviews.length === 0 ? (
              <div className="gv-card gv-muted">
                {state.connection !== 'connected' ? 'Not connected. Dev servers are shown as soon as the connection is there.'
                  : look === 'running' ? 'Looking for dev servers…'
                    : look === 'failed' ? 'GoodVibes hasn’t looked for dev servers. Press “Look Again”.'
                      : 'No dev server runs at the moment. Start one, then press “Look Again”.'}
              </div>
            ) : (
              <>
                <div className="gv-row-wrap">
                  <select
                    className="gv-select"
                    style={{ flex: '1 1 160px', minWidth: 0 }}
                    aria-label="Dev server"
                    value={currentPreview?.url ?? ''}
                    onChange={(e) => {
                      setSelectedPreviewUrl(e.target.value);
                      if (tunnelHandleRef.current) closePreviewTunnel();
                    }}
                  >
                    {safePreviews.map((p) => (
                      <option key={p.id} value={p.url}>{p.title} ({p.url})</option>
                    ))}
                  </select>
                  {currentPreview && currentPreviewTarget && !isRelayedPreview && (
                    <button
                      type="button"
                      className={`gv-btn ${tunnelState === 'open' || tunnelState === 'connecting' ? 'gv-btn-accent' : ''}`}
                      title="Checks whether GoodVibes gets through to this port, for when the preview stays empty"
                      onClick={() => {
                        if (tunnelState === 'open' || tunnelState === 'connecting') {
                          closePreviewTunnel();
                        } else {
                          void openTunnelForCurrentPreview();
                        }
                      }}
                    >
                      <Radio size={13} /> {tunnelState === 'open' || tunnelState === 'connecting' ? 'End the Check' : 'Check the Port'}
                    </button>
                  )}
                  <button
                    type="button"
                    className="gv-icon-btn"
                    title="Load the page again"
                    aria-label="Load the page again"
                    onClick={() => setPreviewNonce((n) => n + 1)}
                  >
                    <RefreshCw size={14} />
                  </button>
                  {currentPreview && externalPreviewUrl && (
                    <button
                      type="button"
                      className="gv-icon-btn"
                      title="Open in the browser"
                      aria-label="Open in the browser"
                      onClick={() => void openExternalUrl(externalPreviewUrl)}
                    >
                      <ExternalLink size={14} />
                    </button>
                  )}
                  {isDesktopShell() && currentPreview && (() => {
                    const parsed = parseSafeDaemonUrl(currentPreview.url);
                    const isLoopbackPreview = Boolean(
                      parsed
                      && (parsed.protocol === 'http:' || parsed.protocol === 'https:')
                      && isLoopbackHostName(parsed.hostname)
                      && parsed.port,
                    );
                    if (!isLoopbackPreview) return null;
                    return (
                      <>
                        <button
                          type="button"
                          className="gv-btn"
                          onClick={() => {
                            void openDesktopPreviewWindow(currentPreview.url, currentPreview.title).then((ok) => {
                              if (ok) {
                                setPreviewWindowOpen(true);
                              } else {
                                onNotify('The window could not be opened', 'error');
                              }
                            });
                          }}
                        >
                          <AppWindow size={13} /> Open in Its Own Window
                        </button>
                        {previewWindowOpen && (
                          <button
                            type="button"
                            className="gv-btn"
                            onClick={() => {
                              void closeDesktopPreviewWindow().then(() => {
                                setPreviewWindowOpen(false);
                              });
                            }}
                          >
                            <X size={12} /> Close Window
                          </button>
                        )}
                      </>
                    );
                  })()}
                </div>
                {isRelayedPreview && (
                  <div className="gv-card" data-preview-relay-mode="true" style={{ fontSize: 12 }}>
                    The page comes over the relay, encrypted on the way.
                  </div>
                )}
                {tunnelState !== 'idle' && (
                  <div className="gv-card" data-preview-tunnel-state={tunnelState} style={{ fontSize: 12 }}>
                    <div className="gv-row-between">
                      <span>
                        <strong>Port {tunnelPort ?? currentPreviewTarget?.port}</strong>
                      </span>
                      <span className={`gv-pill ${tunnelState === 'open' ? 'gv-pill-ok' : tunnelState === 'closed' ? 'gv-pill-warn' : ''}`}>
                        {tunnelState === 'open' ? 'can be reached' : tunnelState === 'connecting' ? 'checking…' : 'no connection'}
                      </span>
                    </div>
                    <div className="gv-row-between" style={{ fontSize: 11 }}>
                      <span className="gv-muted">Received: {tunnelBytesRx.toLocaleString()} bytes</span>
                      <div className="gv-row" style={{ gap: 6 }}>
                        <button
                          type="button"
                          className="gv-btn"
                          disabled={tunnelState !== 'open'}
                          onClick={() => {
                            setTunnelProbeExcerpt('');
                            tunnelHandleRef.current?.probeHttp('/');
                          }}
                        >
                          Ask for the Page
                        </button>
                        <button type="button" className="gv-btn" onClick={closePreviewTunnel}>
                          Close
                        </button>
                      </div>
                    </div>
                    {tunnelError && (
                      <div className="gv-banner-warn" style={{ fontSize: 11 }}>{tunnelError}</div>
                    )}
                    {tunnelProbeExcerpt && (
                      <pre className="gv-code" style={{ maxHeight: 120, overflow: 'auto', fontSize: 11 }}>{tunnelProbeExcerpt}</pre>
                    )}
                  </div>
                )}
                {currentPreview && (
                  isRelayedPreview && resolvedPreview?.relayPath ? (
                    <RelayedPreview
                      key={`${resolvedPreview.relayPath}-${previewNonce}`}
                      client={client}
                      relayPath={resolvedPreview.relayPath}
                      title={currentPreview.title}
                      viewportMode={viewportMode}
                    />
                  ) : (
                    <FramedPreview
                      key={`${effectivePreviewUrl}-${previewNonce}`}
                      url={effectivePreviewUrl}
                      title={currentPreview.title}
                      viewportMode={viewportMode}
                    />
                  )
                )}
              </>
            )}
          </>
        )}

        {activeTab === 'plugins' && (
          <>
            <div className="gv-row-between">
              <strong>Panels of Plugins{pluginPanels.panels ? ` (${pluginPanels.panels.length})` : ''}</strong>
              <button
                type="button"
                className="gv-icon-btn"
                title="Load the panels again"
                aria-label="Load the panels again"
                onClick={pluginPanels.refresh}
              >
                <RefreshCw size={14} />
              </button>
            </div>
            {pluginPanels.error && (
              <div className="gv-banner-warn" role="alert" style={{ fontSize: 12 }}>
                {pluginPanels.error}
              </div>
            )}
            {pluginPanels.panels?.length === 0 && (
              <div className="gv-card gv-muted">
                No plugin has a panel. The panels of plugins appear here by themselves.
              </div>
            )}
            {pluginPanels.panels !== undefined && pluginPanels.panels.length > 0 && (
              <>
                <div className="gv-row" style={{ gap: 6 }}>
                  <select
                    className="gv-select"
                    style={{ flex: 1 }}
                    aria-label="Panel to show"
                    value={openPanelKey}
                    onChange={(e) => selectPluginPanel(e.target.value)}
                  >
                    {pluginPanels.panels.map((p) => {
                      const key = panelKeyOf(p);
                      return (
                        <option key={key} value={key}>
                          {p.title} ({p.pluginId})
                        </option>
                      );
                    })}
                  </select>
                  {onOpenPluginPage && openPanelKey && (
                    <button
                      type="button"
                      className="gv-btn"
                      onClick={() => onOpenPluginPage(openPanelKey)}
                    >
                      <ExternalLink size={12} /> Full Page
                    </button>
                  )}
                </div>
                {pluginPanels.isLoading && !pluginPanels.panel && (
                  <div className="gv-card gv-muted">Loading the panel…</div>
                )}
                {pluginPanels.panel && (
                  <Suspense fallback={<div className="gv-card gv-muted">Loading the panel…</div>}>
                    <PluginPanelRenderer
                      key={openPanelKey}
                      panel={pluginPanels.panel}
                      remade={pluginPanels.remade}
                      client={client}
                      httpBaseUrl={normalizeHttpBaseUrl(client.getActiveRoute?.()?.httpBaseUrl ?? client.getActiveRoute?.()?.url ?? '') || undefined}
                      invokingActionId={pluginPanels.runningActionId}
                      onInvokeAction={pluginPanels.invoke}
                      onRequestDangerAction={setConfirmPluginAction}
                      onMoreRows={pluginPanels.loadMoreRows}
                    />
                  </Suspense>
                )}
              </>
            )}
            <McpServerPages
              client={client}
              isConnected={state.connection === 'connected'}
              sessionId={activeSessionId}
              httpBaseUrl={normalizeHttpBaseUrl(client.getActiveRoute?.()?.httpBaseUrl ?? client.getActiveRoute?.()?.url ?? '') || undefined}
            />
          </>
        )}

        <Tab id="ops" shown={activeTab}>
          <Suspense fallback={<div className="gv-card gv-muted">Loading…</div>}>
            <SessionOpsPanel client={client} state={state} activeSessionId={activeSessionId} onSelectSession={onSelectSession} onNotify={onNotify} />
          </Suspense>
        </Tab>
      </div>

      <ConfirmDialog
        open={confirmRevertFilePath !== null}
        title="Take Back the Changes of This File?"
        message={confirmRevertFilePath?.oldPath
          ? `“${confirmRevertFilePath.oldPath}” comes back as it is in the last commit, and “${confirmRevertFilePath.filePath}” is removed. What was changed since is lost.`
          : `“${confirmRevertFilePath?.filePath ?? ''}” becomes what it is in the last commit. What was changed since is lost.`}
        confirmLabel="Take Back"
        danger
        onCancel={() => setConfirmRevertFilePath(null)}
        onConfirm={async () => {
          const pending = confirmRevertFilePath;
          setConfirmRevertFilePath(null);
          if (!pending || pending.cwd !== activeCwdRef.current) return;
          const reqClient = client;
          const reqHostGen = panelHostGenRef.current;
          try {
            await reqClient.call('git.revertFile', { cwd: pending.cwd, filePath: pending.filePath, ...(pending.oldPath ? { oldPath: pending.oldPath } : {}) });
            if (!isCurrentHost(reqClient, reqHostGen)) return;
            await refreshGit();
            if (!isCurrentHost(reqClient, reqHostGen)) return;
            onNotify(`${pending.oldPath ?? pending.filePath} is as it was in the last commit`, 'info');
          } catch (err) {
            if (!isCurrentHost(reqClient, reqHostGen)) return;
            notifyRpcErr(err);
          }
        }}
      />

      <ConfirmDialog
        open={confirmRevertHunk !== null}
        title="Take Back This Part?"
        message={confirmRevertHunk ? `This change of “${confirmRevertHunk.filePath}” is lost:\n\n${confirmRevertHunk.hunk.lines.slice(0, 6).map((l) => l.text).join('\n')}${confirmRevertHunk.hunk.lines.length > 6 ? `\n… and ${(confirmRevertHunk.hunk.lines.length - 6).toLocaleString()} more lines` : ''}` : ''}
        confirmLabel="Take Back"
        danger
        onCancel={() => setConfirmRevertHunk(null)}
        onConfirm={async () => {
          const pending = confirmRevertHunk;
          setConfirmRevertHunk(null);
          if (!pending || pending.cwd !== activeCwdRef.current) return;
          const reqClient = client;
          const reqHostGen = panelHostGenRef.current;
          try {
            await reqClient.call('git.revertHunk', { cwd: pending.cwd, patch: pending.hunk.patch });
            if (!isCurrentHost(reqClient, reqHostGen)) return;
            await refreshGit();
            if (!isCurrentHost(reqClient, reqHostGen)) return;
            onNotify(`Took back this part of ${pending.filePath}`, 'info');
          } catch (err) {
            if (!isCurrentHost(reqClient, reqHostGen)) return;
            notifyRpcErr(err);
          }
        }}
      />
      {confirmRemoveWorktree !== null && confirmRemoveWorktree.cwd === activeCwd && (
        <RemoveWorktreeDialog
          target={confirmRemoveWorktree}
          client={client}
          onClose={(removed) => {
            setConfirmRemoveWorktree(null);
            void refreshGit();
            if (removed) onNotify(removed, 'info');
          }}
        />
      )}

      <ConfirmDialog
        open={confirmRestoreCheckpoint !== null}
        title="Go Back to This Checkpoint?"
        message={`The files${confirmRestoreCheckpoint?.checkpoint.sessionId ? ' and this chat' : ''} go back to “${confirmRestoreCheckpoint?.checkpoint.label ?? ''}”. How the files are now is kept as a checkpoint of its own.`}
        confirmLabel="Go Back"
        danger
        onCancel={() => setConfirmRestoreCheckpoint(null)}
        onConfirm={async () => {
          const pending = confirmRestoreCheckpoint;
          setConfirmRestoreCheckpoint(null);
          if (!pending || pending.sessionCwd !== activeCwdRef.current) return;
          const reqClient = client;
          const reqHostGen = panelHostGenRef.current;
          try {
            const res = pending.checkpoint.sessionId
              ? await reqClient.call<RestoreAnswer>('session.restoreCheckpoint', {
                  sessionId: pending.checkpoint.sessionId,
                  checkpointId: pending.checkpoint.id,
                })
              : await reqClient.call<RestoreAnswer>('git.checkpoint.restore', { cwd: pending.cwd, checkpoint: pending.checkpoint });
            if (!isCurrentHost(reqClient, reqHostGen)) return;
            await refreshGit();
            if (!isCurrentHost(reqClient, reqHostGen)) return;
            onNotify(
              [`The files are as they were at “${pending.checkpoint.label}”`, describeLeftAlone(res)].filter(Boolean).join('. '),
              'success',
            );
          } catch (err) {
            if (!isCurrentHost(reqClient, reqHostGen)) return;
            notifyRpcErr(err);
          }
        }}
      />

      <ConfirmDialog
        open={confirmKillPty !== null}
        title="Close the Terminal?"
        message={`Everything that runs in “${confirmKillPty?.label ?? ''}” ends with it.`}
        confirmLabel="Close Terminal"
        danger
        onCancel={() => setConfirmKillPty(null)}
        onConfirm={() => {
          const target = confirmKillPty;
          setConfirmKillPty(null);
          if (target) void killPtyTab(target.ptyId);
        }}
      />

      <ConfirmDialog
        open={confirmStopFleetNode !== null}
        title="Stop This Agent?"
        message={`“${confirmStopFleetNode?.label ?? ''}” stops in the middle of its work.`}
        confirmLabel="Stop Agent"
        danger
        onCancel={() => setConfirmStopFleetNode(null)}
        onConfirm={() => {
          const target = confirmStopFleetNode;
          setConfirmStopFleetNode(null);
          if (!target) return;
          const reqClient = client;
          const reqHostGen = panelHostGenRef.current;
          void reqClient.call('fleet.stop', { nodeId: target.nodeId }).catch((e) => {
            if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(e);
          });
        }}
      />

      <ConfirmDialog
        open={confirmPluginAction !== null}
        title={`${confirmPluginAction?.label ?? ''}?`}
        message={`The plugin says that this can delete or change something for good.`}
        confirmLabel={confirmPluginAction?.label ?? ''}
        danger
        onCancel={() => setConfirmPluginAction(null)}
        onConfirm={() => {
          const target = confirmPluginAction;
          setConfirmPluginAction(null);
          if (target) void pluginPanels.invoke(target.panelId, target.actionId);
        }}
      />

      {branchCompareOpen && (
        <Suspense fallback={null}>
          <BranchCompareDrawer
            open={branchCompareOpen}
            initialMode="git"
            onClose={() => setBranchCompareOpen(false)}
            client={client}
            activeCwd={activeCwd}
            onNotify={onNotify}
          />
        </Suspense>
      )}
    </aside>
  );
}
