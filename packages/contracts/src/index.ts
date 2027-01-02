import { z } from 'zod';
import {
  AgentRunRecordSchema,
  ApprovalRecordSchema,
  AttachmentRecordSchema,
  AutonomyLevelSchema,
  CheckpointRecordSchema,
  CopiedHomeSchema,
  DriverIdSchema,
  DriverStatusRecordSchema,
  FailedModuleSchema,
  FleetNodeRecordSchema,
  MessageRecordSchema,
  PermissionModeSchema,
  PreviewTargetRecordSchema,
  ProgramAccountSettingsSchema,
  ProgramServerSchema,
  ProjectRecordSchema,
  QueuedMessageRecordSchema,
  ReasoningEffortSchema,
  SessionRecordSchema,
  ToolActivitySummarySchema,
  TurnUsageSchema,
  type MessageRecord,
  type RiskClass,
} from './core-records.ts';
import {
  RoomAgentMentionedEventSchema,
  RoomCreatedEventSchema,
  RoomMessageEventSchema,
  RoomParticipantUpdatedEventSchema,
} from './handoff-and-rooms.ts';
import {
  OneUseSecretPromptRecordSchema,
  SecretPromptRequestedEventSchema,
  SecretPromptResolvedEventSchema,
  SignalDeliveredEventSchema,
  TurnResumedEventSchema,
  TurnSuspendedEventSchema,
} from './execution-schemas.ts';
import { ChangingListSchema, type ChangingList } from './live-lists.ts';
import type { LimitedRights } from './restricted-connection.ts';
import { ToolOutputInfoSchema, type ToolOutput } from './tool-output.ts';
import { ReplyDivisionSchema, SessionNoteSchema, WorkflowRunViewSchema } from './transcript.ts';

export * from './agent-models.ts';
export * from './approval-questions.ts';
export * from './asked-form.ts';
export * from './assistant.ts';
export * from './replicated-list.ts';
export * from './autonomy.ts';
export * from './branch-names.ts';
export * from './field-level-merge.ts';
export * from './listed-projects.ts';
export * from './live-lists.ts';
export * from './chat-state.ts';
export * from './code-fence.ts';
export * from './command-line.ts';
export * from './command-sandbox.ts';
export * from './connections.ts';
export * from './cloned-install.ts';
export * from './decision-model.ts';
export * from './device-removed.ts';
export * from './provider-error-text.ts';
export * from './module-start-failures.ts';
export * from './fleet-nodes.ts';
export * from './forge-repositories.ts';
export * from './hook-runs.ts';
export * from './key-availability.ts';
export * from './agent-device-grants.ts';
export * from './restricted-connection.ts';
export type * from './pinned-models.ts';
export * from './plugin-log.ts';
export * from './programs.ts';
export * from './provider-cache.ts';
export * from './provider-settings.ts';
export * from './schedules.ts';
export * from './server-address.ts';
export * from './skill-calls.ts';
export * from './triggers.ts';
export * from './program-conversations.ts';
export * from './updates.ts';
export * from './purchases.ts';
export * from './usage.ts';
export * from './workflow-deleting.ts';
export * from './worktrees.ts';
export * from './core-records.ts';
export { compareLines } from './compare-lines.ts';
export * from './tool-output.ts';
export * from './answer-validation.ts';
export * from './paged-list.ts';
export * from './panel-table.ts';
export * from './plugin-screen.ts';
export * from './plugin-states.ts';
export * from './plugin-source.ts';
export * from './plugin-trust.ts';
export * from './pasted-secret.ts';
export * from './chunked-rpc.ts';
export * from './tool-call-files.ts';
export * from './pdf-question.ts';
export type * from './commits.ts';
export * from './branch-path.ts';
export * from './mentions.ts';
export * from './message-files.ts';
export * from './message-parts.ts';
export * from './room-skip-reason.ts';
export * from './running-steps.ts';
export * from './unique-names.ts';
export * from './owner-profile.ts';
export * from './unprompted-turn.ts';
export * from './fleet-rows.ts';
export * from './recordings.ts';
export * from './search-text.ts';
export * from './speech-language.ts';
export * from './speech-segments.ts';
export * from './speech-voices.ts';
export * from './speech-servers.ts';
export * from './voice-settings.ts';
export * from './spoken-calls.ts';
export * from './spoken-text.ts';
export * from './stored-credentials.ts';
export * from './text-truncation.ts';
export * from './text-hash.ts';
export * from './character-sets.ts';
export * from './file-size.ts';
export * from './file-text.ts';
export * from './mail-segments.ts';
export * from './service-credentials.ts';
export {
  assertAddresses,
  readEntered,
  savedServerAddress,
  signInFor,
  usableKey,
  type EnteredKey,
  type EnteredKeys,
} from './key-servers.ts';
export { homeAssistantSignIn } from './home-assistant-sign-in.ts';
export * from './acting-chat.ts';
export type * from './mcp-pages.ts';
export { clockFormat, DATE_LANGUAGE } from './date-language.ts';
export * from './time-zone.ts';
export * from './transcript.ts';
export * from './handoff-and-rooms.ts';
export * from './execution-schemas.ts';
export * from './unref-timer.ts';

// ---------------------------------------------------------------------------
// Wire Protocol Version & Non-Breaking Compatibility Handshake
// ---------------------------------------------------------------------------

/** Current wire protocol major version spoken by GoodVibes v4 daemons and clients. */
export const PROTOCOL_VERSION = 1;

/** Minimum client/daemon protocol major version compatible with this release. */
export const MIN_COMPATIBLE_PROTOCOL_VERSION = 1;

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

// ---------------------------------------------------------------------------
// Single Canonical Event Protocol (Cursor-Resumable Delta Stream)
// ---------------------------------------------------------------------------

/** What the program expects the user to say after a reply. It is not stored, and holds until the next message. */
export const NextMessageSuggestionSchema = z.object({
  /** The reply it follows. */
  messageId: z.string(),
  /** Empty when the program has taken it back. */
  text: z.string(),
});
export type NextMessageSuggestion = z.infer<typeof NextMessageSuggestionSchema>;

/** What the outside program of a session does beside its reply. It is not stored. */
export const ProgramActivitySchema = z.object({
  /** The user has pressed Stop and the program has not ended yet. Another Stop ends it at once. */
  isStopping: z.boolean(),
  /** What it goes on with after its reply, until that is done. */
  background: z.object({
    /** The program's name. */
    program: z.string(),
    /** The names of that work; none when the program does not give any. */
    work: z.array(z.string()),
  }).optional(),
  /** What a Stop or Pause of an agent on another machine has come to there, in words to show. */
  elsewhere: z.string().optional(),
});
export type ProgramActivity = z.infer<typeof ProgramActivitySchema>;

export const SessionEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('project.upserted'), project: ProjectRecordSchema }),
  /**
   * `agent` when a reply of the parent session started it; forks and branches have a parent too. `isAside` when it stands
   * in no reply there: the assistant looks at something by itself.
   */
  z.object({ type: z.literal('session.created'), session: SessionRecordSchema, agent: z.boolean().optional(), isAside: z.literal(true).optional() }),
  /**
   * `branchSwitched` when other messages are shown from now on: those of another branch of its tree, or, with `isShortened`,
   * the ones that are left after the chat was made shorter, or all of them again. `leftProjectId` is the project it was in
   * until now, when it was moved to another one.
   */
  z.object({
    type: z.literal('session.updated'),
    session: SessionRecordSchema,
    branchSwitched: z.literal(true).optional(),
    isShortened: z.boolean().optional(),
    leftProjectId: z.string().optional(),
  }),
  z.object({ type: z.literal('session.deleted'), sessionId: z.string() }),
  z.object({
    type: z.literal('session.rewound'),
    sessionId: z.string(),
    upToMessageId: z.string().optional(),
    /** All that the chat showed. With `activeLeafId` it has other beginnings, which stay. */
    clearAll: z.boolean().optional(),
    removedCount: z.number().int().nonnegative(),
    /** The marked place in a session with branches from now on. */
    activeLeafId: z.string().optional(),
    /** The chat went back nowhere: a reply only ends above the message that it had begun last and wrote nothing in. */
    isOfReply: z.literal(true).optional(),
  }),
  z.object({ type: z.literal('message.upserted'), message: MessageRecordSchema }),
  /** A reply that has said nothing yet goes below what was written since it began: `parentId` is the last of that. */
  z.object({
    type: z.literal('message.moved'),
    sessionId: z.string(),
    messageId: z.string(),
    parentId: z.string(),
    at: z.number().int(),
  }),
  z.object({ type: z.literal('session.noted'), note: SessionNoteSchema }),
  z.object({ type: z.literal('session.suggested'), sessionId: z.string(), suggestion: NextMessageSuggestionSchema }),
  z.object({ type: z.literal('session.activity'), sessionId: z.string(), activity: ProgramActivitySchema }),
  z.object({ type: z.literal('queue.enqueued'), item: QueuedMessageRecordSchema }),
  z.object({
    type: z.literal('queue.edited'),
    sessionId: z.string(),
    itemId: z.string(),
    content: z.string(),
    /** The files it goes out with now. Missing when they stay as they are. */
    attachments: z.array(AttachmentRecordSchema).optional(),
  }),
  z.object({ type: z.literal('queue.deleted'), sessionId: z.string(), itemId: z.string() }),
  z.object({ type: z.literal('queue.dequeued'), sessionId: z.string(), itemId: z.string(), turnId: z.string() }),
  z.object({
    type: z.literal('turn.started'),
    sessionId: z.string(),
    turnId: z.string(),
    userMessageId: z.string(),
    assistantMessageId: z.string(),
    driverId: DriverIdSchema,
    branchId: z.string().min(1).optional(),
    /** The turn that a pause cut off and that goes on with this one. */
    goesOnFrom: z.string().optional(),
  }),
  z.object({
    type: z.literal('turn.delta'),
    sessionId: z.string(),
    turnId: z.string(),
    assistantMessageId: z.string(),
    delta: z.string(),
    offset: z.number().int().nonnegative().optional(),
    division: ReplyDivisionSchema.optional(),
  }),
  z.object({
    type: z.literal('turn.thinking_delta'),
    sessionId: z.string(),
    turnId: z.string(),
    assistantMessageId: z.string(),
    delta: z.string(),
    offset: z.number().int().nonnegative().optional(),
    division: ReplyDivisionSchema.optional(),
  }),
  z.object({
    type: z.literal('turn.delta_ack'),
    sessionId: z.string(),
    turnId: z.string(),
    assistantMessageId: z.string(),
    deltaKind: z.enum(['text', 'thinking']),
    offset: z.number().int().nonnegative(),
    length: z.number().int().nonnegative(),
    division: ReplyDivisionSchema.optional(),
  }),
  z.object({
    type: z.literal('turn.usage'),
    sessionId: z.string(),
    turnId: z.string(),
    usage: TurnUsageSchema,
    /** A later turn has said what it used, so this is not the last of the session. */
    isOfEarlierTurn: z.literal(true).optional(),
  }),
  z.object({
    type: z.literal('turn.tool_call'),
    sessionId: z.string(),
    turnId: z.string(),
    tool: ToolActivitySummarySchema,
  }),
  /** A call that still runs says how far it is. */
  z.object({
    type: z.literal('turn.tool_progress'),
    sessionId: z.string(),
    turnId: z.string(),
    callId: z.string(),
    /** Empty when there is nothing to say any more. */
    progress: z.string(),
    since: z.number().int().optional(),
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
    /** Its agent was paused while it ran. */
    isCutOff: z.literal(true).optional(),
    output: ToolOutputInfoSchema.optional(),
    /** Pictures and files that came with it, added to those of the reply. */
    attachments: z.array(AttachmentRecordSchema).optional(),
  }),
  /** Pictures and files a call brought that came apart from its result, added to those of the reply. */
  z.object({
    type: z.literal('turn.files'),
    sessionId: z.string(),
    turnId: z.string(),
    attachments: z.array(AttachmentRecordSchema),
  }),
  /** A workflow the session started moved on. */
  z.object({ type: z.literal('workflow.updated'), sessionId: z.string(), run: WorkflowRunViewSchema }),
  /** A work contract, or one of its tasks or attempts, changed. A screen that shows it loads it again. Not stored. */
  z.object({ type: z.literal('contract.updated'), contractId: z.string() }),
  /** A messaging channel changed, or has begun or stopped to listen. A screen that shows the channels loads them again. Not stored. */
  z.object({ type: z.literal('channels.updated') }),
  /** A purchase was opened, or something about one changed. A screen that shows the purchases loads them again. Not stored. */
  z.object({
    type: z.literal('purchases.updated'),
    /** The user's bank has begun to check one, and they are told. */
    bankAsks: z.object({ windowId: z.string(), sessionId: z.string(), text: z.string() }).optional(),
  }),
  /** An agent waits until the user has done something in the browser, and they are told. The chat has the button that opens the page. Not stored. */
  z.object({ type: z.literal('browser.asked'), sessionId: z.string(), text: z.string() }),
  /** Mails came in, were changed or went. A screen that lists them reads its list again. Not stored. */
  z.object({ type: z.literal('mail.updated') }),
  /** Events, connected calendars or feeds changed. A screen that shows the calendar reads it again. Not stored. */
  z.object({ type: z.literal('calendar.updated') }),
  /** Dates to remember, plans or gift ideas changed. A screen that lists them reads its lists again. Not stored. */
  z.object({ type: z.literal('occasions.updated') }),
  /** A card on the board of a project came, moved or was taken. A screen that shows the board loads it again. Not stored. */
  z.object({ type: z.literal('board.updated'), projectId: z.string() }),
  /** A skill was proposed, taken or turned down. A screen that shows the proposals loads them again. Not stored. */
  z.object({ type: z.literal('skill-proposals.updated') }),
  /** A connection to a proxy or model server came, changed or went, or its server was asked. A screen that shows them loads them again. Not stored. */
  z.object({ type: z.literal('connections.updated') }),
  /**
   * Something in a list of a module came, changed or went. A screen that shows the list reads it again. With the machines
   * comes what the computer of the service is called now, as in the snapshot. Not stored.
   */
  z.object({ type: z.literal('list.updated'), list: ChangingListSchema, computerName: z.string().optional() }),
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
    /** Stopped for an instruction the user sent; the session goes on with that. */
    isSteered: z.boolean().optional(),
    /** A pause cut it off, and it goes on when the session is resumed. If it is stopped before that, this comes again without it. */
    isPaused: z.boolean().optional(),
    /** GoodVibes ended while it was written. Whether it goes on in another turn is known once GoodVibes has started (`turn.outcome`). */
    isCutOff: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('turn.failed'),
    sessionId: z.string(),
    turnId: z.string(),
    assistantMessageId: z.string(),
    error: z.string(),
    /** It has nothing to do with what was asked: the model could not be reached or takes nothing from this account now, or the reply could not be stored. */
    isUnanswered: z.boolean().optional(),
  }),
  z.object({ type: z.literal('approval.requested'), approval: ApprovalRecordSchema }),
  z.object({ type: z.literal('approval.resolved'), approval: ApprovalRecordSchema }),
  /** All that the assistant and its agents ask on other machines now, each with its machine. */
  z.object({ type: z.literal('approvals.elsewhere'), approvals: z.array(ApprovalRecordSchema), secretPrompts: z.array(OneUseSecretPromptRecordSchema) }),
  z.object({ type: z.literal('checkpoint.created'), checkpoint: CheckpointRecordSchema }),
  /** Git has cleared some checkpoints of a chat away, or has them again: all that are there now, the newest first. */
  z.object({ type: z.literal('checkpoints.updated'), sessionId: z.string(), checkpoints: z.array(CheckpointRecordSchema) }),
  z.object({ type: z.literal('fleet.upserted'), node: FleetNodeRecordSchema }),
  z.object({ type: z.literal('fleet.removed'), nodeId: z.string() }),
  z.object({ type: z.literal('preview.updated'), targets: z.array(PreviewTargetRecordSchema) }),
  z.object({ type: z.literal('pty.output'), ptyId: z.string(), chunk: z.string(), offset: z.number().int().nonnegative().optional() }),
  z.object({ type: z.literal('pty.exited'), ptyId: z.string(), exitCode: z.number().int() }),
  z.object({
    type: z.literal('settings.updated'),
    permissionMode: PermissionModeSchema,
    autonomyLevel: AutonomyLevelSchema.optional(),
    /** How much models that can think do so. Missing while no level was chosen. */
    reasoningEffort: ReasoningEffortSchema.optional(),
    defaultDriver: DriverIdSchema,
    providerDrivers: z.record(z.string(), DriverIdSchema),
  }),
  z.object({ type: z.literal('settings.program_servers'), programServers: z.array(ProgramServerSchema) }),
  z.object({ type: z.literal('settings.program_accounts'), programAccounts: z.array(ProgramAccountSettingsSchema) }),
  z.object({ type: z.literal('settings.driver_statuses'), drivers: z.array(DriverStatusRecordSchema) }),
  z.object({ type: z.literal('settings.failed_modules'), failedModules: z.array(FailedModuleSchema) }),
  z.object({ type: z.literal('settings.modules_off'), modulesOff: z.array(z.string()) }),
  /** What came with a copied installation runs, was stopped, or is gone. */
  z.object({ type: z.literal('settings.copied_home'), copiedHome: CopiedHomeSchema.optional() }),
  /** GoodVibes was told to end, and still works until something is over: for what it waits, as a sentence. Not stored. */
  z.object({ type: z.literal('service.ending'), waitsFor: z.string() }),
  RoomCreatedEventSchema,
  RoomMessageEventSchema,
  RoomParticipantUpdatedEventSchema,
  RoomAgentMentionedEventSchema,
  TurnSuspendedEventSchema,
  TurnResumedEventSchema,
  SignalDeliveredEventSchema,
  SecretPromptRequestedEventSchema,
  SecretPromptResolvedEventSchema,
]);
export type SessionEvent = z.infer<typeof SessionEventSchema>;

/** Whether a text is this one can be told from it. */
const TextMarkSchema = z.object({ length: z.number().int().nonnegative(), sum: z.number().int().nonnegative() });
export type TextMark = z.infer<typeof TextMarkSchema>;
/** Of the text of a reply, and of its thinking. */
export const ReplyMarksSchema = z.object({ content: TextMarkSchema, thinking: TextMarkSchema.optional() });
export type ReplyMarks = z.infer<typeof ReplyMarksSchema>;
/** Of what an app has of the texts of one message. */
export const MessageMarksSchema = ReplyMarksSchema.extend({ messageId: z.string().min(1) });
export type MessageMarks = z.infer<typeof MessageMarksSchema>;

export const EventEnvelopeSchema = z.object({
  seq: z.number().int().nonnegative(),
  eventId: z.string().min(1),
  ts: z.number().int(),
  sessionId: z.string().optional(),
  event: SessionEventSchema,
  /**
   * The text of a message, and its thinking, that the event would bring once more after they went out piece by piece or
   * with the session. They are empty in it. Only an app that said it keeps those (`texts=once`) gets events like that;
   * `session.reply` has the message for one that lacks some of them.
   */
  textsLeftOut: ReplyMarksSchema.optional(),
});
export type EventEnvelope = z.infer<typeof EventEnvelopeSchema>;

// ---------------------------------------------------------------------------
// Shell Snapshot & WebSocket Wire Frames
// ---------------------------------------------------------------------------

const LimitedRightsSchema = z.object({
  kind: z.enum(['chats', 'projects']),
  may: z.array(z.string()).readonly(),
}) satisfies z.ZodType<LimitedRights>;

export const ShellSnapshotSchema = z.object({
  cursor: z.number().int().nonnegative(),
  /** The time on the computer of the service, by which all in here is dated. */
  now: z.number().int().optional(),
  /** Tells this service from another one that has the same chats, such as one made of its backup. */
  serviceId: z.string().optional(),
  /** What the computer it runs on is called. Who opened a share link doesn't get it. */
  computerName: z.string().optional(),
  rights: LimitedRightsSchema.optional(),
  permissionMode: PermissionModeSchema,
  autonomyLevel: AutonomyLevelSchema.optional(),
  /** As in `settings.updated`. */
  reasoningEffort: ReasoningEffortSchema.optional(),
  defaultDriver: DriverIdSchema,
  providerDrivers: z.record(z.string(), DriverIdSchema),
  drivers: z.array(DriverStatusRecordSchema),
  projects: z.array(ProjectRecordSchema),
  sessions: z.array(SessionRecordSchema),
  approvals: z.array(ApprovalRecordSchema),
  /** The secrets agents wait for now. Only the owner gets them. */
  secretPrompts: z.array(OneUseSecretPromptRecordSchema).optional(),
  /** The modules that are switched on and did not start. Only who may switch them gets them. */
  failedModules: z.array(FailedModuleSchema).optional(),
  /** The modules that are switched off. The apps show nothing of them. */
  modulesOff: z.array(z.string()).optional(),
  /** Of an installation that was copied from one that goes on, and only for who may stop what runs by itself. */
  copiedHome: CopiedHomeSchema.optional(),
  /** GoodVibes was told to end, and still works until something is over: for what it waits, as a sentence. */
  endsAfter: z.string().optional(),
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
  /** The agents and workflow steps its messages started, and those they started; the newest with their work. */
  agents: z.array(AgentRunRecordSchema).optional(),
  notes: z.array(SessionNoteSchema).optional(),
  /** How many messages come before these, when only a part of the session was asked for. */
  olderMessages: z.number().int().positive().optional(),
  suggestion: NextMessageSuggestionSchema.optional(),
  /** What it waits for, as long as it does. */
  wait: z.object({
    suspensionId: z.string().min(1),
    reason: z.string(),
    wakeAt: z.number().optional(),
    signalName: z.string().optional(),
    suspendedAt: z.number(),
  }).optional(),
  /** Absent when its program does nothing beside its reply. */
  activity: ProgramActivitySchema.optional(),
  /** What came of the sign-ins that MCP servers of the programs needed, in any session. */
  programServers: z.array(ProgramServerSchema).optional(),
  /** All accounts of the outside programs. */
  programAccounts: z.array(ProgramAccountSettingsSchema).optional(),
  /** For an app that said what it has of the messages: how many characters of their texts are left out in front. */
  goesOnAt: z.array(z.object({
    messageId: z.string().min(1),
    content: z.number().int().nonnegative(),
    thinking: z.number().int().nonnegative(),
  })).optional(),
});
export type SessionDetailSnapshot = z.infer<typeof SessionDetailSnapshotSchema>;

/** A reply as it is after the event `cursor`. */
export interface SessionReply {
  readonly cursor: number;
  readonly message: MessageRecord;
  /** How many characters of its text and of its thinking the app has already. They are left out in front of what `message` has. */
  readonly goesOnAt?: { readonly content: number; readonly thinking: number } | undefined;
}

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
  'project',
  'room',
] as const;
export const EventDomainSchema = z.enum(EVENT_DOMAINS);
export type EventDomain = z.infer<typeof EventDomainSchema>;

export function getEventDomain(event: SessionEvent): EventDomain {
  switch (event.type) {
    case 'project.upserted':
    case 'contract.updated':
    case 'channels.updated':
    case 'purchases.updated':
    case 'browser.asked':
    case 'mail.updated':
    case 'calendar.updated':
    case 'occasions.updated':
    case 'board.updated':
    case 'skill-proposals.updated':
    case 'connections.updated':
    case 'list.updated':
      return 'project';
    case 'session.created':
    case 'session.updated':
    case 'session.deleted':
    case 'session.rewound':
    case 'session.noted':
    case 'session.suggested':
    case 'session.activity':
    case 'message.upserted':
    case 'message.moved':
      return 'session';
    case 'queue.enqueued':
    case 'queue.edited':
    case 'queue.deleted':
    case 'queue.dequeued':
      return 'queue';
    case 'turn.tool_call':
    case 'turn.tool_progress':
    case 'turn.tool_result':
    case 'turn.files':
    case 'workflow.updated':
      return 'tools';
    case 'turn.started':
    case 'turn.delta':
    case 'turn.thinking_delta':
    case 'turn.delta_ack':
    case 'turn.usage':
    case 'turn.completed':
    case 'turn.cancelled':
    case 'turn.failed':
    case 'turn.suspended':
    case 'turn.resumed':
    case 'signal.delivered':
      return 'turn';
    case 'approval.requested':
    case 'approval.resolved':
    case 'approvals.elsewhere':
    case 'secret_prompt.requested':
    case 'secret_prompt.resolved':
      return 'approval';
    case 'checkpoint.created':
    case 'checkpoints.updated':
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
    case 'settings.program_servers':
    case 'settings.program_accounts':
    case 'settings.driver_statuses':
    case 'settings.failed_modules':
    case 'settings.modules_off':
    case 'settings.copied_home':
    case 'service.ending':
      return 'settings';
    case 'room.created':
    case 'room.message':
    case 'room.participant.updated':
    case 'room.agent.mentioned':
      return 'room';
    default:
      return 'session';
  }
}

export const WEBSOCKET_CHUNK_CHARS = 64 * 1024;
/** What the service sends in one message at most: a browser holds little more in one text. What it takes in goes by its free memory. */
export const WEBSOCKET_MAX_MESSAGE_CHARS = 500 * 1024 * 1024;

export const WEBSOCKET_MAX_CHUNKS = Math.ceil(WEBSOCKET_MAX_MESSAGE_CHARS / WEBSOCKET_CHUNK_CHARS);

/** One piece of a message that is longer than `WEBSOCKET_CHUNK_CHARS`. */
export interface WsChunkFrame {
  readonly type: 'chunk';
  readonly id: string;
  readonly index: number;
  readonly final: boolean;
  readonly data: string;
}

export const WsClientFrameSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('rpc.request'),
    requestId: z.string().min(1).max(256),
    method: z.string().min(1).max(256),
    params: z.unknown().optional(),
    idempotencyKey: z.string().max(256).optional(),
    /** The client's own name for this call, with which it can ask after it (`calls.follow`). */
    callId: z.string().max(256).optional(),
    stepUpAssertion: z.string().max(4096).optional(),
  }),
  z.object({
    kind: z.literal('subscribe'),
    sinceSeq: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
    sessionId: z.string().max(256).optional(),
    domains: z.array(EventDomainSchema).max(EVENT_DOMAINS.length).optional(),
    /** The client tells how much it has read once it is asked (`hello`), and takes messages whose chunks come mixed. */
    readReports: z.boolean().optional(),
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
  z.object({
    kind: z.literal('snapshot'),
    snapshot: ShellSnapshotSchema,
    protocolVersion: z.number().int().positive().optional(),
    minClientProtocolVersion: z.number().int().positive().optional(),
  }),
  z.object({
    kind: z.literal('hello'),
    protocolVersion: z.number().int().positive().optional(),
    minClientProtocolVersion: z.number().int().positive().optional(),
    /** Asks the client to tell how much it has read. */
    readReports: z.boolean().optional(),
  }),
  z.object({ kind: z.literal('gap'), expectedSeq: z.number().int(), currentSeq: z.number().int() }),
  /** `now` is the time on the computer of the service. */
  z.object({ kind: z.literal('pong'), ts: z.number().int(), now: z.number().int().optional() }),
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

export interface RpcAuthPolicy {
  readonly access: RpcAuthAccess;
  readonly requiredScopes?: readonly string[] | undefined;
  readonly peerAllowed?: boolean | undefined;
  readonly sessionScoped?: RpcSessionScopeMode | undefined;
}

/** What a handler can know about the call it works on. */
export interface RpcCall {
  /** Aborted when the person stops the call. Only a call whose handler has asked for it can be stopped. */
  readonly signal: AbortSignal;
  /** From here on what was asked for is done, and stopping comes too late. */
  readonly goesThrough: () => void;
  /** The client gave the call an id: it can stop it, and get its answer after the connection broke. */
  readonly hasId: boolean;
}

export interface RpcMethodRegistration<TInput = unknown, TOutput = unknown> {
  readonly method: string;
  readonly riskClass: RiskClass;
  readonly exposure?: RpcExposure | undefined;
  readonly authPolicy?: RpcAuthPolicy | undefined;
  readonly description: string;
  readonly inputSchema: z.ZodType<TInput>;
  readonly handler: (input: TInput, call?: RpcCall) => Promise<TOutput> | TOutput;
  /** The client may be off or asleep when the work ends, and gets the answer when it is back. */
  readonly isAwaitedForDays?: boolean | undefined;
}

export interface ModuleManifest {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly kind: 'core' | 'driver' | 'tool-pack' | 'vcs' | 'forge' | 'channel' | 'plugin';
  readonly description: string;
  readonly capabilities: readonly string[];
}

/** A file that a path in the input of a tool leads to. */
export interface FoundFile {
  readonly name: string;
  readonly sizeBytes: number;
}

/** A file that a tool holds open. It stays the same one until it is closed, whatever becomes of its path. */
export interface OpenedFile extends FoundFile {
  /**
   * The bytes from one place up to another, piece by piece from the beginning to `sizeBytes`. Throws when they have changed
   * since the file was opened; what was only added to its end does no harm.
   */
  readonly read: (from: number, to: number) => Promise<Uint8Array>;
  readonly close: () => void;
}

/** What a call of a tool does, as its card and its row in the chat say it. */
export interface CallDescription {
  readonly label: string;
  readonly detail?: string | undefined;
  readonly command?: string | undefined;
  readonly targetPaths?: readonly string[] | undefined;
  /** Which of the paths, and of the folders above them, stand for another place on another computer. */
  readonly placesThere?: ReadonlyMap<string, string> | undefined;
  /** What the command finds in TMPDIR, TEMP and TMP, an empty text for one that isn't set. Nothing where that isn't known. */
  readonly temporaryFolders?: ((isSandboxed: boolean) => Readonly<Record<string, string>> | undefined) | undefined;
  readonly lookAhead?: LookAhead | undefined;
}

/** What is known of a call before it is made. */
export interface CallAhead {
  /** Why it can't be done, whatever the user says. */
  readonly whyNot?: string | undefined;
  /** What it changes in files. */
  readonly change?: ToolOutput | undefined;
}

/** Finds out what will come of a call. Done only when the user is about to be asked about it. */
export type LookAhead = (signal: AbortSignal | undefined) => Promise<CallAhead>;

/** Describes a call with another input. Nothing when its tool doesn't take that. */
export type DescribeCall = (input: Readonly<Record<string, unknown>>) => Promise<CallDescription | undefined> | CallDescription | undefined;

/** The SSH host a call of a tool goes to. */
export interface CallHost {
  /** Who signs in where. What the user allows or refuses there for longer than once counts for this. */
  readonly address: string;
  /** What the user calls it. */
  readonly name: string;
}

/** What a call acts on, where its input has only an ID for it, such as a button on a page. */
export interface CallTarget {
  /** The same for two calls that do the same for the user. What they allow or refuse for longer than once counts for this. */
  readonly id: string;
  /** In the words of the card, such as `Click "Sign in" on shop.example`. */
  readonly words: string;
  /** What the decision model reads of it. */
  readonly about: Readonly<Record<string, string>>;
}

/** A picture or another file a tool gave, for the conversation: with its content, or with what a large one is stored as. */
export type ToolFile = {
  readonly name: string;
  readonly mimeType: string;
  /** Where commands and outside programs find it. */
  readonly path?: string | undefined;
} & (
  | { readonly dataBase64: string }
  | { readonly dataBase64?: undefined; readonly storedAs: string; readonly sizeBytes: number }
);

export interface ModuleToolRegistration {
  readonly name: string;
  readonly description: string;
  readonly riskClass: RiskClass;
  /**
   * A call that a restart cut off can simply be made again: the tool only reads, or finds what it had begun. Every tool
   * of the class `read` counts as one.
   */
  readonly isRepeatable?: boolean | undefined;
  /** Whether what this call gives depends on the calls made before it, whatever they do. It waits for them then. */
  readonly waitsForOthers?: ((input: unknown) => boolean) | undefined;
  readonly inputSchema: z.ZodTypeAny;
  /** `findFile` takes a path as `openFile` does. */
  readonly activityLabel?: ((input: unknown, findFile: (path: string) => FoundFile | undefined) => string) | undefined;
  /** The tool puts a file into the project, under the name its input has in `path`. */
  readonly writesPath?: boolean | undefined;
  /**
   * Why a session doesn't get the tool, or with an input why not this call. The tool isn't offered then, and a call
   * is turned away before the user would be asked about it.
   */
  readonly whyWithheld?: ((sessionId: string, input?: unknown) => string | undefined) | undefined;
  /** For a tool with commands that run on SSH hosts: on which one this call does. */
  readonly hostOf?: ((input: Readonly<Record<string, unknown>>) => CallHost | undefined) | undefined;
  /**
   * Whether this call only runs with `confirmedByUser`. What the user allows or refuses for longer than once then holds
   * for exactly this call, with every text in it.
   */
  readonly needsUser?: ((input: Readonly<Record<string, unknown>>) => boolean) | undefined;
  /** For a tool whose input names what it acts on by an ID. */
  readonly actsOn?: ((input: Readonly<Record<string, unknown>>) => CallTarget | undefined) | undefined;
  readonly execute: (
    input: unknown,
    ctx: {
      readonly cwd: string;
      readonly workspaceRoot: string;
      readonly sessionId: string;
      readonly signal?: AbortSignal | undefined;
      /** The user approved exactly this call. It is missing when the autonomy level or a wider rule let it run. */
      readonly confirmedByUser?: true | undefined;
      /** Shows at the call, in one line, how far the tool is, and since when, where the time matters. */
      readonly onProgress?: ((said: string, since?: number) => void) | undefined;
      /**
       * Opens a file that the session's tool for reading may read, by a path of the input. The rules for closed files go by
       * the input: the path has to be in it as it is, under a name such as `files`.
       */
      readonly openFile?: ((path: string) => Promise<OpenedFile | { readonly error: string }>) | undefined;
      /** Puts a new file into the project, wherever the session may write. */
      readonly saveFile?: ((path: string, bytes: Uint8Array) => { readonly ok: true } | { readonly ok: false; readonly error: string }) | undefined;
      /**
       * Keeps a file on this computer with the conversation, under this name, whatever its size. Nobody may write to it from
       * then on. The answer is for `files`.
       */
      readonly keepFile?: ((name: string, path: string) => Promise<ToolFile & { readonly path: string }>) | undefined;
    },
  ) => Promise<{
    readonly output: string;
    readonly isError?: boolean;
    readonly detail?: string;
    /** What the tool brought, for the user to open and save in the conversation. */
    readonly files?: readonly ToolFile[] | undefined;
    /** Pictures and PDFs for the model to look at. */
    readonly images?: ReadonlyArray<{ readonly mimeType: string; readonly dataBase64: string; readonly path?: string | undefined }> | undefined;
  }>;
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
  /** Tells the open screens that something in this list is different now. What changes in one go is told once. */
  readonly listChanged?: ((list: ChangingList) => void) | undefined;
}

export interface GoodVibesModule {
  readonly manifest: ModuleManifest;
  readonly setup: (ctx: ModuleContext) => Promise<void> | void;
  readonly dispose?: () => Promise<void> | void;
}

export function defineModule(mod: GoodVibesModule): GoodVibesModule {
  return Object.freeze(mod);
}

export * from './module-ddl.ts';
