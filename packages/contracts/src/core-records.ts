/**
 * The schemas of what is stored and sent. What an app shows or works out without them has a file of its own: whatever the
 * web app takes from here brings all schemas along.
 */
import { z } from 'zod';
import { AssistantAboutSchema, HappenedSchema } from './assistant.ts';
import { AUTONOMY_LEVELS, PERMISSION_MODES } from './autonomy.ts';
import { COPIED_PARTS, type CopiedHome } from './cloned-install.ts';
import { AskingMachineSchema, SessionWorkspaceRootSchema } from './execution-schemas.ts';
import type { FailedModule } from './module-start-failures.ts';
import { OWN_TURN_KINDS, OWN_TURN_RESULTS } from './unprompted-turn.ts';
import {
  DRIVER_IDS,
  REASONING_EFFORTS,
  type AccountModels,
  type ModelOption,
  type ProgramAccountSettings,
  type ProgramServer,
  type ProgramServerRef,
} from './programs.ts';
import { ToolOutputInfoSchema } from './tool-output.ts';
import { MessagePartSchema } from './transcript.ts';
import { TEXT_FORMATS, type TextFormat, type TypedAnswer } from './answer-validation.ts';
import { COST_KINDS } from './usage.ts';

// ---------------------------------------------------------------------------
// Core Enumerations
// ---------------------------------------------------------------------------

export const DriverIdSchema = z.enum(DRIVER_IDS);

export const PermissionModeSchema = z.enum(PERMISSION_MODES);

export const AutonomyLevelSchema = z.enum(AUTONOMY_LEVELS);

export const RISK_CLASSES = ['read', 'write', 'exec', 'network', 'admin'] as const;
export const RiskClassSchema = z.enum(RISK_CLASSES);
export type RiskClass = z.infer<typeof RiskClassSchema>;

export const MESSAGE_DELIVERY_STATES = ['sent', 'queued', 'streaming', 'cancelled', 'failed'] as const;
export const MessageDeliveryStateSchema = z.enum(MESSAGE_DELIVERY_STATES);
export type MessageDeliveryState = z.infer<typeof MessageDeliveryStateSchema>;

export const APPROVAL_SCOPES = ['once', 'session', 'workspace', 'always'] as const;
export const ApprovalScopeSchema = z.enum(APPROVAL_SCOPES);
export type ApprovalScope = z.infer<typeof ApprovalScopeSchema>;

export const ReasoningEffortSchema = z.enum(REASONING_EFFORTS);
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;

/** The largest file that stands in a message itself. */
export const MAX_ATTACHMENT_BYTES = 16 * 1024 * 1024;
export const MAX_ATTACHMENT_BASE64_CHARS = 24 * 1024 * 1024;

export const AttachmentRecordSchema = z.object({
  id: z.string().min(1).max(256),
  name: z.string().min(1).max(512),
  mimeType: z.string().min(1).max(256),
  sizeBytes: z.number().int().nonnegative(),
  dataBase64: z.string().max(MAX_ATTACHMENT_BASE64_CHARS).optional(),
  /**
   * In place of `dataBase64`, for a file that came in pieces (`session.addFile`): the SHA-256 of its content, under which
   * the service keeps it with the session's files.
   */
  storedAs: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  /** For everybody else the file stands in the message (`dataBase64`): only the service keeps it beside that, under `storedAs`. */
  keptBeside: z.boolean().optional(),
  path: z.string().max(4096).optional(),
  /** A file with the text of an Office document. */
  textPath: z.string().max(4096).optional(),
  /** The attached file itself, when `path` is a picture made of it. */
  originalPath: z.string().max(4096).optional(),
  /** `dataBase64` was too large to come along, see `STREAM_FILES_CHARS`. `session.file` has it. */
  dataLeftOut: z.boolean().optional(),
});
export type AttachmentRecord = z.infer<typeof AttachmentRecordSchema>;

export const TurnUsageSchema = z.object({
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative().optional(),
  cacheWriteTokens: z.number().int().nonnegative().optional(),
  costUsd: z.number().nonnegative().optional(),
  costIs: z.enum(COST_KINDS).optional(),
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
  /** The folder of the assistant. It is no project of the user's: no list shows it, and no chat begins in it by itself. */
  assistant: z.literal(true).optional(),
  /** The user took it off the list. Its chats and what runs in it go on; something new only goes there when it is named, or when no project is on the list. */
  unlisted: z.literal(true).optional(),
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

/** An option of a model and what the user has set it to. */
export const OptionValueSchema = z.object({
  id: z.string().min(1),
  value: z.union([z.string(), z.boolean()]),
});

const OPTION_NAME = { id: z.string().min(1), name: z.string(), description: z.string().optional() };

/** For the model lists that are kept in a file. */
export const ModelOptionSchema: z.ZodType<ModelOption> = z.discriminatedUnion('kind', [
  z.object({
    ...OPTION_NAME,
    kind: z.literal('choice'),
    choices: z.array(z.object({
      id: z.string(),
      name: z.string(),
      description: z.string().optional(),
      isFast: z.boolean().optional(),
      fromLevel: AutonomyLevelSchema.optional(),
    })),
    default: z.string().optional(),
    current: z.string().optional(),
    cap: z.string().optional(),
  }),
  z.object({
    ...OPTION_NAME,
    kind: z.literal('switch'),
    default: z.boolean().optional(),
    current: z.boolean().optional(),
    thinksAt: z.string().optional(),
  }),
]);

export const SessionRecordSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  parentSessionId: z.string().min(1).optional(),
  title: z.string().min(1),
  /** The one chat of the assistant. It has a place of its own above all others, and is in no list of chats. */
  assistant: z.literal(true).optional(),
  /** A reply of the parent started it as an agent; without this mark it is a chat that was forked from the parent. */
  agent: z.literal(true).optional(),
  /** It stands above the others in the list of chats. */
  pinned: z.literal(true).optional(),
  /** It is only in the list of archived chats. */
  archived: z.literal(true).optional(),
  driverId: DriverIdSchema,
  model: z.string().optional(),
  /** What the user has set for the model of an outside program, such as its thinking level. */
  options: z.array(OptionValueSchema).optional(),
  /** The autonomy level it has of its own. Missing while the general one counts. */
  autonomyLevel: AutonomyLevelSchema.optional(),
  /** The same for how much GoodVibes' own agent thinks. */
  reasoningEffort: ReasoningEffortSchema.optional(),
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
  /**
   * The computer of the user's that has this chat, when that is another one: an agent of the assistant works or worked there.
   * The chat is shown and written in from here, and nothing of it is stored here. Its folder is on that computer.
   */
  machine: z.object({
    nodeId: z.string().min(1),
    name: z.string(),
    /** It can't be reached right now. */
    isAway: z.literal(true).optional(),
  }).optional(),
});
export type SessionRecord = z.infer<typeof SessionRecordSchema>;

const ProgramServerRefSchema = z.object({
  driverId: DriverIdSchema,
  name: z.string().min(1),
}) satisfies z.ZodType<ProgramServerRef>;

export const ProgramServerSchema = ProgramServerRefSchema.extend({
  signedIn: z.boolean().optional(),
  leftOut: z.boolean().optional(),
  quiet: z.boolean().optional(),
}) satisfies z.ZodType<ProgramServer>;

export const AccountModelsSchema = z.object({
  own: z.array(z.object({
    id: z.string().trim().min(1).max(200),
    name: z.string().trim().max(200).optional(),
    thinking: z.array(z.string().trim().min(1).max(40)).max(20).readonly().optional(),
  })).readonly().optional(),
  hidden: z.array(z.string().max(300)).readonly().optional(),
  favourites: z.array(z.string().max(300)).readonly().optional(),
  order: z.array(z.string().max(300)).readonly().optional(),
}) satisfies z.ZodType<AccountModels>;

/** The account of an outside program with what the user set for it, without any secret. */
export const ProgramAccountSettingsSchema = z.object({
  driverId: DriverIdSchema,
  acpAgentId: z.string().optional(),
  name: z.string(),
  isOn: z.boolean(),
  projects: z.record(z.string(), z.boolean()).optional(),
  fields: z.record(z.string(), z.string()),
  storedFields: z.array(z.string()).readonly(),
  variables: z.array(z.object({
    name: z.string(),
    isSecret: z.boolean(),
    value: z.string().optional(),
    isStored: z.boolean().optional(),
  })).readonly(),
  models: AccountModelsSchema,
  problem: z.string().optional(),
  canReadAgain: z.boolean().optional(),
  running: z.number().int().nonnegative(),
  revision: z.number().optional(),
}) satisfies z.ZodType<ProgramAccountSettings>;

export const FailedModuleSchema = z.object({
  id: z.string(),
  name: z.string(),
  reason: z.string(),
}) satisfies z.ZodType<FailedModule>;

export const CopiedHomeSchema = z.object({
  running: z.array(z.enum(COPIED_PARTS)).readonly(),
  stopped: z.array(z.enum(COPIED_PARTS)).readonly(),
  isOpen: z.boolean(),
}) satisfies z.ZodType<CopiedHome>;

export const ToolActivitySummarySchema = z.object({
  callId: z.string().min(1),
  toolName: z.string().min(1),
  status: z.enum(['running', 'done', 'error', 'cancelled']),
  label: z.string(),
  detail: z.string().optional(),
  error: z.string().optional(),
  /** How far it is, in one line, while it runs. */
  progress: z.string().optional(),
  /** Since when that has been so, where the time matters. */
  progressSince: z.number().int().optional(),
  startedAt: z.number().int(),
  finishedAt: z.number().int().optional(),
  /** What it gave back, when that was kept; `session.toolOutputs` has the text. */
  output: ToolOutputInfoSchema.optional(),
  /** The row says that this MCP server needs a sign-in. */
  server: ProgramServerRefSchema.optional(),
  /** The page its MCP server has for it; `mcp.apps.ofCall` says what to tell that page. */
  page: z.object({ server: z.string(), uri: z.string() }).optional(),
  /** It goes on while its reply does, which has gone on below a message of the user's since. */
  goesOn: z.literal(true).optional(),
  /** Nobody has cancelled it: GoodVibes ended while it ran, or its agent was paused. */
  isCutOff: z.literal(true).optional(),
});
export type ToolActivitySummary = z.infer<typeof ToolActivitySummarySchema>;

export const OwnTurnReasonSchema = z.object({
  isHeld: z.boolean(),
  causes: z.array(z.object({
    kind: z.enum(OWN_TURN_KINDS),
    result: z.enum(OWN_TURN_RESULTS),
    name: z.string().optional(),
    fullName: z.string().optional(),
    exitCode: z.number().int().optional(),
    callId: z.string().optional(),
  })).min(1),
});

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
  attachments: z.array(AttachmentRecordSchema).optional(),
  /** The order its text, thinking, calls, agents and workflows came in. */
  parts: z.array(MessagePartSchema).optional(),
  /** What the turn used, and the model that wrote it. */
  usage: TurnUsageSchema.optional(),
  model: z.string().optional(),
  /** Why the turn failed. */
  error: z.string().optional(),
  /** The user did not write this: the outside program went on by itself, for this reason. */
  ownTurn: OwnTurnReasonSchema.optional(),
  /** The reply was stopped for the instruction that follows it. */
  isSteered: z.boolean().optional(),
  /** Nobody cancelled it: GoodVibes or the computer it was written on went off, or the chat was paused. */
  isCutOff: z.boolean().optional(),
  /** The chat was shortened for the model: this is what it reads instead of the messages from before. */
  isSummary: z.boolean().optional(),
  /** Written in the program's own app, or in the same chat on another computer, and put here later. It is no new reply. */
  isFromElsewhere: z.boolean().optional(),
  /** No person wrote this: it tells the assistant what has happened. The apps show its `text` as one line. */
  happened: HappenedSchema.optional(),
  /** The assistant wrote this by itself, because of this. It is no reply to a message. */
  unasked: AssistantAboutSchema.optional(),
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
  /** Nobody has stopped it: GoodVibes ended before it did, or it was paused. It can still go on. */
  isCutOff: z.literal(true).optional(),
  /** With those of the agents it started. */
  tools: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative().optional(),
  costIs: z.enum(COST_KINDS).optional(),
  startedAt: z.number().int(),
  finishedAt: z.number().int().optional(),
  /** Its work, when that was asked for: its first reply, which can be written in several messages, and what goes on with that. */
  messages: z.array(MessageRecordSchema).min(1).optional(),
  /** The other computer of the user that it works or worked on, when its session isn't on this one. */
  machine: z.object({
    name: z.string(),
    /** It can't be reached right now, so this is how the agent stood last. */
    isAway: z.literal(true).optional(),
    /** The agent waits for the user, who is asked on a card. */
    asksUser: z.literal(true).optional(),
  }).optional(),
});
export type AgentRunRecord = z.infer<typeof AgentRunRecordSchema>;

export const QueuedMessageRecordSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  content: z.string().min(1),
  attachments: z.array(AttachmentRecordSchema).optional(),
  /** The options it was written with. They count as long as the session keeps this program and model. */
  writtenWith: z.object({
    driverId: DriverIdSchema,
    model: z.string().optional(),
    options: z.array(OptionValueSchema),
  }).optional(),
  /** No message of the user but a turn the outside program began by itself; it waits like one. */
  ownTurn: OwnTurnReasonSchema.optional(),
  /** As on a message. */
  happened: HappenedSchema.optional(),
  /** It takes the place of an earlier message, on a branch of its own that begins after this one, or at the beginning of the chat. */
  beginsBranch: z.object({ after: z.string().min(1).optional() }).optional(),
  position: z.number().int().nonnegative(),
  createdAt: z.number().int(),
});
export type QueuedMessageRecord = z.infer<typeof QueuedMessageRecordSchema>;

export const APPROVAL_DETAIL_KINDS = ['command', 'files', 'input', 'permissions'] as const;
export const ApprovalDetailKindSchema = z.enum(APPROVAL_DETAIL_KINDS);
export type ApprovalDetailKind = z.infer<typeof ApprovalDetailKindSchema>;

export const TypedAnswerSchema: z.ZodType<TypedAnswer> = z.object({
  kind: z.enum(['number', 'integer', ...Object.keys(TEXT_FORMATS) as [TextFormat, ...TextFormat[]]]).optional(),
  least: z.number().optional(),
  most: z.number().optional(),
  above: z.number().optional(),
  below: z.number().optional(),
  multipleOf: z.number().optional(),
  pattern: z.string().optional(),
});

/** A question an external program asks the user. */
export const ApprovalQuestionSchema = z.object({
  header: z.string().optional(),
  question: z.string(),
  options: z.array(z.object({ label: z.string(), description: z.string().optional() })),
  multiSelect: z.boolean().optional(),
  allowText: z.boolean().optional(),
  secret: z.boolean().optional(),
  required: z.boolean().optional(),
  /** The least and greatest number of choices of an answer that is given. */
  minSelections: z.number().int().positive().optional(),
  maxSelections: z.number().int().positive().optional(),
  /** What a typed answer has to be. */
  typed: TypedAnswerSchema.optional(),
});
export type ApprovalQuestion = z.infer<typeof ApprovalQuestionSchema>;

/** The answer to one question: the positions of the chosen options, and typed text. */
export const ApprovalAnswerSchema = z.object({
  options: z.array(z.number().int().nonnegative()),
  text: z.string().optional(),
});
export type ApprovalAnswer = z.infer<typeof ApprovalAnswerSchema>;

/** What a call would change in files, as its card shows it. */
export const ApprovalChangeSchema = z.object({
  /** Unified-diff hunks with real line numbers, as far as those are known. */
  text: z.string(),
  /** The file, when it is only one. Of several each is named in `text`. */
  path: z.string().optional(),
  added: z.number().int().nonnegative(),
  removed: z.number().int().nonnegative(),
  /** How many lines at the end were too many for the card. */
  leftOut: z.number().int().positive().optional(),
});
export type ApprovalChange = z.infer<typeof ApprovalChangeSchema>;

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
  /** Every path it deletes, when they are too many for the summary. */
  deletes: z.array(z.string()).optional(),
  /** What an answer for the session, the workspace or always covers, in a few words. */
  covers: z.string().optional(),
  /** The program that asks, and its subagent if known. */
  askedBy: z.string().optional(),
  /** Why it is asked: the program's own reason, or the rule that has you confirm it. */
  reason: z.string().optional(),
  /** It is asked because no decision model is set up. */
  needsDecisionModel: z.literal(true).optional(),
  /** You can say why you refuse. The agent reads it with the answer, or as your message when its program knows only "allow" and "deny". */
  takesWhy: z.enum(['with-answer', 'as-message']).optional(),
  folder: z.string().optional(),
  /** What `detail` holds. */
  detailKind: ApprovalDetailKindSchema.optional(),
  change: ApprovalChangeSchema.optional(),
  /** The answers that work for this card. */
  scopes: z.array(ApprovalScopeSchema).optional(),
  /** On a resolved record, the scope that was applied. */
  scope: ApprovalScopeSchema.optional(),
  questions: z.array(ApprovalQuestionSchema).optional(),
  status: z.enum(['pending', 'approved', 'denied']),
  decisionReason: z.string().optional(),
  createdAt: z.number().int(),
  resolvedAt: z.number().int().optional(),
  /** Set when it is asked on another machine, which gets the answer. Its chat isn't on this one. */
  elsewhere: AskingMachineSchema.optional(),
});
export type ApprovalRecord = z.infer<typeof ApprovalRecordSchema>;

export const CheckpointRecordSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  turnId: z.string().optional(),
  /** The reply of that turn went on in this message then, below what was written to it. Without it, the turn began. */
  messageId: z.string().optional(),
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
  /** The program has not said yet whether it is signed in. */
  signInUnknown: z.boolean().optional(),
  version: z.string().optional(),
  binaryPath: z.string().optional(),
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
