import { z } from 'zod';

// ---------------------------------------------------------------------------
// Result & Typed Errors
// ---------------------------------------------------------------------------

export type Result<T, E = GoodVibesError> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E };

export function ok<T>(value: T): Result<T, never> {
  return { ok: true, value };
}

export function err<E>(error: E): Result<never, E> {
  return { ok: false, error };
}

export interface GoodVibesError {
  readonly code: string;
  readonly message: string;
  readonly status?: number | undefined;
  readonly retryable?: boolean | undefined;
  readonly details?: Record<string, unknown> | undefined;
}

export function gvError(
  code: string,
  message: string,
  options?: { readonly status?: number; readonly retryable?: boolean; readonly details?: Record<string, unknown> },
): GoodVibesError {
  return {
    code,
    message,
    ...(options?.status !== undefined ? { status: options.status } : {}),
    ...(options?.retryable !== undefined ? { retryable: options.retryable } : {}),
    ...(options?.details !== undefined ? { details: options.details } : {}),
  };
}

// ---------------------------------------------------------------------------
// Core Enumerations
// ---------------------------------------------------------------------------

export const DRIVER_IDS = [
  'native',
  'claude-code',
  'codex',
  'opencode',
  'muse',
  'acp',
  'antigravity',
] as const;

export const DriverIdSchema = z.enum(DRIVER_IDS);
export type DriverId = z.infer<typeof DriverIdSchema>;

export const PERMISSION_MODES = ['ask', 'jev-decides', 'plan', 'just-vibes', 'yolo'] as const;
export const PermissionModeSchema = z.enum(PERMISSION_MODES);
export type PermissionMode = z.infer<typeof PermissionModeSchema>;

/**
 * Unified 6-step Autonomy Slider (`off` -> `low` -> `medium` -> `high` -> `max` -> `yolo`),
 * mirroring reasoning effort UX mapped cleanly onto `PermissionMode`.
 */
export const AUTONOMY_LEVELS = ['off', 'low', 'medium', 'high', 'max', 'yolo'] as const;
export const AutonomyLevelSchema = z.enum(AUTONOMY_LEVELS);
export type AutonomyLevel = z.infer<typeof AutonomyLevelSchema>;

export interface AutonomyLevelSpec {
  readonly level: AutonomyLevel;
  readonly index: number;
  readonly label: string;
  readonly shortLabel: string;
  readonly permissionMode: PermissionMode;
  readonly hitlProfile: 'supervised' | 'assisted' | 'autonomous';
  readonly description: string;
}

export const AUTONOMY_LEVEL_SPECS: readonly AutonomyLevelSpec[] = Object.freeze([
  {
    level: 'off',
    index: 0,
    label: 'Off (Plan only)',
    shortLabel: 'Off',
    permissionMode: 'plan',
    hitlProfile: 'supervised',
    description: 'Read-only inspection and planning only; zero writes or side-effecting exec.',
  },
  {
    level: 'low',
    index: 1,
    label: 'Low',
    shortLabel: 'Low',
    permissionMode: 'ask',
    hitlProfile: 'supervised',
    description: 'High HITL — asks owner before every non-read write, exec, network, or admin action.',
  },
  {
    level: 'medium',
    index: 2,
    label: 'Medium',
    shortLabel: 'Med',
    permissionMode: 'jev-decides',
    hitlProfile: 'assisted',
    description: 'Guided HITL — System One auto-approves safe workspace work and asks on outward/ambiguous/tainted actions.',
  },
  {
    level: 'high',
    index: 3,
    label: 'High',
    shortLabel: 'High',
    permissionMode: 'jev-decides',
    hitlProfile: 'autonomous',
    description: 'Self-driving — System One drives bounded workspace, retries, CI repair, and PR loops; revises snags and defers only hard boundaries.',
  },
  {
    level: 'max',
    index: 4,
    label: 'Max',
    shortLabel: 'Max',
    permissionMode: 'just-vibes',
    hitlProfile: 'autonomous',
    description: 'Maximum workspace velocity — auto-approves workspace writes/exec/network while still gating admin, tainted egress, and hard rails.',
  },
  {
    level: 'yolo',
    index: 5,
    label: 'YOLO!',
    shortLabel: 'YOLO!',
    permissionMode: 'yolo',
    hitlProfile: 'autonomous',
    description: 'Auto-approves everything except the unbreakable hard floor (MODEL_NEVER, catastrophic never-run, product-reach, non-owner).',
  },
]);

export function getAutonomyLevelSpec(level: AutonomyLevel): AutonomyLevelSpec {
  // Fail closed to 'off' (plan-only) on any unrecognized runtime value.
  return AUTONOMY_LEVEL_SPECS.find((s) => s.level === level) ?? AUTONOMY_LEVEL_SPECS[0]!;
}

export function autonomyLevelToPermissionMode(level: AutonomyLevel): PermissionMode {
  return getAutonomyLevelSpec(level).permissionMode;
}

export function permissionModeToAutonomyLevel(
  mode: PermissionMode,
  hitlProfile?: 'supervised' | 'assisted' | 'autonomous' | 'unattended-strict',
): AutonomyLevel {
  switch (mode) {
    case 'plan':
      return 'off';
    case 'ask':
      return 'low';
    case 'jev-decides':
      return hitlProfile === 'autonomous' ? 'high' : 'medium';
    case 'just-vibes':
      return 'max';
    case 'yolo':
      return 'yolo';
    default:
      return 'off';
  }
}

export function parseAutonomyLevel(raw: string): AutonomyLevel | undefined {
  const norm = raw.trim().toLowerCase().replace(/!+$/, '');
  if (norm === 'off' || norm === 'plan' || norm === 'plan-only' || norm === '0') return 'off';
  if (norm === 'low' || norm === 'ask' || norm === '1') return 'low';
  if (norm === 'medium' || norm === 'med' || norm === 'jev-decides' || norm === 'jev' || norm === '2') return 'medium';
  if (norm === 'high' || norm === 'autonomous' || norm === 'auto' || norm === '3') return 'high';
  if (norm === 'max' || norm === 'just-vibes' || norm === '4') return 'max';
  if (norm === 'yolo' || norm === '5') return 'yolo';
  return undefined;
}

export const RISK_CLASSES = ['read', 'write', 'exec', 'network', 'admin'] as const;
export const RiskClassSchema = z.enum(RISK_CLASSES);
export type RiskClass = z.infer<typeof RiskClassSchema>;

export const MESSAGE_DELIVERY_STATES = ['sent', 'queued', 'streaming', 'cancelled', 'failed'] as const;
export const MessageDeliveryStateSchema = z.enum(MESSAGE_DELIVERY_STATES);
export type MessageDeliveryState = z.infer<typeof MessageDeliveryStateSchema>;

export const APPROVAL_SCOPES = ['once', 'session', 'workspace', 'always'] as const;
export const ApprovalScopeSchema = z.enum(APPROVAL_SCOPES);
export type ApprovalScope = z.infer<typeof ApprovalScopeSchema>;

export const REASONING_EFFORTS = ['none', 'low', 'medium', 'high', 'max'] as const;
export const ReasoningEffortSchema = z.enum(REASONING_EFFORTS);
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;

export const MAX_ATTACHMENT_BYTES = 16 * 1024 * 1024;
export const MAX_ATTACHMENT_BASE64_CHARS = 24 * 1024 * 1024;

export const AttachmentRecordSchema = z.object({
  id: z.string().min(1).max(256),
  name: z.string().min(1).max(512),
  mimeType: z.string().min(1).max(256),
  sizeBytes: z.number().int().nonnegative().max(MAX_ATTACHMENT_BYTES),
  dataBase64: z.string().max(MAX_ATTACHMENT_BASE64_CHARS).optional(),
  path: z.string().max(4096).optional(),
});
export type AttachmentRecord = z.infer<typeof AttachmentRecordSchema>;

export const TurnUsageSchema = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative().optional(),
  cacheWriteTokens: z.number().int().nonnegative().optional(),
  costUsd: z.number().nonnegative().optional(),
  model: z.string().optional(),
});
export type TurnUsage = z.infer<typeof TurnUsageSchema>;

// ---------------------------------------------------------------------------
// Domain Records (Materialized Projections)
// ---------------------------------------------------------------------------

export const ProjectRecordSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  path: z.string().min(1),
  defaultBranch: z.string().optional(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type ProjectRecord = z.infer<typeof ProjectRecordSchema>;

export const SessionRecordSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  parentSessionId: z.string().min(1).optional(),
  title: z.string().min(1),
  driverId: DriverIdSchema,
  model: z.string().optional(),
  worktreePath: z.string().optional(),
  branchName: z.string().optional(),
  status: z.enum(['idle', 'running', 'waiting_approval', 'closed']),
  activeTurnId: z.string().nullable(),
  lastUsage: TurnUsageSchema.optional(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type SessionRecord = z.infer<typeof SessionRecordSchema>;

export const ToolActivitySummarySchema = z.object({
  callId: z.string().min(1),
  toolName: z.string().min(1),
  status: z.enum(['running', 'done', 'error', 'cancelled']),
  label: z.string(),
  detail: z.string().optional(),
  error: z.string().optional(),
  startedAt: z.number().int(),
  finishedAt: z.number().int().optional(),
});
export type ToolActivitySummary = z.infer<typeof ToolActivitySummarySchema>;

export const MessageRecordSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  turnId: z.string().optional(),
  role: z.enum(['user', 'assistant', 'system']),
  content: z.string(),
  thinking: z.string().optional(),
  driverId: DriverIdSchema.optional(),
  deliveryState: MessageDeliveryStateSchema,
  tools: z.array(ToolActivitySummarySchema).optional(),
  attachments: z.array(AttachmentRecordSchema).max(32).optional(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type MessageRecord = z.infer<typeof MessageRecordSchema>;

export const QueuedMessageRecordSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  content: z.string().min(1),
  attachments: z.array(AttachmentRecordSchema).max(32).optional(),
  position: z.number().int().nonnegative(),
  createdAt: z.number().int(),
});
export type QueuedMessageRecord = z.infer<typeof QueuedMessageRecordSchema>;

export const ApprovalRecordSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  turnId: z.string().min(1),
  callId: z.string().min(1),
  toolName: z.string().min(1),
  riskClass: RiskClassSchema,
  summary: z.string().min(1),
  detail: z.string().optional(),
  status: z.enum(['pending', 'approved', 'denied']),
  decisionReason: z.string().optional(),
  createdAt: z.number().int(),
  resolvedAt: z.number().int().optional(),
});
export type ApprovalRecord = z.infer<typeof ApprovalRecordSchema>;

export const CheckpointRecordSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  turnId: z.string().optional(),
  refName: z.string().min(1),
  commitSha: z.string().min(1),
  label: z.string(),
  createdAt: z.number().int(),
});
export type CheckpointRecord = z.infer<typeof CheckpointRecordSchema>;

export const FleetNodeRecordSchema = z.object({
  id: z.string().min(1),
  parentId: z.string().optional(),
  sessionId: z.string().optional(),
  kind: z.enum(['session', 'subagent', 'external-harness', 'background-service']),
  driverId: DriverIdSchema.optional(),
  label: z.string().min(1),
  status: z.enum(['running', 'idle', 'waiting', 'done', 'error']),
  isBackgroundService: z.boolean(),
  updatedAt: z.number().int(),
});
export type FleetNodeRecord = z.infer<typeof FleetNodeRecordSchema>;

export const PreviewTargetRecordSchema = z.object({
  id: z.string().min(1).max(256),
  projectId: z.string().min(1).max(256),
  port: z.number().int().min(1).max(65535),
  url: z
    .string()
    .url()
    .max(2048)
    .refine(
      (raw) => {
        try {
          const parsed = new URL(raw);
          return parsed.protocol === 'http:' || parsed.protocol === 'https:';
        } catch {
          return false;
        }
      },
      { message: 'Preview URL must use http:// or https://' },
    ),
  title: z.string().max(1024),
  alive: z.boolean(),
  detectedAt: z.number().int(),
});
export type PreviewTargetRecord = z.infer<typeof PreviewTargetRecordSchema>;

export const DriverStatusRecordSchema = z.object({
  id: DriverIdSchema,
  displayName: z.string(),
  installed: z.boolean(),
  authenticated: z.boolean(),
  version: z.string().optional(),
  binaryPath: z.string().optional(),
  e2eTestingPaused: z.boolean().optional(),
  testingNote: z.string().optional(),
  models: z.array(z.string()),
  capabilities: z.object({
    streaming: z.boolean(),
    tools: z.boolean(),
    steer: z.boolean(),
    rollback: z.boolean(),
    usageProbe: z.boolean(),
  }),
});
export type DriverStatusRecord = z.infer<typeof DriverStatusRecordSchema>;

// ---------------------------------------------------------------------------
// Single Canonical Event Protocol (Cursor-Resumable Delta Stream)
// ---------------------------------------------------------------------------

export const SessionEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('project.upserted'), project: ProjectRecordSchema }),
  z.object({ type: z.literal('project.deleted'), projectId: z.string() }),
  z.object({ type: z.literal('session.created'), session: SessionRecordSchema }),
  z.object({ type: z.literal('session.updated'), session: SessionRecordSchema }),
  z.object({ type: z.literal('session.deleted'), sessionId: z.string() }),
  z.object({
    type: z.literal('session.rewound'),
    sessionId: z.string(),
    upToMessageId: z.string().optional(),
    clearAll: z.boolean().optional(),
    removedCount: z.number().int().nonnegative(),
  }),
  z.object({ type: z.literal('message.upserted'), message: MessageRecordSchema }),
  z.object({ type: z.literal('queue.enqueued'), item: QueuedMessageRecordSchema }),
  z.object({ type: z.literal('queue.edited'), sessionId: z.string(), itemId: z.string(), content: z.string() }),
  z.object({ type: z.literal('queue.deleted'), sessionId: z.string(), itemId: z.string() }),
  z.object({ type: z.literal('queue.dequeued'), sessionId: z.string(), itemId: z.string(), turnId: z.string() }),
  z.object({
    type: z.literal('turn.started'),
    sessionId: z.string(),
    turnId: z.string(),
    userMessageId: z.string(),
    assistantMessageId: z.string(),
    driverId: DriverIdSchema,
  }),
  z.object({
    type: z.literal('turn.delta'),
    sessionId: z.string(),
    turnId: z.string(),
    assistantMessageId: z.string(),
    delta: z.string(),
    offset: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal('turn.thinking_delta'),
    sessionId: z.string(),
    turnId: z.string(),
    assistantMessageId: z.string(),
    delta: z.string(),
    offset: z.number().int().nonnegative().optional(),
  }),
  z.object({
    type: z.literal('turn.delta_ack'),
    sessionId: z.string(),
    turnId: z.string(),
    assistantMessageId: z.string(),
    deltaKind: z.enum(['text', 'thinking']),
    offset: z.number().int().nonnegative(),
    length: z.number().int().nonnegative(),
  }),
  z.object({
    type: z.literal('turn.usage'),
    sessionId: z.string(),
    turnId: z.string(),
    usage: TurnUsageSchema,
  }),
  z.object({
    type: z.literal('turn.tool_call'),
    sessionId: z.string(),
    turnId: z.string(),
    tool: ToolActivitySummarySchema,
  }),
  z.object({
    type: z.literal('turn.tool_result'),
    sessionId: z.string(),
    turnId: z.string(),
    callId: z.string(),
    status: z.enum(['done', 'error', 'cancelled']),
    detail: z.string().optional(),
    error: z.string().optional(),
    finishedAt: z.number().int(),
  }),
  z.object({
    type: z.literal('turn.completed'),
    sessionId: z.string(),
    turnId: z.string(),
    assistantMessageId: z.string(),
    content: z.string(),
  }),
  z.object({
    type: z.literal('turn.cancelled'),
    sessionId: z.string(),
    turnId: z.string(),
    assistantMessageId: z.string(),
    partialContent: z.string(),
  }),
  z.object({
    type: z.literal('turn.failed'),
    sessionId: z.string(),
    turnId: z.string(),
    assistantMessageId: z.string(),
    error: z.string(),
  }),
  z.object({ type: z.literal('approval.requested'), approval: ApprovalRecordSchema }),
  z.object({ type: z.literal('approval.resolved'), approval: ApprovalRecordSchema }),
  z.object({ type: z.literal('checkpoint.created'), checkpoint: CheckpointRecordSchema }),
  z.object({ type: z.literal('fleet.upserted'), node: FleetNodeRecordSchema }),
  z.object({ type: z.literal('fleet.removed'), nodeId: z.string() }),
  z.object({ type: z.literal('preview.updated'), targets: z.array(PreviewTargetRecordSchema) }),
  z.object({ type: z.literal('pty.output'), ptyId: z.string(), chunk: z.string(), offset: z.number().int().nonnegative().optional() }),
  z.object({ type: z.literal('pty.exited'), ptyId: z.string(), exitCode: z.number().int() }),
  z.object({
    type: z.literal('settings.updated'),
    permissionMode: PermissionModeSchema,
    autonomyLevel: AutonomyLevelSchema.optional(),
    defaultDriver: DriverIdSchema,
    providerDrivers: z.record(z.string(), DriverIdSchema),
  }),
]);
export type SessionEvent = z.infer<typeof SessionEventSchema>;

export const EventEnvelopeSchema = z.object({
  seq: z.number().int().nonnegative(),
  eventId: z.string().min(1),
  ts: z.number().int(),
  sessionId: z.string().optional(),
  event: SessionEventSchema,
});
export type EventEnvelope = z.infer<typeof EventEnvelopeSchema>;

// ---------------------------------------------------------------------------
// Shell Snapshot & WebSocket Wire Frames
// ---------------------------------------------------------------------------

export const ShellSnapshotSchema = z.object({
  cursor: z.number().int().nonnegative(),
  permissionMode: PermissionModeSchema,
  autonomyLevel: AutonomyLevelSchema.optional(),
  defaultDriver: DriverIdSchema,
  providerDrivers: z.record(z.string(), DriverIdSchema),
  drivers: z.array(DriverStatusRecordSchema),
  projects: z.array(ProjectRecordSchema),
  sessions: z.array(SessionRecordSchema),
  approvals: z.array(ApprovalRecordSchema),
  fleet: z.array(FleetNodeRecordSchema),
  previews: z.array(PreviewTargetRecordSchema),
});
export type ShellSnapshot = z.infer<typeof ShellSnapshotSchema>;

export const SessionDetailSnapshotSchema = z.object({
  cursor: z.number().int().nonnegative(),
  session: SessionRecordSchema,
  messages: z.array(MessageRecordSchema),
  queued: z.array(QueuedMessageRecordSchema),
  checkpoints: z.array(CheckpointRecordSchema),
});
export type SessionDetailSnapshot = z.infer<typeof SessionDetailSnapshotSchema>;

export const EVENT_DOMAINS = [
  'session',
  'turn',
  'tools',
  'approval',
  'queue',
  'fleet',
  'checkpoint',
  'preview',
  'pty',
  'settings',
  'module',
  'driver',
  'project',
] as const;
export const EventDomainSchema = z.enum(EVENT_DOMAINS);
export type EventDomain = z.infer<typeof EventDomainSchema>;

/** Render-grade session domains: always includes `tools` alongside `turn`/`approval`/`queue`/`session` so tool cards are never silently dropped. */
export const RENDER_GRADE_SESSION_DOMAINS: readonly EventDomain[] = [
  'session',
  'turn',
  'tools',
  'approval',
  'queue',
];

export function getEventDomain(event: SessionEvent): EventDomain {
  switch (event.type) {
    case 'project.upserted':
    case 'project.deleted':
      return 'project';
    case 'session.created':
    case 'session.updated':
    case 'session.deleted':
    case 'session.rewound':
    case 'message.upserted':
      return 'session';
    case 'queue.enqueued':
    case 'queue.edited':
    case 'queue.deleted':
    case 'queue.dequeued':
      return 'queue';
    case 'turn.tool_call':
    case 'turn.tool_result':
      return 'tools';
    case 'turn.started':
    case 'turn.delta':
    case 'turn.thinking_delta':
    case 'turn.delta_ack':
    case 'turn.usage':
    case 'turn.completed':
    case 'turn.cancelled':
    case 'turn.failed':
      return 'turn';
    case 'approval.requested':
    case 'approval.resolved':
      return 'approval';
    case 'checkpoint.created':
      return 'checkpoint';
    case 'fleet.upserted':
    case 'fleet.removed':
      return 'fleet';
    case 'preview.updated':
      return 'preview';
    case 'pty.output':
    case 'pty.exited':
      return 'pty';
    case 'settings.updated':
      return 'settings';
    default:
      return 'session';
  }
}

export const WEBSOCKET_CHUNK_CHARS = 64 * 1024;
export const WEBSOCKET_MAX_MESSAGE_CHARS = 64 * 1024 * 1024;

export const WEBSOCKET_MAX_CHUNKS = Math.ceil(WEBSOCKET_MAX_MESSAGE_CHARS / WEBSOCKET_CHUNK_CHARS);

export const WsChunkFrameSchema = z.object({
  type: z.literal('chunk'),
  id: z.string().min(1).max(256),
  index: z.number().int().nonnegative().max(WEBSOCKET_MAX_CHUNKS),
  final: z.boolean(),
  data: z.string().max(WEBSOCKET_CHUNK_CHARS),
});
export type WsChunkFrame = z.infer<typeof WsChunkFrameSchema>;

export const WsClientFrameSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('rpc.request'),
    requestId: z.string().min(1).max(256),
    method: z.string().min(1).max(256),
    params: z.unknown().optional(),
    idempotencyKey: z.string().max(256).optional(),
    stepUpAssertion: z.string().max(4096).optional(),
  }),
  z.object({
    kind: z.literal('subscribe'),
    sinceSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    sessionId: z.string().max(256).optional(),
    domains: z.array(EventDomainSchema).max(EVENT_DOMAINS.length).optional(),
  }),
  z.object({
    kind: z.literal('unsubscribe'),
    sessionId: z.string().max(256).optional(),
  }),
  z.object({ kind: z.literal('ping'), ts: z.number().int() }),
]);
export type WsClientFrame = z.infer<typeof WsClientFrameSchema>;

export const WsServerFrameSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('rpc.response'),
    requestId: z.string().min(1),
    ok: z.boolean(),
    result: z.unknown().optional(),
    error: z
      .object({
        code: z.string(),
        message: z.string(),
        status: z.number().int().optional(),
        retryable: z.boolean().optional(),
        refusalCode: z.string().optional(),
        nextAction: z.string().optional(),
        next: z.array(z.string()).readonly().optional(),
      })
      .optional(),
  }),
  z.object({ kind: z.literal('event'), envelope: EventEnvelopeSchema }),
  z.object({ kind: z.literal('snapshot'), snapshot: ShellSnapshotSchema }),
  z.object({ kind: z.literal('gap'), expectedSeq: z.number().int(), currentSeq: z.number().int() }),
  z.object({ kind: z.literal('pong'), ts: z.number().int() }),
  z.object({ kind: z.literal('error'), code: z.string(), message: z.string() }),
]);
export type WsServerFrame = z.infer<typeof WsServerFrameSchema>;

// ---------------------------------------------------------------------------
// Declarative Module Registry Contract (`defineModule`)
// ---------------------------------------------------------------------------

export const RPC_EXPOSURES = ['ui', 'agent', 'internal', 'webhook', 'admin'] as const;
export const RpcExposureSchema = z.enum(RPC_EXPOSURES);
export type RpcExposure = z.infer<typeof RpcExposureSchema>;

export const RPC_AUTH_ACCESS_LEVELS = ['owner-only', 'admin', 'scoped'] as const;
export const RpcAuthAccessSchema = z.enum(RPC_AUTH_ACCESS_LEVELS);
export type RpcAuthAccess = z.infer<typeof RpcAuthAccessSchema>;

export const RPC_SESSION_SCOPE_MODES = ['required', 'filtered', 'forbidden'] as const;
export const RpcSessionScopeModeSchema = z.enum(RPC_SESSION_SCOPE_MODES);
export type RpcSessionScopeMode = z.infer<typeof RpcSessionScopeModeSchema>;

export const RPC_STEP_UP_MODES = ['never', 'relay', 'always'] as const;
export const RpcStepUpModeSchema = z.enum(RPC_STEP_UP_MODES);
export type RpcStepUpMode = z.infer<typeof RpcStepUpModeSchema>;

export interface RpcAuthPolicy {
  readonly access: RpcAuthAccess;
  readonly requiredScopes?: readonly string[] | undefined;
  readonly peerAllowed?: boolean | undefined;
  readonly sessionScoped?: RpcSessionScopeMode | undefined;
  readonly stepUp?: RpcStepUpMode | undefined;
}

export interface RpcMethodRegistration<TInput = unknown, TOutput = unknown> {
  readonly method: string;
  readonly riskClass: RiskClass;
  readonly exposure?: RpcExposure | undefined;
  readonly authPolicy?: RpcAuthPolicy | undefined;
  readonly description: string;
  readonly inputSchema: z.ZodType<TInput>;
  readonly handler: (input: TInput) => Promise<TOutput> | TOutput;
}

export interface ModuleManifest {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly kind: 'core' | 'driver' | 'tool-pack' | 'vcs' | 'forge' | 'channel' | 'plugin';
  readonly description: string;
  readonly capabilities: readonly string[];
}

export interface ModuleToolRegistration {
  readonly name: string;
  readonly description: string;
  readonly riskClass: RiskClass;
  readonly inputSchema: z.ZodTypeAny;
  readonly activityLabel?: ((input: unknown) => string) | undefined;
  readonly execute: (
    input: unknown,
    ctx: {
      readonly cwd: string;
      readonly workspaceRoot: string;
      readonly sessionId: string;
      readonly signal?: AbortSignal | undefined;
    },
  ) => Promise<{ readonly output: string; readonly isError?: boolean; readonly detail?: string }>;
}

export interface ModuleEventFilter {
  readonly domains?: readonly EventDomain[] | undefined;
  readonly sessionId?: string | undefined;
}

export const OUTBOX_REPLAY_CLASSES = ['replay_safe', 'process_bound'] as const;
export const OutboxReplayClassSchema = z.enum(OUTBOX_REPLAY_CLASSES);
export type OutboxReplayClass = z.infer<typeof OutboxReplayClassSchema>;

export interface ModuleOutboxHandlerOptions {
  readonly replayClass?: OutboxReplayClass | undefined;
}

export type ModuleOutboxHandler = (payload: unknown) => Promise<void>;

export const MODULE_HTTP_METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'] as const;
export const ModuleHttpMethodSchema = z.enum(MODULE_HTTP_METHODS);
export type ModuleHttpMethod = z.infer<typeof ModuleHttpMethodSchema>;

export const MODULE_HTTP_AUTH_MODES = ['owner', 'device', 'public'] as const;
export const ModuleHttpAuthModeSchema = z.enum(MODULE_HTTP_AUTH_MODES);
export type ModuleHttpAuthMode = z.infer<typeof ModuleHttpAuthModeSchema>;

export interface ModuleHttpRequest {
  readonly method: ModuleHttpMethod;
  readonly path: string;
  readonly query?: Readonly<Record<string, string>> | undefined;
  readonly params?: Readonly<Record<string, string>> | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly body?: unknown;
  readonly rawBody?: string | undefined;
  readonly principal?: string | undefined;
}

export interface ModuleHttpResponse {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly body?: unknown;
}

/** Strict lowercase scope identifier pattern for module HTTP routes (e.g. `session:read`, `session:write`, `admin`). */
export const MODULE_HTTP_SCOPE_PATTERN = /^[a-z][a-z0-9:_-]{0,63}$/;

export interface ModuleHttpRouteRegistration {
  readonly method: ModuleHttpMethod;
  readonly path: string;
  readonly auth?: ModuleHttpAuthMode | undefined;
  readonly requiredScopes?: readonly string[] | undefined;
  readonly description?: string | undefined;
  readonly handler: (req: ModuleHttpRequest) => Promise<ModuleHttpResponse> | ModuleHttpResponse;
}

/** Strict SQLite identifier pattern for module storage suffixes and sanitized module IDs. */
export const MODULE_STORAGE_IDENTIFIER_PATTERN = /^[a-z][a-z0-9_]{0,47}$/;

/** Strict SQLite table name pattern for owned module tables (`mod_*`). */
export const MODULE_STORAGE_TABLE_PATTERN = /^mod_[a-z][a-z0-9_]{0,60}$/;

export interface ModuleMigrationSpec {
  readonly version: number;
  readonly name: string;
  readonly upSql: string;
}

export interface ModuleStorageNamespace {
  readonly moduleId: string;
  readonly tablePrefix: string;
  readonly tableName: (suffix: string) => string;
  readonly ownedTables: () => readonly string[];
  readonly registerOwnedTables: (tables: readonly string[]) => readonly string[];
}

export interface ModuleOutboxEnqueueOptions {
  readonly sessionId?: string | undefined;
  readonly replayClass?: OutboxReplayClass | undefined;
  readonly maxAttempts?: number | undefined;
  readonly idempotencyKey?: string | undefined;
}

export interface ModuleContext {
  readonly registerRpc: <TInput, TOutput>(reg: RpcMethodRegistration<TInput, TOutput>) => void;
  readonly registerTool?: ((tool: ModuleToolRegistration) => void) | undefined;
  readonly publishEvent: (event: SessionEvent, sessionId?: string) => EventEnvelope;
  readonly subscribeEvents?: ((
    handler: (envelope: EventEnvelope) => void,
    filter?: ModuleEventFilter,
  ) => () => void) | undefined;
  readonly registerOutboxHandler?: ((
    kind: string,
    handler: ModuleOutboxHandler,
    opts?: ModuleOutboxHandlerOptions,
  ) => void) | undefined;
  readonly enqueueOutbox?: ((
    kind: string,
    payload: Readonly<Record<string, unknown>>,
    idempotencyKeyOrOpts?: string | ModuleOutboxEnqueueOptions,
  ) => string) | undefined;
  readonly registerHttpRoute?: ((route: ModuleHttpRouteRegistration) => void) | undefined;
  readonly getStorageNamespace?: (() => ModuleStorageNamespace) | undefined;
}

export interface GoodVibesModule {
  readonly manifest: ModuleManifest;
  readonly setup: (ctx: ModuleContext) => Promise<void> | void;
  readonly dispose?: () => Promise<void> | void;
}

export function defineModule(mod: GoodVibesModule): GoodVibesModule {
  return Object.freeze(mod);
}

/**
 * Safely calls `.unref()` on a Node/Bun timer handle without requiring
 * `as unknown as { unref?: () => void }` double-casts across cross-runtime code.
 */
export function unrefTimer(timer: unknown): void {
  if (
    typeof timer === 'object' &&
    timer !== null &&
    'unref' in timer &&
    typeof timer.unref === 'function'
  ) {
    timer.unref();
  }
}

export * from './module-ddl.ts';
