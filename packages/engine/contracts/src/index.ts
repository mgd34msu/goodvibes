import type {
  OperatorContractManifest,
  OperatorMethodContract,
  PeerContractManifest,
  PeerEndpointContract,
} from './types.js';
import { FOUNDATION_METADATA } from './generated/foundation-metadata.js';
import { OPERATOR_CONTRACT } from './generated/operator-contract.js';
import { OPERATOR_METHOD_IDS } from './generated/operator-method-ids.js';
import { PEER_CONTRACT } from './generated/peer-contract.js';
import { PEER_ENDPOINT_IDS } from './generated/peer-endpoint-ids.js';

export type {
  ContractErrorCode,
  ContractHttpDefinition,
  ContractReplayKey,
  DistributedPeerKind,
  DistributedWorkStatus,
  DistributedWorkType,
  GatewayEventTransport,
  GatewayMethodAccess,
  GatewayMethodSource,
  GatewayMethodTransport,
  JsonSchema,
  OperatorContractManifest,
  OperatorEventCoverageContract,
  OperatorEventContract,
  OperatorMethodContract,
  OperatorSchemaCoverageContract,
  OperatorValidationCoverageContract,
  PeerContractManifest,
  PeerEndpointContract,
} from './types.js';
export { DISTRIBUTED_WORK_TYPES } from './types.js';
export {
  CONTRACT_WORK_STATUS,
  contractWorkHandle,
  contractWorkProgress,
  contractWorkResult,
  contractWorkSnapshot,
} from './contract-work.js';
export type {
  ContractExternalWorkAdapter,
  ContractExternalWorkHandle,
  ContractExternalWorkRequest,
  ContractExternalWorkResult,
  ContractExternalWorkSnapshot,
  ContractExternalWorkStatus,
  ContractRunStatus,
  ContractWorkFields,
  ContractWorkView,
} from './contract-work.js';
export {
  BANNED_VERBS,
  CORE_VERBS,
  EXEMPT_VERB_CATEGORIES,
  EXEMPT_VERBS,
  SCOPED_EXEMPT_VERB_CATEGORIES,
  classifyVerb,
  verbTailOf,
} from './core-verbs.js';
export type { BannedVerb, CoreVerb, VerbClassification } from './core-verbs.js';
export { FOUNDATION_METADATA } from './generated/foundation-metadata.js';
export type {
  CompanionChatMessage,
  CompanionChatMessageRole,
  CompanionChatSession,
  CompanionChatSessionsListTotals,
  CompanionChatSessionStatus,
  JsonPrimitive,
  JsonValue,
  KnowledgeSpaceScopeInput,
  SharedSessionConversationRouteOutput,
  OperatorEventPayload,
  OperatorEventPayloadMap,
  OperatorMethodInput,
  OperatorMethodInputMap,
  OperatorMethodOutput,
  OperatorMethodOutputMap,
  OperatorStreamMethodId,
  OperatorTypedEventId,
  OperatorTypedMethodId,
  PeerEndpointInput,
  PeerEndpointInputMap,
  PeerEndpointOutput,
  PeerEndpointOutputMap,
  PeerTypedEndpointId,
  RuntimeDomainEventPayload,
  RuntimeDomainEventPayloadMap,
  RuntimeDomainEventType,
  RuntimeEventTypedDomain,
} from './generated/foundation-client-types.js';
// Key helpers for the typed-IO shapes above. Reach for these instead of `Omit`
// or a `keyof`-driven mapped type on an operator method input: 139 of the 443
// inputs render with a broad index signature, which silently degrades both.
// See typed-io-keys.ts for the mechanism.
export type {
  IndexPart,
  NamedProps,
  OmitNamed,
  RequiredNamedKeys,
} from './typed-io-keys.js';
export { OPERATOR_CONTRACT } from './generated/operator-contract.js';
export { OPERATOR_METHOD_IDS } from './generated/operator-method-ids.js';
export type { OperatorMethodId } from './generated/operator-method-ids.js';
export { PEER_CONTRACT } from './generated/peer-contract.js';
export { PEER_ENDPOINT_IDS } from './generated/peer-endpoint-ids.js';
export type { PeerEndpointId } from './generated/peer-endpoint-ids.js';
export { RUNTIME_EVENT_DOMAINS, isRuntimeEventDomain } from './generated/runtime-event-domains.js';
export type { RuntimeEventDomain, RuntimeEventRecord } from './generated/runtime-event-domains.js';

export function getOperatorContract(): OperatorContractManifest {
  return OPERATOR_CONTRACT;
}

export function getPeerContract(): PeerContractManifest {
  return PEER_CONTRACT;
}

// Lazy-init maps so tree-shake-conscious bundles that only need
// OPERATOR_METHOD_IDS / PEER_ENDPOINT_IDS don't pay the map-construction cost.
let _operatorMethodsById: Map<string, OperatorMethodContract> | undefined;
let _peerEndpointsById: Map<string, PeerEndpointContract> | undefined;

function getOperatorMethodsById(): Map<string, OperatorMethodContract> {
  if (!_operatorMethodsById) {
    _operatorMethodsById = new Map(OPERATOR_CONTRACT.operator.methods.map((method) => [method.id, method]));
  }
  return _operatorMethodsById;
}

function getPeerEndpointsById(): Map<string, PeerEndpointContract> {
  if (!_peerEndpointsById) {
    _peerEndpointsById = new Map(PEER_CONTRACT.endpoints.map((endpoint) => [endpoint.id, endpoint]));
  }
  return _peerEndpointsById;
}

// Precomputed Sets for O(1) membership tests. Also lazy.
let _operatorMethodIdSet: Set<string> | undefined;
let _peerEndpointIdSet: Set<string> | undefined;

function getOperatorMethodIdSet(): Set<string> {
  if (!_operatorMethodIdSet) {
    _operatorMethodIdSet = new Set(OPERATOR_METHOD_IDS as readonly string[]);
  }
  return _operatorMethodIdSet;
}

function getPeerEndpointIdSet(): Set<string> {
  if (!_peerEndpointIdSet) {
    _peerEndpointIdSet = new Set(PEER_ENDPOINT_IDS as readonly string[]);
  }
  return _peerEndpointIdSet;
}

export function getOperatorMethod(methodId: string): OperatorMethodContract | undefined {
  return getOperatorMethodsById().get(methodId);
}

export function getPeerEndpoint(endpointId: string): PeerEndpointContract | undefined {
  return getPeerEndpointsById().get(endpointId);
}

export function listOperatorMethods(): readonly OperatorMethodContract[] {
  return getOperatorContract().operator.methods;
}

export function listPeerEndpoints(): readonly PeerEndpointContract[] {
  return getPeerContract().endpoints;
}

export function isOperatorMethodId(value: string): value is (typeof OPERATOR_METHOD_IDS)[number] {
  // O(1) Set lookup instead of O(n) linear .includes over the readonly tuple.
  return getOperatorMethodIdSet().has(value);
}

export function isPeerEndpointId(value: string): value is (typeof PEER_ENDPOINT_IDS)[number] {
  // O(1) Set lookup instead of O(n) linear .includes over the readonly tuple.
  return getPeerEndpointIdSet().has(value);
}

// Re-export Zod schemas + inferred shapes for runtime validation.
export * from './zod-schemas/index.js';

export { WEBUI_CODE_LANGUAGES, type WebuiCodeLanguage } from './browser-code-languages.js';
export { REASONING_EFFORT_SEVERITY } from './reasoning-effort-levels.js';

export { toolActionClass, toolActivityFallback, toolActivityPhrase, toolCallActivity } from './tool-activity.js';
export type { ToolActionClass, ToolActivity, ToolActivityWords } from './tool-activity.js';

export {
  safeTerminalLink,
  sanitizeTerminalSegment,
  stripAllAnsi,
  stripDangerousAnsi,
  type SanitizeTerminalSegmentOptions,
} from './ansi-sanitize.js';
export {
  beadArgument,
  beadBody,
  beadName,
  beadStatus,
  beadSummary,
  cellText,
  formatBeadTime,
  inferResultToolName,
  isBackgroundCall,
  needsAttention,
  summarizeToolCall,
  toolCallFileCounts,
  toolFamily,
} from './tool-call-summary.js';
export type {
  BeadBody,
  BeadStatus,
  BeadStatusInput,
  BeadSummary,
  BodyTone,
  CallOutcome,
  ReadBodyFile,
  SummaryTone,
  ToolCallInput,
  ToolCallState,
  ToolCallSummary,
} from './tool-call-summary.js';

export { CATALOG_PROVIDER_NAME_ALIASES, declaredProviderCatalogId } from './provider-catalog.js';

export {
  dayWords,
  describeChanges,
  describeLastRun,
  describeSchedule,
  describeTriggerCadence,
  intervalWords,
  parseIntervalWords,
} from './schedule-words.js';
export type { ScheduleCadence, ScheduleRunOutcome, WordForm } from './schedule-words.js';
export { agoWords, askUrgency, compareAsksByUrgency, readWorkBoard } from './work-board.js';
export type {
  BoardAction,
  BoardGroup,
  BoardRefType,
  BoardRow,
  BoardTone,
  BoardUrgency,
  WorkBoard,
  WorkBoardAsk,
  WorkBoardNode,
  WorkBoardSession,
  WorkBoardSources,
  WorkBoardTask,
} from './work-board.js';
