import { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  ExternalLink,
  GitBranch,
  GitCommitHorizontal,
  GitPullRequest,
  History,
  MessageSquarePlus,
  Monitor,
  Plus,
  Radio,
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
import { parseUnifiedDiff, type ParsedDiffHunk } from '../lib/diff-parser.ts';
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
import { BranchCompareDrawer } from './BranchCompareDrawer.tsx';
import { ConfirmDialog } from './Overlays.tsx';

const XtermTerminal = lazy(() =>
  import('./XtermTerminal.tsx').then((m) => ({ default: m.XtermTerminal })),
);

export type InspectorTab = 'fleet' | 'git' | 'terminal' | 'preview' | 'plugins';

interface PluginPanelDescriptor {
  readonly pluginId: string;
  readonly id: string;
  readonly title: string;
}

export interface PluginPanelSection {
  readonly heading?: string | undefined;
  readonly body: string;
}

export interface PluginPanelAction {
  readonly id: string;
  readonly label: string;
  readonly style?: 'primary' | 'secondary' | 'danger' | 'default' | string | undefined;
}

export interface StructuredPluginPanelContent {
  readonly title?: string | undefined;
  readonly text?: string | undefined;
  readonly sections?: readonly PluginPanelSection[] | undefined;
  readonly actions?: readonly PluginPanelAction[] | undefined;
}

export interface RenderedPluginPanel {
  readonly pluginId: string;
  readonly id: string;
  readonly title: string;
  readonly content?: string | StructuredPluginPanelContent | undefined;
  readonly structured?: StructuredPluginPanelContent | undefined;
  readonly text?: string | undefined;
  readonly sections?: readonly PluginPanelSection[] | undefined;
  readonly actions?: readonly PluginPanelAction[] | undefined;
}

export interface NormalizedStructuredPluginPanel {
  readonly title?: string | undefined;
  readonly text?: string | undefined;
  readonly sections: readonly PluginPanelSection[];
  readonly actions: readonly PluginPanelAction[];
}

export function extractStructuredPluginPanel(
  panel: RenderedPluginPanel,
): NormalizedStructuredPluginPanel | null {
  let candidate: StructuredPluginPanelContent | null = null;
  if (panel.structured && typeof panel.structured === 'object' && !Array.isArray(panel.structured)) {
    candidate = panel.structured;
  } else if (panel.content && typeof panel.content === 'object' && !Array.isArray(panel.content)) {
    candidate = panel.content;
  } else if (
    panel.sections !== undefined
    || panel.actions !== undefined
    || panel.text !== undefined
  ) {
    candidate = {
      title: panel.title,
      text: panel.text,
      sections: panel.sections,
      actions: panel.actions,
    };
  }
  if (!candidate) return null;

  const title = typeof candidate.title === 'string' && candidate.title.trim()
    ? candidate.title.trim()
    : undefined;
  const text = typeof candidate.text === 'string' ? candidate.text : undefined;
  const sections: PluginPanelSection[] = [];
  if (Array.isArray(candidate.sections)) {
    for (const raw of candidate.sections) {
      if (!raw || typeof raw !== 'object') continue;
      const body = typeof raw.body === 'string' ? raw.body : '';
      const heading = typeof raw.heading === 'string' && raw.heading.trim() ? raw.heading.trim() : undefined;
      if (heading || body) {
        sections.push({ ...(heading ? { heading } : {}), body });
      }
    }
  }
  const actions: PluginPanelAction[] = [];
  if (Array.isArray(candidate.actions)) {
    for (const raw of candidate.actions) {
      if (!raw || typeof raw !== 'object') continue;
      const id = typeof raw.id === 'string' ? raw.id.trim() : '';
      const label = typeof raw.label === 'string' ? raw.label.trim() : '';
      if (!id || !label) continue;
      const style = typeof raw.style === 'string' && raw.style.trim() ? raw.style.trim().toLowerCase() : undefined;
      actions.push({ id, label, ...(style ? { style } : {}) });
    }
  }

  return {
    ...(title ? { title } : {}),
    ...(text !== undefined ? { text } : {}),
    sections,
    actions,
  };
}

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
  const notifyRpcErr = (err: unknown): void => {
    if (!isStepUpCancelledError(err)) onNotify(errMsg(err), 'error');
  };

  // Fleet state
  const [showBgServices, setShowBgServices] = useState(false);
  const [fleetSteerById, setFleetSteerById] = useState<Record<string, string>>({});
  const [steeringNodeIds, setSteeringNodeIds] = useState<Record<string, boolean>>({});
  const steeringNodeIdsRef = useRef<Set<string>>(new Set());
  const [delegateTitle, setDelegateTitle] = useState('');
  const [delegatePrompt, setDelegatePrompt] = useState('');
  const [delegateDriver, setDelegateDriver] = useState<DriverId>('native');
  const [spawningDelegate, setSpawningDelegate] = useState(false);
  const spawningDelegateRef = useRef(false);
  const [confirmStopFleetNode, setConfirmStopFleetNode] = useState<{ readonly nodeId: string; readonly label: string } | null>(null);

  // Git / Diff / Worktree / PR state
  const [gitStatus, setGitStatus] = useState<GitStatusView | null>(null);
  const [gitDiff, setGitDiff] = useState('');
  const [diffMode, setDiffMode] = useState<'head' | 'unstaged' | 'staged'>('head');
  const [worktrees, setWorktrees] = useState<WorktreeView[]>([]);
  const [pullRequests, setPullRequests] = useState<PullRequestView[]>([]);
  const [collapsedFiles, setCollapsedFiles] = useState<Record<string, boolean>>({});
  const [confirmRevertFilePath, setConfirmRevertFilePath] = useState<{ readonly filePath: string; readonly cwd: string } | null>(null);
  const [confirmRevertHunk, setConfirmRevertHunk] = useState<{ readonly filePath: string; readonly hunk: ParsedDiffHunk; readonly cwd: string } | null>(null);
  const [confirmRemoveWorktree, setConfirmRemoveWorktree] = useState<{ readonly path: string; readonly branch: string; readonly cwd: string } | null>(null);
  const [confirmRestoreCheckpoint, setConfirmRestoreCheckpoint] = useState<{ readonly checkpoint: ClientRuntimeState['checkpointsBySession'][string][number]; readonly cwd: string } | null>(null);
  const [savingCheckpoint, setSavingCheckpoint] = useState(false);
  const savingCheckpointRef = useRef(false);
  const [committingGit, setCommittingGit] = useState(false);
  const committingGitRef = useRef(false);
  const [creatingWorktree, setCreatingWorktree] = useState(false);
  const creatingWorktreeRef = useRef(false);
  const [creatingPr, setCreatingPr] = useState(false);
  const creatingPrRef = useRef(false);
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
  const [viewportMode, setViewportMode] = useState<'desktop' | 'tablet' | 'mobile'>('desktop');
  const [tunnelState, setTunnelState] = useState<PreviewTunnelState | 'idle'>('idle');
  const [tunnelUrl, setTunnelUrl] = useState<string>('');
  const [tunnelPort, setTunnelPort] = useState<number | null>(null);
  const [tunnelBytesRx, setTunnelBytesRx] = useState(0);
  const [tunnelProbeExcerpt, setTunnelProbeExcerpt] = useState('');
  const [tunnelError, setTunnelError] = useState<string | null>(null);
  const [relayedPreviewDoc, setRelayedPreviewDoc] = useState<RelayedPreviewDocument | null>(null);
  const [relayedPreviewLoading, setRelayedPreviewLoading] = useState(false);
  const tunnelHandleRef = useRef<PreviewTunnelClientHandle | null>(null);
  const tunnelGenRef = useRef(0);

  // Plugin Panels state
  const [pluginPanels, setPluginPanels] = useState<readonly PluginPanelDescriptor[]>([]);
  const [selectedPluginPanelKey, setSelectedPluginPanelKey] = useState<string>('');
  const [renderedPluginPanel, setRenderedPluginPanel] = useState<RenderedPluginPanel | null>(null);
  const [pluginPanelError, setPluginPanelError] = useState<string | null>(null);
  const [pluginPanelLoading, setPluginPanelLoading] = useState(false);
  const [invokingPluginActionId, setInvokingPluginActionId] = useState<string | null>(null);
  const [confirmPluginAction, setConfirmPluginAction] = useState<{
    readonly panelId: string;
    readonly actionId: string;
    readonly label: string;
  } | null>(null);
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
      gitReqGenRef.current += 1;
      ghPrReqGenRef.current += 1;
      createPrGenRef.current += 1;
      ghChecksReqGenRef.current += 1;
      setGitStatus(null);
      setGitDiff('');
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
      setConfirmRevertFilePath(null);
      setConfirmRevertHunk(null);
      setConfirmRemoveWorktree(null);
      setConfirmRestoreCheckpoint(null);
      setGitStatus(null);
      setGitDiff('');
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
      setGitDiff('');
      setWorktrees([]);
      return;
    }
    const reqClient = client;
    const reqHostGen = panelHostGenRef.current;
    const effectiveMode = modeOverride ?? diffMode;
    const reqGen = ++gitReqGenRef.current;
    try {
      const [s, d, wt] = await Promise.all([
        reqClient.call<GitStatusView>('git.status', { cwd: reqCwd }),
        reqClient.call<{ diff: string }>('git.diff', { cwd: reqCwd, mode: effectiveMode }),
        reqClient.call<{ worktrees: WorktreeView[] }>('git.worktree.list', { cwd: reqCwd }),
      ]);
      if (reqGen !== gitReqGenRef.current || activeClientRef.current !== reqClient || panelHostGenRef.current !== reqHostGen || activeCwdRef.current !== reqCwd) return;
      setGitStatus(s && typeof s === 'object' ? s : null);
      setGitDiff(typeof d?.diff === 'string' ? d.diff : '');
      setWorktrees(Array.isArray(wt?.worktrees) ? wt.worktrees : []);
    } catch {
      if (reqGen !== gitReqGenRef.current || activeClientRef.current !== reqClient || panelHostGenRef.current !== reqHostGen || activeCwdRef.current !== reqCwd) return;
      setGitStatus(null);
      setGitDiff('');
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
      void client
        .call<{
          readonly surfaces?: { readonly panels?: readonly PluginPanelDescriptor[] | undefined } | undefined;
        }>('plugins.list', {})
        .then((res) => {
          if (cancelled) return;
          const panels = Array.isArray(res?.surfaces?.panels) ? res.surfaces.panels : [];
          setPluginPanels(panels);
          setSelectedPluginPanelKey((prev) => {
            if (prev && panels.some((p) => `${p.pluginId}:${p.id}` === prev)) return prev;
            const first = panels[0];
            return first ? `${first.pluginId}:${first.id}` : '';
          });
        })
        .catch(() => {
          if (!cancelled) setPluginPanels([]);
        });
    }
    return () => {
      cancelled = true;
      gitReqGenRef.current += 1;
    };
  }, [activeTab, activeCwd, state.connection, client]);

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

  const invokePluginPanelAction = async (panelKey: string, actionId: string): Promise<void> => {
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

  const parsedDiffFiles = useMemo(() => parseUnifiedDiff(gitDiff), [gitDiff]);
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
          {(['fleet', 'git', 'terminal', 'preview', 'plugins'] as const).map((tab) => (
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
                          onClick={() => setConfirmStopFleetNode({ nodeId: node.id, label: node.label })}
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
                          if (!steerText || steeringNodeIdsRef.current.has(node.id)) return;
                          const reqClient = client;
                          const reqHostGen = panelHostGenRef.current;
                          const targetNodeId = node.id;
                          const targetLabel = node.label;
                          steeringNodeIdsRef.current.add(targetNodeId);
                          setSteeringNodeIds((p) => ({ ...p, [targetNodeId]: true }));
                          void reqClient.call('turn.steer', { sessionId: node.sessionId!, content: steerText })
                            .then(() => {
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
                  disabled={spawningDelegate || !activeProjectId || !delegateTitle.trim() || !delegatePrompt.trim()}
                  onClick={async () => {
                    if (!activeProjectId || spawningDelegateRef.current) return;
                    const reqClient = client;
                    const reqHostGen = panelHostGenRef.current;
                    spawningDelegateRef.current = true;
                    setSpawningDelegate(true);
                    try {
                      await reqClient.call('delegate.spawn', {
                        projectId: activeProjectId,
                        parentSessionId: activeSessionId,
                        title: delegateTitle.trim(),
                        prompt: delegatePrompt.trim(),
                        driverId: delegateDriver,
                      });
                      if (!isCurrentHost(reqClient, reqHostGen)) return;
                      setDelegateTitle('');
                      setDelegatePrompt('');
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
                  <span className="gv-text-success">+{gitStatus?.totalAdditions ?? 0}</span>{' '}
                  <span className="gv-text-danger">-{gitStatus?.totalDeletions ?? 0}</span>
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
                              const reqClient = client;
                              const reqHostGen = panelHostGenRef.current;
                              try {
                                await reqClient.call('git.stage', { cwd: activeCwd, paths: [file.path] });
                                if (!isCurrentHost(reqClient, reqHostGen)) return;
                                await refreshGit();
                                if (!isCurrentHost(reqClient, reqHostGen)) return;
                                onNotify(`Staged ${file.path}`, 'info');
                              } catch (err) {
                                if (!isCurrentHost(reqClient, reqHostGen)) return;
                                notifyRpcErr(err);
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
                              const reqClient = client;
                              const reqHostGen = panelHostGenRef.current;
                              try {
                                await reqClient.call('git.unstage', { cwd: activeCwd, paths: [file.path] });
                                if (!isCurrentHost(reqClient, reqHostGen)) return;
                                await refreshGit();
                                if (!isCurrentHost(reqClient, reqHostGen)) return;
                                onNotify(`Unstaged ${file.path}`, 'info');
                              } catch (err) {
                                if (!isCurrentHost(reqClient, reqHostGen)) return;
                                notifyRpcErr(err);
                              }
                            }}
                          >
                            −
                          </button>
                          <button
                            type="button"
                            className="gv-icon-btn"
                            title="Revert file"
                            onClick={() => activeCwd && setConfirmRevertFilePath({ filePath: file.path, cwd: activeCwd })}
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
                                          const reqClient = client;
                                          const reqHostGen = panelHostGenRef.current;
                                          try {
                                            await reqClient.call('git.stageHunk', { cwd: activeCwd, patch: hunk.patch });
                                            if (!isCurrentHost(reqClient, reqHostGen)) return;
                                            await refreshGit();
                                            if (!isCurrentHost(reqClient, reqHostGen)) return;
                                            onNotify(`Staged hunk in ${file.path}`, 'info');
                                          } catch (err) {
                                            if (!isCurrentHost(reqClient, reqHostGen)) return;
                                            notifyRpcErr(err);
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
                                          const reqClient = client;
                                          const reqHostGen = panelHostGenRef.current;
                                          try {
                                            await reqClient.call('git.unstageHunk', { cwd: activeCwd, patch: hunk.patch });
                                            if (!isCurrentHost(reqClient, reqHostGen)) return;
                                            await refreshGit();
                                            if (!isCurrentHost(reqClient, reqHostGen)) return;
                                            onNotify(`Unstaged hunk in ${file.path}`, 'info');
                                          } catch (err) {
                                            if (!isCurrentHost(reqClient, reqHostGen)) return;
                                            notifyRpcErr(err);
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
                                        onClick={() => activeCwd && setConfirmRevertHunk({ filePath: file.path, hunk, cwd: activeCwd })}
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
                      aria-label={`Remove worktree ${wt.branch}`}
                      onClick={() => activeCwd && setConfirmRemoveWorktree({ path: wt.path, branch: wt.branch, cwd: activeCwd })}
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
                      await reqClient.call('git.worktree.create', {
                        repoRoot: reqCwd,
                        branchName: safe,
                        worktreePath: `${reqCwd}/../wt-${safe.replace(/\//g, '-')}`,
                      });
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
                  <div key={cp.id} className="gv-row-between" style={{ fontSize: 12 }}>
                    <span>{cp.label} · <code>{cp.commitSha.slice(0, 8)}</code></span>
                    <button
                      type="button"
                      className="gv-btn"
                      onClick={() => activeCwd && setConfirmRestoreCheckpoint({ checkpoint: cp, cwd: activeCwd })}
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
              ))}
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
                  void reqClient
                    .call<{
                      readonly surfaces?: { readonly panels?: readonly PluginPanelDescriptor[] | undefined } | undefined;
                    }>('plugins.list', {})
                    .then((res) => {
                      if (!isCurrentHost(reqClient, reqHostGen)) return;
                      const panels = Array.isArray(res?.surfaces?.panels) ? res.surfaces.panels : [];
                      setPluginPanels(panels);
                      const nextKey = selectedPluginPanelKey && panels.some((p) => `${p.pluginId}:${p.id}` === selectedPluginPanelKey)
                        ? selectedPluginPanelKey
                        : (panels[0] ? `${panels[0].pluginId}:${panels[0].id}` : '');
                      setSelectedPluginPanelKey(nextKey);
                      if (nextKey) {
                        void loadPluginPanel(nextKey);
                      } else {
                        pluginPanelGenRef.current += 1;
                        setRenderedPluginPanel(null);
                        setPluginPanelError(null);
                        setPluginPanelLoading(false);
                      }
                    })
                    .catch((err) => {
                      if (!isCurrentHost(reqClient, reqHostGen)) return;
                      notifyRpcErr(err);
                    });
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
                <div className="gv-row">
                  <select
                    className="gv-select"
                    style={{ flex: 1 }}
                    aria-label="Select plugin panel"
                    value={selectedPluginPanelKey}
                    onChange={(e) => setSelectedPluginPanelKey(e.target.value)}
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
                </div>
                {pluginPanelLoading && (
                  <div className="gv-card gv-muted">Rendering plugin panel…</div>
                )}
                {pluginPanelError && (
                  <div className="gv-banner-warn" role="alert" style={{ fontSize: 12 }}>
                    {pluginPanelError}
                  </div>
                )}
                {renderedPluginPanel && !pluginPanelLoading && (() => {
                  const structured = extractStructuredPluginPanel(renderedPluginPanel);
                  const qualifiedPanelId = `${renderedPluginPanel.pluginId}:${renderedPluginPanel.id}`;
                  const panelTitle = structured?.title ?? renderedPluginPanel.title;
                  const fallbackContent = typeof renderedPluginPanel.content === 'string'
                    ? renderedPluginPanel.content
                    : '';
                  return (
                    <div
                      className="gv-card"
                      data-plugin-panel-id={qualifiedPanelId}
                      data-plugin-panel-mode={structured ? 'structured' : 'text'}
                    >
                      <div className="gv-row-between" style={{ marginBottom: 6 }}>
                        <strong>{panelTitle}</strong>
                        <span className="gv-pill">{renderedPluginPanel.pluginId}</span>
                      </div>
                      {structured ? (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                          {structured.text && (
                            <div
                              className="gv-plugin-panel-text"
                              style={{ fontSize: 12, whiteSpace: 'pre-wrap', lineHeight: 1.45 }}
                            >
                              {structured.text}
                            </div>
                          )}
                          {structured.sections.map((sec, idx) => (
                            <div
                              key={`${sec.heading ?? 'section'}-${idx}`}
                              data-plugin-panel-section={idx}
                              style={{
                                padding: 8,
                                borderRadius: 6,
                                background: 'var(--bg-subtle, rgba(255,255,255,0.03))',
                                border: '1px solid var(--border-subtle, rgba(255,255,255,0.08))',
                                display: 'flex',
                                flexDirection: 'column',
                                gap: 4,
                              }}
                            >
                              {sec.heading && (
                                <strong style={{ fontSize: 12 }}>{sec.heading}</strong>
                              )}
                              {sec.body && (
                                <pre
                                  className="gv-code"
                                  style={{ maxHeight: 240, overflow: 'auto', fontSize: 12, whiteSpace: 'pre-wrap', margin: 0 }}
                                >
                                  {sec.body}
                                </pre>
                              )}
                            </div>
                          ))}
                          {!structured.text && structured.sections.length === 0 && fallbackContent && (
                            <pre className="gv-code" style={{ maxHeight: 420, overflow: 'auto', fontSize: 12, whiteSpace: 'pre-wrap' }}>
                              {fallbackContent}
                            </pre>
                          )}
                          {structured.actions.length > 0 && (
                            <div className="gv-row-wrap" data-plugin-panel-actions={structured.actions.length} style={{ gap: 6, paddingTop: 4 }}>
                              {structured.actions.map((act) => {
                                const isDanger = act.style === 'danger' || act.style === 'destructive';
                                const btnClass = act.style === 'primary' || act.style === 'accent'
                                  ? 'gv-btn gv-btn-accent'
                                  : isDanger
                                    ? 'gv-btn gv-btn-danger'
                                    : 'gv-btn';
                                const busy = invokingPluginActionId === act.id;
                                return (
                                  <button
                                    key={act.id}
                                    type="button"
                                    className={btnClass}
                                    data-plugin-panel-action={act.id}
                                    disabled={invokingPluginActionId !== null}
                                    onClick={() => {
                                      if (isDanger) {
                                        setConfirmPluginAction({
                                          panelId: qualifiedPanelId,
                                          actionId: act.id,
                                          label: act.label,
                                        });
                                      } else {
                                        void invokePluginPanelAction(qualifiedPanelId, act.id);
                                      }
                                    }}
                                  >
                                    {busy ? `${act.label}…` : act.label}
                                  </button>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      ) : (
                        <pre className="gv-code" style={{ maxHeight: 420, overflow: 'auto', fontSize: 12, whiteSpace: 'pre-wrap' }}>
                          {fallbackContent}
                        </pre>
                      )}
                    </div>
                  );
                })()}
              </>
            )}
          </>
        )}
      </div>

      <ConfirmDialog
        open={confirmRevertFilePath !== null}
        title="Revert File Changes"
        message={`Discard all unstaged working-tree edits in "${confirmRevertFilePath?.filePath ?? ''}" and restore from HEAD?`}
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
            await reqClient.call('git.revertFile', { cwd: pending.cwd, filePath: pending.filePath });
            if (!isCurrentHost(reqClient, reqHostGen)) return;
            await refreshGit();
            if (!isCurrentHost(reqClient, reqHostGen)) return;
            onNotify(`Reverted ${pending.filePath}`, 'info');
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
          if (!pending || pending.cwd !== activeCwdRef.current) return;
          const reqClient = client;
          const reqHostGen = panelHostGenRef.current;
          try {
            await reqClient.call('git.checkpoint.restore', { cwd: pending.cwd, checkpoint: pending.checkpoint });
            if (!isCurrentHost(reqClient, reqHostGen)) return;
            await refreshGit();
            if (!isCurrentHost(reqClient, reqHostGen)) return;
            onNotify(`Restored checkpoint ${pending.checkpoint.commitSha.slice(0, 8)}`, 'success');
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

      <BranchCompareDrawer
        open={branchCompareOpen}
        initialMode="git"
        onClose={() => setBranchCompareOpen(false)}
        client={client}
        activeCwd={activeCwd}
        onNotify={onNotify}
      />
    </aside>
  );
}
