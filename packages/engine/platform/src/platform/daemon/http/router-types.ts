import type { BrowserJudgmentCapability } from '@goodvibes/engine/daemon-api';
import type { GenericWebhookAdapterContext, SurfaceAdapterContext } from '../../adapters/index.js';
import type { ArtifactStore } from '../../artifacts/index.js';
import type { AutomationManager } from '../../automation/index.js';
import type { AutomationRouteBinding } from '../../automation/routes.js';
import type { DaemonBatchManager } from '../../batch/index.js';
import type { ChannelPluginRegistry, ChannelPolicyManager, RouteBindingManager, SurfaceRegistry } from '../../channels/index.js';
import type { CloudflareTunnelConnector } from '../../cloudflare/tunnel-connector.js';
import type { CompanionChatManager } from '../../companion/companion-chat-manager.js';
import type { ConfigManager } from '../../config/manager.js';
import type { SecretsManager } from '../../config/secrets.js';
import type { ServiceRegistry } from '../../config/service-registry.js';
import type { IdempotentReplayStore } from '../../control-plane/idempotent-replay.js';
import type { ApprovalBroker, ControlPlaneGateway, GatewayMethodCatalog, SharedSessionBroker } from '../../control-plane/index.js';
import type { HomeGraphService, KnowledgeGraphqlService, KnowledgeService, ProjectPlanningService } from '../../knowledge/index.js';
import type { McpConfigRoots } from '../../mcp/config.js';
import type { McpRegistry } from '../../mcp/registry.js';
import type { MediaProviderRegistry } from '../../media/index.js';
import type { MultimodalService } from '../../multimodal/index.js';
import type { ProviderRegistry } from '../../providers/registry.js';
import type { RuntimeEventBus } from '../../runtime/events/index.js';
import type { IntegrationHelperService } from '../../runtime/integration/helpers.js';
import type { DistributedPeerAuth, DistributedRuntimeManager, RemoteBackendHost } from '../../runtime/remote/index.js';
import type { DomainDispatch, RuntimeStore } from '../../runtime/store/index.js';
import type { CredentialRefusal } from '../../security/http-auth.js';
import type { UserAuthManager } from '../../security/user-auth.js';
import type { MemoryEmbeddingProviderRegistry, MemoryRegistry } from '../../state/index.js';
import type { AgentManager, AgentRecord } from '../../tools/agent/index.js';
import type { VoiceService } from '../../voice/index.js';
import type { WatcherRegistry } from '../../watchers/index.js';
import type { WebSearchService } from '../../web-search/index.js';
import type { CallerProjectVerdict, ProjectNamer } from '../../workspace/caller-project.js';
import type { RequestContext, RequestPrincipal } from '../http-policy.js';
import type { PlatformServiceManager } from '../service-manager.js';
import type { DaemonWorkAdmission } from '../work-admission.js';
import type { InboundMailHealthLike } from './channel-route-types.js';
import type { ServingSettingsAuthority, ServingSettingsSecrets } from './settings-precondition.js';

export type RouterApiClientKind =
  | 'web'
  | 'slack'
  | 'discord'
  | 'ntfy'
  | 'webhook'
  | 'homeassistant'
  | 'telegram'
  | 'google-chat'
  | 'signal'
  | 'whatsapp'
  | 'telephony'
  | 'imessage'
  | 'msteams'
  | 'bluebubbles'
  | 'mattermost'
  | 'matrix'
  | 'daemon';

export interface DaemonHttpRouterContext {
  readonly configManager: ConfigManager;
  /** Answers repeats of a write that takes the shared Idempotency-Key; absent, such a key is not honoured. */
  readonly idempotentReplay?: IdempotentReplayStore | undefined;
  /** Native listener facts, never request Host/Forwarded headers or a stored URL. */
  readonly listenerBinding?: () => { readonly host: string; readonly port: number; readonly scheme: 'http' | 'https' };
  /** The control-plane listener as bound right now, or null while none is bound; what the health snapshot reports. */
  readonly servingListener?: (() => { readonly host: string; readonly port: number; readonly scheme: 'http' | 'https' } | null) | undefined;
  readonly serviceRegistry: ServiceRegistry;
  readonly userAuth: UserAuthManager;
  readonly agentManager: AgentManager;
  readonly automationManager: AutomationManager;
  readonly approvalBroker: ApprovalBroker;
  readonly controlPlaneGateway: ControlPlaneGateway;
  readonly gatewayMethods: GatewayMethodCatalog;
  readonly providerRegistry: ProviderRegistry;
  readonly sessionBroker: SharedSessionBroker;
  /** A hosted session's owners (creator and whoever it was shared with); absent, a hosted session is shown to the owner and admins only. */
  readonly sessionOwners?: ((sessionId: string) => readonly string[]) | undefined;
  readonly routeBindings: RouteBindingManager;
  readonly channelPolicy: ChannelPolicyManager;
  readonly channelPlugins: ChannelPluginRegistry;
  readonly surfaceRegistry: SurfaceRegistry;
  /** Inbound mail's health. Absent means no mailbox, NOT a healthy one. */
  readonly inboundMailHealth?: (() => InboundMailHealthLike | null) | undefined;
  readonly distributedRuntime: DistributedRuntimeManager;
  /** Registered execution backends `remote.peers.invoke` runs a command on; absent where the host keeps none. */
  readonly remoteBackends?: RemoteBackendHost | undefined;
  readonly watcherRegistry: WatcherRegistry;
  readonly voiceService: VoiceService;
  readonly webSearchService: WebSearchService;
  readonly mcpRegistry: McpRegistry;
  readonly mcpConfigRoots: McpConfigRoots;
  readonly knowledgeService: KnowledgeService;
  readonly agentKnowledgeService: KnowledgeService;
  readonly homeGraphService: HomeGraphService;
  readonly projectPlanningService: ProjectPlanningService;
  readonly knowledgeGraphqlService: KnowledgeGraphqlService;
  readonly mediaProviders: MediaProviderRegistry;
  readonly multimodalService: MultimodalService;
  readonly artifactStore: ArtifactStore;
  readonly memoryRegistry: MemoryRegistry;
  /** Consolidation receipts + pending proposals for the memory.consolidation.receipts route. */
  readonly memoryConsolidation?: { listReceipts(): readonly unknown[]; listProposals?(): readonly unknown[] } | null | undefined;
  readonly memoryEmbeddingRegistry: MemoryEmbeddingProviderRegistry;
  readonly platformServiceManager: PlatformServiceManager;
  readonly integrationHelpers: IntegrationHelperService | null;
  readonly runtimeBus: RuntimeEventBus;
  readonly runtimeStore: RuntimeStore | null;
  readonly runtimeDispatch: DomainDispatch | null;
  readonly batchManager?: DaemonBatchManager | null | undefined;
  /** The daemon's Cloudflare Tunnel connector: provisioning starts it, status reports it, shutdown stops it. */
  readonly cloudflareTunnel?: CloudflareTunnelConnector | null | undefined;
  /** Closed while the daemon restarts into an update: a request that would start or change work is refused (503). */
  readonly workAdmission?: DaemonWorkAdmission | undefined;
  /** Borrowed from the runtime graph; the graph owns admission shutdown and awaited drain. */
  readonly browserJudgment?: BrowserJudgmentCapability | undefined;
  readonly githubWebhookSecret: string | null;
  readonly authToken: () => string | null;
  readonly settingsAuthority?: ServingSettingsAuthority | undefined;
  readonly buildSurfaceAdapterContext: () => SurfaceAdapterContext;
  readonly buildGenericWebhookAdapterContext: () => GenericWebhookAdapterContext;
  /**
   * The request's principal, authenticated once where the request entered and
   * read back by every later check on it (an integer compare while no
   * credential changed). Null when the request carries no valid credential.
   */
  readonly authenticateRequest: (req: Request) => RequestContext | null;
  /**
   * Why a presented credential the daemon knows is refused, with the next step
   * (a device token over its rotation age, an unused pairing offer that expired).
   * Asked only on the 401 path. Absent or null: the plain authentication refusal.
   */
  readonly describeCredentialRefusal?: ((token: string) => CredentialRefusal | null) | undefined;
  readonly extractAuthToken: (req: Request) => string;
  readonly requireAuthenticatedSession: (req: Request) => { username: string; roles: readonly string[] } | null;
  readonly requireAdmin: (req: Request) => Response | null;
  readonly requireRemotePeer: (req: Request, scope?: string) => Promise<DistributedPeerAuth | Response>;
  readonly invokeGatewayMethodCall: (input: {
    readonly authToken: string;
    readonly methodId: string;
    readonly idempotencyKey?: string | undefined;
    readonly signal?: AbortSignal | undefined;
    readonly query?: Record<string, unknown> | undefined;
    readonly body?: unknown | undefined;
    readonly principal?: RequestPrincipal | undefined;
    readonly context?: {
      readonly principalId?: string | undefined;
      readonly principalKind?: 'user' | 'bot' | 'service' | 'token' | 'remote-peer' | undefined;
      readonly admin?: boolean | undefined;
      readonly scopes?: readonly string[] | undefined;
      readonly clientKind?: string | undefined;
      /** The daemon-assigned id of the connection the call arrived on; separates one client's untrusted-content window from another's under the same principal. */
      readonly connectionId?: string | undefined;
    };
  }) => Promise<{ status: number; ok: boolean; body: unknown; replayed?: boolean }>;
  readonly queueSurfaceReplyFromBinding: (
    binding: AutomationRouteBinding | undefined,
    input: { readonly agentId: string; readonly task: string; readonly agentTask?: string; readonly contractId?: string; readonly sessionId?: string },
  ) => void;
  /** A surface that ran the turn in its own process reports the answer; see DaemonSurfaceDeliveryHelper. */
  readonly completeSurfaceReplyFromSurface: (input: { readonly agentId: string; readonly sessionId?: string | undefined; readonly body: string; readonly status?: 'completed' | 'failed' | 'cancelled' | undefined }) => Promise<boolean>;
  readonly surfaceDeliveryEnabled: (
    surface: 'slack' | 'discord' | 'ntfy' | 'webhook' | 'homeassistant' | 'telegram' | 'google-chat' | 'signal' | 'whatsapp' | 'telephony' | 'imessage' | 'msteams' | 'bluebubbles' | 'mattermost' | 'matrix',
  ) => boolean;
  readonly syncSpawnedAgentTask: (record: AgentRecord, sessionId?: string) => void;
  readonly syncFinishedAgentTask: (record: AgentRecord) => void;
  /**
   * Optional companion chat manager. When present, companion chat routes
   * (/api/companion/chat/...) are enabled. Injected by the daemon facade
   * when the companion feature is active.
   */
  readonly companionChatManager?: CompanionChatManager | null | undefined;
  /** The one check of a caller's project (workspace/caller-project.ts); absent: a chat's project is taken as given. */
  readonly callerProject?: ((raw: string, who: ProjectNamer) => CallerProjectVerdict) | undefined;
  /** Resolve the current provider/model for companion-chat session creation. */
  readonly resolveDefaultProviderModel?: (() => { provider: string; model: string } | null) | undefined;
  /** Resolves provider API keys from the configured secret store. */
  readonly secretsManager?: Pick<SecretsManager, 'get' | 'set' | 'getGlobalHome' | 'list' | 'listDetailed'> & Partial<ServingSettingsSecrets> | null | undefined;
  readonly trySpawnAgent: (
    input: Parameters<AgentManager['spawn']>[0],
    logLabel?: string,
    sessionId?: string,
  ) => AgentRecord | Response;
}
