import { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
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
  describeKept,
  describeWayBack,
  elsewhereLine,
  fleetNodeStatus,
  folderOfChat,
  isNotInstalled,
  NEW_FILE_IS_LOST,
  nothingInView,
  stateWords,
  type ClientRuntimeState,
  type GitFileState,
  type GoodVibesClient,
  type KeptAnswer,
  type ProgramRpcCall,
  type RestoreAnswer,
} from '@goodvibes/client-runtime';
import { agentWithCopy, BRING_IN } from '@goodvibes/client-runtime/agent-copies';
import {
  aboutAgent, agentsInOrder, controlAgent, endedAgents, isOnlyWatched, isPlaced, listedAgents, modelOfNewAgent, startAgent, tellAgent, type NewAgent,
} from '@goodvibes/client-runtime/agent-list';
import { firstChars, isAtWork, isBranchName, mayCall, shortTitle, toBranchName, type DriverId, type FleetNodeRecord, type StageResult } from '@goodvibes/contracts';
import { normalizeHttpBaseUrl } from '../app/routes-and-cluster.ts';
import { resolveClientAuthToken } from '../lib/auth-token.ts';
import { isPartlyStaged, listChangedFiles, withAllLines, type ChangedFile, type GitChanges } from '../lib/changed-files.ts';
import { closeDesktopPreviewWindow, followDesktopPreviewWindow, openDesktopPreviewWindow, openExternalUrl, revealInFileManager } from '../lib/desktop-actions.ts';
import { isLoopbackHostName, isTauriDesktop, parseSafeDaemonUrl } from '../lib/desktop-bridge.ts';
import { useIsOnThisComputer } from '../lib/desktop-hosts.ts';
import type { ParsedDiffHunk } from '../lib/diff-parser.ts';
import { emptiedSince } from '../lib/form-reset.ts';
import { fenced } from '../lib/code-fence.ts';
import { folderCommits } from '../lib/folder-commits.ts';
import { useFollowing } from '../lib/use-live-reading.ts';
import { FramesOpen } from '../lib/plugin-frames.ts';
import { goOnIn } from '../lib/focus-restore.ts';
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
import { useAgentModels } from '../lib/agent-models.ts';
import { useOtherMachines, useOutsideAgents } from '../lib/machines.ts';
import { usePlaceState, useTypedRef } from '../lib/page-state.ts';
import { hasInspectorTab, mayDoEverything } from '../lib/rights.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isStepUpCancelledError, unwrapStepUpRawClient } from '../lib/step-up-rpc.ts';
import { useDevServers } from '../lib/use-dev-servers.ts';
import { useNearPreview } from '../lib/use-local-preview.ts';
import { useIsShown, useIsThere, useOnChange } from '../lib/use-on-change.ts';
import { useTypedFor } from '../lib/use-keyed-draft.ts';
import { LIST_PAGE_ROWS } from '../lib/use-paged-list.ts';
import { panelKeyOf, panelPlaceOf, usePluginPanels } from '../lib/use-plugin-panels.ts';
import type { WayIn } from '../lib/work-deeplink.ts';
import { AgentModelChoice } from './AgentModelChoice.tsx';
import { BringIn } from './BringIn.tsx';
import { CommitBox } from './CommitBox.tsx';
import { DiffFileCard, type BegunComment } from './DiffFileCard.tsx';
import type { DecideTrust } from './FolderTrust.tsx';
import { ForgeCards } from './ForgeCards.tsx';
import { LoadMore } from './LoadMore.tsx';
import { MachineChoice, MachinesLine } from './MachineChoice.tsx';
import { McpServerPages } from './McpServerPages.tsx';
import { ConfirmDialog } from './Overlays.tsx';
import { RemotePreview } from './RemotePreview.tsx';
import { FramedPreview } from './PreviewPage.tsx';
import { ProgramChoice } from './ProgramChoice.tsx';
import { RemoveWorktreeDialog, type WorktreeToRemove } from './RemoveWorktreeDialog.tsx';
import { Tab } from './Tab.tsx';
import type { PluginPanelDangerRequest } from './PluginPanelRenderer.tsx';

const callOf = (client: GoodVibesClient): ProgramRpcCall => (method, params, options) => client.call(method, params, options);

const BranchCompareDrawer = lazy(() =>
  import('./BranchCompareDrawer.tsx').then((m) => ({ default: m.BranchCompareDrawer })),
);
const OpenedPluginPanels = lazy(() =>
  import('./PluginPanelRenderer.tsx').then((m) => ({ default: m.OpenedPluginPanels })),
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
/** And so many characters: in a minified file one line can have millions. */
const COMMENTED_CHARS = 40_000;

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
  readonly onOpenWayIn?: ((page: WayIn) => void) | undefined;
  /** Goes up when the user has decided whether they trust a folder. */
  readonly trustChanges?: number | undefined;
  readonly onDecideTrust?: DecideTrust | undefined;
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
    onOpenWayIn,
    trustChanges = 0,
    onDecideTrust,
  } = props;
  const { rights } = state;
  const isEverythingHere = mayDoEverything(rights);
  /** Staging, commits and taking changes back. */
  const mayWork = mayCall(rights, 'git.commit');
  const activeTab = hasInspectorTab(rights, props.activeTab) ? props.activeTab : 'fleet';
  const notifyRpcErr = (err: unknown): void => {
    if (!isStepUpCancelledError(err)) onNotify(errMsg(err), 'error');
  };

  // Fleet state
  const [showBgServices, setShowBgServices] = usePlaceState('fleet.services', false);
  const [showEnded, setShowEnded] = usePlaceState('fleet.ended', false);
  const [fleetSteerById, setFleetSteerById] = usePlaceState<Record<string, string>>('typed.fleet.messages', {});
  const [steeringNodeIds, setSteeringNodeIds] = useState<Record<string, boolean>>({});
  const steeringNodeIdsRef = useRef<Set<string>>(new Set());
  const [fleetControlBusyById, setFleetControlBusyById] = useState<Record<string, 'pause' | 'resume'>>({});
  const fleetControlBusyRef = useRef<Set<string>>(new Set());
  // The agent works in the open project, so what is begun for it is only there
  const agentIn = activeProjectId ?? '';
  const [delegateTitle, setDelegateTitle] = useTypedFor('typed.fleet.title', agentIn, '');
  const [delegatePrompt, setDelegatePrompt] = useTypedFor('typed.fleet.task', agentIn, '');
  const [chosenDriver, setDelegateDriver] = usePlaceState<DriverId | undefined>('typed.fleet.program', undefined);
  const { models: agentModels } = useAgentModels(client, state.connection === 'connected', state.listChanges?.agentModels, activeTab === 'fleet');
  const ofNewAgent = modelOfNewAgent(agentModels, state.defaultDriver, chosenDriver);
  const delegateDriver = ofNewAgent.driverId;
  /** Only for the program it was chosen for */
  const [chosenModel, setDelegateModel] = usePlaceState<{ readonly driverId: DriverId; readonly model: string | undefined } | undefined>('typed.fleet.model', undefined);
  const delegateModel = chosenModel?.driverId === delegateDriver ? chosenModel.model : ofNewAgent.model;
  const [delegateTargetNodeId, setDelegateTargetNodeId] = useTypedFor('typed.fleet.computer', agentIn, '');
  const [delegateRequiredCaps, setDelegateRequiredCaps] = useTypedFor('typed.fleet.needs', agentIn, '');
  const [delegateFallbackLocal, setDelegateFallbackLocal] = useTypedFor('typed.fleet.mayRunHere', agentIn, true);
  const otherMachines = useOtherMachines(client, state.connection === 'connected', state.listChanges?.machines, activeTab === 'fleet');
  useOutsideAgents(client, state.connection === 'connected', activeTab === 'fleet');
  const newAgent: NewAgent = {
    title: delegateTitle, task: delegatePrompt, driverId: delegateDriver, model: delegateModel,
    machineId: delegateTargetNodeId, needs: delegateRequiredCaps, canRunHere: delegateFallbackLocal,
  };
  const isNewAgentPlaced = otherMachines.machines.length > 0 && isPlaced(newAgent);
  const [spawningDelegate, setSpawningDelegate] = useState(false);
  const spawningDelegateRef = useRef(false);
  const [confirmStopFleetNode, setConfirmStopFleetNode] = useState<{ readonly nodeId: string; readonly label: string } | null>(null);

  // Git / Diff / Worktree / PR state
  const [gitStatus, setGitStatus] = useState<GitStatusView | null>(null);
  /** What changed in `mode`, with the state of the files at that moment. Null until it is here. */
  const [gitChanges, setGitChanges] = useState<GitChangesView | null>(null);
  const [gitChangesError, setGitChangesError] = useState('');
  const [diffMode, setDiffMode] = usePlaceState<'head' | 'unstaged' | 'staged'>('git.changes', 'head');
  const [worktrees, setWorktrees] = useState<WorktreeView[]>([]);
  const [collapsedFiles, setCollapsedFiles] = usePlaceState<Record<string, boolean>>('git.closedFiles', {});
  /** `isNew`: it came after the last commit, so it is deleted. */
  const [confirmRevertFilePath, setConfirmRevertFilePath] = useState<{
    readonly filePath: string; readonly oldPath?: string; readonly isNew?: boolean; readonly cwd: string;
  } | null>(null);
  const [confirmRevertHunk, setConfirmRevertHunk] = useState<{ readonly filePath: string; readonly hunk: ParsedDiffHunk; readonly cwd: string } | null>(null);
  /** How many of the changed files have a comment being written. */
  const [commentsOpen, setCommentsOpen] = useState(0);
  const hunkComments = useTypedRef<Record<string, BegunComment>>('git.comments');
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
  const [newBranch, setNewBranch] = useTypedFor('typed.git.branch', activeCwd, '');
  const [commitMessage, setCommitMessage] = useTypedFor('typed.git.message', activeCwd, '');
  /** As the user has set it since the last commit. Until then it is on, unless some of the changes are staged and others not. */
  const [chosenStageAll, setStageAllOnCommit] = usePlaceState<boolean | null>('typed.git.all', null);
  const [branchCompareOpen, setBranchCompareOpen] = usePlaceState('git.compare', false);

  // Multi-tab PTY terminal state
  const [ptyTabs, setPtyTabs] = useState<PtyTabEntry[]>([]);
  const ptyTabsRef = useRef<PtyTabEntry[]>(ptyTabs);
  ptyTabsRef.current = ptyTabs;
  const [activePtyId, setActivePtyId] = usePlaceState<string | null>('terminal.shown', null);
  const [ptyProblem, setPtyProblem] = useState('');
  const [creatingPty, setCreatingPty] = useState(false);
  const creatingPtyRef = useRef(false);
  const [confirmKillPty, setConfirmKillPty] = useState<{ readonly ptyId: string; readonly label: string } | null>(null);

  // Live Preview state
  const [selectedPreviewUrl, setSelectedPreviewUrl] = usePlaceState('preview.server', '');
  const [previewNonce, setPreviewNonce] = useState(0);
  const [shownPreviewAddress, setShownPreviewAddress] = useState<string>();
  const isOnThisComputer = useIsOnThisComputer();
  const [previewWindowOpen, setPreviewWindowOpen] = useState(false);
  useEffect(() => (isTauriDesktop() ? followDesktopPreviewWindow(setPreviewWindowOpen) : undefined), []);
  const [viewportMode, setViewportMode] = usePlaceState<'desktop' | 'tablet' | 'mobile'>('preview.width', 'desktop');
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

  const isThere = useIsThere(() => {
    panelHostGenRef.current += 1;
    gitReqGenRef.current += 1;
  });
  /** What is read again when the panel is opened need not be read while it is closed. */
  const isShown = useIsShown();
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
    isThere.current && activeClientRef.current === reqClient && panelHostGenRef.current === reqHostGen;

  /**
   * Whether the panel is open. While it is closed, what is typed and chosen in it stays. Its terminal, its previews and the
   * pages framed in it end, so that a new version isn't held up by them.
   */
  const [isOpen, setOpen] = useState(true);
  useLayoutEffect(() => {
    setOpen(true);
    return () => setOpen(false);
  }, []);
  useEffect(() => () => {
    // A question ends with the panel
    setConfirmStopFleetNode(null);
    setConfirmRevertFilePath(null);
    setConfirmRevertHunk(null);
    setConfirmRemoveWorktree(null);
    setConfirmRestoreCheckpoint(null);
    setConfirmKillPty(null);
    setConfirmPluginAction(null);
    // The keyboard goes back to the page, unless the page goes on for another computer
    if (isThere.current) goOnIn(document.querySelector('.gv-main'));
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
    return closePreviewTunnel;
  }, [client]);

  // Reset workspace-scoped destructive confirmations and stale Git/PR state whenever activeCwd changes.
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
  }, [activeCwd, selectedPluginPanelKey]);

  const readGit = async (mode: 'head' | 'unstaged' | 'staged', isByItself: boolean): Promise<void> => {
    if (!isShown.current) return;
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
  const refreshGit = async (mode = diffModeRef.current): Promise<void> => {
    // What was done in another project ends after that one was left. The one that is open now is being read already
    if (activeCwdRef.current !== activeCwd) return;
    askedGitRef.current = readGit(mode, false);
    return askedGitRef.current;
  };
  const isConnected = state.connection === 'connected';
  // What an agent has done in this folder since. The apps tell of what they did in Git themselves.
  const workHere = useMemo(() => {
    const places = { projects: state.projects, assistantProject: state.assistantProject };
    return state.sessions.filter((s) => folderOfChat(s, places) === activeCwd).map(({ id, status }) => {
      const tools = state.messagesBySession[id]?.at(-1)?.tools ?? [];
      return `${id} ${status} ${tools.filter(({ finishedAt }) => finishedAt).length}`;
    }).join();
  }, [activeCwd, state.messagesBySession, state.projects, state.assistantProject, state.sessions]);
  /** Where the open chat is, when that is another computer. */
  const chatMachine = state.sessions.find(({ id }) => id === activeSessionId)?.machine;
  /** Those that Git has cleared away leave the list in the state by this. */
  const lookForCheckpoints = async (): Promise<void> => {
    if (activeSessionId) await unwrapStepUpRawClient(client).call('session.checkpoints', { sessionId: activeSessionId }).catch(() => {});
  };
  useFollowing(`${workHere} ${state.listChanges?.git}`, {
    isShown: activeTab === 'git' && isConnected,
    // What is being written about a part, or asked about it, stays beside that part.
    isHeld: commentsOpen > 0 || confirmRevertHunk !== null || confirmRevertFilePath !== null,
  }, async () => {
    await askedGitRef.current;
    await Promise.all([readGit(diffModeRef.current, true), lookForCheckpoints()]);
  });
  useEffect(() => {
    if (activeTab === 'git' && isConnected) void lookForCheckpoints();
  }, [activeSessionId, activeTab, client, isConnected]);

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

  const devServers = useDevServers({ client, known: state.previews, chosenUrl: selectedPreviewUrl, isShown: isOpen && activeTab === 'preview', isConnected });

  const pluginPanels = usePluginPanels({
    client,
    isShown: activeTab === 'plugins' && state.connection === 'connected' && !hostChangedSinceEffect,
    place: panelPlaceOf(state, { sessionId: activeSessionId, projectId: activeProjectId }),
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
  useOnChange([activeCwd, diffMode], () => setDrawnFiles(LIST_PAGE_ROWS));
  /** The files that did not fit in with the others and were asked for by themselves. */
  const [loadedFiles, setLoadedFiles] = useState<ReadonlyMap<string, ChangedFile>>(new Map());
  /** Their paths, also while the answer is still on its way. */
  const askedFilesRef = useRef(new Set<string>());
  useOnChange([client, activeCwd, gitChanges?.mode], () => {
    askedFilesRef.current.clear();
    setLoadedFiles(new Map());
  });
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
  const handleLoadDiffFile = useCallback((filePath: string) => {
    askedFilesRef.current.add(filePath);
    loadDiffFile(filePath, false);
  }, [loadDiffFile]);
  // Those that are open stay open when the changes are others, and get their new lines a moment later.
  useEffect(() => {
    for (const path of askedFilesRef.current) loadDiffFile(path, true);
  }, [gitChanges, loadDiffFile]);

  const handleRequestRevertDiffFile = useCallback((filePath: string) => {
    const cwd = activeCwdRef.current;
    const file = changedFilesRef.current.find((f) => f.path === filePath);
    if (file?.isNew && !file.isNewSinceCommit) {
      onNotifyRef.current(`${filePath} is a Git repository of its own. Delete the folder yourself if you don't want it.`, 'info');
    } else if (cwd) {
      setConfirmRevertFilePath({
        filePath, cwd, ...(file?.isNewSinceCommit ? { isNew: true } : {}), ...(file?.renamedFrom ? { oldPath: file.renamedFrom } : {}),
      });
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
    const isTooLong = lines.length > COMMENTED_CHARS;
    const left = hunk.lines.length - COMMENTED_LINES;
    onSendToChatRef.current?.([
      `Review comment on \`${filePath}:${hunk.newStart}\` (${hunk.header}):`,
      fenced(firstChars(lines, COMMENTED_CHARS), 'diff'),
      ...(left > 0 || hunk.isCut || isTooLong
        ? [`(Only the beginning of this part. The file has the ${hunk.isCut || isTooLong ? 'rest' : `other ${left.toLocaleString('en-US')} lines`}.)`]
        : []),
      comment,
    ].join('\n'));
  }, []);
  const visibleFleet = listedAgents(state.fleet, { ended: showEnded, services: showBgServices });
  const endedCount = endedAgents(state.fleet);
  const pauseOrResume = (node: FleetNodeRecord): void => {
    const { id, label, hostNodeId } = node;
    if (fleetControlBusyRef.current.has(id)) return;
    const reqClient = client;
    const reqHostGen = panelHostGenRef.current;
    const what = node.status === 'running' ? 'pause' : 'resume';
    fleetControlBusyRef.current.add(id);
    setFleetControlBusyById((p) => ({ ...p, [id]: what }));
    void controlAgent(callOf(reqClient), what, node)
      .then(() => {
        // The card says how far an agent on another machine has come.
        if (!isCurrentHost(reqClient, reqHostGen) || hostNodeId) return;
        if (what === 'pause') onNotify(`Paused ${label}`, 'info');
        else onNotify(`Resumed ${label}`, 'success');
      })
      .catch((err) => {
        if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(err);
      })
      .finally(() => {
        if (!isCurrentHost(reqClient, reqHostGen)) return;
        fleetControlBusyRef.current.delete(id);
        setFleetControlBusyById(({ [id]: _, ...others }) => others);
      });
  };
  const checkpoints = activeSessionId ? (state.checkpointsBySession[activeSessionId] ?? []) : [];
  const currentPreview = devServers.current;
  const currentPreviewTarget = currentPreview ? extractPreviewTargetPort(currentPreview.url) : null;
  const isNearPreview = useNearPreview(client, activeTab === 'preview' && currentPreview !== undefined, state.connection === 'connected');
  const resolvedPreview = currentPreview && isNearPreview !== undefined ? resolvePreviewTunnelUrl(client, currentPreview.url, isNearPreview) : null;
  /** What the desktop app can show in a window of its own. */
  const previewWindowUrl = resolvedPreview?.mode === 'own-port' ? shownPreviewAddress : isOnThisComputer ? currentPreview?.url : undefined;
  // What comes through this app is there only for this app, and not for a tab of its own.
  const externalPreviewUrl = resolvedPreview?.mode === 'direct' ? resolvedPreview.url : resolvedPreview?.mode === 'own-address' ? shownPreviewAddress : undefined;

  const openTunnelForCurrentPreview = async (): Promise<void> => {
    if (!currentPreview || !currentPreviewTarget) return;
    const reqClient = client;
    const reqHostGen = panelHostGenRef.current;
    closePreviewTunnel();
    const gen = ++tunnelGenRef.current;
    const daemonBaseUrl = resolveDaemonBaseUrlForPreviewTunnel(reqClient);
    // Over a relay there is no check.
    if (!daemonBaseUrl) return;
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
      notifyRpcErr(err);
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
              aria-pressed={activeTab === tab}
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
        <Tab id="fleet" shown={activeTab}>{activeTab === 'fleet' && (
          <>
            <div className="gv-row-between">
              <strong>Agents at Work</strong>
              <span className="gv-row">
                {endedCount > 0 && (
                  <label className="gv-check-label">
                    <input type="checkbox" checked={showEnded} onChange={(e) => setShowEnded(e.target.checked)} />
                    Ended ({endedCount.toLocaleString('en-US')})
                  </label>
                )}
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
              </span>
            </div>

            {visibleFleet.length === 0 ? (
              <div className="gv-card gv-muted">
                No agent is working.{showBgServices || !isEverythingHere ? '' : ' What GoodVibes itself runs in the background is behind “Background services”.'}
              </div>
            ) : (
                agentsInOrder(visibleFleet).map(({ node, depth }) => (
                  <div key={node.id} className="gv-card" data-row={node.id} style={depth > 0 ? { marginLeft: depth * 14, borderLeft: '2px solid var(--accent)' } : undefined}>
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
                      {aboutAgent(state, node)}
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
                      {mayCall(rights, 'fleet.stop') && isAtWork(node) && !isOnlyWatched(node) && (
                        <>
                          <button
                            type="button"
                            className={node.status === 'running' ? 'gv-btn' : 'gv-btn gv-btn-accent'}
                            disabled={Boolean(fleetControlBusyById[node.id])}
                            onClick={() => pauseOrResume(node)}
                          >
                            {fleetControlBusyById[node.id] === 'pause'
                              ? 'Pausing…'
                              : fleetControlBusyById[node.id] === 'resume' ? 'Resuming…' : node.status === 'running' ? 'Pause' : 'Resume'}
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
                      {mayCall(rights, BRING_IN) && agentWithCopy(state.sessions, node) && (
                        <BringIn
                          client={client}
                          call={callOf(client)}
                          sessionId={node.sessionId!}
                          title={node.label}
                          isConnected={state.connection === 'connected'}
                          onNotify={onNotify}
                        />
                      )}
                    </div>
                    {node.status === 'running' && (node.sessionId || node.hostNodeId) && (
                      <form
                        className="gv-row gv-row-wrap"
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
                          void tellAgent(callOf(reqClient), node, steerText).then(() => {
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
                          data-kept
                          className="gv-input"
                          style={{ flex: '1 1 215px', minWidth: 0, fontSize: 12 }}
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
                ))
            )}

            <div className="gv-card" data-kept>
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
                  {isNewAgentPlaced && !isNotInstalled(state.drivers, delegateDriver) && (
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
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 6 }}>
                <ProgramChoice
                  label="Program of the new agent"
                  client={client}
                  programs={state.drivers}
                  startsHere={!isNewAgentPlaced}
                  mayWorkElsewhere={isNewAgentPlaced}
                  value={delegateDriver}
                  onChange={setDelegateDriver}
                />
                <AgentModelChoice
                  client={client}
                  models={agentModels}
                  driverId={delegateDriver}
                  model={delegateModel}
                  reasoningEffort={state.reasoningEffort ?? 'auto'}
                  onChange={(model) => setDelegateModel({ driverId: delegateDriver, model })}
                />
              </div>
              <div className="gv-row" style={{ justifyContent: 'flex-end' }}>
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
                    const emptied = emptiedSince();
                    try {
                      const whyHere = await startAgent(
                        reqClient, newAgent, { projectId: activeProjectId, sessionId: activeSessionId }, otherMachines.machines.length > 0,
                      );
                      if (!isCurrentHost(reqClient, reqHostGen)) return;
                      setDelegateTitle(emptied(delegateTitle));
                      setDelegatePrompt(emptied(delegatePrompt));
                      setDelegateTargetNodeId(emptied(delegateTargetNodeId));
                      setDelegateRequiredCaps(emptied(delegateRequiredCaps));
                      setDelegateFallbackLocal((now) => now || now === delegateFallbackLocal);
                      onNotify(whyHere ?? 'The new agent has started', 'success');
                    } catch (err) {
                      if (!isCurrentHost(reqClient, reqHostGen)) return;
                      notifyRpcErr(err);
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
        )}</Tab>

        <Tab id="git" shown={activeTab}>{activeTab === 'git' && (chatMachine ? <div className="gv-muted">The files of this chat are on {chatMachine.name}.</div> : (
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
                {mayCall(rights, 'git.checkpoint.create') && (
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
                        const kept = await reqClient.call<KeptAnswer>('git.checkpoint.create', {
                          cwd: activeCwd,
                          sessionId: activeSessionId,
                          turnNumber: checkpoints.length + 1,
                        });
                        if (!isCurrentHost(reqClient, reqHostGen)) return;
                        onNotify(['Checkpoint saved', describeKept(kept)].filter(Boolean).join('. '), 'success');
                      } catch (err) {
                        if (!isCurrentHost(reqClient, reqHostGen)) return;
                        notifyRpcErr(err);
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
                )}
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
                  stageAll={chosenStageAll ?? !isPartlyStaged(gitStatus?.files ?? [])}
                  onStageAll={setStageAllOnCommit}
                  trustChanges={trustChanges}
                  onDecideTrust={isEverythingHere ? onDecideTrust : undefined}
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
                      aria-pressed={diffMode === m}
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
                    : nothingInView(gitChanges.mode, gitChanges.status.length === 0)}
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
                      isNewSinceCommit={file.isNewSinceCommit}
                      isCut={file.isCut}
                      onLoadLines={handleLoadDiffFile}
                      onCommenting={setCommentsOpen}
                      comments={hunkComments}
                      commentKey={`${activeCwd}\n${file.path}`}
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
              <LoadMore shown={drawnFiles} hasMore={drawnFiles < changedFiles.length} onMore={() => setDrawnFiles((n) => n + LIST_PAGE_ROWS)} />
            </div>

            {/* Worktrees */}
            <div className="gv-card">
              <strong>Worktrees ({worktrees.length})</strong>
              {worktrees.map((wt) => (
                <div key={wt.path} className="gv-row-between" data-row={wt.path} style={{ fontSize: 12 }}>
                  <span className="gv-truncate">
                    <strong>{wt.branch}</strong> {wt.isMain ? '(main)' : ''} · <code>{wt.path}</code>
                  </span>
                  <div className="gv-row" style={{ gap: 4 }}>
                    {isOnThisComputer && (
                      <button
                        type="button"
                        className="gv-icon-btn"
                        title="Show in the file manager"
                        aria-label={`Show the worktree ${wt.branch} in the file manager`}
                        onClick={() => {
                          void revealInFileManager(wt.path, wt.path).then((ok) => {
                            if (!ok) onNotify(`The folder of ${wt.branch} could not be shown.`, 'error');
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
                    data-kept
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
                  <div key={cp.id} className="gv-row-between" data-row={cp.id} style={{ fontSize: 12, gap: 6 }}>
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
        ))}</Tab>

        {isOpen && activeTab === 'terminal' && (
          <>
            <div className="gv-row-wrap">
              {mayCall(rights, 'pty.create') && (
                <button type="button" className="gv-btn gv-btn-accent" disabled={creatingPty} onClick={() => void createPtyTab()}>
                  <TerminalIcon size={13} /> {creatingPty ? 'Opening…' : 'New Terminal'}
                </button>
              )}
              {ptyTabs.map((t) => (
                <button
                  key={t.ptyId}
                  type="button"
                  className={`gv-pill ${t.ptyId === activePtyId ? 'active' : ''}`}
                  aria-pressed={t.ptyId === activePtyId}
                  onClick={() => setActivePtyId(t.ptyId)}
                >
                  {t.label}{t.running ? '' : ' (ended)'}
                </button>
              ))}
            </div>

            {activePtyId && activePty && !hostChangedSinceEffect ? (
              <Suspense fallback={<div className="gv-lazy-fallback">Loading the terminal…</div>}>
                <XtermTerminal
                  key={`${clientHostKey}:${activePtyId}`}
                  client={client}
                  ptyId={activePtyId}
                  isNativePty={activePty.isNativePty}
                  exitCode={activePty.exitCode}
                  onNotify={onNotify}
                  onSendToChat={onSendToChat}
                  onKill={(ptyId) => {
                    if (activePty.running) setConfirmKillPty({ ptyId, label: activePty.label });
                    else void killPtyTab(ptyId);
                  }}
                />
              </Suspense>
            ) : (
              <div className="gv-card gv-muted">
                {ptyProblem || `No terminal is open.${mayCall(rights, 'pty.create') ? ' “New Terminal” opens one in the folder of this project.' : ''}`}
              </div>
            )}
          </>
        )}

        {isOpen && activeTab === 'preview' && (
          <>
            <div className="gv-row-between">
              <strong>Preview</strong>
              <div className="gv-row">
                <button type="button" className={`gv-icon-btn ${viewportMode === 'desktop' ? 'active' : ''}`} title="Full width" aria-label="Full width" aria-pressed={viewportMode === 'desktop'} onClick={() => setViewportMode('desktop')}>
                  <Monitor size={14} />
                </button>
                <button type="button" className={`gv-icon-btn ${viewportMode === 'tablet' ? 'active' : ''}`} title="Width of a tablet" aria-label="Width of a tablet" aria-pressed={viewportMode === 'tablet'} onClick={() => setViewportMode('tablet')}>
                  <Tablet size={14} />
                </button>
                <button type="button" className={`gv-icon-btn ${viewportMode === 'mobile' ? 'active' : ''}`} title="Width of a phone" aria-label="Width of a phone" aria-pressed={viewportMode === 'mobile'} onClick={() => setViewportMode('mobile')}>
                  <Smartphone size={14} />
                </button>
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  onClick={() => {
                    const reqClient = client;
                    const reqHostGen = panelHostGenRef.current;
                    void devServers.lookAgain().catch((e: unknown) => {
                      if (isCurrentHost(reqClient, reqHostGen)) notifyRpcErr(e);
                    });
                  }}
                >
                  Look Again
                </button>
              </div>
            </div>

            {!devServers.servers?.length ? (
              <div className="gv-card gv-muted">
                {!isConnected ? 'Not connected. Dev servers are shown as soon as the connection is there.'
                  : devServers.isFailed ? 'GoodVibes couldn’t look for dev servers. It tries again by itself.'
                    : devServers.servers === undefined ? 'Looking for dev servers…'
                      : 'No dev server runs at one of the usual ports, such as 3000, 5173 or 8080. One that starts there is shown here by itself.'}
              </div>
            ) : (
              <>
                <div className="gv-row-wrap">
                  <select
                    className="gv-select"
                    style={{ flex: '1 1 160px', minWidth: 0 }}
                    data-opens-panel
                    aria-label="Dev server"
                    value={currentPreview?.url ?? ''}
                    onChange={(e) => {
                      setSelectedPreviewUrl(e.target.value);
                      devServers.choose(e.target.value);
                      if (tunnelHandleRef.current) closePreviewTunnel();
                    }}
                  >
                    {devServers.servers.map((p) => (
                      <option key={p.id} value={p.url}>{p.title}{p.alive ? '' : ', not running'} ({p.url})</option>
                    ))}
                  </select>
                  {currentPreview && currentPreviewTarget && resolvedPreview?.mode === 'direct' && (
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
                    onClick={() => {
                      devServers.leavePage();
                      setPreviewNonce((n) => n + 1);
                    }}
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
                  {currentPreview && previewWindowUrl && (() => {
                    const parsed = parseSafeDaemonUrl(previewWindowUrl);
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
                            void openDesktopPreviewWindow(previewWindowUrl, currentPreview.title).then((ok) => {
                              if (!ok) onNotify('The window could not be opened', 'error');
                            });
                          }}
                        >
                          <AppWindow size={13} /> Open in Its Own Window
                        </button>
                        {previewWindowOpen && (
                          <button
                            type="button"
                            className="gv-btn"
                            onClick={() => void closeDesktopPreviewWindow()}
                          >
                            <X size={12} /> Close Window
                          </button>
                        )}
                      </>
                    );
                  })()}
                </div>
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
                {currentPreview?.alive === false && (
                  <div className="gv-card gv-muted" role="status">
                    {devServers.hasPage ? 'This dev server has ended. Its last page is still shown.' : 'This dev server isn’t running. Its page opens here once it runs.'}
                  </div>
                )}
                {devServers.hasPage && !resolvedPreview && (
                  <div className="gv-card gv-muted" role="status">{isConnected ? 'Opening the preview…' : 'The preview opens as soon as the connection is there.'}</div>
                )}
                {currentPreview && devServers.hasPage && resolvedPreview && (
                  resolvedPreview.mode !== 'direct' ? (
                    <RemotePreview
                      key={`${resolvedPreview.mode} ${resolvedPreview.url}`}
                      client={client}
                      mode={resolvedPreview.mode}
                      at={resolvedPreview.at}
                      url={resolvedPreview.url}
                      title={currentPreview.title}
                      viewportMode={viewportMode}
                      isConnected={state.connection === 'connected'}
                      reloads={previewNonce}
                      onShown={setShownPreviewAddress}
                      onOpenWayIn={isEverythingHere ? onOpenWayIn : undefined}
                    />
                  ) : (
                    <FramedPreview
                      key={`${resolvedPreview.url}-${previewNonce}`}
                      url={resolvedPreview.url}
                      title={currentPreview.title}
                      viewportMode={viewportMode}
                    />
                  )
                )}
              </>
            )}
          </>
        )}

        <FramesOpen.Provider value={isOpen}><Tab id="plugins" shown={activeTab}>{activeTab === 'plugins' && (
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
                    data-opens-panel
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
                <Suspense fallback={pluginPanels.panel && <div className="gv-card gv-muted">Loading the panel…</div>}>
                  <OpenedPluginPanels plugins={pluginPanels} client={client} onRequestDangerAction={setConfirmPluginAction} />
                </Suspense>
              </>
            )}
            <McpServerPages
              client={client}
              isConnected={state.connection === 'connected'}
              changes={state.listChanges?.mcpServers}
              sessionId={activeSessionId}
              httpBaseUrl={normalizeHttpBaseUrl(client.getActiveRoute?.()?.httpBaseUrl ?? client.getActiveRoute?.()?.url ?? '') || undefined}
            />
          </>
        )}</Tab></FramesOpen.Provider>

        <Tab id="ops" shown={activeTab}>
          <Suspense fallback={<div className="gv-card gv-muted">Loading…</div>}>
            <SessionOpsPanel client={client} state={state} activeSessionId={activeSessionId} trustChanges={trustChanges} onDecideTrust={onDecideTrust} onSelectSession={onSelectSession} onOpenWayIn={onOpenWayIn} onNotify={onNotify} />
          </Suspense>
        </Tab>
      </div>

      <ConfirmDialog
        open={confirmRevertFilePath !== null}
        title={confirmRevertFilePath?.isNew ? 'Delete This File?' : 'Take Back the Changes of This File?'}
        message={confirmRevertFilePath?.isNew
          ? `“${confirmRevertFilePath.filePath}” is deleted. ${NEW_FILE_IS_LOST}`
          : confirmRevertFilePath?.oldPath
            ? `“${confirmRevertFilePath.oldPath}” comes back as it is in the last commit, and “${confirmRevertFilePath.filePath}” is removed. What was changed since is lost.`
            : `“${confirmRevertFilePath?.filePath ?? ''}” becomes what it is in the last commit. What was changed since is lost.`}
        confirmLabel={confirmRevertFilePath?.isNew ? 'Delete' : 'Take Back'}
        danger
        onCancel={() => setConfirmRevertFilePath(null)}
        onConfirm={async () => {
          const pending = confirmRevertFilePath;
          setConfirmRevertFilePath(null);
          if (!pending || pending.cwd !== activeCwdRef.current) return;
          const reqClient = client;
          const reqHostGen = panelHostGenRef.current;
          try {
            await reqClient.call('git.revertFile', pending);
            if (!isCurrentHost(reqClient, reqHostGen)) return;
            await refreshGit();
            if (!isCurrentHost(reqClient, reqHostGen)) return;
            onNotify(pending.isNew ? `${pending.filePath} is deleted` : `${pending.oldPath ?? pending.filePath} is as it was in the last commit`, 'info');
          } catch (err) {
            if (!isCurrentHost(reqClient, reqHostGen)) return;
            notifyRpcErr(err);
          }
        }}
      />

      <ConfirmDialog
        open={confirmRevertHunk !== null}
        title="Take Back This Part?"
        message={confirmRevertHunk ? `This change of “${confirmRevertHunk.filePath}” is lost:\n\n${confirmRevertHunk.hunk.lines.slice(0, 6).map((l) => shortTitle(l.text, 120)).join('\n')}${confirmRevertHunk.hunk.isCut ? '\n… and more' : confirmRevertHunk.hunk.lines.length > 6 ? `\n… and ${(confirmRevertHunk.hunk.lines.length - 6).toLocaleString()} more lines` : ''}` : ''}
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
        message={`The files${confirmRestoreCheckpoint?.checkpoint.sessionId ? ' and this chat' : ''} go back to “${confirmRestoreCheckpoint?.checkpoint.label ?? ''}”${confirmRestoreCheckpoint?.checkpoint.sessionId ? ', without the messages from after it' : ''}. How the files are now is kept as a checkpoint of its own.`}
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
            onNotify(describeWayBack(pending.checkpoint.label, res), 'success');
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
          void controlAgent(callOf(reqClient), 'stop', { id: target.nodeId, label: target.label }).catch((e) => {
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
