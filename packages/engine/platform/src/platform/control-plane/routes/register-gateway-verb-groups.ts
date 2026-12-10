import { registerTriggerSupervisorGatewayMethods } from './trigger-supervisor.js';
import type { TriggerOperatorSupervisor } from '../../triggers/operator.js';
/**
 * routes/register-gateway-verb-groups.ts
 *
 * One entry point the runtime-services composition root calls to attach every
 * handler-registered gateway verb group, so services.ts needs a single import
 * and a single call regardless of how many groups exist.
 *
 * It folds in the pre-existing fleet / checkpoints / sessions.search group
 * (registerFleetCheckpointsSearchGatewayMethods, unchanged) and constructs + wires the browser-
 * push group: a PushService over the subscription store and VAPID key custody,
 * its verb handlers, and, the real event source, a subscription to the
 * approval broker so an approval that needs a decision fans out as a push to the
 * operator's registered devices.
 */
import type { GatewayMethodCatalog } from '../method-catalog.js';
import { resolveWebUiListener } from '../../pairing/web-origin.js';
import { registerFleetCheckpointsSearchGatewayMethods, type FleetCheckpointsSearchGatewayDeps } from './register-fleet-checkpoints-search.js';
import { registerPushGatewayMethods } from './push.js';
import { registerPairingGatewayMethods, type PairingGatewayService } from './pairing.js';
import { registerPairingHandoffGatewayMethods } from './pairing-handoff.js';
import { registerProviderSignInGatewayMethods, type ProviderSignInDeps } from './provider-sign-in.js';
import { pairingReachFromSettings } from '../../pairing/web-origin.js';
import { registerTailscaleGatewayMethods } from './tailscale.js';
import { registerAcpGatewayMethods } from './acp.js';
import { registerHarnessGatewayMethods } from './harnesses.js';
import { discoverAcpAgents, type AcpHostService } from '../../acp/host.js';
import { discoverHostedHarnesses, type HostedHarnessManager } from '../../harnesses/index.js';
import { createFleetConflictsListHandler, createFleetConflictsResolveHandler, createFleetConflictsRetryHandler, type FleetConflictsDeps } from './fleet.js';
import { CONFLICT_RESOLUTION_SESSION_PREFIX, startConflictResolutionSession } from './seeded-sessions.js';
import { attachHandler } from './attach-handler.js';
// Compatibility re-export: consumers/tests import startCiFixSession from here.
export { startCiFixSession, startConflictResolutionSession } from './seeded-sessions.js';
import { defaultTailscaleRunner, TailscaleServeReceiptStore, type TailscaleCommandRunner } from '../../remote-access/tailscale.js';
import { registerSkillsGatewayMethods } from './skills.js';
import { registerPrincipalsGatewayMethods } from './principals.js';
import { composeOwnerProfile } from './owner-profile-composition.js';
import { PrincipalRegistry, PrincipalStore } from '../../principals/index.js';
import { registerChannelProfilesGatewayMethods } from './channel-profiles.js';
import { effectivePermissionMode } from '../../gate/presets.js';
import { registerChannelTestGatewayMethods } from './channel-test.js';
import { registerWorktreeSetupGatewayMethods } from './worktree-setup.js';
import { WorktreeRegistry } from '../../runtime/worktree/registry.js';
import { resolveEffectiveWorktreeSetup, type WorktreeSetupCommandAdmission } from '../../runtime/worktree/setup.js';
import { projectWorktreeSettings } from '../../runtime/worktree/project-setup-settings.js';
import { registerCostGatewayMethods } from './cost.js';
import { registerPermissionRulesGatewayMethods } from './permission-rules.js';
import { registerOwnerInboxGatewayMethods, type OwnerInboxGatewayService } from './owner-inbox.js';
import { registerOpsDoctorGatewayMethod } from './ops-doctor.js';
import { createOpsCheckContext } from '../../runtime/ops/index.js';
import type { UserPermissionRuleStore } from '../../permissions/user-rule-store.js';
import { registerMemoryProjectionsGatewayMethods, type MemoryProjectionSource } from './memory-projections.js';
import { registerMemorySnapshotGatewayMethods } from './memory-snapshot-verbs.js';
import {
  registerCredentialWriteGatewayMethods,
  type CredentialWriteConfig,
  type CredentialWriteSecrets,
} from './credentials-write.js';
import { registerApprovalRaiseGatewayMethods, type ApprovalRaiseService } from './approvals-raise.js';
import { CostAttributionService, type ResolvePricing } from '../../runtime/cost/attribution.js';
import { QuotaWindowTracker } from '../../runtime/cost/quota-window.js';
import {
  ChannelProfileRegistry,
  ChannelProfileStore,
  installInboundIntakeEnrichment,
  type InboundIntakeBroker,
} from '../../channel-profiles/index.js';
import type { ChannelPolicyManager } from '../../channels/policy-manager.js';
import { registerComposedCheckinGatewayMethods } from './checkin-composition.js';
import type { CheckinSessionView } from '../../checkin/index.js';
import type { CheckinContractView } from '../../checkin/state-reader.js';
import type { ProviderRegistry } from '../../providers/registry.js';
import { readBudgetAlertUsd } from '../../providers/session-cost.js';
import type { AutomationManager } from '../../automation/index.js';
import type { ChannelDeliveryRouter } from '../../channels/delivery-router.js';
import { composeCiWatchGatewayVerbs } from './ci-watch-composition.js';
import type { CiPollingHost } from '../../ci-watch/index.js';
import { summarizeError } from '../../utils/error-display.js';
import { logger } from '../../utils/logger.js';
import { registerFlagsGraduationGatewayMethods } from './flags-graduation.js';
import { registerRuntimeMetricsGatewayMethods } from './runtime-metrics.js';
import { registerStepUpGatewayMethods, type StepUpGatewayService } from './stepup.js';
import { dirname, join } from 'node:path';
import { readPersistedWorkspaceTrust } from '../../runtime/workspace-trust.js';
import { registerRewindGatewayMethods } from './rewind.js';
import {
  createConversationRewindHostBroker,
  registerRewindConversationHostGatewayMethods,
} from './rewind-conversation-hosts.js';
import { registerWorkspacesGatewayMethods } from './workspaces.js';
import { openWorkspaceRegistrationStore } from '../../workspace/registration/index.js';
import { UnifiedRewindService } from '../../rewind/index.js';
import type { RewindConversationPort } from '../../rewind/index.js';
import type { SessionSurface } from '../../runtime/session-surface.js';
import { createEventEnvelope } from '../../runtime/events/index.js';
import { emitCompanionTokenRevoked } from '../../runtime/emitters/security.js';
import type { WorkspaceEvent } from '../../../events/workspace.js';

import { createSessionRuntimeControls, registerSessionRuntimeGatewayMethods, type SessionLiveTurnControlsHolder } from './session-runtime.js';
import { registerPowerGatewayMethods, type PowerGatewayService } from './power.js';
import { registerDevicesGatewayMethods, type DevicesGatewayService } from './devices.js';
import { registerMemoryGatewayMethods, type MemoryGatewayService } from './memory.js';
import { registerVoiceSetupGatewayMethods, type VoiceSetupGatewayService } from './voice-setup.js';
import { registerRuntimeStateGatewayMethods } from './runtime-state.js';
import { registerBrowserGatewayMethods } from './browser.js';
import { composeDaemonBrowser, type BrowserCompositionDeps } from './browser-composition.js';
import { registerCalendarGatewayMethods, type CalendarGatewayService } from './calendar.js';
import { createDaemonCalendarGatewayService, type CalendarCompositionDeps } from './calendar-composition.js';
import { registerEmailGatewayMethods, type EmailGatewayService } from './email.js';
import { registerDaemonEmailVerbs, type EmailCompositionDeps } from './email-composition.js';
import { readInvocationParams } from './invocation-params.js';
import { GatewayVerbError } from './gateway-verb-error.js';
import type { MemoryRegistry } from '../../state/memory-registry.js';
import type { MemoryConsolidationAction } from '../../state/memory-consolidation.js';

const MEMORY_CONSOLIDATION_ACTION_NAMES: readonly MemoryConsolidationAction[] = ['keep-first', 'keep-second', 'both-stand', 'keep-both', 'delete', 'keep'];
import { bindCostAttributionIngest } from './attribution-ingest.js';
import type { ConfigManager } from '../../config/manager.js';
import type { AsyncDisposalRegistry } from '../../runtime/async-disposal.js';
import type { ProcessRegistry } from '../../runtime/fleet/types.js';
import type { ConfigKey } from '../../config/schema.js';
import type { RuntimeStore } from '../../runtime/store/index.js';
import { FileSystemSkillStore, SkillService, resolveSkillRoots } from '../../skills/index.js';
import type {
  ApprovalSource,
  FleetNotice,
  FleetNoticeSource,
  NeedsInputPresence,
  VapidSecretStore,
} from '../../push/index.js';
import { createPushService } from './push-composition.js';
import type { AuthorityRecordFile } from '../../cluster/authority-record-file.js';
import type { RuntimeEventBus } from '../../runtime/events/index.js';
import type { FleetEvent } from '../../../events/fleet.js';
import { controlPlaneStorePath } from '../control-plane-store-paths.js';
import { sharedWorkspaceRegisterPath } from '../../workspace/registration/shared-register-path.js';

export interface GatewayVerbGroupDeps extends FleetCheckpointsSearchGatewayDeps, BrowserCompositionDeps {
  /**
   * Which group roles this machine holds. The scheduled check-in and the
   * occasions sweep run only where their role is held, so a group of machines
   * runs each once; occasion answers are shared through the record. Absent:
   * every role is held here.
   */
  readonly clusterRoles?: Pick<import('../../cluster/roles.js').ClusterRoles, 'holds' | 'coordinated' | 'onRoleChange'> | undefined;
  readonly triggerSupervisor?: TriggerOperatorSupervisor | undefined;
  /** SecretsManager: VAPID keypair custody (create-once) and the calendar backends' credentials (read). */
  readonly secretsManager: VapidSecretStore & CalendarCompositionDeps['secretsManager'];
  /** Filled with the owner profile store and occasions service below, which is what lets the `profile` capture tool write. Absent in a host with no agent tools. */
  readonly personalCapture?: Pick<import('../../personal-capture/index.js').PersonalCaptureHolder, 'setPort'> | undefined;
  /**
   * Teardown registry for the pollers this registration starts, today the
   * push-subscription sweep, which is constructed here and so is otherwise
   * unreachable from the graph that owns it. Optional: a narrow composition
   * that never tears down passes nothing and keeps today's behaviour.
   */
  readonly disposal?: AsyncDisposalRegistry | undefined;
  /**
   * Where a method that holds its request open while it waits (a long poll) registers the call that ends every such
   * wait: run when the daemon stops, before its listener closes (which waits for every running request).
   */
  readonly longWaits?: { add(label: string, end: () => void): void } | undefined;
  /** The approval broker, the real event source push fans out from. */
  readonly approvalBroker: ApprovalSource;
  /**
   * Optional: the daemon's watcher registry, the recurring-poll host. When
   * present, registered CI watches are polled on the watchers.ciPollIntervalMs
   * cadence instead of standing still until a manual ci.watches.run.
   */
  readonly watcherRegistry?: CiPollingHost | undefined;
  /**
   * Optional: the durable user-origin permission rule store (remembered
   * approval decisions). When present, the permissions.rules.* settings verbs
   * are registered over it; absent, they stay cataloged-but-unhandled.
   */
  readonly userPermissionRuleStore?: Pick<UserPermissionRuleStore, 'list' | 'delete'> | undefined;
  /** Home-scoped path service; the subscription store file resolves under it. */
  readonly shellPaths: { resolveUserPath(...segments: string[]): string };
  /** Surface root every control-plane store here resolves under; required, never defaulted. */ readonly surfaceRoot: string;
  /**
   * Optional explicit VAPID JWT `sub` contact, overriding the `push.vapidSubject`
   * config key. Absent (the normal case) ⇒ the config key is read; empty or
   * invalid there ⇒ the documented localhost fallback.
   */
  readonly vapidSubject?: string | undefined;
  /**
   * Optional: the runtime event bus. When present, a fleet node that becomes
   * blocked on the operator fans out as a 'needs-input' push (the poll-free
   * counterpart to the approval source above). Absent → no needs-input pushes
   * (graceful degrade); every other verb group is unaffected.
   */
  readonly runtimeBus?: Pick<RuntimeEventBus, 'onDomain' | 'emit'> | undefined;
  /**
   * Optional: operator presence lookup. When present, a needs-input push is
   * suppressed while an operator surface is actively attached to that node's
   * session (someone is already looking). Absent → every needs-input block
   * pushes.
   */
  readonly sessionPresence?: NeedsInputPresence | undefined;
  /**
   * Per-pairing token manager. When present, the pairing.tokens.* verbs
   * (list/create/rename/delete/migrate/revokeShared) are registered over it;
   * absent → those verbs stay cataloged-but-unhandled (graceful degrade).
   */
  readonly pairingTokens?: PairingGatewayService | undefined;
  /**
   * The authority record: browser push registrations live on it, so a device
   * registered through one machine of the group, or turned off on one, is so
   * on every machine.
   */
  readonly authority?: AuthorityRecordFile | undefined;
  /** The sign-in users: one deleted or no longer an admin loses the push endpoints it registered. */
  readonly users?: { onAdminWithdrawn(listener: (username: string) => void): () => void } | undefined;
  /** Whether the rendezvous relay is available ⇒ the pairing hand-off offers a relay step. */
  readonly relayAvailable?: (() => boolean) | undefined;
  /** The configured web-app origin the pairing QR points at ⇒ hand-off returns a full deep link. */
  readonly pairingWebOrigin?: (() => string | undefined) | undefined;
  /** Serves the web UI to the network and resolves once the listener is bound again (pairing.handoff.create `serveToNetwork`). */
  readonly pairingServeToNetwork?: (() => Promise<void>) | undefined;
  /** The daemon's subscription store and services, for providers.subscription.signIn.* (config/subscription-sign-in.ts). */
  readonly providerSignIn?: ProviderSignInDeps | undefined;
  /** Injectable tailscale command runner (tests); absent ⇒ the real spawnSync runner. */
  readonly tailscaleRunner?: TailscaleCommandRunner | undefined;
  /**
   * Optional: the hosted third-party ACP agent service. When present, the
   * acp.* verbs (discovery + spawn) are registered over it; absent → they stay
   * cataloged-but-unhandled (graceful degrade for narrower embeds).
   */
  readonly acpHost?: Pick<AcpHostService, 'spawnAgent' | 'list'> | undefined;
  /** Injectable discovery seam for the acp verbs (tests); absent ⇒ the real read-only discovery. */
  readonly acpDiscover?: (() => ReturnType<typeof discoverAcpAgents>) | undefined;
  /** Optional hosted CLI harness manager for `harnesses.list` / `harnesses.select`. */
  readonly hostedHarnesses?: Pick<HostedHarnessManager, 'discover' | 'providerService'> | undefined;
  /**
   * Config surface backing the session-scoped permission-mode verbs
   * (sessions.permissionMode.get/set): the daemon's own `permissions.mode`
   * read/write. A set flows to surfaces as runtime.permissions via the
   * already-wired mode-change binding.
   */
  readonly configManager: Pick<ConfigManager, 'get' | 'set' | 'attachProfileFallback'> & Partial<Pick<ConfigManager, 'onDidInvalidate' | 'attachProfilePostalFallback' | 'subscribe' | 'resolveForConsumer' | 'setMany' | 'getProjectConfigPath'>>;
  /**
   * The mode in force for a chosen mode (the permission manager's
   * modeInForce), so sessions.permissionMode.get reports what decides the
   * session's calls. Absent: the chosen mode is reported.
   */
  readonly modeInForce?: ((chosen: import('../../gate/presets.js').GatePresetName, explicitlyChosen?: boolean) => import('../../gate/presets.js').GatePresetName) | undefined;
  /** Why the mode in force differs from a chosen mode (the permission manager's describeModeInForce), for sessions.permissionMode.get. */
  readonly modeInForceReason?: ((chosen: import('../../gate/presets.js').GatePresetName, explicitlyChosen?: boolean) => string | undefined) | undefined;
  /** The mode in force in plain words (permissions/decision-model-readiness.ts describeModeInForceWords), reported by sessions.permissionMode.get. */
  readonly modeInForceWords?: ((chosen: import('../../gate/presets.js').GatePresetName, explicitlyChosen?: boolean) => import('../../permissions/decision-model-readiness.js').ModeInForceWords) | undefined;
  /**
   * Runtime store backing sessions.contextUsage.get and the local-session
   * resolution the session-runtime verbs gate on (getState().session.id).
   */
  readonly runtimeStore: Pick<RuntimeStore, 'getState'>;
  /**
   * Optional: the live-turn controls holder an interactive consumer binds its
   * Orchestrator into. When present, sessions.toolCalls.cancel and the
   * sessions.queuedMessages.* verbs act on the bound runtime; absent (or
   * nothing bound) those verbs refuse honestly (LIVE_TURN_CONTROLS_UNAVAILABLE).
   */
  readonly sessionLiveTurnControls?: SessionLiveTurnControlsHolder | undefined;
  /** Optional: the live PowerManager. When present, power.status.get / power.keepAwake.set serve real state; absent they stay cataloged-but-unhandled. */
  readonly powerManager?: PowerGatewayService | undefined;
  /** Optional: the paired-device capability service. When present, devices.nodes.list / devices.grants.* / devices.housekeeping.run serve real state; absent they stay cataloged-but-unhandled. */
  readonly deviceCapabilities?: DevicesGatewayService | undefined;
  /** Optional: the live MemoryGovernor. When present, ops.memory.get serves the real governance snapshot; absent it stays cataloged-but-unhandled. */
  readonly memoryGovernor?: MemoryGatewayService | undefined;
  /** Optional: managed local-voice provisioning. When present, voice.local.status/install serve real state; absent they stay cataloged-but-unhandled. */
  readonly voiceSetup?: VoiceSetupGatewayService | undefined;
  /**
   * Optional override for the calendar backend. Absent in the real daemon,
   * which composes the Google-backed one from its own daemon-tier config and
   * secrets (see routes/calendar-composition.ts); present in tests that serve
   * calendar.events.* / calendar.ics.* from a fake with no store behind it.
   *
   * A missing calendar implementation the daemon could reach, not a missing
   * route, is what made those five methods `invokable: false` for so long.
   */
  readonly calendarGateway?: CalendarGatewayService | undefined;
  /**
   * Optional mail backend. When present, email.inbox.* / email.draft.create /
   * email.send serve real mail; absent they stay cataloged-but-unhandled.
   *
   * Its absence is why nothing the daemon did on its own could send a message.
   */
  readonly emailGateway?: EmailGatewayService | undefined;
  /** Everything platform/email needs; absent in narrow compositions. */
  readonly emailServiceDeps?: EmailCompositionDeps['emailServiceDeps'];
  /**
   * Why the mailbox is not usable yet, in the operator's own key names.
   * Supplied by a composition reading the daemon's `surfaces.email.*` keys.
   */
  readonly describeEmailConfigProblem?: EmailCompositionDeps['describeEmailConfigProblem'];
  /** Operational log sink for the mail verbs; absent means they log nothing. */
  readonly emailLog?: EmailCompositionDeps['emailLog'];
  /**
   * The following three are wired only by the full runtime-services composition
   * root; when any is absent (e.g. the terminal-shell embed) the proactive
   * check-in verb group is simply not registered, a graceful degrade, exactly
   * like the runtimeBus-gated needs-input push source above.
   */
  readonly channelDeliveryRouter?: Pick<ChannelDeliveryRouter, 'deliver' | 'deliverWithReceipt'> | undefined;
  readonly providerRegistry?: ProviderRegistry | undefined;
  readonly automationManager?:
    | (Pick<AutomationManager, 'start' | 'listJobs' | 'createJob' | 'updateJob' | 'setEnabled' | 'attachCheckinEvaluator' | 'listRuns' | 'runNow'> & Partial<Pick<AutomationManager, 'cancelRun'>>)
    | undefined;
  /** A read-only session lister for the check-in briefing (the full SharedSessionBroker satisfies it). */
  readonly sessionLister?: { listSessions(limit?: number): readonly CheckinSessionView[] } | undefined;
  /**
   * The shared session broker's transport intake entry point. When present, the
   * inbound-intake enrichment (principal attribution + channel-profile
   * application) is installed on it so every channel-originated session is
   * enriched at submitMessage; absent → no enrichment is installed (graceful
   * degrade for embeds that wire no channel intake).
   */
  readonly sessionIntake?: InboundIntakeBroker | undefined;
  /** Optional channel ingress-policy manager. Present: `sessionIntake` attributes a policy-authorized-owner sender to the owner principal instead of unknown (see `attributeInboundSession`). Absent: unchanged behavior. */
  readonly channelPolicy?: Pick<ChannelPolicyManager, 'getPolicy'> | undefined;
  /**
   * The daemon's working directory (source working tree). When present, the
   * worktrees.setup.run rerun verb is registered over a worktree registry rooted
   * here (the same store worktrees.snapshot reads); absent → the verb stays
   * cataloged-but-unhandled, a graceful degrade for embeds with no worktree root.
   */
  readonly workingDirectory?: string | undefined;
  /** Optional command admission check for `worktrees.setup.run` commands. */
  readonly admitWorktreeSetupCommand?: WorktreeSetupCommandAdmission | undefined;
  /**
   * Optional: receives the CI auto-watch tool-execution observer once the
   * ci-watch service exists, so the composition root can hang it on the shared
   * tool-execution seam, work pushed through the platform then mints its own
   * CI watch with no ceremony. Absent → only the scripted ci.watches.create.
   */
  readonly ciNativeContinuationRevocation?: ((watch: import('../../ci-watch/types.js').CiWatchSubscription) => Promise<void>) | undefined;
  readonly ciNativeContinuationOwner?: ((watch: import('../../ci-watch/types.js').CiWatchSubscription) => Promise<import('../../permissions/external-request.js').ExternalOperationSource | undefined>) | undefined;
  /** Cancels native CI continuations whose settings or scope changed; the CI watch poll asks before each pass while a watch carries one. */
  readonly ciNativeContinuationReconcile?: (() => Promise<readonly { readonly continuationId: string; readonly reason: string }[]>) | undefined;
  readonly ciAutonomousHost?: (() => import('../../permissions/external-request.js').ExternalPermissionHost | undefined) | undefined;
  /** The host a natively admitted daemon method (the owner profile, occasions) is decided by: no folder trust (runtime-graph.ts). */
  readonly nativeMutationHost?: (() => import('../../permissions/external-request.js').ExternalPermissionHost | undefined) | undefined;
  /** The tap a CI watch is made from: each tool a turn ran, with that turn's project (none for the host's own folder). */
  readonly onCiAutoWatch?: ((observer: (toolName: string, args: Record<string, unknown>, success: boolean, turn: { readonly project?: string | undefined }) => void) => void) | undefined;
  /**
   * Optional: a daemon-side conversation store port for the conversation half of
   * the unified rewind (rewind.plan/apply with scope 'conversation' or 'both'),
   * for sessions THIS process hosts the conversation for.
   *
   * It is no longer the only way that half gets served, and is no longer the
   * first one consulted. A surface running its own loop offers its live
   * conversation through the rewind.conversation.* verbs, and that offer wins
   * for its session, a process holding the messages is a better authority on
   * them than a store that merely might have them. This port is the fallback,
   * for sessions no surface has offered.
   *
   * With neither, the conversation half is reported unavailable with the reason
   * in a plan warning rather than faked. The files half is unaffected either way.
   */
  readonly conversationRewindPort?: RewindConversationPort | null | undefined;
  /**
   * Where the turn anchors of the conversations `conversationRewindPort` holds
   * are kept on disk. With it, a rewind applied through that port (or its undo)
   * rewrites the anchors there at once, so a restart before the next turn does
   * not bring back anchors for turns that were rewound away.
   */
  readonly rewindAnchorSurface?: SessionSurface | null | undefined;
  /**
   * The relay WebAuthn step-up ceremony service. When present, the
   * stepup.credentials.register + stepup.challenge.mint verbs are registered over
   * it, the SAME instance whose verifier the relay dispatch gate installs
   * (services.ts constructs one and threads it to both). Absent (an embed with no
   * relay wiring) → the verbs stay cataloged-but-unhandled, a graceful degrade.
   */
  readonly stepUpService?: StepUpGatewayService | undefined;
  /**
   * The canonical memory registry backing memory.projections.list/get. When
   * present, the read-only memory-projection verbs are registered over it;
   * absent (an embed with no memory store) → the verbs stay cataloged-but-
   * unhandled, a graceful degrade exactly like the other optional groups.
   */
  readonly memoryRegistry?: (MemoryProjectionSource & Partial<Pick<MemoryRegistry, 'decideConsolidationProposal' | 'listSnapshots' | 'restoreSnapshot'>>) | undefined;
  /**
   * The config + secret pair the credentials.set/.clear verbs write through,
   * the only way a surface that is not on this filesystem can finish a settings
   * modal that asks for a token. A SEPARATE bundle rather than a widening of
   * `configManager`/`secretsManager` above, because those two are deliberately
   * narrow Picks that several partial compositions satisfy today, and a
   * credential write needs members (`setDynamic`, `delete`) neither of them
   * declares. Absent → the verbs stay cataloged-but-unhandled, a graceful
   * degrade exactly like the other optional groups.
   */
  readonly credentialWrites?: {
    readonly config: CredentialWriteConfig;
    readonly secrets: CredentialWriteSecrets;
    readonly additionalSecretKeys?: readonly string[] | undefined;
  } | undefined;
  /**
   * The broker a surface RAISES an ask into (approvals.raise). Separate from
   * `approvalBroker` above, which is the push fan-out's read-only
   * `ApprovalSource` view: raising needs the two members that view does not
   * declare. The real composition passes the same ApprovalBroker instance to
   * both. Absent → approvals.raise stays cataloged-but-unhandled, and the
   * decide verbs are unaffected.
   */
  readonly approvalRaise?: ApprovalRaiseService | undefined;
  /**
   * The same approval broker, read for the approvals waiting on the owner when
   * ops.doctor diagnoses a stuck turn or a permission deadlock. Absent → those
   * checks read the runtime store's permission state instead.
   */
  readonly approvalList?: { listApprovals(limit: number): readonly { readonly id: string; readonly status: string; readonly createdAt: number; readonly request: { readonly tool: string } }[] } | undefined;
  /**
   * The composition's one owner inbox (control-plane/owner-inbox.ts), built over
   * the same approval broker. Absent → inbox.* stay cataloged-but-unhandled.
   */
  readonly ownerInbox?: OwnerInboxGatewayService | undefined;
  /**
   * Who registered a session (the broker's `registrantOf`): a posted question names a session as its asker only when
   * its poster registered that session. Absent → no posted question keeps a session as its asker.
   */
  readonly sessionRegistrant?: ((sessionId: string) => string | undefined) | undefined;
  /**
   * The contracts this daemon runs (open ones), read by the check-in for a
   * contract waiting on the owner's decision. Absent → the check-in reads none
   * and its quiet answer does not claim it did.
   */
  readonly listContracts?: (() => readonly CheckinContractView[]) | undefined;
  /**
   * The daemon's receipt store (platform/daemon/receipts.ts): a reason the
   * daemon itself cannot send pushes (an unreadable key pair) is recorded there
   * for the next attached surface. Absent → the cause is only logged.
   */
  readonly daemonReceipts?: { record(text: string): unknown } | undefined;
}

/** Adapt a fleet event payload down to the structural notice the push source needs. */
function toFleetNotice(event: FleetEvent, parentId?: string | undefined): FleetNotice {
  const resolvedParentId = 'parentId' in event && event.parentId ? event.parentId : parentId;
  return {
    type: event.type,
    nodeId: event.nodeId,
    ...('label' in event && event.label ? { label: event.label } : {}),
    ...('reason' in event && event.reason ? { reason: event.reason } : {}),
    ...('sessionId' in event && event.sessionId ? { sessionId: event.sessionId } : {}),
    ...('kind' in event && event.kind ? { kind: event.kind } : {}),
    ...('state' in event && event.state ? { state: event.state } : {}),
    ...(resolvedParentId ? { parentId: resolvedParentId } : {}),
  };
}

/** One notice per fleet node currently waiting on the operator, in the shape the live event would have carried. */
export function blockedFleetNotices(registry: Pick<ProcessRegistry, 'query'>): FleetNotice[] {
  return registry.query().nodes.flatMap((node): FleetNotice[] => node.needsAttention
    ? [{
        type: 'FLEET_NODE_BLOCKED_ON_USER',
        nodeId: node.id,
        label: node.label,
        reason: node.needsAttention.reason,
        ...(node.sessionRef?.sessionId ? { sessionId: node.sessionRef.sessionId } : {}),
        kind: node.kind,
      }]
    : []);
}

export function registerGatewayVerbGroups(catalog: GatewayMethodCatalog, deps: GatewayVerbGroupDeps): void {
  const liveTurnHolder = deps.sessionLiveTurnControls;
  registerFleetCheckpointsSearchGatewayMethods(catalog, {
    ...deps,
    ...(liveTurnHolder ? { sessionOwners: (sessionId: string) => liveTurnHolder.ownersOf(sessionId) } : {}),
  });
  if (deps.triggerSupervisor) registerTriggerSupervisorGatewayMethods(catalog, deps.triggerSupervisor);

  // fleet.conflicts.*: a conflict row's actions are a seeded resolution session
  // inside the kept tree (the CI fix-session machinery) and a retry of the
  // merge. Registered only when the engine's conflict surface AND the
  // automation manager exist.
  const attemptsEngine = deps.attemptsController;
  if (attemptsEngine?.listWorkstreams && attemptsEngine.stampConflictSession && attemptsEngine.retryItemIntegration && deps.automationManager) {
    const automation = deps.automationManager;
    const engine = attemptsEngine;
    const listWorkstreams = engine.listWorkstreams!.bind(engine);
    const retryIntegration = engine.retryItemIntegration!.bind(engine);
    // Resolution sessions running in this process, session id -> item id. Only
    // for "is it still running" and a run that ends before its id is stamped;
    // which item a finished session resolved is read from the item's stored
    // session id, so a restart loses nothing.
    const liveResolutions = new Map<string, string>();
    // The run behind each resolution session started here, so one whose item's conflict ended meanwhile can be stopped.
    const resolutionRuns = new Map<string, string>();
    // Items a resolve is starting a session for or a retry is merging (shared by both handlers and the re-merge below).
    const resolutionClaims = new Set<string>();
    const conflictsDeps: FleetConflictsDeps = {
      resolutionClaims,
      stopResolutionSession: async (sessionId) => {
        const runId = resolutionRuns.get(sessionId);
        if (runId === undefined || automation.cancelRun === undefined) throw new Error(`no run of session ${sessionId} can be stopped from here`);
        await automation.cancelRun(runId, 'the merge conflict it was started for ended before it began');
      },
      // A second resolve is refused while the first session still works in the kept tree.
      isSessionLive: (sessionId) => liveResolutions.has(sessionId),
      listWorkstreams,
      stampConflictSession: (itemId, sessionId) => engine.stampConflictSession!(itemId, sessionId),
      retryIntegration,
      startResolutionSession: async (seed) => {
        let chosen: string | undefined;
        const started = await startConflictResolutionSession(automation, seed, (_jobId, sessionId) => {
          chosen = sessionId;
          liveResolutions.set(sessionId, seed.itemId);
        });
        if ('error' in started) {
          if (chosen) liveResolutions.delete(chosen);
          return started;
        }
        resolutionRuns.set(started.sessionId, started.runId);
        return { sessionId: started.sessionId };
      },
    };
    attachHandler(catalog, 'fleet.conflicts.list', createFleetConflictsListHandler(conflictsDeps));
    attachHandler(catalog, 'fleet.conflicts.resolve', createFleetConflictsResolveHandler(conflictsDeps));
    attachHandler(catalog, 'fleet.conflicts.retry', createFleetConflictsRetryHandler({ ...conflictsDeps, retryIntegration }));
    // A resolution session ending, whatever its outcome (AUTOMATION_RUN_COMPLETED
    // is the one terminal event), is no longer live. On success the merge is
    // re-attempted through the same integration lane: a clean merge removes the
    // kept tree; a re-conflict stays flagged and fleet.conflicts.retry can try again.
    if (deps.runtimeBus) {
      const offAutomation = deps.runtimeBus.onDomain('automation', (envelope) => {
        const payload = envelope.payload as { type?: string; outcome?: string };
        const sessionId = envelope.sessionId;
        if (payload.type !== 'AUTOMATION_RUN_COMPLETED' || sessionId === undefined || !sessionId.startsWith(CONFLICT_RESOLUTION_SESSION_PREFIX)) return;
        const itemId = liveResolutions.get(sessionId) ?? findConflictBySession(listWorkstreams(), sessionId);
        liveResolutions.delete(sessionId);
        resolutionRuns.delete(sessionId);
        if (!itemId || payload.outcome !== 'success' || resolutionClaims.has(itemId)) return;
        resolutionClaims.add(itemId);
        void retryIntegration(itemId).finally(() => resolutionClaims.delete(itemId)).then((outcome) => {
          logger.info('fleet.conflicts: post-resolution re-merge', { itemId, outcome });
        }, (error: unknown) => {
          logger.warn('fleet.conflicts: post-resolution re-merge failed', { itemId, error: summarizeError(error) });
        });
      });
      deps.disposal?.add('fleet conflict resolution reclaim', offAutomation);
    }
  }

  // The skill service reads the caller's project skill roots (plus shared ~/.goodvibes/skills).
  // When no project is named on a multi-project daemon, fall back to deps.workingDirectory (for single-project embeds) or home-only.
  const skillHomeDir = dirname(deps.shellPaths.resolveUserPath());
  const skillCreateIn = deps.shellPaths.resolveUserPath('skills');
  const buildSkillService = (workingDirectory: string | undefined): SkillService => new SkillService(new FileSystemSkillStore({
    roots: resolveSkillRoots({ ...(workingDirectory ? { workingDirectory } : {}), homeDirectory: skillHomeDir }, deps.surfaceRoot),
    createIn: skillCreateIn,
  }));
  const defaultSkillService = buildSkillService(deps.workingDirectory);
  registerSkillsGatewayMethods(catalog, (project) => (project ? buildSkillService(project) : defaultSkillService));

  // The shared registered-workspace registry: which project roots the operator
  // has opted into (coverage flows down each root's subtree, inherited through
  // the git worktree→main-repo link). The daemon state dir is resolveUserPath()
  // itself (~/.goodvibes); its parent (the home directory) is refused as an
  // absurdly broad root by the same guard checkpointing uses.
  const daemonStateDir = deps.shellPaths.resolveUserPath();
  // The process's one store for this file, shared with native work and the
  // registration prompt, so its queue orders every reader and writer here.
  const workspaceRegistrationStore = openWorkspaceRegistrationStore({
    // SHARED TIER, not surface-scoped, three products read this register. See workspace/registration/shared-register-path.ts.
    path: sharedWorkspaceRegisterPath(deps.shellPaths),
    homeDir: dirname(daemonStateDir),
    daemonStateDir,
  });
  registerWorkspacesGatewayMethods(catalog, workspaceRegistrationStore, deps.workingDirectory);

  // The cross-channel principal identity registry over a JSON snapshot under
  // the daemon's own control-plane state directory, constructed here like the
  // skill/push groups rather than threaded through the composition root.
  const principalRegistry = new PrincipalRegistry(new PrincipalStore(controlPlaneStorePath(deps.shellPaths, deps.surfaceRoot, 'principals.json')));
  registerPrincipalsGatewayMethods(catalog, principalRegistry);

  // The owner profile: one Markdown file at daemon scope, its nine profile.*
  // verbs, and the consumer seams it fills (the ConfigManager read fallback for
  // unset keys, the closed-tier redaction values, the signup base address, and
  // the open-tier context block). See routes/owner-profile-composition.ts.
  // No daemonHome passed: this registrar never sees the --daemon-home flag, and
  // the profile's own resolver already honours GOODVIBES_DAEMON_HOME, which is
  // what an isolated daemon sets. A host that DOES parse the flag threads it
  // through OwnerProfileCompositionDeps.daemonHome.
  // Skipped when the composition supplied no config manager (a narrow embed, a
  // conformance harness): every `profile.*` switch lives in config, so without
  // one there is nothing to read the feature's own on/off from. The verbs then
  // stay cataloged-but-unhandled, the same graceful degrade the other optional
  // groups use, instead of one optional family throwing and taking every other
  // verb group in this registrar down with it.
  // Built before the profile so the occasions loop can mirror into the same calendar the verbs serve.
  const calendarGateway = createDaemonCalendarGatewayService(deps);
  if (deps.configManager?.attachProfileFallback !== undefined) {
    const ownerProfile = composeOwnerProfile(catalog, {
      nativeMutationHost: deps.nativeMutationHost?.() ?? deps.ciAutonomousHost?.(),
      configManager: deps.configManager,
      postalProviders: deps.providerRegistry,
      occasions: { ...deps, nativeMutationHost: deps.nativeMutationHost?.(), calendarGateway: calendarGateway ?? undefined },
      ...(deps.personalCapture === undefined ? {} : { personalCapture: deps.personalCapture }),
      // The runtime's own home, so an injected home resolves the profile under
      // it instead of falling through to whoever is logged in.
      ...(deps.homeDirectory === undefined ? {} : { homeDir: deps.homeDirectory }),
    });
    deps.disposal?.add('owner profile', ownerProfile.dispose);
  }

  // Per-channel profile bindings (model/permission defaults for the sessions a
  // channel originates), over a JSON snapshot under the daemon's control-plane
  // state directory. Constructed here like the principal/skill/push groups. The
  // intake helpers in ../../channel-profiles (attribution + profile resolution)
  // pair this registry with the principal registry above at the inbound seam.
  const channelProfileRegistry = new ChannelProfileRegistry(
    new ChannelProfileStore(controlPlaneStorePath(deps.shellPaths, deps.surfaceRoot, 'channel-profiles.json')),
  );
  // A binding that loosens the mode a channel's sessions run under is the owner's act, put to the owner from anyone else.
  registerChannelProfilesGatewayMethods(catalog, channelProfileRegistry, {
    hostMode: () => effectivePermissionMode(deps.configManager.get('permissions.mode'), deps.configManager.get('behavior.autoApprove') === true),
    ownerApprovals: deps.approvalRaise,
  });

  // `channels.routing.*` and `channels.drafts.*` are NOT served from here. The
  // daemon host attaches them (channels/host-routing, channels/host-drafts) over
  // its own stores with the confirmation gate and encrypted draft bodies. In a
  // process that composes these groups but not the host, those verbs answer
  // 501 NOT_INVOKABLE.

  // Wire the inbound-intake enrichment onto the transport intake chokepoint: from
  // here on, every channel-originated session is attributed to its sending
  // principal (via the registry just above) and inherits its channel's bound
  // profile, no per-adapter call needed. Uses the same two registries the
  // principals.*/channels.profiles.* verbs manage, so the mappings an operator
  // sets are exactly the mappings intake honors.
  if (deps.sessionIntake) {
    installInboundIntakeEnrichment(deps.sessionIntake, {
      principals: principalRegistry,
      channelProfiles: channelProfileRegistry,
      ...(deps.channelPolicy ? { channelPolicy: deps.channelPolicy } : {}),
    });
  }

  // CI-watch (the per-job status tool, the auto-minter and the recurring
  // poll): constructed in routes/ci-watch-composition.ts, the free-function
  // split this file's line budget required, with no behaviour change.
  composeCiWatchGatewayVerbs(catalog, deps);

  // channels.test.send, live per-channel test-message probe over the daemon's
  // delivery router. Registered only when the router is wired; absent, the verb
  // stays cataloged-but-unhandled rather than a facade that pretends to deliver.
  if (deps.channelDeliveryRouter) {
    registerChannelTestGatewayMethods(catalog, deps.channelDeliveryRouter);
  }

  // worktrees.setup.run, re-run cold-start setup on a live worktree. Registered
  // over a registry rooted at the daemon working directory (matching
  // worktrees.snapshot's reader) so the recorded outcome is visible there.
  if (deps.workingDirectory !== undefined) {
    const worktreeSetupRegistry = new WorktreeRegistry(deps.workingDirectory);
    const sourceRoot = deps.workingDirectory;
    // A call that names its project (a terminal program's folder, or the project an outside caller chose) acts on
    // that project's one register file, the one its terminal programs keep, never on the daemon's own by default.
    // Its setup settings are that project's own settings layer (project-setup-settings.ts), the daemon's for what
    // that layer does not hold; the project file's setup commands only in a folder the owner trusts (the shared
    // workspace register). Derived-by-default setup (lockfile → install command, .env carry-over); a setting overrides
    // the derivation per field, never merely enables it.
    const forProject = (project: string) => {
      const settings = () => projectWorktreeSettings(project, {
        daemonFolder: sourceRoot,
        daemonProjectFile: deps.configManager.getProjectConfigPath?.(),
        daemonSetting: (key) => deps.configManager.get(key as ConfigKey),
        folderTrust: (folder) => {
          const view = readPersistedWorkspaceTrust({
            workingDirectory: folder,
            resolveProjectPath: (...segments) => join(folder, '.goodvibes', ...segments),
            resolveUserPath: (...segments) => deps.shellPaths.resolveUserPath(...segments),
          }, deps.surfaceRoot);
          return view.level === 'trusted' && view.forNothingToRun === true ? 'undecided' : view.level;
        },
      });
      return {
        registry: new WorktreeRegistry(project),
        sourceRoot: project,
        resolveConfig: () => resolveEffectiveWorktreeSetup(settings().get, project),
        commandsNotUsed: () => settings().commandsNotUsed,
        ...(deps.admitWorktreeSetupCommand ? { admitCommand: deps.admitWorktreeSetupCommand } : {}),
      };
    };
    // The daemon's own folder, named or not, by the same rule.
    const own = forProject(sourceRoot);
    registerWorktreeSetupGatewayMethods(catalog, {
      registry: worktreeSetupRegistry,
      sourceRoot,
      resolveConfig: own.resolveConfig,
      commandsNotUsed: own.commandsNotUsed,
      ...(deps.admitWorktreeSetupCommand ? { admitCommand: deps.admitWorktreeSetupCommand } : {}),
      forProject,
    });
  }

  registerComposedCheckinGatewayMethods(catalog, deps);

  // Session-scoped permission mode (get/set) + context-usage exposure on the
  // wire, over the daemon's own config + runtime store (its live local
  // runtime). Constructed here rather than threaded through the runtime-
  // services composition root, exactly like the skill/push groups above.
  if (deps.powerManager) registerPowerGatewayMethods(catalog, deps.powerManager);
  if (deps.deviceCapabilities) registerDevicesGatewayMethods(catalog, deps.deviceCapabilities);
  if (deps.memoryGovernor) registerMemoryGatewayMethods(catalog, deps.memoryGovernor);
  if (deps.voiceSetup) registerVoiceSetupGatewayMethods(catalog, deps.voiceSetup);
  registerRuntimeStateGatewayMethods(catalog, deps.runtimeStore);
  if (calendarGateway) registerCalendarGatewayMethods(catalog, calendarGateway);
  registerDaemonEmailVerbs(catalog, { ...deps, configManager: deps.configManager });
  const browserGateway = composeDaemonBrowser(deps);
  if (browserGateway) registerBrowserGatewayMethods(catalog, browserGateway);
  if (browserGateway) deps.disposal?.add('browser sessions', () => browserGateway.shutdown());
  registerSessionRuntimeGatewayMethods(
    catalog,
    createSessionRuntimeControls({
      config: deps.configManager,
      store: deps.runtimeStore,
      providerRegistry: deps.providerRegistry,
      liveTurnHolder: deps.sessionLiveTurnControls,
      channelSessions: deps.sessionIntake,
      modeInForce: deps.modeInForce,
      modeInForceReason: deps.modeInForceReason,
      modeInForceWords: deps.modeInForceWords,
      channelModeChanged: (sessionId, mode, previousMode) => {
        deps.runtimeBus?.emit('gate', createEventEnvelope('PRESET_CHANGED', {
          type: 'PRESET_CHANGED', mode, previousMode, preset: mode, previousPreset: previousMode,
        }, { sessionId, source: 'channel-execution-mode' }));
      },
    }),
    deps.approvalRaise,
  );

  // The daemon's one PushService: VAPID custody, the subscription store with
  // its housekeeping running, and every policy read wired live to config.
  // See routes/push-composition.ts.
  const pushService = createPushService(deps);
  // Relay WebAuthn step-up ceremony verbs (register a credential, mint a
  // challenge). Registered only when the composition root threads the shared
  // service (the one whose verifier the relay gate installs).
  if (deps.stepUpService) {
    registerStepUpGatewayMethods(catalog, deps.stepUpService);
  }

  registerPushGatewayMethods(catalog, pushService);
  // Per-pairing token verbs (list/mint/rename/revoke/migrate/revoke-shared),
  // over the daemon's PairingTokenManager. Only when the composition root
  // threads it (a graceful degrade for narrower embeds).
  if (deps.pairingTokens) {
    registerPairingGatewayMethods(catalog, deps.pairingTokens, deps.runtimeBus
      ? ({ id, principalId }) => emitCompanionTokenRevoked(deps.runtimeBus!, { sessionId: 'system', traceId: `pairing-revoke:${id}`, source: 'pairing-tokens' },
        { clientIp: 'unknown', reason: `paired device token ${id} revoked${principalId ? ` by ${principalId}` : ''}` })
      : undefined,
    // Revoking a device the caller neither holds nor minted is put to the owner from an admin.
    deps.approvalRaise);
    // Pairing hand-off bundle: one exchange carries the notifications/relay/
    // passkey offer set for a surface to complete in one pass, each declinable.
    registerPairingHandoffGatewayMethods(catalog, {
      tokens: deps.pairingTokens,
      push: pushService,
      ...(deps.stepUpService ? { stepUp: deps.stepUpService } : {}),
      relayAvailable: deps.relayAvailable ?? ((): boolean => false),
      ...(deps.pairingWebOrigin ? { webOrigin: deps.pairingWebOrigin } : {}),
      ...(deps.pairingServeToNetwork ? { serveToNetwork: deps.pairingServeToNetwork } : {}),
      // The daemon's own settings decide whether a phone can open the code (the one decision every pairing surface uses).
      reach: (origin) => pairingReachFromSettings(deps.configManager, origin),
    });
  }
  // A subscription sign-in started from any client, on the terminal's own code path.
  if (deps.providerSignIn) registerProviderSignInGatewayMethods(catalog, deps.providerSignIn);
  // Hosted third-party coding agents (ACP): read-only discovery + the one-act
  // spawn. Registered only when the composition root threads the host service.
  if (deps.acpHost) {
    registerAcpGatewayMethods(catalog, {
      host: deps.acpHost,
      discover: deps.acpDiscover ?? ((): ReturnType<typeof discoverAcpAgents> => discoverAcpAgents()),
    });
  }
  registerHarnessGatewayMethods(catalog, {
    discover: deps.hostedHarnesses
      ? () => deps.hostedHarnesses!.discover()
      : () => discoverHostedHarnesses(),
    ...(deps.hostedHarnesses !== undefined ? { providerService: deps.hostedHarnesses.providerService } : {}),
    defaultHarness: () => deps.configManager.get('provider.harness'),
  });

  // Tailscale auto-wire: read-only detection + the one-action serve affordance
  // (the recommended https path, the daemon never mints certificates). Where
  // tailscale is absent, detection reports it once; nothing nags.
  registerTailscaleGatewayMethods(catalog, {
    runner: deps.tailscaleRunner ?? defaultTailscaleRunner(),
    receipts: new TailscaleServeReceiptStore(controlPlaneStorePath(deps.shellPaths, deps.surfaceRoot, 'tailscale-serve-receipts.json')),
    resolveWebUiPort: () => resolveWebUiListener(deps.configManager)?.port ?? null,
    setPublicBaseUrl: (url) => {
      deps.configManager.set('web.publicBaseUrl', url);
    },
    getPublicBaseUrl: () => String(deps.configManager.get('web.publicBaseUrl') ?? ''),
  });
  // The escalation timers this service arms: one per outstanding blocked ask,
  // rearmed for each bounded reminder. Nothing outside the service could reach
  // them, so a stopping daemon sat on up to a five-minute grace timer per
  // unanswered ask with no way to put it down.
  deps.disposal?.add('push escalation timers', () => pushService.dispose());

  // Real event source: approvals-needed -> push to every registered device.
  // Retained now that the graph has a shutdown seam: a subscription that
  // outlives the daemon fans pushes out of a torn-down graph.
  const pushSubscriptions: (() => void)[] = [pushService.attachApprovalSource(deps.approvalBroker)];
  // A question an agent leaves the owner reaches the owner's phone too, once, when push is on.
  if (deps.ownerInbox) pushSubscriptions.push(pushService.attachQuestionSource(deps.ownerInbox));

  // Second event source: a fleet node blocked on the operator -> a 'needs-input'
  // push carrying the session/node deep link, suppressed when an operator is
  // already attached to that session. Only when the runtime bus is wired.
  if (deps.runtimeBus) {
    const bus = deps.runtimeBus;
    // Remember each node's parentId from STARTED (and fall back to live registry
    // lookup + raw agent metadata) so FLEET_NODE_FINISHED for contract child
    // workers carries parentId and does not fan out separate completion pushes
    // per unit/planner/owner. One bus subscription fans out to all FleetNoticeSource
    // listeners so knownParents is only cleaned up after every listener runs.
    const knownParents = new Map<string, string>();
    const fleetListeners = new Set<(notice: FleetNotice) => void>();
    let busUnsub: (() => void) | null = null;
    const inferParentFromNode = (nodeId: string): string | undefined => {
      const node = deps.processRegistry.getNode(nodeId);
      if (!node) return undefined;
      if (node.parentId) return node.parentId;
      if (node.kind === 'agent' && node.raw && typeof node.raw === 'object') {
        const raw = node.raw as {
          readonly contractRole?: unknown;
          readonly contractUnitId?: unknown;
          readonly contractId?: unknown;
          readonly delegatedWorkId?: unknown;
          readonly parentAgentId?: unknown;
          readonly parentNodeId?: unknown;
        };
        if (typeof raw.parentAgentId === 'string' && raw.parentAgentId) return raw.parentAgentId;
        if (typeof raw.parentNodeId === 'string' && raw.parentNodeId) return raw.parentNodeId;
        if (
          raw.contractRole !== undefined
          || raw.contractUnitId !== undefined
          || (typeof raw.contractId === 'string' && raw.contractId.length > 0 && raw.delegatedWorkId === undefined)
        ) {
          return typeof raw.contractId === 'string' && raw.contractId.length > 0 ? `contract:${raw.contractId}` : 'contract';
        }
      }
      return undefined;
    };
    const ensureBusSubscribed = (): void => {
      if (busUnsub) return;
      busUnsub = bus.onDomain('fleet', (envelope) => {
        const event = envelope.payload;
        if (event.type === 'FLEET_NODE_STARTED' && event.parentId) {
          knownParents.set(event.nodeId, event.parentId);
          if (knownParents.size > 4096) knownParents.delete(knownParents.keys().next().value!);
        }
        const parentId = event.type === 'FLEET_NODE_FINISHED'
          ? (knownParents.get(event.nodeId) ?? inferParentFromNode(event.nodeId))
          : undefined;
        const notice = toFleetNotice(event, parentId);
        for (const listener of [...fleetListeners]) listener(notice);
        if (event.type === 'FLEET_NODE_FINISHED') knownParents.delete(event.nodeId);
      });
    };
    const source: FleetNoticeSource = {
      subscribe: (listener) => {
        fleetListeners.add(listener);
        ensureBusSubscribed();
        return () => {
          fleetListeners.delete(listener);
          if (fleetListeners.size === 0 && busUnsub) {
            busUnsub();
            busUnsub = null;
          }
        };
      },
      // Asks already waiting when this source attaches (a daemon restart) keep their escalation.
      currentlyBlocked: () => blockedFleetNotices(deps.processRegistry),
    };
    pushSubscriptions.push(pushService.attachFleetNeedsInputSource(source, deps.sessionPresence));
    // Third event source: a tracked run reaching a terminal state -> a
    // 'completion' push, by default with zero setup (the
    // notifications.pushCompletion toggle only silences the class).
    pushSubscriptions.push(pushService.attachCompletionSource(source));
  }
  deps.disposal?.add('push event sources', () => {
    for (let i = pushSubscriptions.length - 1; i >= 0; i -= 1) pushSubscriptions[i]!();
  });

  // Cost attribution + quota-window tracking over the platform's own LLM usage
  // records. Pricing goes through the ONE model pricing resolver (manual
  // config price -> registration price -> provider-served -> catalog ->
  // honest unknown); an unknown or subscription model stays unpriced, never a
  // fabricated cost; absent registry -> everything unpriced. The verbs are
  // always registered; ingestion is wired only when the runtime bus is present.
  const resolvePricing: ResolvePricing = (model, provider) => {
    const registry = deps.providerRegistry;
    if (!model || !registry) return null;
    const resolved = registry.resolveModelPricing(model, provider);
    if (resolved.status !== 'priced') return null;
    return {
      input: resolved.rates.inputPerMTok,
      output: resolved.rates.outputPerMTok,
      cacheRead: resolved.rates.cacheReadPerMTok,
      cacheWrite: resolved.rates.cacheWritePerMTok,
      // Provenance rides with the rates so attribution can report costSource
      // ("your price" vs "catalog price") and the pricing's as-of date.
      source: resolved.source,
      asOf: resolved.asOf,
      ...(provider ? { cacheRatio: registry.cacheRatios(provider) } : {}),
    };
  };
  const costAttribution = new CostAttributionService({ resolvePricing });
  const quotaWindow = new QuotaWindowTracker();
  registerCostGatewayMethods(catalog, { costAttribution, quotaWindow });

  // Durable permission rules settings surface (list/delete), registered only
  // when the composition root wires the store, like every optional group here.
  if (deps.userPermissionRuleStore) {
    registerPermissionRulesGatewayMethods(catalog, { userRuleStore: deps.userPermissionRuleStore });
  }

  // credentials.set / credentials.delete, a credential written THROUGH the
  // daemon: into the encrypted store at the scope the ownership rules resolve,
  // read back and verified, with only a goodvibes://secrets/ reference left in
  // config, and the value never echoed anywhere. Registered only when the
  // composition wires a real config+secret pair; absent, the verbs stay
  // cataloged-but-unhandled rather than a facade that reports a stored
  // credential nothing can read.
  if (deps.credentialWrites) {
    registerCredentialWriteGatewayMethods(catalog, deps.credentialWrites);
  }

  // approvals.raise, a surface CREATING an ask in the shared broker, the write
  // counterpart to the decide verbs. Registered only when the raising view of
  // the broker is wired.
  if (deps.approvalRaise) {
    // The card names the paired device that raised it by its name; a raise names a session only when its raiser
    // registered that session.
    registerApprovalRaiseGatewayMethods(catalog, deps.approvalRaise, {
      deviceName: (pairingId) => deps.pairingTokens?.list().find((device) => device.id === pairingId)?.name,
      ...(deps.sessionRegistrant ? { sessionRegistrant: deps.sessionRegistrant } : {}),
    });
  }

  // inbox.*, the owner inbox: approvals plus questions, claims, purchase
  // windows and queued actions, answered once from any surface.
  if (deps.ownerInbox) {
    registerOwnerInboxGatewayMethods(catalog, deps.ownerInbox, deps.sessionRegistrant);
  }

  // ops.doctor, a symptom's runbook run against this daemon's live state. The
  // context's one bus observer keeps the time of the last event; nothing else
  // is read until a diagnosis is asked for.
  if (deps.runtimeBus) {
    const approvals = deps.approvalList;
    const models = deps.providerRegistry;
    const doctorContext = createOpsCheckContext({
      store: deps.runtimeStore,
      runtimeBus: deps.runtimeBus,
      listApprovals: approvals ? (limit) => approvals.listApprovals(limit) : undefined,
      contextWindow: models ? () => models.getCurrentModel().contextWindow : undefined,
    });
    deps.disposal?.add('ops doctor observer', doctorContext.dispose);
    registerOpsDoctorGatewayMethod(catalog, doctorContext);
  }

  // Memory projection read verbs (memory.projections.list/get) over the canonical
  // memory registry. Registered only when the memory store is wired; absent, the
  // verbs stay cataloged-but-unhandled rather than a facade over no store.
  if (deps.memoryRegistry) {
    registerMemoryProjectionsGatewayMethods(catalog, deps.memoryRegistry);
    const registry = deps.memoryRegistry;
    // The store's copies: list them, and the owner's confirmed restore of one.
    if (registry.listSnapshots && registry.restoreSnapshot) {
      registerMemorySnapshotGatewayMethods(catalog, {
        listSnapshots: registry.listSnapshots.bind(registry),
        restoreSnapshot: registry.restoreSnapshot.bind(registry),
      });
    }
    const decideDescriptor = catalog.get('memory.consolidation.decide');
    if (decideDescriptor && registry.decideConsolidationProposal) {
      const decide = registry.decideConsolidationProposal.bind(registry);
      catalog.register(decideDescriptor, (invocation) => {
        const params = readInvocationParams(invocation);
        const proposalId = typeof params.proposalId === 'string' ? params.proposalId : '';
        const action = params.action;
        if (!proposalId || typeof action !== 'string' || !(MEMORY_CONSOLIDATION_ACTION_NAMES as readonly string[]).includes(action)) {
          throw new GatewayVerbError(`proposalId and an action (${MEMORY_CONSOLIDATION_ACTION_NAMES.join(', ')}) are required`, 'INVALID_ARGUMENT', 400, 'action');
        }
        return decide(proposalId, action as MemoryConsolidationAction);
      }, { replace: true });
    }
  }

  // Feature-flag graduation report: a read-only view over the static flag
  // registry + owner graduation annotations. Needs no runtime dependency (the
  // registry is static module data), so it is always registered. The daemon
  // holds no divergence readings (`/policy simulate` runs in the terminal app),
  // so instrumented flags report that no evidence was collected.
  registerFlagsGraduationGatewayMethods(catalog);

  // runtime.metrics.get, the process-wide RuntimeMeter snapshot plus per-model
  // tool-format telemetry. Needs no runtime dependency (platformMeter and the
  // tool-format recorder are process-wide singletons), so it is always
  // registered, exactly like the flags-graduation report above.
  registerRuntimeMetricsGatewayMethods(catalog);

  // Unified message-anchored rewind (rewind.plan / rewind.apply): one coordinator
  // over the daemon's workspace-checkpoint store, files rewind reuses the same
  // manager checkpoints.* uses (never a fourth history system), and the pre-restore
  // safety checkpoint it already takes is the undo point that makes a rewind
  // reversible. The conversation half is wired only when a consumer threads a
  // conversationRewindPort (a daemon-hosted mutable conversation store); absent
  //, the default today, the conversation part is honestly reported unavailable
  // rather than faked. Receipt events fan out on the workspace domain when the
  // runtime bus is present.
  //
  // The conversation half is served by whichever surface is running the
  // session's loop, which it offers through the rewind.conversation.* verbs
  // below. That broker is always constructed, because it is the only way a
  // pure-client surface can serve conversation rewind at all, and it falls
  // through to an in-process conversationRewindPort for sessions this daemon
  // hosts itself. With neither, the conversation half is reported unavailable
  // with the reason rather than answered with a zero.
  const conversationHosts = createConversationRewindHostBroker({
    fallback: deps.conversationRewindPort ?? null,
  });
  registerRewindConversationHostGatewayMethods(catalog, conversationHosts);
  deps.disposal?.add('conversation rewind hosts', () => conversationHosts.shutdown());
  // A host's take waits up to 25 s for a question: at stop it ends before the listener is closed, which waits for it.
  deps.longWaits?.add('conversation rewind hosts', () => conversationHosts.shutdown());

  const rewindService = new UnifiedRewindService({
    workspace: deps.workspaceCheckpointManager,
    workspaceFor: (sessionId, project) =>
      deps.workspaceCheckpointManager?.forSession?.(sessionId)
      ?? (project ? deps.workspaceCheckpointManager?.forProject?.(project) : undefined)
      ?? deps.workspaceCheckpointManager,
    conversation: conversationHosts,
    ...(deps.rewindAnchorSurface ? { anchorSurface: deps.rewindAnchorSurface } : {}),
    ...(deps.runtimeBus
      ? {
        emit: (event: WorkspaceEvent, sessionId: string): void => {
          const envelope = createEventEnvelope(event.type, event, { sessionId, source: 'rewind-service' });
          deps.runtimeBus!.emit<'workspace'>(
            'workspace',
            envelope as import('../../runtime/events/index.js').RuntimeEventEnvelope<WorkspaceEvent['type'], WorkspaceEvent>,
          );
        },
      }
      : {}),
  });
  // rewind.undo: a surface-hosted conversation keeps its undo snapshot in that
  // surface; one this daemon holds itself is restored through its own port.
  // A conversation rewind is its session's owners' act: the same owners source session-runtime and fleet search read.
  registerRewindGatewayMethods(catalog, rewindService, (sessionId) => liveTurnHolder?.ownersOf(sessionId) ?? [],
    { hosts: conversationHosts, local: deps.conversationRewindPort ?? null });

  if (deps.runtimeBus) {
    // LLM + metered-voice usage -> the attribution ledger (see attribution-ingest.ts).
    // The daemon's own runs are checked against the spending alert as they record (one alert, behavior.budgetAlertUsd).
    deps.disposal?.add('cost attribution ingest', bindCostAttributionIngest(deps.runtimeBus, costAttribution, quotaWindow,
      () => readBudgetAlertUsd((key) => deps.configManager.get(key as ConfigKey))));
  }
}

/** The conflicted item whose stored resolution session is `sessionId`, if any. */
function findConflictBySession(
  workstreams: ReturnType<NonNullable<FleetConflictsDeps['listWorkstreams']>>,
  sessionId: string,
): string | undefined {
  for (const workstream of workstreams) {
    for (const item of workstream.items) {
      if (item.mergeState === 'conflict' && item.conflictSessionId === sessionId) return item.id;
    }
  }
  return undefined;
}
