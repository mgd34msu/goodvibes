import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AppWindow,
  ExternalLink,
  FolderOpen,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequest,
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
import { describeLeftAlone, elsewhereLine, type ClientRuntimeState, type GoodVibesClient } from '@goodvibes/client-runtime';
import { DRIVER_IDS, type DriverId } from '@goodvibes/contracts';
import { normalizeHttpBaseUrl } from '../app/routes-and-cluster.ts';
import {
  closeDesktopPreviewWindow,
  isDesktopShell,
  isLoopbackHostName,
  openDesktopPreviewWindow,
  openExternalUrl,
  parseSafeDaemonUrl,
  revealInFileManager,
} from '../lib/desktop-bridge.ts';
import { listChangedFiles, withAllLines, type ChangedFile, type GitChanges, type GitFileState } from '../lib/changed-files.ts';
import type { ParsedDiffHunk } from '../lib/diff-parser.ts';
import {
  buildPreviewTunnelWsUrl,
  extractPreviewTargetPort,
  fetchRelayedPreviewDocument,
  mintPreviewTunnelTicket,
  openPreviewTunnelClient,
  resolveDaemonBaseUrlForPreviewTunnel,
  resolvePreviewTunnelUrl,
  type PreviewTunnelClientHandle,
  type PreviewTunnelState,
  type RelayedPreviewDocument,
} from '../lib/preview-tunnel-client.ts';
import { errMsg, isRpcNotFound } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError, resolveClientAuthToken } from '../lib/step-up-rpc.ts';
import { DiffFileCard } from './DiffFileCard.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import type {
  PluginPanelDescriptor,
  PluginPanelSlot,
  RenderedPluginPanel,
} from './PluginPanelRenderer.tsx';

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
const McpAppFrame = lazy(() =>
  import('./McpAppFrame.tsx').then((m) => ({ default: m.McpAppFrame })),
);

export type InspectorTab = 'fleet' | 'git' | 'terminal' | 'preview' | 'plugins' | 'ops';

const VALID_PANEL_SLOTS = new Set<string>(['inspector', 'page', 'work', 'places']);

function normalizeInspectorPanelSlot(raw: string | undefined): PluginPanelSlot | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().toLowerCase();
  return VALID_PANEL_SLOTS.has(trimmed) ? (trimmed as PluginPanelSlot) : undefined;
}

interface RawPluginPanelEntry {
  readonly pluginId: string;
  readonly panelId?: string | undefined;
  readonly id?: string | undefined;
  readonly title: string;
  readonly slot?: string | undefined;
  readonly pageSlot?: string | undefined;
  readonly description?: string | undefined;
  readonly hasActions?: boolean | undefined;
  readonly hasUiHtml?: boolean | undefined;
}

function mapPluginPanelDescriptor(p: RawPluginPanelEntry): PluginPanelDescriptor {
  const slot = normalizeInspectorPanelSlot(p.slot ?? p.pageSlot);
  const pageSlot = normalizeInspectorPanelSlot(p.pageSlot);
  return {
    pluginId: p.pluginId,
    id: p.panelId ?? p.id ?? '',
    title: p.title,
    ...(slot ? { slot } : {}),
    ...(pageSlot ? { pageSlot } : {}),
    ...(p.description ? { description: p.description } : {}),
    ...(p.hasActions !== undefined ? { hasActions: p.hasActions } : {}),
    ...(p.hasUiHtml !== undefined ? { hasUiHtml: p.hasUiHtml } : {}),
  };
}

async function fetchPluginPanels(reqClient: GoodVibesClient): Promise<readonly PluginPanelDescriptor[]> {
  try {
    const res = await reqClient.call<{ readonly panels?: readonly RawPluginPanelEntry[] | undefined }>('plugins.listPanels', {});
    return (Array.isArray(res?.panels) ? res.panels : []).map(mapPluginPanelDescriptor);
  } catch (err) {
    if (!isRpcNotFound(err)) throw err;
    const legacy = await reqClient.call<{ readonly surfaces?: { readonly panels?: readonly RawPluginPanelEntry[] | undefined } | undefined }>('plugins.list', {});
    return (Array.isArray(legacy?.surfaces?.panels) ? legacy.surfaces.panels : []).map(mapPluginPanelDescriptor);
  }
}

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
  readonly initialPluginPanelKey?: string | undefined;
  readonly onSelectPluginPanelKey?: ((key: string) => void) | undefined;
  readonly onOpenPluginPage?: ((panelKey: string) => void) | undefined;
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
    initialPluginPanelKey,
    onSelectPluginPanelKey,
    onOpenPluginPage,
  } = props;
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
  const [pullRequests, setPullRequests] = useState<PullRequestView[]>([]);
  const [collapsedFiles, setCollapsedFiles] = useState<Record<string, boolean>>({});
  const [confirmRevertFilePath, setConfirmRevertFilePath] = useState<{ readonly filePath: string; readonly oldPath?: string; readonly cwd: string } | null>(null);
  const [confirmRevertHunk, setConfirmRevertHunk] = useState<{ readonly filePath: string; readonly hunk: ParsedDiffHunk; readonly cwd: string } | null>(null);
  const [confirmRemoveWorktree, setConfirmRemoveWorktree] = useState<{ readonly path: string; readonly branch: string; readonly cwd: string } | null>(null);
  const [confirmRestoreCheckpoint, setConfirmRestoreCheckpoint] = useState<{
    readonly checkpoint: ClientRuntimeState['checkpointsBySession'][string][number];
    readonly cwd: string;
    readonly sessionCwd: string;
  } | null>(null);
  const [savingCheckpoint, setSavingCheckpoint] = useState(false);
  const savingCheckpointRef = useRef(false);
  const [committingGit, setCommittingGit] = useState(false);
  const committingGitRef = useRef(false);
  const [creatingWorktree, setCreatingWorktree] = useState(false);
  const creatingWorktreeRef = useRef(false);
  const [creatingPr, setCreatingPr] = useState(false);
  const creatingPrRef = useRef(false);
  const [newBranch, setNewBranch] = useState('');
  const [commitMessage, setCommitMessage] = useState('');
  const [stageAllOnCommit, setStageAllOnCommit] = useState(true);
  const [ghRepo, setGhRepo] = useState('');
  const [prTitle, setPrTitle] = useState('');
  const [prHead, setPrHead] = useState('');
  const [prBase, setPrBase] = useState('main');
  const [prReviewNumber, setPrReviewNumber] = useState('');
  const [prReviewEvent, setPrReviewEvent] = useState<'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT'>('COMMENT');
  const [prReviewBody, setPrReviewBody] = useState('');
  const [submittingPrReview, setSubmittingPrReview] = useState(false);
  const submittingPrReviewRef = useRef(false);
  const [ghChecks, setGhChecks] = useState<Array<{ name: string; status: string; conclusion?: string }>>([]);
  const [branchCompareOpen, setBranchCompareOpen] = useState(false);

  // Multi-tab PTY terminal state
  const [ptyTabs, setPtyTabs] = useState<PtyTabEntry[]>([]);
  const ptyTabsRef = useRef<PtyTabEntry[]>(ptyTabs);
  ptyTabsRef.current = ptyTabs;
  const [activePtyId, setActivePtyId] = useState<string | null>(null);
  const [creatingPty, setCreatingPty] = useState(false);
  const creatingPtyRef = useRef(false);
  const [confirmKillPty, setConfirmKillPty] = useState<{ readonly ptyId: string; readonly label: string } | null>(null);

  // Live Preview state
  const [selectedPreviewUrl, setSelectedPreviewUrl] = useState<string>('');
  const [previewNonce, setPreviewNonce] = useState(0);
  const [previewWindowOpen, setPreviewWindowOpen] = useState(false);
  const [viewportMode, setViewportMode] = useState<'desktop' | 'tablet' | 'mobile'>('desktop');
  const [tunnelState, setTunnelState] = useState<PreviewTunnelState | 'idle'>('idle');
  const [tunnelUrl, setTunnelUrl] = useState<string>('');
  const [tunnelPort, setTunnelPort] = useState<number | null>(null);
  const [tunnelBytesRx, setTunnelBytesRx] = useState(0);
  const [tunnelProbeExcerpt, setTunnelProbeExcerpt] = useState('');
  const [tunnelError, setTunnelError] = useState<string | null>(null);
  const [relayedPreviewDoc, setRelayedPreviewDoc] = useState<RelayedPreviewDocument | null>(null);
  const [relayedPreviewLoading, setRelayedPreviewLoading] = useState(false);
  const [relayedPreviewNavViolation, setRelayedPreviewNavViolation] = useState(false);
  const relayedPreviewLoadCountRef = useRef(0);
  const tunnelHandleRef = useRef<PreviewTunnelClientHandle | null>(null);
  const tunnelGenRef = useRef(0);

  // Plugin Panels state
  const [pluginPanels, setPluginPanels] = useState<readonly PluginPanelDescriptor[]>([]);
  const [selectedPluginPanelKey, setSelectedPluginPanelKey] = useState<string>(() => initialPluginPanelKey ?? '');
  const selectedPluginPanelKeyRef = useRef(selectedPluginPanelKey);
  selectedPluginPanelKeyRef.current = selectedPluginPanelKey;
  const onSelectPluginPanelKeyRef = useRef(onSelectPluginPanelKey);
  onSelectPluginPanelKeyRef.current = onSelectPluginPanelKey;
  const selectPluginPanel = useCallback((nextKey: string): void => {
    setSelectedPluginPanelKey(nextKey);
    onSelectPluginPanelKeyRef.current?.(nextKey);
  }, []);
  const [renderedPluginPanel, setRenderedPluginPanel] = useState<RenderedPluginPanel | null>(null);
  const [pluginPanelError, setPluginPanelError] = useState<string | null>(null);
  const [pluginPanelLoading, setPluginPanelLoading] = useState(false);
  const [invokingPluginActionId, setInvokingPluginActionId] = useState<string | null>(null);
  const [confirmPluginAction, setConfirmPluginAction] = useState<{
    readonly panelId: string;
    readonly actionId: string;
    readonly label: string;
  } | null>(null);
  const [mcpAppServerId, setMcpAppServerId] = useState('');
  const [mcpAppUri, setMcpAppUri] = useState('');
  const [mcpAppOpen, setMcpAppOpen] = useState(false);
  const pluginPanelGenRef = useRef(0);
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
    setTunnelUrl('');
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
  const ghPrReqGenRef = useRef(0);
  const createPrGenRef = useRef(0);
  const ghChecksReqGenRef = useRef(0);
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
      ghPrReqGenRef.current += 1;
      createPrGenRef.current += 1;
      ghChecksReqGenRef.current += 1;
      pluginPanelGenRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (prevClientRef.current !== client) {
      prevClientRef.current = client;
      panelHostGenRef.current += 1;
      // Host switched: tear down any open PreviewTunnel WS and reset host-scoped inspector state
      closePreviewTunnel();
      setSelectedPreviewUrl('');
      setRelayedPreviewDoc(null);
      setRelayedPreviewLoading(false);
      pluginPanelGenRef.current += 1;
      setPluginPanels([]);
      setSelectedPluginPanelKey('');
      setRenderedPluginPanel(null);
      setPluginPanelError(null);
      setPluginPanelLoading(false);
      setInvokingPluginActionId(null);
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
      committingGitRef.current = false;
      setCommittingGit(false);
      creatingWorktreeRef.current = false;
      setCreatingWorktree(false);
      creatingPrRef.current = false;
      setCreatingPr(false);
      submittingPrReviewRef.current = false;
      setSubmittingPrReview(false);
      setPrReviewNumber('');
      setPrReviewBody('');
      gitReqGenRef.current += 1;
      ghPrReqGenRef.current += 1;
      createPrGenRef.current += 1;
      ghChecksReqGenRef.current += 1;
      setGitStatus(null);
      setGitChanges(null);
      setGitChangesError('');
      setWorktrees([]);
      setPullRequests([]);
      setGhChecks([]);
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
      ghPrReqGenRef.current += 1;
      createPrGenRef.current += 1;
      ghChecksReqGenRef.current += 1;
      creatingPrRef.current = false;
      setCreatingPr(false);
      submittingPrReviewRef.current = false;
      setSubmittingPrReview(false);
      setPrReviewNumber('');
      setPrReviewBody('');
      setConfirmRevertFilePath(null);
      setConfirmRevertHunk(null);
      setConfirmRemoveWorktree(null);
      setConfirmRestoreCheckpoint(null);
      setGitStatus(null);
      setGitChanges(null);
      setGitChangesError('');
      setWorktrees([]);
      setPullRequests([]);
      setGhChecks([]);
    }
  }, [activeCwd]);

  useEffect(() => {
    setConfirmPluginAction(null);
  }, [selectedPluginPanelKey]);

  const refreshGit = async (modeOverride?: 'head' | 'unstaged' | 'staged'): Promise<void> => {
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
    const mode = modeOverride ?? diffMode;
    const reqGen = ++gitReqGenRef.current;
    try {
      const [s, d, wt] = await Promise.all([
        reqClient.call<GitStatusView>('git.status', { cwd: reqCwd }),
        reqClient.call<GitChanges>('git.diff', { cwd: reqCwd, mode, newFiles: true }),
        reqClient.call<{ worktrees: WorktreeView[] }>('git.worktree.list', { cwd: reqCwd }),
      ]);
      if (reqGen !== gitReqGenRef.current || activeClientRef.current !== reqClient || panelHostGenRef.current !== reqHostGen || activeCwdRef.current !== reqCwd) return;
      const status = s && typeof s === 'object' ? s : null;
      setGitStatus(status);
      setGitChanges({
        mode,
        diff: typeof d?.diff === 'string' ? d.diff : '',
        ...(Array.isArray(d?.counts) ? { counts: d.counts } : {}),
        status: Array.isArray(status?.files) ? status.files : [],
      });
      setGitChangesError('');
      setWorktrees(Array.isArray(wt?.worktrees) ? wt.worktrees : []);
    } catch (err) {
      if (reqGen !== gitReqGenRef.current || activeClientRef.current !== reqClient || panelHostGenRef.current !== reqHostGen || activeCwdRef.current !== reqCwd) return;
      const text = errMsg(err);
      setGitStatus(null);
      setGitChanges(null);
      setGitChangesError(/not a git repository/i.test(text) ? 'This folder is not in a Git repository.' : text);
      setWorktrees([]);
    }
  };

  useEffect(() => {
    if (state.connection !== 'connected') return undefined;
    let cancelled = false;
    if (activeTab === 'git') void refreshGit();
    if (activeTab === 'terminal') {
      void client.call<{ sessions?: Array<{ ptyId?: string; shell?: string; isNativePty?: boolean }> }>('pty.list', {})
        .then((res) => {
          if (cancelled) return;
          const rawSessions = Array.isArray(res?.sessions) ? res.sessions : [];
          const mapped = rawSessions
            .filter((s): s is { ptyId: string; shell?: string; isNativePty?: boolean } => Boolean(s && typeof s.ptyId === 'string' && s.ptyId))
            .map((s, i) => ({
              ptyId: s.ptyId,
              label: `Shell ${i + 1}`,
              isNativePty: Boolean(s.isNativePty),
            }));
          setPtyTabs(mapped);
          setActivePtyId((prev) =>
            prev && mapped.some((t) => t.ptyId === prev) ? prev : (mapped[0]?.ptyId ?? null),
          );
        })
        .catch(() => {});
    }
    if (activeTab === 'plugins') {
      const refreshPluginPanelsList = (): void => {
        void fetchPluginPanels(client)
          .then((panels) => {
            if (cancelled) return;
            setPluginPanels(panels);
            const prev = selectedPluginPanelKeyRef.current;
            const preferred = prev && panels.some((p) => `${p.pluginId}:${p.id}` === prev)
              ? prev
              : (initialPluginPanelKey && panels.some((p) => `${p.pluginId}:${p.id}` === initialPluginPanelKey)
                ? initialPluginPanelKey
                : (panels[0] ? `${panels[0].pluginId}:${panels[0].id}` : ''));
            if (preferred !== prev) {
              selectPluginPanel(preferred);
            } else if (preferred) {
              void loadPluginPanel(preferred);
            } else {
              pluginPanelGenRef.current += 1;
              setRenderedPluginPanel(null);
            }
          })
          .catch(() => {
            if (!cancelled) setPluginPanels([]);
          });
      };
      refreshPluginPanelsList();
      const unsubPluginChanged = typeof client.subscribeEvents === 'function'
        ? client.subscribeEvents((env) => {
            const rawEv = (env as { event?: Record<string, unknown> })?.event;
            if (rawEv && rawEv['type'] === 'plugin.changed') {
              refreshPluginPanelsList();
            }
          })
        : undefined;
      return () => {
        cancelled = true;
        gitReqGenRef.current += 1;
        unsubPluginChanged?.();
      };
    }
    return () => {
      cancelled = true;
      gitReqGenRef.current += 1;
    };
  }, [activeTab, activeCwd, state.connection, client, initialPluginPanelKey, selectPluginPanel]);

  const loadPluginPanel = async (panelKey: string): Promise<void> => {
    const reqClient = client;
    const reqHostGen = panelHostGenRef.current;
    const reqGen = ++pluginPanelGenRef.current;
    if (!panelKey) {
      setRenderedPluginPanel(null);
      return;
    }
    setPluginPanelLoading(true);
    setPluginPanelError(null);
    try {
      const rendered = await reqClient.call<RenderedPluginPanel>('plugins.renderPanel', {
        panelId: panelKey,
        width: 80,
        height: 24,
      });
      if (reqGen !== pluginPanelGenRef.current || activeClientRef.current !== reqClient || panelHostGenRef.current !== reqHostGen) return;
      setRenderedPluginPanel(rendered);
    } catch (err) {
      if (reqGen !== pluginPanelGenRef.current || activeClientRef.current !== reqClient || panelHostGenRef.current !== reqHostGen) return;
      setRenderedPluginPanel(null);
      setPluginPanelError(errMsg(err));
    } finally {
      if (reqGen === pluginPanelGenRef.current && activeClientRef.current === reqClient && panelHostGenRef.current === reqHostGen) {
        setPluginPanelLoading(false);
      }
    }
  };

  const invokePluginPanelAction = async (panelKey: string, actionId: string, payload?: unknown): Promise<void> => {
    if (!panelKey || !actionId || invokingPluginActionId !== null) return;
    const reqClient = client;
    const reqHostGen = panelHostGenRef.current;
    const reqPanelGen = pluginPanelGenRef.current;
    setInvokingPluginActionId(actionId);
    setPluginPanelError(null);
    try {
      const res = await reqClient.call<{
        readonly ok?: boolean | undefined;
        readonly message?: string | undefined;
      }>('plugins.invokePanelAction', {
        panelId: panelKey,
        actionId,
        ...(payload !== undefined ? { payload } : {}),
      });
      if (activeClientRef.current !== reqClient || panelHostGenRef.current !== reqHostGen || pluginPanelGenRef.current !== reqPanelGen) {
        return;
      }
      if (res && typeof res === 'object' && typeof res.message === 'string' && res.message.trim()) {
        onNotify(res.message.trim(), 'info');
      }
      await loadPluginPanel(panelKey);
    } catch (err) {
      if (activeClientRef.current !== reqClient || panelHostGenRef.current !== reqHostGen || pluginPanelGenRef.current !== reqPanelGen) {
        return;
      }
      const msg = errMsg(err);
      setPluginPanelError(msg);
      onNotify(msg, 'error');
    } finally {
      if (activeClientRef.current === reqClient && panelHostGenRef.current === reqHostGen) {
        setInvokingPluginActionId(null);
      }
    }
  };

  useEffect(() => {
    if (activeTab !== 'plugins' || state.connection !== 'connected' || hostChangedSinceEffect) return;
    if (!selectedPluginPanelKey) {
      pluginPanelGenRef.current += 1;
      setRenderedPluginPanel(null);
      setPluginPanelError(null);
      setPluginPanelLoading(false);
      return;
    }
    void loadPluginPanel(selectedPluginPanelKey);
  }, [activeTab, selectedPluginPanelKey, state.connection, client, hostChangedSinceEffect]);

  const changedFiles = useMemo(
    () => (gitChanges ? listChangedFiles(gitChanges, gitChanges.status, gitChanges.mode) : []),
    [gitChanges],
  );
  const changedFilesRef = useRef(changedFiles);
  changedFilesRef.current = changedFiles;
  const gitChangesRef = useRef(gitChanges);
  gitChangesRef.current = gitChanges;
  /** Files of `of` that did not fit in with the others and were asked for by themselves. */
  const [loadedFiles, setLoadedFiles] = useState<{ readonly of: GitChangesView | null; readonly files: ReadonlyMap<string, ChangedFile> }>({ of: null, files: new Map() });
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
        await reqClient.call('git.stage', { cwd, paths: paths.length > 0 ? paths : [filePath] });
        if (!isCurrentHost(reqClient, reqHostGen)) return;
        await refreshGitRef.current();
        if (!isCurrentHost(reqClient, reqHostGen)) return;
        onNotifyRef.current(`Staged ${filePath}`, 'info');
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

  const handleLoadDiffFile = useCallback((filePath: string) => {
    const reqClient = activeClientRef.current;
    const reqHostGen = panelHostGenRef.current;
    const of = gitChangesRef.current;
    const file = changedFilesRef.current.find((f) => f.path === filePath);
    if (!of || !file) return;
    void reqClient.call<GitChanges>('git.diff', { cwd: activeCwdRef.current, mode: of.mode, newFiles: true, filePath })
      .then((changes) => {
        if (!isCurrentHost(reqClient, reqHostGen) || gitChangesRef.current !== of) return;
        setLoadedFiles((prev) => ({
          of,
          files: new Map<string, ChangedFile>([...(prev.of === of ? prev.files : []), [filePath, withAllLines(file, changes)]]),
        }));
      })
      .catch((err: unknown) => {
        if (isCurrentHost(reqClient, reqHostGen)) onNotifyRef.current(errMsg(err), 'error');
      });
  }, []);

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
        onNotifyRef.current(`Staged hunk in ${filePath}`, 'info');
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
        onNotifyRef.current(`Unstaged hunk in ${filePath}`, 'info');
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
    const excerpt = hunk.lines.slice(0, 8).map((l) => l.text).join('\n');
    onSendToChatRef.current?.(
      `Review comment on \`${filePath}:${hunk.newStart}\` (${hunk.header}):\n\`\`\`diff\n${excerpt}\n\`\`\`\n${comment}`,
    );
    onNotifyRef.current(`Sent review comment for ${filePath}:${hunk.newStart}`, 'success');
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

  useEffect(() => {
    relayedPreviewLoadCountRef.current = 0;
    setRelayedPreviewNavViolation(false);
    if (activeTab !== 'preview' || !isRelayedPreview || !resolvedPreview?.relayPath) {
      setRelayedPreviewDoc(null);
      setRelayedPreviewLoading(false);
      return undefined;
    }
    const controller = new AbortController();
    setRelayedPreviewLoading(true);
    void fetchRelayedPreviewDocument(client, resolvedPreview.relayPath, { signal: controller.signal })
      .then((doc) => {
        if (!controller.signal.aborted) {
          relayedPreviewLoadCountRef.current = 0;
          setRelayedPreviewNavViolation(false);
          setRelayedPreviewDoc(doc);
          setRelayedPreviewLoading(false);
        }
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          setRelayedPreviewDoc({
            ok: false,
            status: 0,
            contentType: 'text/plain',
            error: errMsg(err),
          });
          setRelayedPreviewLoading(false);
        }
      });
    return () => controller.abort();
  }, [activeTab, client, isRelayedPreview, resolvedPreview?.relayPath, previewNonce]);

  const openTunnelForCurrentPreview = async (): Promise<void> => {
    if (!currentPreview || !currentPreviewTarget) return;
    const reqClient = client;
    const reqHostGen = panelHostGenRef.current;
    closePreviewTunnel();
    const gen = ++tunnelGenRef.current;
    const daemonBaseUrl = resolveDaemonBaseUrlForPreviewTunnel(reqClient);
    if (!daemonBaseUrl) {
      const msg = 'Direct WebSocket preview tunnel is unavailable over E2EE Relay; previews are loaded through the encrypted relay HTTP proxy instead.';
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
    setTunnelUrl(wsUrl);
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
            onNotify(`Opened preview tunnel to ${currentPreviewTarget.host}:${currentPreviewTarget.port}`, 'success');
          },
          onData: (chunk) => {
            if (tunnelGenRef.current !== gen || !isCurrentHost(reqClient, reqHostGen)) return;
            const text = typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
            const chunkBytes = typeof chunk === 'string' ? new TextEncoder().encode(chunk).byteLength : chunk.byteLength;
            setTunnelBytesRx((prev) => prev + chunkBytes);
            if (text) {
              setTunnelProbeExcerpt((prev) => (prev + text).slice(0, 600));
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
              setTunnelError(`Tunnel closed (${code}): ${reason}`);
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
      const res = await reqClient.call<{ ptyId: string; isNativePty: boolean }>('pty.create', {
        cwd: activeCwd || '.',
        cols: 100,
        rows: 28,
      });
      if (!isCurrentHost(reqClient, reqHostGen)) return;
      setPtyTabs((prev) => [
        ...prev,
        {
          ptyId: res.ptyId,
          label: `Shell ${prev.length + 1}`,
          isNativePty: res.isNativePty,
        },
      ]);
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

  const isPtyAlreadyGoneError = (err: unknown): boolean => {
    if (isRpcNotFound(err)) return false;
    const rec = err && typeof err === 'object' ? (err as Record<string, unknown>) : null;
    const code = typeof rec?.['code'] === 'string' ? rec['code'].toUpperCase() : '';
    if (code === 'PTY_NOT_FOUND' || code === 'NOT_FOUND') return true;
    const status = typeof rec?.['status'] === 'number' ? rec['status'] : undefined;
    const msg = errMsg(err).toLowerCase();
    if (status === 404 && !msg.includes('method not found') && !msg.includes('unknown rpc')) return true;
    return /\b(?:pty|terminal)\b.*\b(?:not found|does not exist|already exited|already closed)\b|\bno such pty\b/.test(msg);
  };

  const killPtyTab = async (id: string): Promise<void> => {
    const reqClient = client;
    const reqHostGen = panelHostGenRef.current;
    try {
      await reqClient.call('pty.kill', { ptyId: id });
    } catch (err) {
      if (!isCurrentHost(reqClient, reqHostGen)) return;
      if (!isPtyAlreadyGoneError(err)) {
        if (!isStepUpCancelledError(err)) {
          notifyRpcErr(err);
        }
        return;
      }
    }
    if (!isCurrentHost(reqClient, reqHostGen)) return;
    const fallbackId = ptyTabsRef.current.find((t) => t.ptyId !== id)?.ptyId ?? null;
    setPtyTabs((prev) => prev.filter((t) => t.ptyId !== id));
    setActivePtyId((cur) => (cur === id ? fallbackId : cur));
  };

  return (
    <aside className="gv-inspector" aria-label="Developer Cockpit">
      <div className="gv-tabs-bar">
        <div className="gv-tabs">
          {(['fleet', 'git', 'terminal', 'preview', 'plugins', 'ops'] as const).map((tab) => (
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
                        ? 'Session Ops'
                        : `Plugins${pluginPanels.length > 0 ? ` (${pluginPanels.length})` : ''}`}
            </button>
          ))}
        </div>
        <button type="button" className="gv-icon-btn" title="Close inspector" aria-label="Close inspector" onClick={onClose}>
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
                      <div className="gv-row" style={{ gap: 4 }}>
                        {node.hostNodeId && (
                          <span className="gv-pill" data-remote-node={node.hostNodeId}>
                            remote: {node.hostNodeId}
                          </span>
                        )}
                        <span className="gv-pill">{node.status}</span>
                      </div>
                    </div>
                    <div className="gv-muted" style={{ fontSize: 12 }}>
                      {node.kind}{node.driverId ? ` · ${node.driverId}` : ''}{node.remoteSessionId ? ` · remote ${node.remoteSessionId.slice(0, 8)}` : ''}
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
                          Open Session
                        </button>
                      )}
                      {/* A program started elsewhere is only watched: nothing here can pause or stop it. */}
                      {node.status === 'running' && !(node.id.startsWith('obs_') && node.kind === 'external-harness') && (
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
                      {node.status === 'waiting' && (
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
                          const steerText = (fleetSteerById[node.id] ?? '').trim();
                          if (!steerText || steeringNodeIdsRef.current.has(node.id)) return;
                          const reqClient = client;
                          const reqHostGen = panelHostGenRef.current;
                          const targetNodeId = node.id;
                          const targetLabel = node.label;
                          steeringNodeIdsRef.current.add(targetNodeId);
                          setSteeringNodeIds((p) => ({ ...p, [targetNodeId]: true }));
                          void (node.hostNodeId
                            ? reqClient.call('fleet.steer', { nodeId: node.id, message: steerText })
                            : reqClient.call('turn.steer', { sessionId: node.sessionId!, content: steerText })
                          ).then(() => {
                              if (isCurrentHost(reqClient, reqHostGen)) {
                                setFleetSteerById((p) => ({ ...p, [targetNodeId]: '' }));
                                onNotify(`Steered ${targetLabel}`, 'info');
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
                          placeholder="Steer active subagent..."
                          value={fleetSteerById[node.id] ?? ''}
                          onChange={(e) => setFleetSteerById((p) => ({ ...p, [node.id]: e.target.value }))}
                        />
                        <button type="submit" className="gv-btn" disabled={Boolean(steeringNodeIds[node.id]) || !(fleetSteerById[node.id] ?? '').trim()}>
                          {steeringNodeIds[node.id] ? 'Steering…' : 'Steer'}
                        </button>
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
              <div className="gv-row-wrap" style={{ gap: 6 }} data-testid="delegate-cluster-placement">
                <input
                  className="gv-input gv-mono"
                  style={{ flex: 1, minWidth: 120 }}
                  aria-label="Target cluster node ID"
                  placeholder="Target Node ID (optional)"
                  value={delegateTargetNodeId}
                  onChange={(e) => setDelegateTargetNodeId(e.target.value)}
                />
                <input
                  className="gv-input"
                  style={{ flex: 1, minWidth: 140 }}
                  aria-label="Required cluster capabilities"
                  placeholder="Capabilities (comma-separated)"
                  value={delegateRequiredCaps}
                  onChange={(e) => setDelegateRequiredCaps(e.target.value)}
                />
                <label className="gv-check-label" style={{ fontSize: 11 }}>
                  <input
                    type="checkbox"
                    aria-label="Fallback local if remote node unavailable"
                    checked={delegateFallbackLocal}
                    onChange={(e) => setDelegateFallbackLocal(e.target.checked)}
                  />
                  Fallback local
                </label>
              </div>
              <div className="gv-row-between">
                <select
                  className="gv-select"
                  value={delegateDriver}
                  onChange={(e) => setDelegateDriver(e.target.value as DriverId)}
                >
                  {DRIVER_IDS.map((id) => <option key={id} value={id}>{id}</option>)}
                </select>
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={spawningDelegate || !activeProjectId || !delegateTitle.trim() || !delegatePrompt.trim()}
                  onClick={async () => {
                    if (!activeProjectId || spawningDelegateRef.current) return;
                    const reqClient = client;
                    const reqHostGen = panelHostGenRef.current;
                    const trimmedNodeId = delegateTargetNodeId.trim();
                    const parsedCaps = delegateRequiredCaps
                      .split(',')
                      .map((c) => c.trim())
                      .filter((c) => c.length > 0);
                    const hasPlacement = trimmedNodeId.length > 0 || parsedCaps.length > 0 || !delegateFallbackLocal;
                    const placement = hasPlacement
                      ? {
                          ...(trimmedNodeId ? { nodeId: trimmedNodeId } : {}),
                          ...(parsedCaps.length > 0 ? { requiredCapabilities: parsedCaps } : {}),
                          fallbackLocal: delegateFallbackLocal,
                        }
                      : undefined;
                    spawningDelegateRef.current = true;
                    setSpawningDelegate(true);
                    try {
                      await reqClient.call('delegate.spawn', {
                        projectId: activeProjectId,
                        parentSessionId: activeSessionId,
                        title: delegateTitle.trim(),
                        prompt: delegatePrompt.trim(),
                        driverId: delegateDriver,
                        ...(trimmedNodeId ? { targetNodeId: trimmedNodeId } : {}),
                        ...(placement ? { placement } : {}),
                      });
                      if (!isCurrentHost(reqClient, reqHostGen)) return;
                      setDelegateTitle('');
                      setDelegatePrompt('');
                      setDelegateTargetNodeId('');
                      setDelegateRequiredCaps('');
                      setDelegateFallbackLocal(true);
                      onNotify('Subagent spawned in Fleet', 'success');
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
                  {spawningDelegate ? 'Spawning…' : 'Spawn Subagent'}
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
                      onNotify('Hidden Git checkpoint saved', 'success');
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
                  disabled={committingGit || !commitMessage.trim() || !activeCwd}
                  onClick={async () => {
                    if (committingGitRef.current || !commitMessage.trim() || !activeCwd) return;
                    const reqClient = client;
                    const reqHostGen = panelHostGenRef.current;
                    const reqCwd = activeCwd;
                    committingGitRef.current = true;
                    setCommittingGit(true);
                    try {
                      if (stageAllOnCommit) {
                        await reqClient.call('git.stage', { cwd: reqCwd, paths: ['.'] });
                        if (!isCurrentHost(reqClient, reqHostGen)) return;
                      }
                      await reqClient.call('git.commit', { cwd: reqCwd, message: commitMessage.trim() });
                      if (!isCurrentHost(reqClient, reqHostGen)) return;
                      setCommitMessage('');
                      await refreshGit();
                      if (!isCurrentHost(reqClient, reqHostGen)) return;
                      onNotify(stageAllOnCommit ? 'Staged all & committed' : 'Committed staged changes', 'success');
                    } catch (err) {
                      if (!isCurrentHost(reqClient, reqHostGen)) return;
                      onNotify(err instanceof Error ? err.message : String(err), 'error');
                    } finally {
                      if (isCurrentHost(reqClient, reqHostGen)) {
                        committingGitRef.current = false;
                        setCommittingGit(false);
                      }
                    }
                  }}
                >
                  <GitCommitHorizontal size={13} /> {committingGit ? 'Committing…' : 'Commit'}
                </button>
              </div>
            </div>

            {/* Parsed Diff Multibuffer */}
            <div className="gv-card">
              <div className="gv-row-between">
                <strong>Diff Multibuffer ({changedFiles.length} files)</strong>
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
                    : gitChanges.mode === 'staged' ? 'No staged changes.' : gitChanges.mode === 'unstaged' ? 'No unstaged changes.' : 'Working tree clean.'}
                </div>
              ) : (
                changedFiles.map((changed) => {
                  const file = (loadedFiles.of === gitChanges ? loadedFiles.files.get(changed.path) : undefined) ?? changed;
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
                      hasSendToChat={Boolean(onSendToChat)}
                      workspaceRoot={activeCwd}
                      onNotify={onNotify}
                      onToggleCollapse={handleToggleCollapseDiffFile}
                      onStageFile={handleStageDiffFile}
                      onUnstageFile={handleUnstageDiffFile}
                      onRevertFile={handleRequestRevertDiffFile}
                      onStageHunk={handleStageDiffHunk}
                      onUnstageHunk={handleUnstageDiffHunk}
                      onRevertHunk={handleRequestRevertDiffHunk}
                      onSendHunkComment={onSendToChat ? handleSendHunkComment : undefined}
                    />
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
                  <div className="gv-row" style={{ gap: 4 }}>
                    {isDesktopShell() && activeCwd && (
                      <button
                        type="button"
                        className="gv-icon-btn"
                        title="Reveal in folder"
                        aria-label={`Reveal worktree ${wt.branch} in folder`}
                        onClick={() => {
                          void revealInFileManager(wt.path, activeCwd).then((ok) => {
                            if (!ok) onNotify('Path is outside the active workspace root', 'error');
                          });
                        }}
                      >
                        <FolderOpen size={12} />
                      </button>
                    )}
                    {!wt.isMain && (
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
                  disabled={creatingWorktree || !newBranch.trim() || !activeCwd}
                  onClick={async () => {
                    if (!newBranch.trim() || !activeCwd || creatingWorktreeRef.current) return;
                    const safe = newBranch.trim().replace(/[^a-zA-Z0-9._/-]/g, '-');
                    const reqClient = client;
                    const reqHostGen = panelHostGenRef.current;
                    const reqCwd = activeCwd;
                    creatingWorktreeRef.current = true;
                    setCreatingWorktree(true);
                    try {
                      await reqClient.call('git.worktree.create', { repoRoot: reqCwd, branchName: safe });
                      if (!isCurrentHost(reqClient, reqHostGen)) return;
                      setNewBranch('');
                      await refreshGit();
                      if (!isCurrentHost(reqClient, reqHostGen)) return;
                      onNotify(`Created worktree ${safe}`, 'success');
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
            </div>

            {/* Hidden Checkpoints */}
            {checkpoints.length > 0 && (
              <div className="gv-card">
                <strong>Hidden Checkpoints ({checkpoints.length})</strong>
                {checkpoints.map((cp) => (
                  <div key={cp.id} className="gv-row-between" style={{ fontSize: 12, gap: 6 }}>
                    <span className="gv-row-wrap" style={{ gap: 4 }}>
                      <span>{cp.label} · <code>{cp.commitSha.slice(0, 8)}</code></span>
                      {cp.groupId && <span className="gv-pill">group:{cp.groupId.slice(0, 8)}</span>}
                      {cp.repoPath && <span className="gv-pill gv-mono">{cp.repoPath}</span>}
                    </span>
                    <button
                      type="button"
                      className="gv-btn"
                      onClick={() => {
                        const targetCwd = cp.repoPath ?? activeCwd;
                        if (targetCwd) {
                          setConfirmRestoreCheckpoint({ checkpoint: cp, cwd: targetCwd, sessionCwd: activeCwd });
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
                      const reqClient = client;
                      const reqHostGen = panelHostGenRef.current;
                      const reqCwd = activeCwd;
                      const reqPrGen = ++ghPrReqGenRef.current;
                      try {
                        const res = await reqClient.call<{ pullRequests: PullRequestView[] }>('github.pr.list', { owner, repo });
                        if (!isCurrentHost(reqClient, reqHostGen) || activeCwdRef.current !== reqCwd || ghPrReqGenRef.current !== reqPrGen) return;
                        setPullRequests(res.pullRequests ?? []);
                      } catch (err) {
                        if (!isCurrentHost(reqClient, reqHostGen) || activeCwdRef.current !== reqCwd || ghPrReqGenRef.current !== reqPrGen) return;
                        notifyRpcErr(err);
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
                      const reqClient = client;
                      const reqHostGen = panelHostGenRef.current;
                      const reqCwd = activeCwd;
                      const reqChecksGen = ++ghChecksReqGenRef.current;
                      try {
                        const res = await reqClient.call<{ checks: typeof ghChecks }>('github.checks', {
                          owner,
                          repo,
                          ref: gitStatus?.branch || 'HEAD',
                        });
                        if (!isCurrentHost(reqClient, reqHostGen) || activeCwdRef.current !== reqCwd || ghChecksReqGenRef.current !== reqChecksGen) return;
                        setGhChecks(res.checks ?? []);
                        onNotify(`Loaded ${(res.checks ?? []).length} CI check(s)`, 'info');
                      } catch (err) {
                        if (!isCurrentHost(reqClient, reqHostGen) || activeCwdRef.current !== reqCwd || ghChecksReqGenRef.current !== reqChecksGen) return;
                        notifyRpcErr(err);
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
                  disabled={creatingPr || !ghRepo.includes('/') || !prTitle.trim()}
                  onClick={async () => {
                    if (creatingPrRef.current) return;
                    const [owner, repo] = ghRepo.trim().split('/');
                    if (!owner || !repo) return;
                    const reqClient = client;
                    const reqHostGen = panelHostGenRef.current;
                    const reqCwd = activeCwd;
                    const reqCreateGen = ++createPrGenRef.current;
                    creatingPrRef.current = true;
                    setCreatingPr(true);
                    try {
                      await reqClient.call('github.pr.create', {
                        owner,
                        repo,
                        title: prTitle.trim(),
                        head: prHead.trim() || gitStatus?.branch || 'HEAD',
                        base: prBase.trim() || 'main',
                      });
                      if (!isCurrentHost(reqClient, reqHostGen) || activeCwdRef.current !== reqCwd || createPrGenRef.current !== reqCreateGen) return;
                      setPrTitle('');
                      onNotify('Created GitHub pull request', 'success');
                      const reqListGen = ++ghPrReqGenRef.current;
                      try {
                        const res = await reqClient.call<{ pullRequests: PullRequestView[] }>('github.pr.list', { owner, repo });
                        if (isCurrentHost(reqClient, reqHostGen) && activeCwdRef.current === reqCwd && ghPrReqGenRef.current === reqListGen) {
                          setPullRequests(res.pullRequests ?? []);
                        }
                      } catch {
                        // PR was already created; preserve success toast even if refresh fails
                      }
                    } catch (err) {
                      if (!isCurrentHost(reqClient, reqHostGen) || activeCwdRef.current !== reqCwd || createPrGenRef.current !== reqCreateGen) return;
                      notifyRpcErr(err);
                    } finally {
                      if (isCurrentHost(reqClient, reqHostGen) && activeCwdRef.current === reqCwd && createPrGenRef.current === reqCreateGen) {
                        creatingPrRef.current = false;
                        setCreatingPr(false);
                      }
                    }
                  }}
                >
                  {creatingPr ? 'Creating…' : 'Create PR'}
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
                  <div className="gv-row" style={{ gap: 4 }}>
                    <button
                      type="button"
                      className="gv-btn"
                      style={{ fontSize: 11, padding: '2px 6px' }}
                      aria-label={`Select PR #${pr.number} for review`}
                      onClick={() => setPrReviewNumber(String(pr.number))}
                    >
                      Review
                    </button>
                    <button
                      type="button"
                      className="gv-icon-btn"
                      aria-label={`Open pull request #${pr.number}`}
                      title={`Open pull request #${pr.number}`}
                      onClick={() => void openExternalUrl(pr.url)}
                    >
                      <ExternalLink size={12} />
                    </button>
                  </div>
                </div>
              ))}
              <div className="gv-dest-stack" style={{ gap: 6, marginTop: 6 }} data-testid="github-pr-review-form">
                <div className="gv-section-label">Submit PR Review</div>
                <div className="gv-row-wrap" style={{ gap: 6 }}>
                  <input
                    className="gv-input"
                    type="number"
                    min={1}
                    style={{ width: 84 }}
                    aria-label="PR number for review"
                    placeholder="PR #"
                    value={prReviewNumber}
                    onChange={(e) => setPrReviewNumber(e.target.value)}
                  />
                  <select
                    className="gv-select"
                    aria-label="PR review verdict"
                    value={prReviewEvent}
                    onChange={(e) => setPrReviewEvent(e.target.value as 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT')}
                  >
                    <option value="APPROVE">APPROVE</option>
                    <option value="REQUEST_CHANGES">REQUEST_CHANGES</option>
                    <option value="COMMENT">COMMENT</option>
                  </select>
                </div>
                <textarea
                  className="gv-input"
                  rows={2}
                  aria-label="PR review body"
                  placeholder="Review summary / feedback..."
                  value={prReviewBody}
                  onChange={(e) => setPrReviewBody(e.target.value)}
                />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={
                    submittingPrReview
                    || !ghRepo.includes('/')
                    || !Number.isInteger(Number(prReviewNumber))
                    || Number(prReviewNumber) <= 0
                  }
                  onClick={async () => {
                    if (submittingPrReviewRef.current) return;
                    const [owner, repo] = ghRepo.trim().split('/');
                    const prNum = Number(prReviewNumber);
                    if (!owner || !repo || !Number.isInteger(prNum) || prNum <= 0) return;
                    const reqClient = client;
                    const reqHostGen = panelHostGenRef.current;
                    const reqCwd = activeCwd;
                    submittingPrReviewRef.current = true;
                    setSubmittingPrReview(true);
                    try {
                      await reqClient.call('github.pr.review', {
                        owner,
                        repo,
                        number: prNum,
                        event: prReviewEvent,
                        body: prReviewBody,
                      });
                      if (!isCurrentHost(reqClient, reqHostGen) || activeCwdRef.current !== reqCwd) return;
                      setPrReviewBody('');
                      onNotify(`Submitted ${prReviewEvent} review on PR #${prNum}`, 'success');
                    } catch (err) {
                      if (!isCurrentHost(reqClient, reqHostGen) || activeCwdRef.current !== reqCwd) return;
                      notifyRpcErr(err);
                    } finally {
                      if (isCurrentHost(reqClient, reqHostGen) && activeCwdRef.current === reqCwd) {
                        submittingPrReviewRef.current = false;
                        setSubmittingPrReview(false);
                      }
                    }
                  }}
                >
                  {submittingPrReview ? 'Submitting…' : 'Submit PR Review'}
                </button>
              </div>
            </div>
          </>
        )}

        {activeTab === 'terminal' && (
          <>
            <div className="gv-row-wrap">
              <button type="button" className="gv-btn gv-btn-accent" disabled={creatingPty} onClick={() => void createPtyTab()}>
                <TerminalIcon size={13} /> {creatingPty ? 'Opening…' : 'New Tab'}
              </button>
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

            {activePtyId && !hostChangedSinceEffect ? (
              <Suspense fallback={<div className="gv-lazy-fallback">Loading VT100 terminal…</div>}>
                <XtermTerminal
                  key={`${clientHostKey}:${activePtyId}`}
                  client={client}
                  ptyId={activePtyId}
                  isNativePty={ptyTabs.find((t) => t.ptyId === activePtyId)?.isNativePty}
                  onNotify={onNotify}
                  onSendToChat={onSendToChat}
                  onKill={(id) => {
                    const tab = ptyTabsRef.current.find((t) => t.ptyId === id);
                    setConfirmKillPty({ ptyId: id, label: tab?.label ?? id });
                  }}
                />
              </Suspense>
            ) : (
              <div className="gv-card gv-muted">
                Click &ldquo;New Tab&rdquo; to open a real VT100 kernel PTY terminal (supports interactive apps like vim, htop, and less).
              </div>
            )}
          </>
        )}

        {activeTab === 'preview' && (
          <>
            <div className="gv-row-between">
              <strong>Live Preview</strong>
              <div className="gv-row">
                <button type="button" className={`gv-icon-btn ${viewportMode === 'desktop' ? 'active' : ''}`} title="Desktop viewport" aria-label="Desktop viewport" onClick={() => setViewportMode('desktop')}>
                  <Monitor size={14} />
                </button>
                <button type="button" className={`gv-icon-btn ${viewportMode === 'tablet' ? 'active' : ''}`} title="Tablet viewport" aria-label="Tablet viewport" onClick={() => setViewportMode('tablet')}>
                  <Tablet size={14} />
                </button>
                <button type="button" className={`gv-icon-btn ${viewportMode === 'mobile' ? 'active' : ''}`} title="Mobile viewport" aria-label="Mobile viewport" onClick={() => setViewportMode('mobile')}>
                  <Smartphone size={14} />
                </button>
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  onClick={() => {
                    const reqClient = client;
                    const reqHostGen = panelHostGenRef.current;
                    void reqClient.call('preview.scan', {}).catch((e) => {
                      if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(e);
                    });
                  }}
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
                      title="Open WebSocket PreviewTunnel diagnostic probe to daemon loopback port"
                      onClick={() => {
                        if (tunnelState === 'open' || tunnelState === 'connecting') {
                          closePreviewTunnel();
                        } else {
                          void openTunnelForCurrentPreview();
                        }
                      }}
                    >
                      <Radio size={13} /> {tunnelState === 'open' || tunnelState === 'connecting' ? 'Close Tunnel' : 'Tunnel Probe'}
                    </button>
                  )}
                  <button
                    type="button"
                    className="gv-icon-btn"
                    title="Reload preview"
                    onClick={() => setPreviewNonce((n) => n + 1)}
                  >
                    <RefreshCw size={14} />
                  </button>
                  {currentPreview && externalPreviewUrl && (
                    <button
                      type="button"
                      className="gv-icon-btn"
                      title={resolvedPreview?.tunneled ? 'Open proxied preview in external browser' : 'Open in external browser'}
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
                          title="Open in dedicated native Desktop Preview Window"
                          onClick={() => {
                            void openDesktopPreviewWindow(currentPreview.url, currentPreview.title).then((ok) => {
                              if (ok) {
                                setPreviewWindowOpen(true);
                                onNotify(`Opened preview window for ${currentPreview.title}`, 'success');
                              } else {
                                onNotify('Could not open native preview window (loopback URL required)', 'error');
                              }
                            });
                          }}
                        >
                          <AppWindow size={13} /> Open in Preview Window
                        </button>
                        {previewWindowOpen && (
                          <button
                            type="button"
                            className="gv-btn"
                            title="Close dedicated Desktop Preview Window"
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
                    <div className="gv-row-between">
                      <span><strong>E2EE Relay Preview</strong> · <code>{resolvedPreview?.relayPath ?? '/api/preview/http'}</code></span>
                      <span className="gv-pill gv-pill-ok">relay-fetch</span>
                    </div>
                  </div>
                )}
                {tunnelState !== 'idle' && (
                  <div className="gv-card" data-preview-tunnel-state={tunnelState} style={{ fontSize: 12 }}>
                    <div className="gv-row-between">
                      <span>
                        <strong>PreviewTunnel</strong> · <code>127.0.0.1:{tunnelPort ?? currentPreviewTarget?.port}</code>
                      </span>
                      <span className={`gv-pill ${tunnelState === 'open' ? 'gv-pill-ok' : tunnelState === 'closed' ? 'gv-pill-warn' : ''}`}>
                        {tunnelState}
                      </span>
                    </div>
                    {tunnelUrl && (
                      <div className="gv-muted gv-mono" style={{ fontSize: 11, wordBreak: 'break-all' }}>
                        {tunnelUrl}
                      </div>
                    )}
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
                          HTTP Probe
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
                  isRelayedPreview ? (
                    relayedPreviewLoading ? (
                      <div className="gv-card gv-muted">Loading preview over E2EE Relay…</div>
                    ) : relayedPreviewNavViolation ? (
                      <div className="gv-banner-warn" role="alert" style={{ fontSize: 12 }}>
                        Blocked unexpected relayed preview iframe navigation.
                      </div>
                    ) : relayedPreviewDoc && !relayedPreviewDoc.ok ? (
                      <div className="gv-banner-warn" role="alert" style={{ fontSize: 12 }}>
                        {relayedPreviewDoc.error ?? `Relayed preview error (HTTP ${relayedPreviewDoc.status})`}
                      </div>
                    ) : relayedPreviewDoc?.html !== undefined ? (
                      <div className={`gv-preview-frame-wrap ${viewportMode}`}>
                        <iframe
                          key={`relay-${resolvedPreview?.relayPath ?? ''}-${previewNonce}`}
                          title={currentPreview.title}
                          srcDoc={relayedPreviewDoc.html}
                          sandbox="allow-scripts allow-forms"
                          referrerPolicy="no-referrer"
                          onLoad={() => {
                            relayedPreviewLoadCountRef.current += 1;
                            if (relayedPreviewLoadCountRef.current > 1) {
                              setRelayedPreviewNavViolation(true);
                              setRelayedPreviewDoc(null);
                            }
                          }}
                          className="gv-preview-iframe"
                        />
                      </div>
                    ) : relayedPreviewDoc?.text !== undefined ? (
                      <pre className="gv-code" style={{ maxHeight: 360, overflow: 'auto', fontSize: 12 }}>
                        {relayedPreviewDoc.text}
                      </pre>
                    ) : (
                      <div className="gv-card gv-muted">
                        Preview is proxied through E2EE Relay ({resolvedPreview?.relayPath ?? '/api/preview/http'}). Click Reload to fetch.
                      </div>
                    )
                  ) : (
                    <div className={`gv-preview-frame-wrap ${viewportMode}`}>
                      <iframe
                        key={`${effectivePreviewUrl}-${previewNonce}`}
                        title={currentPreview.title}
                        src={effectivePreviewUrl}
                        sandbox="allow-scripts allow-forms"
                        referrerPolicy="no-referrer"
                        className="gv-preview-iframe"
                      />
                    </div>
                  )
                )}
              </>
            )}
          </>
        )}

        {activeTab === 'plugins' && (
          <>
            <div className="gv-row-between">
              <strong>Plugin Panels ({pluginPanels.length})</strong>
              <button
                type="button"
                className="gv-icon-btn"
                title="Refresh plugin panels"
                onClick={() => {
                  const reqClient = client;
                  const reqHostGen = panelHostGenRef.current;
                  void fetchPluginPanels(reqClient).then((panels) => {
                    if (!isCurrentHost(reqClient, reqHostGen)) return;
                    setPluginPanels(panels);
                    const nextKey = selectedPluginPanelKey && panels.some((p) => `${p.pluginId}:${p.id}` === selectedPluginPanelKey)
                      ? selectedPluginPanelKey
                      : (panels[0] ? `${panels[0].pluginId}:${panels[0].id}` : '');
                    selectPluginPanel(nextKey);
                    if (nextKey) {
                      void loadPluginPanel(nextKey);
                    } else {
                      pluginPanelGenRef.current += 1;
                      setRenderedPluginPanel(null);
                      setPluginPanelError(null);
                      setPluginPanelLoading(false);
                    }
                  }).catch((err) => { if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err); });
                }}
              >
                <RefreshCw size={14} />
              </button>
            </div>
            {pluginPanels.length === 0 ? (
              <div className="gv-card gv-muted">
                No plugin panels are currently registered on this daemon. Plugins calling <code>api.registerPanel(...)</code> appear here automatically.
              </div>
            ) : (
              <>
                <div className="gv-row" style={{ gap: 6 }}>
                  <select
                    className="gv-select"
                    style={{ flex: 1 }}
                    aria-label="Select plugin panel"
                    value={selectedPluginPanelKey}
                    onChange={(e) => selectPluginPanel(e.target.value)}
                  >
                    {pluginPanels.map((p) => {
                      const key = `${p.pluginId}:${p.id}`;
                      return (
                        <option key={key} value={key}>
                          {p.title} ({p.pluginId})
                        </option>
                      );
                    })}
                  </select>
                  {onOpenPluginPage && selectedPluginPanelKey && (
                    <button
                      type="button"
                      className="gv-btn"
                      title="Open panel in full page view"
                      onClick={() => onOpenPluginPage(selectedPluginPanelKey)}
                    >
                      <ExternalLink size={12} /> Full Page
                    </button>
                  )}
                </div>
                {pluginPanelLoading && (
                  <div className="gv-card gv-muted">Rendering plugin panel…</div>
                )}
                {pluginPanelError && (
                  <div className="gv-banner-warn" role="alert" style={{ fontSize: 12 }}>
                    {pluginPanelError}
                  </div>
                )}
                {renderedPluginPanel && !pluginPanelLoading && (
                  <Suspense fallback={<div className="gv-card gv-muted">Loading plugin renderer…</div>}>
                    <PluginPanelRenderer
                      panel={renderedPluginPanel}
                      client={client}
                      httpBaseUrl={normalizeHttpBaseUrl(client.getActiveRoute?.()?.httpBaseUrl ?? client.getActiveRoute?.()?.url ?? '') || undefined}
                      invokingActionId={invokingPluginActionId}
                      onInvokeAction={invokePluginPanelAction}
                      onRequestDangerAction={setConfirmPluginAction}
                    />
                  </Suspense>
                )}
              </>
            )}
            <div className="gv-card">
              <strong>MCP Apps (`ui://` Sandbox)</strong>
              <div className="gv-row-wrap" style={{ gap: 6, marginTop: 6 }}>
                <input
                  className="gv-input gv-mono"
                  style={{ width: 120 }}
                  placeholder="MCP server ID"
                  value={mcpAppServerId}
                  onChange={(e) => setMcpAppServerId(e.target.value)}
                />
                <input
                  className="gv-input gv-mono"
                  style={{ flex: 1 }}
                  placeholder="ui://app/view"
                  value={mcpAppUri}
                  onChange={(e) => setMcpAppUri(e.target.value)}
                />
                <button
                  type="button"
                  className="gv-btn"
                  disabled={!mcpAppServerId.trim() || !mcpAppUri.trim().startsWith('ui://')}
                  onClick={() => setMcpAppOpen((v) => !v)}
                >
                  {mcpAppOpen ? 'Close App' : 'Open App'}
                </button>
              </div>
              {mcpAppOpen && mcpAppServerId.trim() && mcpAppUri.trim().startsWith('ui://') && (
                <div style={{ marginTop: 8 }}>
                  <Suspense fallback={<div className="gv-card gv-muted">Loading MCP App…</div>}>
                    <McpAppFrame
                      client={client}
                      serverId={mcpAppServerId.trim()}
                      resourceUri={mcpAppUri.trim()}
                      sessionId={activeSessionId}
                      httpBaseUrl={normalizeHttpBaseUrl(client.getActiveRoute?.()?.httpBaseUrl ?? client.getActiveRoute?.()?.url ?? '') || undefined}
                      onNotify={onNotify}
                    />
                  </Suspense>
                </div>
              )}
            </div>
          </>
        )}

        {activeTab === 'ops' && (
          <Suspense fallback={<div className="gv-card gv-muted">Loading Session Ops, Share Links &amp; Rooms…</div>}>
            <SessionOpsPanel client={client} state={state} activeSessionId={activeSessionId} onNotify={onNotify} />
          </Suspense>
        )}
      </div>

      <ConfirmDialog
        open={confirmRevertFilePath !== null}
        title="Revert File Changes"
        message={confirmRevertFilePath?.oldPath
          ? `Put "${confirmRevertFilePath.oldPath}" back as it is in the last commit and remove "${confirmRevertFilePath.filePath}"? Edits made since are lost.`
          : `Discard all unstaged working-tree edits in "${confirmRevertFilePath?.filePath ?? ''}" and restore from HEAD?`}
        confirmLabel="Revert File"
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
            onNotify(pending.oldPath ? `Put ${pending.oldPath} back` : `Reverted ${pending.filePath}`, 'info');
          } catch (err) {
            if (!isCurrentHost(reqClient, reqHostGen)) return;
            notifyRpcErr(err);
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
          if (!pending || pending.cwd !== activeCwdRef.current) return;
          const reqClient = client;
          const reqHostGen = panelHostGenRef.current;
          try {
            await reqClient.call('git.revertHunk', { cwd: pending.cwd, patch: pending.hunk.patch });
            if (!isCurrentHost(reqClient, reqHostGen)) return;
            await refreshGit();
            if (!isCurrentHost(reqClient, reqHostGen)) return;
            onNotify(`Reverted hunk in ${pending.filePath}`, 'info');
          } catch (err) {
            if (!isCurrentHost(reqClient, reqHostGen)) return;
            notifyRpcErr(err);
          }
        }}
      />
      <ConfirmDialog
        open={confirmRemoveWorktree !== null}
        title="Remove Git Worktree?"
        message={`Permanently remove worktree "${confirmRemoveWorktree?.branch ?? ''}" at "${confirmRemoveWorktree?.path ?? ''}"? Uncommitted edits inside that worktree may be lost.`}
        confirmLabel="Remove Worktree"
        danger
        onCancel={() => setConfirmRemoveWorktree(null)}
        onConfirm={async () => {
          const target = confirmRemoveWorktree;
          setConfirmRemoveWorktree(null);
          if (!target || target.cwd !== activeCwdRef.current) return;
          const reqClient = client;
          const reqHostGen = panelHostGenRef.current;
          try {
            await reqClient.call('git.worktree.remove', { repoRoot: target.cwd, worktreePath: target.path });
            if (!isCurrentHost(reqClient, reqHostGen)) return;
            await refreshGit();
            if (!isCurrentHost(reqClient, reqHostGen)) return;
            onNotify(`Removed worktree ${target.branch}`, 'info');
          } catch (err) {
            if (!isCurrentHost(reqClient, reqHostGen)) return;
            notifyRpcErr(err);
          }
        }}
      />

      <ConfirmDialog
        open={confirmRestoreCheckpoint !== null}
        title="Restore Hidden Checkpoint?"
        message={`Hard-restore working tree to checkpoint "${confirmRestoreCheckpoint?.checkpoint.label ?? ''}" (${confirmRestoreCheckpoint?.checkpoint.commitSha.slice(0, 8) ?? ''})? Unsaved working-tree changes will be overwritten.`}
        confirmLabel="Restore Checkpoint"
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
              ? await reqClient.call<{ leftAlone?: readonly string[] }>('session.restoreCheckpoint', {
                  sessionId: pending.checkpoint.sessionId,
                  checkpointId: pending.checkpoint.id,
                })
              : await reqClient.call<{ leftAlone?: readonly string[] }>('git.checkpoint.restore', { cwd: pending.cwd, checkpoint: pending.checkpoint });
            if (!isCurrentHost(reqClient, reqHostGen)) return;
            await refreshGit();
            if (!isCurrentHost(reqClient, reqHostGen)) return;
            onNotify(
              [`Restored checkpoint ${pending.checkpoint.commitSha.slice(0, 8)}`, describeLeftAlone(res?.leftAlone)].filter(Boolean).join('. '),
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
        title="Kill Terminal Session?"
        message={`Terminate terminal "${confirmKillPty?.label ?? ''}"? Any running process inside this PTY session will be terminated.`}
        confirmLabel="Kill Terminal"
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
        title="Stop Fleet Agent?"
        message={`Stop running agent "${confirmStopFleetNode?.label ?? ''}"? In-flight work in this subagent will be interrupted.`}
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
        title="Run Destructive Plugin Action?"
        message={`Execute destructive plugin action "${confirmPluginAction?.label ?? ''}" in panel "${confirmPluginAction?.panelId ?? ''}"?`}
        confirmLabel={confirmPluginAction?.label ?? 'Run Action'}
        danger
        onCancel={() => setConfirmPluginAction(null)}
        onConfirm={() => {
          const target = confirmPluginAction;
          setConfirmPluginAction(null);
          if (target) void invokePluginPanelAction(target.panelId, target.actionId);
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
