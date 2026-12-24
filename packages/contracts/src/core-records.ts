import { z } from 'zod';
import { SessionWorkspaceRootSchema } from './execution-schemas.ts';
import { ToolOutputInfoSchema } from './tool-output.ts';
import { MessagePartSchema } from './transcript.ts';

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
    description: 'The decision model runs what it is sure about and asks you about the rest. Without a model it acts like Max.',
  },
  {
    level: 'high',
    index: 3,
    label: 'High',
    shortLabel: 'High',
    permissionMode: 'jev-decides',
    hitlProfile: 'autonomous',
    description: 'The decision model decides alone and asks you only about extremely serious damage that cannot be undone. Without a model it acts like Max.',
  },
  {
    level: 'max',
    index: 4,
    label: 'Max',
    shortLabel: 'Max',
    permissionMode: 'just-vibes',
    hitlProfile: 'autonomous',
    description: 'Runs everything without asking, except what is never run, such as wiping the system, and what your own rules refuse.',
  },
  {
    level: 'yolo',
    index: 5,
    label: 'YOLO!',
    shortLabel: 'YOLO!',
    permissionMode: 'yolo',
    hitlProfile: 'autonomous',
    description: 'Like Max, and it also skips your saved deny rules. What is never run stays refused.',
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

/** Where something was made or started. Each of the three says which project that is. */
export const StartedFromSchema = z.object({
  projectId: z.string().trim().min(1).max(256).optional(),
  sessionId: z.string().trim().min(1).max(256).optional(),
  cwd: z.string().trim().min(1).max(4_096).optional(),
});
export type StartedFrom = z.infer<typeof StartedFromSchema>;

/**
 * Gives the project of something started there, or none when there is no project at all.
 * Without a hint it is the project worked in last. A folder outside every project is an error.
 */
export type ProjectResolver = (from: StartedFrom) => string | undefined;

/** Ends the message about a folder outside every project, so that the command line can make a project of it and go on. */
export const FOLDER_WITHOUT_PROJECT = 'is not a project yet';

/** The project asked for by name, or else the one found by where the thing is made or started. */
export function projectAskedOrFrom(
  resolveProject: ProjectResolver | undefined,
  askedProjectId: string | undefined,
  from: StartedFrom | undefined,
): string | undefined {
  if (!resolveProject) return askedProjectId;
  return resolveProject(askedProjectId ? { projectId: askedProjectId } : (from ?? {}));
}

export const SessionRecordSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  parentSessionId: z.string().min(1).optional(),
  title: z.string().min(1),
  driverId: DriverIdSchema,
  model: z.string().optional(),
  worktreePath: z.string().optional(),
  branchName: z.string().optional(),
  workspaceRoots: z.array(SessionWorkspaceRootSchema).optional(),
  activeLeafId: z.string().min(1).optional(),
  originNodeId: z.string().min(1).optional(),
  leaseFencingToken: z.number().int().nonnegative().optional(),
  status: z.enum(['idle', 'running', 'waiting_approval', 'suspended', 'closed']),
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
  /** What it gave back, when that was kept; `session.toolOutputs` has the text. */
  output: ToolOutputInfoSchema.optional(),
});
export type ToolActivitySummary= z.infer<typeof ToolActivitySummarySchema>;

export const MessageRecordSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  turnId: z.string().optional(),
  parentId: z.string().min(1).optional(),
  branchId: z.string().min(1).optional(),
  role: z.enum(['user', 'assistant', 'system']),
  content: z.string(),
  thinking: z.string().optional(),
  driverId: DriverIdSchema.optional(),
  deliveryState: MessageDeliveryStateSchema,
  tools: z.array(ToolActivitySummarySchema).optional(),
  attachments: z.array(AttachmentRecordSchema).max(32).optional(),
  /** The order its text, thinking, calls, agents and workflows came in. */
  parts: z.array(MessagePartSchema).optional(),
  /** What the turn used, and the model that wrote it. */
  usage: TurnUsageSchema.optional(),
  model: z.string().optional(),
  /** Why the turn failed. */
  error: z.string().optional(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type MessageRecord = z.infer<typeof MessageRecordSchema>;

/** An agent, or a workflow step, that worked in a session of its own on behalf of another. */
export const AgentRunRecordSchema = z.object({
  sessionId: z.string().min(1),
  title: z.string(),
  /** What it was asked to do. */
  task: z.string().optional(),
  status: z.enum(['running', 'completed', 'failed', 'cancelled']),
  /** With those of the agents it started. */
  tools: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative().optional(),
  startedAt: z.number().int(),
  finishedAt: z.number().int().optional(),
  /** Its work, when that was asked for. */
  message: MessageRecordSchema.optional(),
});
export type AgentRunRecord = z.infer<typeof AgentRunRecordSchema>;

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
  networkIsolated: z.boolean().optional(),
  networkIsolationUnavailable: z.boolean().optional(),
  detectedDestinations: z.array(z.string()).optional(),
  /** What an answer for the session, the workspace or always covers, in a few words. */
  covers: z.string().optional(),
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
  groupId: z.string().min(1).optional(),
  repoPath: z.string().min(1).optional(),
  projectId: z.string().min(1).optional(),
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
  hostNodeId: z.string().min(1).optional(),
  remoteSessionId: z.string().min(1).optional(),
  fencingToken: z.number().int().nonnegative().optional(),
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
