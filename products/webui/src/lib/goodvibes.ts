import { forSession } from '@goodvibes/engine/platform/browser/knowledge';
import type {
  OperatorMethodId,
  OperatorMethodInput,
  OperatorMethodOutput,
  OperatorTypedMethodId,
  RuntimeEventDomain,
} from '@goodvibes/engine/contracts';
import {
  artifactsClient,
  invokeOperator,
  realtimeClient,
  scopedPlatform,
  streamsClient,
} from './goodvibes/transport';
import { authClient } from './goodvibes/auth';
import {
  accountsClient,
  configClient,
  controlClient,
  costClient,
  credentialsClient,
  flagsClient,
  modelsClient,
  opsClient,
  powerClient,
  providersClient,
  servicesClient,
} from './goodvibes/settings';
import { paymentsClient } from './goodvibes/payments';
import { voiceClient } from './goodvibes/voice';
import { approvalsClient, permissionsClient } from './goodvibes/approvals';
import { memoryClient } from './goodvibes/memory';
import {
  checkpointsClient,
  ciClient,
  contractsClient,
  fleetClient,
  rewindClient,
  tasksClient,
  watchersClient,
} from './goodvibes/fleet';
import { sessionsClient, type SessionCompactionRestoreResult } from './goodvibes/sessions';
export type { SessionCompactionRestoreResult };
import {
  DEFAULT_HARNESS_OPTIONS,
  harnessesClient,
  listHarnesses,
  selectHarness,
  type HarnessOptionRecord,
  type HarnessesListResult,
  type HarnessesSelectResult,
  type HostedHarnessSelectionId,
  type HostedHarnessTransport,
} from './goodvibes/harnesses';
export {
  DEFAULT_HARNESS_OPTIONS,
  listHarnesses,
  selectHarness,
  type HarnessOptionRecord,
  type HarnessesListResult,
  type HarnessesSelectResult,
  type HostedHarnessSelectionId,
  type HostedHarnessTransport,
};
import { chatClient } from './goodvibes/chat';
import {
  pairingClient,
  pushClient,
  relayClient,
  remoteClient,
  stepupClient,
  tailscaleClient,
} from './goodvibes/devices';
import {
  calendarClient,
  channelsClient,
  checkinClient,
  emailClient,
  occasionsClient,
  principalsClient,
  profileClient,
} from './goodvibes/personal';

export { hasSignInSync, tokenStore } from './client-lifetime';
export { forSession };
export type {
  OperatorMethodId,
  OperatorMethodInput,
  OperatorMethodOutput,
  OperatorTypedMethodId,
  RuntimeEventDomain,
};

// Re-exported so consumers (lib/fleet.ts, lib/checkpoints.ts, FleetView.tsx, ...) import
// every wire type from './goodvibes'. Definitions live in contract-bridge-types.ts, as
// aliases of the generated contract.
export type {
  ContractsSummariesInput,
  ContractsSummariesResult,
  ContractSummaryRecord,
  ContractsStatusResult,
  ContractRecord,
  CheckpointsCreateInput,
  CheckpointsCreateResult,
  CheckpointsDiffInput,
  CheckpointsDiffResult,
  CheckpointsListInput,
  CheckpointsListResult,
  CheckpointsRestoreInput,
  CheckpointsRestoreResult,
  CheckpointsRestorePreviewInput,
  CheckpointsRestorePreviewResult,
  CheckpointsRevertHunkPreviewInput,
  CheckpointsRevertHunkPreviewResult,
  CheckpointsRevertHunkInput,
  CheckpointsRevertHunkResult,
  CostAttributionGetInput,
  CostAttributionGetResult,
  CostAttributionRow,
  FleetArchivedListResult,
  FleetArchiveFinishedResult,
  FleetArchiveResult,
  FleetAttemptsListInput,
  FleetAttemptsListResult,
  FleetAttemptGroup,
  FleetAttemptCandidate,
  FleetAttemptJudgment,
  FleetAttemptsPickResult,
  FleetAttemptsJudgeResult,
  FleetObservedSteerResult,
  FleetListInput,
  FleetListResult,
  FleetProcessNode,
  FleetSnapshotResult,
  FleetUnarchiveResult,
  RewindPlanInput,
  RewindPlanResult,
  RewindApplyInput,
  RewindApplyResult,
  SessionParticipant,
  SessionsChangesGetInput,
  SessionsChangesGetResult,
  SessionsDetachInput,
  SessionsDetachResult,
  SessionsSearchInput,
  SessionsSearchResult,
  WorkspaceCheckpoint,
  SessionsHostedListInput,
  SessionsHostedListResult,
  HostedSessionRecord,
  SessionsHostedCreateInput,
  SessionsHostedCreateResult,
  SessionsHostedAttachInput,
  SessionsHostedAttachResult,
  HostedSessionHistoryMessage,
  SessionsHostedDetachInput,
  SessionsHostedDetachResult,
  SessionsHostedKillInput,
  SessionsHostedKillResult,
  SessionsHostedShareInput,
  SessionsHostedShareResult,
} from './contract-bridge-types';

// Transport, routing, call-project context, intent keys, and judgment helpers
export {
  DEFAULT_SSE_RECONNECT,
  GOODVIBES_BASE_URL,
  IntentKey,
  MAY_HAVE_BEEN_DONE,
  WEBUI_SURFACE_ID,
  WEBUI_SURFACE_KIND,
  WEBUI_VERSION,
  chatCallProject,
  daemonErrorFields,
  invokeOwnerMethod,
  invokeThroughMethod,
  isExtraRoutedMethod,
  isPressRefused,
  isRuntimeDomain,
  readBrowserDecisionPolicy,
  runBrowserJudgment,
  setCallProject,
  setChatCallProject,
  webuiRouteFor,
  type RawStreamHandlers,
  type RawStreamOptions,
} from './goodvibes/transport';

// Authentication & browser session lifecycle
export {
  FIRST_SIGN_IN_SETS_PASSWORD,
  forgetUnendedSignIn,
  getCurrentAuth,
  isFirstSignInPasswordNeeded,
  login,
  primeAuthToken,
  releaseAtSignOut,
  retryDaemonSignOut,
  setExplicitAuthToken,
  signOut,
  type SignOutOutcome,
} from './goodvibes/auth';

// System, config, credentials, and receipts
export type {
  ConfigSetManyOutcome,
  ConfigSetOutcome,
  CredentialSetOutcome,
  DaemonReceipt,
} from './goodvibes/settings';

// Payments & cards
export {
  SAME_ADVANCE_APPROVAL_AGAIN,
  type PaymentAdvanceApproval,
  type PaymentCardCreateRequest,
  type PaymentCardMetadata,
} from './goodvibes/payments';

// Approvals & durable permission rules
export type {
  ApprovalActionResult,
  ApprovalAnalysis,
  ApprovalApproveInput,
  ApprovalAttribution,
  ApprovalAuditRecord,
  ApprovalDecision,
  ApprovalDenyInput,
  ApprovalEditHunk,
  ApprovalRecord,
  ApprovalRecordedOutcome,
  ApprovalRememberOption,
  ApprovalRequest,
  ApprovalStatus,
  PermissionRuleRecord,
} from './goodvibes/approvals';

// Memory store & consolidation
export type {
  MemoryAddInput,
  MemoryClass,
  MemoryConsolidationProposal,
  MemoryConsolidationReceiptsResult,
  MemoryConsolidationRunReceipt,
  MemoryCopy,
  MemoryProvenanceKind,
  MemoryProvenanceLink,
  MemoryRecord,
  MemoryRecordDeleteResult,
  MemoryRecordEntityResult,
  MemoryRestoreOutcome,
  MemoryReviewQueueInput,
  MemoryReviewQueueResult,
  MemoryReviewState,
  MemoryScope,
  MemorySearchInput,
  MemorySearchResult,
  MemoryUpdateInput,
  MemoryUpdateReviewInput,
} from './goodvibes/memory';

// Tasks & watchers
export type {
  RuntimeTaskSummary,
  TaskActionResult,
  TaskCreateInput,
  TaskCreateResult,
  TaskSnapshotResult,
  WatcherActionResult,
} from './goodvibes/fleet';

// Sessions
export {
  hostedSessionDetachBeacon,
  type SessionDeleteResult,
} from './goodvibes/sessions';

// Companion chat
export type {
  CompanionAttachmentRemoved,
  CompanionBranchSwitched,
  CompanionEditInput,
  CompanionEditResult,
  CompanionMessageSearchHit,
  CompanionMessageSearchInput,
  CompanionMessageSearchResult,
  CompanionRegenerateResult,
} from './goodvibes/chat';

// Devices: push, pairing, step-up WebAuthn, relay, remote nodes
export type {
  OriginPosture,
  PairingHandoffCompleteInput,
  PairingHandoffCompleteNotificationsAccept,
  PairingHandoffCompletePasskeyAccept,
  PairingHandoffOutcome,
  PublicPairingToken,
  PublicPushSubscription,
  PublicRelayCode,
  PushReconcileDrift,
  PushSubscriptionCreateInput,
  PushSubscriptionKeys,
  PushSubscriptionListResult,
  PushSubscriptionReconcileInput,
  PushSubscriptionRemoval,
  RemotePairRequest,
  StepUpCredentialSummary,
  StepUpMintChallengeResult,
  StepUpRegisterCredentialInput,
} from './goodvibes/devices';

// Personal: calendar & email wire types
export type {
  CalendarEventCreateInput,
  CalendarEventCreateResult,
  CalendarEventDetail,
  CalendarEventSummary,
  CalendarEventsListInput,
  CalendarEventsListResult,
  CalendarIcsExportInput,
  CalendarIcsExportResult,
  CalendarIcsImportInput,
  CalendarIcsImportResult,
  EmailAttachment,
  EmailDraftCreateInput,
  EmailDraftCreateResult,
  EmailDraftUpdateInput,
  EmailDraftUpdateResult,
  EmailInboxListInput,
  EmailInboxListResult,
  EmailInboxMessage,
  EmailMessageDetail,
  EmailSendInput,
  EmailSendResult,
  EmailUnreadableMessage,
} from './goodvibes/personal';

export const client = {
  auth: authClient,
  operator: {
    invoke: invokeOperator,
    control: controlClient,
    accounts: accountsClient,
    providers: providersClient,
    credentials: credentialsClient,
    stepup: stepupClient,
    config: configClient,
    flags: flagsClient,
    services: servicesClient,
    payments: paymentsClient,
    power: powerClient,
    ops: opsClient,
    voice: voiceClient,
    models: modelsClient,
    tasks: tasksClient,
    calendar: calendarClient,
    email: emailClient,
    occasions: occasionsClient,
    channels: channelsClient,
    checkin: checkinClient,
    principals: principalsClient,
    profile: profileClient,
    ci: ciClient,
    approvals: approvalsClient,
    permissions: permissionsClient,
    memory: memoryClient,
    contracts: contractsClient,
    fleet: fleetClient,
    checkpoints: checkpointsClient,
    rewind: rewindClient,
    sessions: sessionsClient,
    harnesses: harnessesClient,
    watchers: watchersClient,
    push: pushClient,
    pairing: pairingClient,
    relay: relayClient,
    remote: remoteClient,
    cost: costClient,
    tailscale: tailscaleClient,
  },
  chat: chatClient,
  artifacts: artifactsClient,
  realtime: realtimeClient,
  streams: streamsClient,
  knowledge: scopedPlatform.knowledge,
  // The project work plan the daemon serves (projectPlanning.workPlan.*): the same
  // plan the terminal app, the Agent and the daemon's own work_plan tool keep.
  workPlan: scopedPlatform.workPlan,
};

export type GoodVibesClient = typeof client;

export async function invokeMethod<TMethodId extends OperatorTypedMethodId>(
  methodId: TMethodId,
  input?: OperatorMethodInput<TMethodId>,
): Promise<OperatorMethodOutput<TMethodId>> {
  return client.operator.invoke(methodId, input);
}
