import type { AsyncLocalStorage } from 'node:async_hooks';
import type {
  AssistantMachines,
  AssistantPart,
  AutonomyLevel,
  DriverId,
  GoodVibesModule,
  McpNotKept,
  McpServerSignIn,
  ModuleManifest,
  OptionValue,
  PermissionMode,
  ProjectRecord,
  ReasoningEffort,
  SessionRecord,
  ShareList,
} from '@goodvibes/contracts';
import type {
  AgentDriver,
  DriverMcpServerSpec,
  DriverRegistry,
  DriverSession,
  HarnessProviderService,
  ProgramSetups,
} from '@goodvibes/driver-core';
import type { AskedReply, DecisionRouterTier, NativeAgentDriver } from '@goodvibes/driver-native';
import type { FleetCoordinator } from '@goodvibes/fleet';
import type { GitHubWebhookDeduplicator } from '@goodvibes/forge-github';
import type { JudgmentAdapterKind, JudgmentPort } from '@goodvibes/judgment';
import type { EventSink, KernelWsHub, ModuleRegistry, SessionEngine } from '@goodvibes/kernel';
import type { Assistant } from '@goodvibes/mod-assistant';
import type { BrowserController } from '@goodvibes/mod-browser';
import type { ChannelManager } from '@goodvibes/mod-channels';
import type { CiCheckRun, CiWatchService, CiWatchTarget } from '@goodvibes/mod-ci-watch';
import type { CloudflareService } from '@goodvibes/mod-cloudflare';
import type { ClusterService } from '@goodvibes/mod-cluster';
import type { ContractEngine } from '@goodvibes/mod-contracts';
import type { FileOpenings } from '@goodvibes/mod-email';
import type { HookChainEngine } from '@goodvibes/mod-hooks';
import type { KnowledgeGraphStore, TurnInjectionHistory } from '@goodvibes/mod-knowledge';
import type { MemoryModuleHandle } from '@goodvibes/mod-memory';
import type { ObserveService } from '@goodvibes/mod-observe';
import type { OutsideReminders } from '@goodvibes/mod-occasions';
import type { OwnerProfileStore } from '@goodvibes/mod-owner-profile';
import type { CardMaterialRedactor } from '@goodvibes/redaction';
import type { PaymentsRuntimeHandle } from '@goodvibes/mod-payments';
import type { PeerLinkStore } from '@goodvibes/mod-peer-links';
import type { PowerManager, PowerManagerOptions } from '@goodvibes/mod-power';
import type {
  RelayReachabilityController,
  RelaySocket,
  RemoteAccessService,
} from '@goodvibes/mod-remote-access';
import type { SkillRegistry, SkillsIndexDeltaTracker } from '@goodvibes/mod-skills';
import type { TriggerEngine } from '@goodvibes/mod-triggers';
import type { VoiceService } from '@goodvibes/mod-voice';
import type { WatcherRegistry } from '@goodvibes/mod-watchers';
import type { WorkflowEngine } from '@goodvibes/mod-workflows';
import type {
  createJudgmentPolicyEvaluator,
  ExposureTracker,
  ManagedPolicy,
  PolicyGate,
  RuleWarning,
} from '@goodvibes/policy';
import type { PreviewRegistry } from '@goodvibes/preview';
import type { PtyManager } from '@goodvibes/pty';
import type { EncryptedSecretsStore, MasterKeyStorageMode } from '@goodvibes/secrets';
import type {
  AuthorizationServerMetadata,
  BearerChallenge,
  McpHttpClient,
  McpOAuthClientRegistration,
  McpStdioPluginClient,
  McpToolPinStore,
  ToolRegistry,
} from '@goodvibes/tools-core';
import type { AgentChats } from './agent-chats.ts';
import type { AnswersAhead } from './call-speculative-answers.ts';
import type { AnswersInCalls } from './call-answers.ts';
import type { AssistantBrowsers } from './assistant-browsers.ts';
import type { AssistantCards } from './assistant-cards.ts';
import type { AssistantAgents } from './assistant-agents.ts';
import type { AssistantHandoff } from './assistant-handoff.ts';
import type { AssistantPlace } from './assistant-chat-placement.ts';
import type { AssistantWork } from './assistant-work.ts';
import type { DaemonAuthManager, WorkspaceContainmentTools } from './auth-principals.ts';
import type { DaemonAutoUpdater, DaemonAutoUpdaterOptions } from './auto-updater.ts';
import type { BootRollbackCoordinator, RollbackTargetFile } from './boot-rollback.ts';
import type { ChannelReplies } from './channel-replies.ts';
import type { CheckoutPlace } from './checkout-update.ts';
import type { CheckpointLists } from './checkpoint-lists.ts';
import type { DaemonClusterBridges } from './cluster-bridges.ts';
import type { McpKeyChange, McpVariableChange } from './mcp-keys.ts';
import type { PageContexts } from './mcp-pages.ts';
import type { Connections } from './connections.ts';
import type { CopiedHomeState } from './cloned-install.ts';
import type { CodeIndexes } from './code-indexes.ts';
import type { DaemonBootTiming, DaemonRpcBudgetMonitor } from './daemon-perf.ts';
import type { LastingPlace } from './persistent-credentials.ts';
import type { DriverStatuses } from './driver-statuses.ts';
import type { DaemonOptInRuntimes } from './opt-in-ports.ts';
import type { DaemonHandoffV2Service } from './handoff-v2.ts';
import type { TextsForNextMessage } from './hook-answers.ts';
import type { ExternalProtocolsHandler } from './external-protocols.ts';
import type { DaemonOidcAuthService } from './oidc-routes.ts';
import type { DaemonExecutionRuntime } from './execution-runtime.ts';
import type { CutOffWork } from './interrupted-work-resume.ts';
import type { DeviceNotices } from './device-notices.ts';
import type { DeviceRequests } from './device-requests.ts';
import type { FormerSummaries } from './legacy-summary-migration.ts';
import type { IdleDriverSessions } from './idle-driver-sessions.ts';
import type { IntoReplies } from './mid-reply-messages.ts';
import type { LeftCalls } from './background-call-recovery.ts';
import type { RunLoans } from './run-loans.ts';
import type { LentDevices } from './agent-device-grants.ts';
import type { AgentModels } from './agent-models.ts';
import type { ModelChoices } from './model-choices.ts';
import type { ContextEdits } from './model-conversation.ts';
import type { NextMessages } from './next-message-suggestion.ts';
import type { UseOwnTool } from './native-tool-server.ts';
import type { OwnTurns } from './unprompted-turns.ts';
import type { OutsidePrograms } from './external-agent-processes.ts';
import type { ProgramActivities } from './program-activity.ts';
import type { ProgramAccounts } from './program-accounts.ts';
import type { ProgramAdditions } from './program-conversation-sync.ts';
import type { ProgramConversations } from './program-conversations.ts';
import type { ProgramServers } from './program-servers.ts';
import type { PendingModelMessages } from './pending-model-messages.ts';
import type { PhoneCommandStore } from './phone-command-store.ts';
import type { DaemonPluginHost } from './plugin-loader.ts';
import type { PreviewPipes } from './preview-pipes.ts';
import type { PreviewTunnelSession } from './preview-tunnel.ts';
import type { ProjectPlaces } from './moved-project-folders.ts';
import type { ProjectStands } from './project-sync-status.ts';
import type { RunningHooks } from './running-hooks.ts';
import type { ServiceStart } from './service-start.ts';
import type { DaemonShareAndRoomsService } from './share-links-and-rooms.ts';
import type { SharedChats } from './chat-replication.ts';
import type { SharedLists } from './list-replication.ts';
import type { WaysToMachines } from './machine-addresses.ts';
import type { TailscaleOrigins } from './tailscale-origins.ts';
import type { UnexpectedErrors } from './unexpected-errors.ts';
import type { Updates } from './updates.ts';
import type { DaemonUsageHistory } from './usage-history.ts';
import type { SessionWaits } from './session-waits.ts';
import type { WorkflowCalls } from './workflow-calls.ts';

export interface OptInModuleEntry {
  readonly manifest: ModuleManifest;
  readonly create: () => GoodVibesModule;
  /** Brings in the code of the module and defines it, as the first step of its setup. Nothing begins work. */
  readonly load?: (() => Promise<GoodVibesModule>) | undefined;
}

export interface DaemonOptions {
  /** What the program has begun before it loaded the service. */
  readonly start?: ServiceStart | undefined;
  /** The program does something else and has its own service for that. An error that nobody handles ends the program then. */
  readonly isInCommand?: boolean | undefined;
  readonly port?: number | undefined;
  readonly host?: string | undefined;
  readonly dataDir?: string | undefined;
  readonly dbPath?: string | undefined;
  readonly token?: string | undefined;
  readonly webDistDir?: string | undefined;
  readonly writeDiscoveryFile?: boolean | undefined;
  /** For a service whose own data goes when it ends. */
  readonly lasting?: LastingPlace | undefined;
  /** Enforce single-writer SQLite home lock on `dataDir` (default `true` for file-backed DBs). */
  readonly enforceSingleWriter?: boolean | undefined;
  /** Optional binary targets for crash-loop auto-rollback. */
  readonly rollbackTargets?: readonly RollbackTargetFile[] | undefined;
  /** Optional auto-updater configuration overrides. */
  readonly autoUpdate?: Partial<DaemonAutoUpdaterOptions> | undefined;
  /** The Git checkout an update asked for by the user may change. Only the programs themselves name it. */
  readonly checkout?: CheckoutPlace | undefined;
  /** Comes up on the user's data without doing any work, to see whether this version starts. */
  readonly checkStartOnly?: boolean | undefined;
  readonly customDrivers?: readonly AgentDriver[] | undefined;
  readonly optInCatalog?: readonly OptInModuleEntry[] | undefined;
  /** Optional browser cookie session TTL override in ms (defaults to 12 hours). */
  readonly browserSessionTtlMs?: number | undefined;
  /** Optional periodic expired-cookie / WS-ticket sweep interval in ms (defaults to 60s). */
  readonly browserSessionSweepIntervalMs?: number | undefined;
  /** Optional periodic idle storage maintenance & event retention interval in ms (defaults to 5m). */
  readonly idleMaintenanceIntervalMs?: number | undefined;
  /** Optional clock source in epoch ms for browser session / WS ticket expiry (defaults to `Date.now`). */
  readonly now?: (() => number) | undefined;
  /**
   * In tests that are the service and its browser in one process: every connection of this account signs in as if it came
   * from the user's browser.
   */
  readonly ownRequestsAreUsers?: boolean | undefined;
  /**
   * Allow loopback `ws://` / `wss://` relay URLs for local in-process testing.
   * Defaults to `false` in production (strict SSRF public-only relay enforcement).
   */
  readonly relayAllowLoopback?: boolean | undefined;
  /** Optional custom relay WebSocket opener (for deterministic in-memory or loopback tests). */
  readonly relayOpenSocket?: ((url: string, opts?: { readonly pinnedAddresses?: readonly string[] | undefined }) => Promise<RelaySocket>) | undefined;
  /** Optional `mod-power` manager options (e.g., deterministic OS seam/clock for sleep-edge tests). */
  readonly powerManagerOptions?: PowerManagerOptions | undefined;
  /** Optional explicit ManagedPolicy override for deterministic tests (`null` disables OS policy loading). */
  readonly managedPolicy?: ManagedPolicy | null | undefined;
  /** Optional explicit ManagedPolicy file path override for deterministic tests. */
  readonly managedPolicyPath?: string | undefined;
  /** Optional vault master-key storage mode override (`auto` | `keychain` | `file`). */
  readonly keyStorage?: MasterKeyStorageMode | undefined;
  /** Optional base delay in ms for background persisted MCP reconnect backoff (defaults to 5_000). */
  readonly mcpReconnectBaseDelayMs?: number | undefined;
  /** Optional maximum delay in ms for background persisted MCP reconnect backoff (defaults to 60_000). */
  readonly mcpReconnectMaxDelayMs?: number | undefined;
}

export interface RunningDaemon {
  readonly port: number;
  readonly host: string;
  readonly url: string;
  /** For the browser and the apps on this computer. The same as `url`, unless it listens at an address in the network. */
  readonly localUrl: string;
  /** Whether a browser on this computer needs neither a code nor the token. */
  readonly signsInByItself: boolean;
  readonly wsUrl: string;
  readonly token: string;
  readonly dataDir: string;
  readonly secrets: EncryptedSecretsStore;
  readonly managedPolicy: ManagedPolicy | null;
  readonly allowThirdPartyPlugins: boolean;
  readonly sink: EventSink;
  readonly policy: PolicyGate;
  readonly engine: SessionEngine;
  readonly registry: ModuleRegistry;
  readonly drivers: DriverRegistry;
  readonly tools: ToolRegistry;
  readonly fleet: FleetCoordinator;
  readonly pluginHost: DaemonPluginHost;
  readonly pty: PtyManager;
  readonly preview: PreviewRegistry;
  readonly bootRollback: BootRollbackCoordinator;
  readonly autoUpdater: DaemonAutoUpdater;
  readonly cardRedactor: CardMaterialRedactor;
  readonly failedBootModules: ReadonlyMap<string, string>;
  readonly bootTiming: DaemonBootTiming;
  getRelayReachability(): RelayReachabilityController | null;
  dispatchHttp(req: Request): Promise<Response>;
  stop(): Promise<void>;
}

export interface ActiveSubscriptionFlow {
  readonly flowId: string;
  readonly provider: 'openai-codex' | 'github-copilot';
  readonly kind: 'pkce' | 'device-code';
  status: 'pending' | 'authorized' | 'error' | 'expired' | 'cancelled';
  message?: string | undefined;
  authorizationUrl?: string | undefined;
  verificationUri?: string | undefined;
  userCode?: string | undefined;
  redirectUri?: string | undefined;
  localCallbackListening?: boolean | undefined;
  readonly expiresAt: number;
  completedAt?: number | undefined;
  completing?: boolean | undefined;
  readonly state?: string | undefined;
  readonly codeVerifier?: string | undefined;
  readonly deviceCode?: string | undefined;
  readonly domain?: string | undefined;
  /** How long the provider wants to be left alone between two questions. */
  askEverySec?: number | undefined;
  askAgainAt?: number | undefined;
  callbackServers?: Array<{ stop: (closeActive?: boolean) => void }> | undefined;
  callbackStopTimer?: ReturnType<typeof setTimeout> | undefined;
  timeoutTimer?: ReturnType<typeof setTimeout> | undefined;
}

export interface ActiveMcpToolCallContext {
  readonly sessionId: string;
  readonly workspaceRoot: string;
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly signal: AbortSignal;
}

export interface PendingMcpOAuthFlow {
  readonly serverId: string;
  readonly serverUrl: string;
  readonly redirectUri: string;
  readonly codeVerifier: string;
  readonly asMetadata: AuthorizationServerMetadata;
  readonly registration: McpOAuthClientRegistration;
  readonly createdAt: number;
  /** Tells the screen that waits for this sign-in that it worked, or why it did not. */
  readonly onEnd?: ((failure?: string) => void) | undefined;
}

export interface PhoneCommandResultRecord {
  readonly commandId: string;
  readonly deviceId: string;
  readonly command: string;
  readonly ok: boolean;
  readonly output?: unknown;
  readonly error?: string | undefined;
  readonly completedAt: number;
}

export interface ActiveDriverSessionEntry {
  session: DriverSession;
  model?: string | undefined;
  /** Which agent the generic ACP driver was started with. */
  acpAgentId?: string | undefined;
  /** The settings of the account it was started with, and where the program keeps its conversations. */
  accountSettings?: string | undefined;
  place?: string | undefined;
  cwd: string;
  reasoningEffort?: string | undefined;
  /** What else is set for the model. */
  options?: readonly OptionValue[] | undefined;
  systemPrompt?: string | undefined;
  permissionMode: PermissionMode;
  /** The level the program's own mode was set from. */
  autonomyLevel: AutonomyLevel;
  isNonOwner: boolean;
  mcpGeneration: number;
  /** Set while the program waits to be closed for being idle. */
  idleTimer?: ReturnType<typeof setTimeout> | undefined;
  /** When the last turn ended. */
  idleSince?: number | undefined;
  /** A server the agent started was found running when the program would have been closed for being idle. */
  hasServer?: boolean | undefined;
  /** Sign-ins to MCP servers that this program is busy with. */
  serverSignIns?: number | undefined;
  /** The program runs with other additional folders than the session has now. */
  hasOldFolders?: boolean | undefined;
  /** The user has stopped what the program did after its last reply. */
  isWorkStopped?: boolean | undefined;
  /** The newest message the program has; none while it has not been given one. */
  seenThrough?: string | undefined;
  /** What was added to its conversation in a terminal and it has not read: all behind `after`, its `seenThrough` then, up to `through`. */
  unread?: { readonly after: string; readonly through: string } | undefined;
  /**
   * What the assistant has written by itself beside its replies, and the program hasn't been told of yet, the oldest first. And
   * what the user wrote into a reply and the program hasn't shown that it has read.
   */
  untold?: readonly string[] | undefined;
  /** The summaries its conversation began with, in place of what they stand for. */
  begunWith?: readonly string[] | undefined;
  /** The message the program's newest turn began with; `seenThrough` ends that turn. */
  turnMessageId?: string | undefined;
  /** Which instructions of GoodVibes and the user the program's conversation holds. */
  instructionsHash: string;
}

export interface McpServerConnectionState {
  readonly id: string;
  readonly status: 'connected' | 'reconnecting' | 'offline';
  readonly lastError?: string | undefined;
  readonly lastAttemptAt: number;
  readonly nextRetryAt?: number | undefined;
  readonly attemptCount: number;
  /** It is being started, for as long as that takes. A connected one is being tried with changed settings meanwhile. */
  readonly isStarting?: true | undefined;
  /** A saved server that has not been connected since the start, nor has it failed to be. */
  readonly isFirstTry?: true | undefined;
  /** New and changed tools of the server; they are not used before the user says so. */
  readonly changedTools?: readonly string[] | undefined;
  /** The server refuses requests until the user signs in to it. */
  readonly needsSignIn?: boolean | undefined;
  /** It has no key, or not the right one. With `needsSignIn` as well when either may be what the server wants. */
  readonly needsKey?: McpServerSignIn['needsKey'];
  /** What the running server said about its sign-in when it refused a request. */
  readonly refusal?: BearerChallenge | undefined;
  /** It connects anew when its running calls have ended: with settings that were changed, or as it is because the user wants that. */
  readonly afterCalls?: 'change' | 'reconnect' | undefined;
}

export interface McpReconnectResult {
  readonly id: string;
  readonly toolNames: readonly string[];
  readonly digest: string;
  /** Calls run at the server: it connects anew when they have ended. */
  readonly afterCalls?: true | undefined;
  /** Its tools come when it is up. */
  readonly isStarting?: true | undefined;
}

export interface McpClientEntry {
  readonly client: McpStdioPluginClient | McpHttpClient;
  readonly toolNames: string[];
  /** The tool the agent reads the server's resources with. It is no tool of the server, so neither its pages nor other programs get it. */
  readonly resourceReader?: string | undefined;
  readonly hasSecretRefCredentials?: boolean | undefined;
  readonly requiresContainment?: boolean | undefined;
  readonly hasExplicitToolsPin?: boolean | undefined;
  readonly referencedSecretKeys?: ReadonlySet<string> | undefined;
  /** The folder of the only project whose sessions get its tools. */
  readonly project?: string | undefined;
}

export type RemovedMcpServer = Pick<McpConnectConfig, 'id' | 'transport' | 'command' | 'url' | 'project'>;

export interface McpConnectConfig {
  readonly id: string;
  readonly transport?: 'stdio' | 'http' | 'sse' | undefined;
  readonly command?: readonly string[] | undefined;
  readonly url?: string | undefined;
  readonly headers?: Record<string, string> | undefined;
  readonly env?: Record<string, string> | undefined;
  /** The key for its address, `null` for none; the other headers stay. */
  readonly key?: McpKeyChange | null | undefined;
  /** Variables of its program to set, or to remove with `null`; the others stay. */
  readonly variables?: Readonly<Record<string, McpVariableChange | null>> | undefined;
  readonly cwd?: string | undefined;
  readonly useBubblewrap?: boolean | undefined;
  readonly boundary?: 'host-allowed' | 'required' | undefined;
  readonly isolateNetwork?: boolean | undefined;
  readonly expectedToolsDigest?: string | undefined;
  readonly hasExplicitToolsPin?: boolean | undefined;
  /** The folder of the only project it is for; empty for every project. Without it a saved server stays where it is. */
  readonly project?: string | undefined;
  readonly persist?: boolean | undefined;
  readonly isPersistedServer?: boolean | undefined;
  readonly replace?: boolean | undefined;
  /** What isn't named here stays as it is saved. */
  readonly keepsTheRest?: boolean | undefined;
  /** The saved server that gets this name, with its sign-in and everything else that isn't named here. */
  readonly renames?: string | undefined;
  /** A change of a running server is saved all the same when that then wants a sign-in or a key, for the user to give it that. */
  readonly savesBeforeSignIn?: boolean | undefined;
  /** The caller holds the lock of the server, and goes on only when it is up. */
  readonly waitsUnderLock?: boolean | undefined;
  /** Ends the start of its new connection. One that runs goes on as it was. */
  readonly stop?: AbortSignal | undefined;
}

export interface McpConnectResult {
  readonly id: string;
  readonly toolNames: string[];
  readonly digest: string | undefined;
  /** What was saved for the address or the program the server had before, and not taken along. */
  readonly notKept?: readonly McpNotKept[] | undefined;
  /** It is saved, and connects once the user has signed in to it or given it a key. */
  readonly needsSignIn?: boolean | undefined;
  readonly needsKey?: McpServerSignIn['needsKey'];
  /** It is saved, and applies when the calls that run at the server have ended. */
  readonly afterCalls?: true | undefined;
  /** It is saved and being started; `whenMcpServerIsUp` tells what came of it. */
  readonly isStarting?: true | undefined;
}

export interface DecisionTargetInfo {
  readonly endpoint: string;
  readonly model: string;
  readonly adapter: JudgmentAdapterKind | 'auto';
}

export interface DecisionDriftSummary {
  readonly total: number;
  readonly answered: number;
  readonly failed: number;
  readonly ownerApproved: number;
  readonly ownerDenied: number;
  readonly ownerOverrides: number;
  readonly statisticalDrifted: boolean;
  readonly statisticalFindingsCount: number;
  readonly driftTightened: boolean;
}

export interface ManagedPolicySummary {
  readonly organization: string;
  readonly supportUrl?: string | undefined;
  readonly limits?: ManagedPolicy['limits'] | undefined;
  /** For the user: which of its locks do nothing, and why. */
  readonly withoutEffect?: string | undefined;
}

export interface DaemonLiveServices {
  hooksEngine: HookChainEngine | null;
  contractsEngine: ContractEngine | null;
  skillsRegistry: SkillRegistry | null;
  memoryHandle: MemoryModuleHandle | null;
  knowledgeStore: KnowledgeGraphStore | null;
  observeService: ObserveService | null;
  remoteAccessService: RemoteAccessService | null;
  relayReachabilityController: RelayReachabilityController | null;
  clusterService: ClusterService | null;
  cloudflareService: CloudflareService | null;
  channelManager: ChannelManager | null;
  peerLinksStore: PeerLinkStore | null;
  triggersEngine: TriggerEngine | null;
  workflowsEngine: WorkflowEngine | null;
  ciWatchService: CiWatchService | null;
  watchersRegistry: WatcherRegistry | null;
  ownerProfileStore: OwnerProfileStore | null;
  powerManager: PowerManager | null;
  activeBrowserHandle: BrowserController | null;
  activePaymentsHandle: PaymentsRuntimeHandle | null;
  /** Speech and the dictations that are kept; null when the voice module has not been on yet. */
  voice: VoiceService | null;
  /** Which files of mails are open on which device, while the email module is on. */
  mailFiles: FileOpenings | null;
  /** What devices are told of the dates to remember; null when that module has not been on yet. */
  dateReminders: OutsideReminders | null;
  /** Set up or not; null while its module is off. */
  assistant: Assistant | null;
  /** Whether it is at work here, and its chat as the other machines get it. */
  assistantPlace: AssistantPlace | null;
  /** Follows for it what works without the user. */
  assistantWork: AssistantWork | null;
  /** Hands work off for it, into any project on any machine. */
  assistantHandoff: AssistantHandoff | null;
  /** Its agents on all machines. */
  assistantAgents: AssistantAgents | null;
  /** Shows the pages it has open on other machines here, and its pages here there. */
  assistantBrowsers: AssistantBrowsers | null;
  /** Sends what nothing could answer once something can. */
  pendingModelMessages: PendingModelMessages | null;
  /** On registered SSH hosts. */
  areSshCommandsRunning: boolean;
  readonly optInRuntimes: DaemonOptInRuntimes;
  /** Called with the name of each secret that is stored or deleted. */
  readonly secretListeners: Set<(key: string) => void>;
  /** Called when something else is known of keys that another password manager keeps. */
  readonly outsideKeyListeners: Set<() => void>;
  currentJudgmentPort: JudgmentPort | undefined;
  currentDecisionTarget: DecisionTargetInfo | undefined;
  hub: KernelWsHub | null;
  daemonStopped: boolean;
  activeTurnCount: number;
  mcpConfigGeneration: number;
}

export interface SpawnDelegatedSessionPlacement {
  readonly nodeId?: string | undefined;
  readonly requiredCapabilities?: readonly string[] | undefined;
  readonly fallbackLocal?: boolean | undefined;
}

export interface SpawnDelegatedSessionRequest {
  readonly projectId?: string | undefined;
  readonly parentSessionId?: string | undefined;
  readonly title: string;
  readonly prompt: string;
  readonly driverId?: string | undefined;
  readonly model?: string | undefined;
  readonly worktree?: boolean | undefined;
  readonly worktreePath?: string | undefined;
  readonly branchName?: string | undefined;
  /** The folder it is started from, when no chat starts it and it isn't the project's own. */
  readonly startIn?: string | undefined;
  /** The level the user has named for it, in the place of the general one. */
  readonly ownLevel?: PermissionMode | undefined;
  readonly targetNodeId?: string | undefined;
  readonly placement?: SpawnDelegatedSessionPlacement | undefined;
  /** The reply that asks for the agent was stopped: none begins any more. */
  readonly signal?: AbortSignal | undefined;
}

export interface SpawnDelegatedSessionResult {
  readonly sessionId: string;
  readonly turnId?: string | undefined;
  readonly status: string;
  readonly summary: string;
  readonly worktreePath?: string | undefined;
  readonly branchName?: string | undefined;
  readonly hostNodeId?: string | undefined;
  /** What the machine it works on is called. */
  readonly hostName?: string | undefined;
  /** Why it runs here although it was meant for another machine. */
  readonly whyHere?: string | undefined;
  readonly remoteSessionId?: string | undefined;
  readonly fencingToken?: number | undefined;
}

export interface NarrowSessionCeilingOverrides {
  readonly permissionMode?: PermissionMode | undefined;
  readonly autonomyLevel?: AutonomyLevel | undefined;
  readonly turnInputParty?: { readonly party: 'owner' | 'other'; readonly who?: string | undefined } | undefined;
  readonly reasoningEffort?: ReasoningEffort | undefined;
  readonly systemPrompt?: string | undefined;
}

export interface DaemonContext {
  readonly version: string;
  readonly host: string;
  readonly requestedPort: number;
  readonly dataDir: string;
  readonly dbPath: string;
  readonly token: string;
  readonly options: DaemonOptions;
  readonly clockNow: () => number;
  readonly managedPolicy: ManagedPolicy | null;
  readonly allowThirdPartyPlugins: boolean;
  readonly daemonShutdownAbort: AbortController;

  // Core platform services
  readonly secrets: EncryptedSecretsStore;
  readonly sink: EventSink;
  readonly policy: PolicyGate;
  readonly engine: SessionEngine;
  readonly tools: ToolRegistry;
  readonly registry: ModuleRegistry;
  readonly drivers: DriverRegistry;
  readonly nativeDriver: NativeAgentDriver | undefined;
  /** The proxies and model servers the user added, for GoodVibes' own agent. */
  readonly connections: Connections | undefined;
  readonly harnessProviderService: HarnessProviderService;
  readonly driverStatuses: DriverStatuses;
  /** Installs and updates Claude Code and Antigravity. */
  readonly programSetups: ProgramSetups;
  /** The MCP servers Codex and Claude Code have in their own settings. */
  readonly programServers: ProgramServers;
  /** What the user set for the account of each outside program. */
  readonly programAccounts: ProgramAccounts;
  readonly usageHistory: DaemonUsageHistory;
  readonly fleet: FleetCoordinator;
  readonly pluginHost: DaemonPluginHost;
  readonly pty: PtyManager;
  readonly previewPipes: PreviewPipes;
  readonly runningHooks: RunningHooks;
  /** Puts what a hook warns of into the chat, as long as that is there. */
  readonly showHookWarning: (sessionId: string, warning: RuleWarning) => void;
  readonly copiedHome: CopiedHomeState;
  readonly exposure: ExposureTracker;
  /** What the pages of MCP tools want the agent to know. */
  readonly pageContexts: PageContexts;
  /** What programs ask of the replies that are on their way, by the message each one is to. */
  readonly askedReplies: Map<string, AskedReply>;
  readonly answersInCalls: AnswersInCalls;
  readonly answersAhead: AnswersAhead;
  readonly intoReplies: IntoReplies;
  readonly channelReplies: ChannelReplies;
  readonly bootRollback: BootRollbackCoordinator;
  readonly autoUpdater: DaemonAutoUpdater;
  readonly updates: Updates;

  // Live mutable service handles & runtime collections
  readonly live: DaemonLiveServices;
  readonly auth: DaemonAuthManager;
  /** Not where GoodVibes may not be reached from other devices. */
  readonly tailscaleOrigins?: TailscaleOrigins | undefined;
  readonly containment: WorkspaceContainmentTools;
  readonly activeDriverSessions: Map<string, ActiveDriverSessionEntry>;
  readonly idleDriverSessions: IdleDriverSessions;
  readonly programActivities: ProgramActivities;
  readonly cutOffWork: CutOffWork;
  readonly formerSummaries: FormerSummaries;
  readonly sharedChats: SharedChats;
  readonly ownTurns: OwnTurns;
  readonly programConversations: ProgramConversations;
  readonly programAdditions: ProgramAdditions;
  readonly leftCalls: LeftCalls;
  readonly runLoans: RunLoans;
  readonly checkpointLists: CheckpointLists;
  readonly nextMessages: NextMessages;
  readonly modelChoices: ModelChoices;
  readonly agentModels: AgentModels;
  readonly activeSubscriptionFlows: Map<string, ActiveSubscriptionFlow>;
  readonly cleanupSubscriptionFlow: (flowId: string, opts?: { readonly graceful?: boolean | undefined }) => void;
  readonly activeMcpToolCallStorage: AsyncLocalStorage<ActiveMcpToolCallContext>;
  readonly turnVirtualModelOverridesStorage: AsyncLocalStorage<{
    readonly fallbackModels?: readonly string[] | undefined;
    readonly tierModels?: Partial<Record<DecisionRouterTier, string>> | undefined;
  }>;
  readonly pendingMcpOAuthFlows: Map<string, PendingMcpOAuthFlow>;
  readonly mcpClients: Map<string, McpClientEntry>;
  readonly mcpServerStates: Map<string, McpServerConnectionState>;
  /** Has every open screen read the servers again. The two maps above call it by themselves. */
  readonly mcpServersChanged: () => void;
  readonly mcpServerLocks: Map<string, Promise<void>>;
  readonly mcpPinStore: McpToolPinStore;
  readonly phoneCommandStore: PhoneCommandStore;
  readonly lentDevices: LentDevices;
  readonly deviceNotices: DeviceNotices;
  readonly deviceRequests: DeviceRequests;
  readonly workflowCalls: WorkflowCalls;
  readonly sessionWaits: SessionWaits;
  readonly failedBootModules: Map<string, string>;
  readonly unexpectedErrors: UnexpectedErrors;
  readonly activePreviewTunnels: Set<PreviewTunnelSession>;
  readonly activeRemotePowerIds: Map<string, string>;
  readonly activeTurnPowerReasons: Map<string, string>;
  readonly githubWebhookDeduplicator: GitHubWebhookDeduplicator;
  readonly skillsDeltaTrackers: Map<string, SkillsIndexDeltaTracker>;
  readonly skillsTurnOneRendered: Set<string>;
  readonly skillsTurnOneIndex: Map<string, string>;
  readonly getTurnInjectionHistory: () => Promise<TurnInjectionHistory>;
  readonly sessionCwdCache: Map<string, string>;
  readonly pausedFleetSessions: Set<string>;
  readonly pendingContextEdits: ContextEdits;
  readonly textsForNextMessage: TextsForNextMessage;
  readonly delegatedChildSessions: Set<string>;
  readonly delegationDepth: Map<string, number>;
  readonly triggerOriginSessions: Set<string>;
  readonly codeIndexes: CodeIndexes;
  readonly optInMap: Map<string, OptInModuleEntry>;
  readonly moduleLifecycleLocks: Map<string, Promise<void>>;
  readonly sessionMutationLocks: Map<string, Promise<void>>;

  // Shared daemon helpers
  readonly getBoundPort: () => number;
  readonly getBootTiming: () => DaemonBootTiming;
  readonly rpcBudgetMonitor: DaemonRpcBudgetMonitor;
  /** A promise only while that is still being found out. */
  readonly hasOsContainment: () => boolean | Promise<boolean>;
  /** Whether the user has switched the sandbox off for the commands of GoodVibes' own agent. */
  readonly isSandboxOff: () => boolean;
  readonly projectPlaces: ProjectPlaces;
  readonly secretValuesProvider: () => readonly string[];
  readonly assertDriverAllowedByManagedPolicy: (driverId: DriverId) => void;
  readonly assertModuleAllowedByManagedPolicy: (moduleId: string) => void;
  readonly assertSessionTurnDriverAllowed: (session: SessionRecord, prompt: string) => Promise<void>;
  readonly buildManagedPolicySummary: () => ManagedPolicySummary | null;
  readonly buildJevEvaluator: () => ReturnType<typeof createJudgmentPolicyEvaluator> | undefined;
  readonly buildJevEvaluatorAsync: () => Promise<ReturnType<typeof createJudgmentPolicyEvaluator> | undefined>;
  readonly refreshJudgmentAndCalibration: () => Promise<void>;
  readonly reloadCalibrationIfDiskChanged: () => Promise<boolean>;
  readonly getProtectedContractWorktreePaths: () => Set<string>;
  readonly computeDecisionDrift: (limit?: number) => DecisionDriftSummary;
  readonly refreshEmbeddingProviders: () => void;
  readonly refreshEmbeddingProvidersAsync: () => Promise<void>;
  readonly updatePromptCacheWarming: () => void;
  readonly updateTierModels: () => void;
  /**
   * Throws when a hook refuses the session, or with `stop`. What it gives back shows what hooks warned of in the chat of the
   * new session, and has its first message bring what they tell the agent. One that works on another machine gets the texts
   * of the hooks there: here are `onlyWarnings` of it.
   */
  readonly runPreSessionHooks: (input: {
    readonly projectId: string;
    readonly title: string;
    readonly cwd?: string | undefined;
    readonly driverId?: string | undefined;
    readonly model?: string | undefined;
    readonly source?: string | undefined;
  }, stop?: AbortSignal) => Promise<(sessionId: string, onlyWarnings?: boolean) => void>;
  readonly runPreTurnHooksForSteer: (input: {
    readonly sessionId: string;
    readonly cwd?: string | undefined;
    readonly prompt: string;
  }) => Promise<{
    readonly allowed: boolean;
    readonly prompt: string;
    /** A hook asks the user before the reply, which takes a turn of its own. */
    readonly asks?: true | undefined;
    readonly reason?: string | undefined;
  }>;
  /** Aborted when the running reply of this session is stopped or paused. */
  readonly getActiveTurnSignal: (sessionId: string) => AbortSignal | undefined;
  readonly syncClusterSetting: (key: string, value: unknown | undefined) => void;
  /** Takes these settings back, because what they name is gone. `isElsewhere`: it was removed on another machine. */
  readonly unsetGone: (keys: readonly string[], isElsewhere: boolean) => void;
  readonly syncClusterFeature: (moduleId: string, isOn: boolean) => void;
  readonly syncClusterNeverRunRule: (pattern: string) => void;
  readonly syncClusterDevices: () => void;
  readonly outsidePrograms: OutsidePrograms;
  readonly isSurfaceLeader: (surface: string) => boolean;
  readonly markTriggerOrigin: (sessionId: string, parentSessionId?: string) => void;
  readonly isTriggerOrigin: (sessionId: string) => boolean;
  readonly markAnsweredByUser: (sessionId: string) => void;
  readonly noteUserWrites: (sessionId: string) => void;
  readonly isAnsweredByUser: (sessionId: string) => boolean;
  readonly isUnattended: (sessionId: string) => boolean;
  readonly worksByItself: (sessionId: string) => boolean;
  readonly markDelegatedChild: (sessionId: string, depth: number) => void;
  readonly releaseDelegatedChild: (sessionId: string) => void;
  readonly deleteSessionProvenance: (sessionId: string) => void;
  readonly resolveTargetProject: (
    explicitProjectId: string | undefined,
    contextLabel: string,
    hint?: { readonly cwd?: string | undefined; readonly sessionId?: string | undefined },
  ) => ProjectRecord;
  readonly resolveSessionCwd: (sessionId: string) => string | undefined;
  readonly notifySettingChanged: (key: string, newValue: unknown) => void;
  readonly reconcileRelayReachability: () => Promise<void>;
  readonly getEnabledModules: () => string[];
  readonly createContainedOptInModule: (entry: OptInModuleEntry) => GoodVibesModule;
  readonly handleCiFailure: (target: CiWatchTarget, checks: readonly CiCheckRun[]) => void;

  // MCP & Turn pipeline helpers (wired during startup)
  handleChannelInbound: (msg: {
    readonly channelId: string;
    readonly sender: string;
    readonly content: string;
    readonly sessionId?: string | undefined;
  }) => Promise<boolean>;
  /** Saves a server and has it started. One that runs goes on until it works with its new settings, and stays as it is if it doesn't. */
  connectAndPersistMcpServer: (cfg: McpConnectConfig) => Promise<McpConnectResult>;
  /**
   * Settles once a server that is being started is up or wants a sign-in or a key, and throws when it could not be started.
   * `stop` ends the start.
   */
  whenMcpServerIsUp: (id: string, stop?: AbortSignal) => Promise<McpConnectResult>;
  /**
   * Connects a saved server anew. After a change its old connection is given up also when that fails.
   * With `waitsForStart: false` it doesn't wait for one that has to be started.
   */
  reconnectMcpServer: (
    id: string,
    why?: 'change' | 'reconnect',
    options?: { readonly waitsForStart?: boolean | undefined; readonly stop?: AbortSignal | undefined },
  ) => Promise<McpReconnectResult>;
  /** Deletes the sign-in of a server and connects it again without one. */
  signOutOfMcpServer: (id: string) => Promise<{ readonly afterCalls?: true | undefined }>;
  /**
   * A request that a call makes: a change of the server waits for it, and it waits for a change that is to come. When the
   * server is gone it waits for one try to start it again, and says why that failed.
   */
  useMcpServer: <T>(
    id: string,
    work: (client: McpClientEntry['client']) => Promise<T>,
    options?: { readonly signal?: AbortSignal | undefined },
  ) => Promise<T>;
  /**
   * Stops a connection that is not used any more, once its calls have ended. It doesn't wait for them. `removed` is the
   * server it was for, when that goes with it.
   */
  stopMcpClient: (client: McpClientEntry['client'], removed?: RemovedMcpServer) => Promise<void>;
  /** The servers that were removed while calls ran at them, until those have ended. Another server may have such a name by now. */
  removedMcpServersWithCalls: () => readonly RemovedMcpServer[];
  /** Why a program of the server is still there after it was stopped; nothing when none is. */
  whyMcpProgramIsLeft: (id: string) => string | undefined;
  cancelMcpReconnect: (id: string) => void;
  /** Settles once the daemon has started and what has these tools is there, a plugin or a server, or the limit is reached. */
  whenToolsReady: (toolNames: readonly string[], limit?: AbortSignal) => Promise<void>;
  /**
   * The saved servers that are being connected for the first time since the start: all, those a session gets, or that
   * of a tool. One whose try takes longer than `inAll` milliseconds doesn't count any more.
   */
  mcpServersInFirstTry: (of?: { readonly sessionId: string } | { readonly toolName: string }, inAll?: number) => string[];
  /** Settles once the first try of these servers is over, whatever came of it, or takes longer than `inAll`, or the limit is reached. */
  whenFirstTriesAreOver: (ids: readonly string[], limit?: AbortSignal, inAll?: number) => Promise<void>;
  /** Nothing is connected any more by itself; settles once what was being connected has ended. */
  disposeMcpReconnectTimers: () => Promise<void>;
  evictExternalDriverSessionsForMcpChange: () => Promise<void>;
  collectDriverMcpSpecs: (driverId?: DriverId, sessionId?: string) => DriverMcpServerSpec[];
  narrowSessionCeiling: (
    sessionId: string,
    sourceSessionId?: string,
    extraOverrides?: NarrowSessionCeilingOverrides,
  ) => void;
  spawnDelegatedSession: (req: SpawnDelegatedSessionRequest) => Promise<SpawnDelegatedSessionResult>;
  /** Runs one of GoodVibes' own tools for an outside program, judged as it is for GoodVibes' own agent. */
  useOwnTool: UseOwnTool;
  // Distributed cluster, handoff v2, share/rooms, and OIDC services
  clusterBridges?: DaemonClusterBridges | undefined;
  handoffV2?: DaemonHandoffV2Service | undefined;
  /** Which of the user's machines the assistant works on, and what the others have. Without a group it is always this one. */
  assistantMachines: AssistantMachines;
  /** What its looks and agents ask the user on this machine and on the others. */
  assistantCards: AssistantCards;
  /** The chats of its agents that are on another machine than the app that has them open. */
  agentChats: AgentChats;
  /** Called with what the assistant tells of itself when its module comes on, and with nothing when it goes off. */
  onAssistantPart: (part: AssistantPart | undefined) => void;
  /** Whatever the machines of the group share is told here when there is a way to them, and with null when there is none any more. */
  connectMachines: (svc: ClusterService | null) => void;
  /** How an app on a paired device gets to each machine of the group. */
  waysToMachines: WaysToMachines;
  /** What the user sets up on one machine of the group and has on all of them. */
  sharedLists: SharedLists;
  shareList: ShareList;
  /** The project here that is the same as one of another machine. */
  projectHere: (projectId: string) => string | undefined;
  /** Which work on a project only one of the machines has. */
  projectStands: Pick<ProjectStands, 'standOf' | 'missingOn'>;
  shareAndRooms?: DaemonShareAndRoomsService | undefined;
  oidcAuth?: DaemonOidcAuthService | undefined;
  // Execution runtime, MCP gateway, and external protocol services
  execution?: DaemonExecutionRuntime | undefined;
  externalProtocols?: ExternalProtocolsHandler | undefined;
}
