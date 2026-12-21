import { z } from 'zod';
import {
  AttachmentRecordSchema,
  AutonomyLevelSchema,
  CheckpointRecordSchema,
  DriverIdSchema,
  MessageRecordSchema,
  PermissionModeSchema,
  QueuedMessageRecordSchema,
  SessionRecordSchema,
} from './core-records.ts';

// ---------------------------------------------------------------------------
// Thread Handoff Bundle v2
// ---------------------------------------------------------------------------

export const MAX_HANDOFF_SUBAGENT_DEPTH = 3;
export const HANDOFF_MAX_UNTRACKED_FILES = 64;
export const HANDOFF_MAX_UNTRACKED_FILE_BYTES = 256 * 1024;
export const HANDOFF_MAX_TOTAL_UNTRACKED_BYTES = 4 * 1024 * 1024;
export const HANDOFF_MAX_UNTRACKED_BASE64_CHARS = Math.ceil((HANDOFF_MAX_UNTRACKED_FILE_BYTES * 4) / 3) + 4;

const HANDOFF_HFS_IGNORABLE_RE = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g;
const HANDOFF_DOT_GIT_SHORTNAME_RE = /^git~\d+$/i;
const HANDOFF_DOT_GOODVIBES_SHORTNAME_RE = /^goodvi~\d+$/i;

export function isForbiddenHandoffRepoSegment(segment: string): boolean {
  const stripped = segment.replace(HANDOFF_HFS_IGNORABLE_RE, '').split(':')[0] ?? '';
  const trimmed = stripped.replace(/[. ]+$/, '').toLowerCase();
  if (!trimmed) return true;
  if (trimmed === '.git' || HANDOFF_DOT_GIT_SHORTNAME_RE.test(trimmed)) return true;
  if (trimmed === '.goodvibes' || HANDOFF_DOT_GOODVIBES_SHORTNAME_RE.test(trimmed)) return true;
  if (trimmed === '.gitmodules') return true;
  return false;
}

export function isSafeHandoffRelativePath(relPath: string): boolean {
  if (/[\x00-\x1f\x7f]/.test(relPath)) return false;
  const clean = relPath.trim();
  if (
    !clean
    || relPath !== clean
    || clean.startsWith('/')
    || /^[A-Za-z]:/.test(clean)
    || clean.includes('\\')
    || clean.includes('"')
  ) {
    return false;
  }
  const parts = clean.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || isForbiddenHandoffRepoSegment(part)) return false;
  }
  return true;
}

export const TurnInputPartySchema = z.discriminatedUnion('party', [
  z.object({ party: z.literal('owner') }),
  z.object({ party: z.literal('other'), who: z.string().min(1).max(256).optional() }),
]);
export type TurnInputPartyContract = z.infer<typeof TurnInputPartySchema>;

export const HandoffExposureEntrySchema = z.object({
  surface: z.string().min(1).max(128),
  origin: z.string().min(1).max(2048),
  at: z.number().int(),
});
export type HandoffExposureEntry = z.infer<typeof HandoffExposureEntrySchema>;

export const HandoffSecurityStateSchema = z.object({
  exposure: z.array(HandoffExposureEntrySchema),
  tainted: z.boolean(),
  taintIncomplete: z.boolean(),
  permissionCeiling: PermissionModeSchema.optional(),
  autonomyCeiling: AutonomyLevelSchema.optional(),
  turnInputParty: TurnInputPartySchema,
});
export type HandoffSecurityState = z.infer<typeof HandoffSecurityStateSchema>;

export const HandoffContextEditSchema = z.object({
  type: z.literal('context_edit').default('context_edit'),
  editId: z.string().min(1).max(256),
  targetMessageId: z.string().min(1).max(256).optional(),
  targetIndex: z.number().int().nonnegative().optional(),
  operation: z.enum(['rewrite', 'omit']),
  replacementContent: z.string().optional(),
  reason: z.string().max(1024).optional(),
  createdAt: z.number().int(),
  sequence: z.number().int().nonnegative().optional(),
});
export type HandoffContextEdit = z.infer<typeof HandoffContextEditSchema>;

export const HandoffUntrackedFileSchema = z.object({
  path: z
    .string()
    .min(1)
    .max(4096)
    .refine(isSafeHandoffRelativePath, { message: 'Handoff untracked file path must be a safe relative path' }),
  sha256: z.string().regex(/^[0-9a-f]{64}$/i),
  sizeBytes: z.number().int().nonnegative().max(HANDOFF_MAX_UNTRACKED_FILE_BYTES),
  contentBase64: z.string().max(HANDOFF_MAX_UNTRACKED_BASE64_CHARS),
  mode: z.number().int().nonnegative().optional(),
});
export type HandoffUntrackedFile = z.infer<typeof HandoffUntrackedFileSchema>;

export const HandoffGitStateSchema = z.object({
  baseSha: z.string().regex(/^[0-9a-f]{7,64}$/i),
  headSha: z.string().regex(/^[0-9a-f]{7,64}$/i),
  branchName: z.string().min(1).max(256),
  bundleSha256: z.string().regex(/^[0-9a-f]{64}$/i),
  bundleByteLength: z.number().int().nonnegative(),
  checkpoints: z.array(CheckpointRecordSchema),
  workingTreePatch: z.string().optional(),
  stagedPatch: z.string().optional(),
  unstagedPatch: z.string().optional(),
  untrackedFiles: z
    .array(HandoffUntrackedFileSchema)
    .max(HANDOFF_MAX_UNTRACKED_FILES)
    .refine(
      (files) => files.reduce((sum, f) => sum + f.sizeBytes, 0) <= HANDOFF_MAX_TOTAL_UNTRACKED_BYTES,
      { message: `Total untracked file bytes must not exceed ${HANDOFF_MAX_TOTAL_UNTRACKED_BYTES}` },
    ),
});
export type HandoffGitState = z.infer<typeof HandoffGitStateSchema>;

const HandoffSubagentCommonShape = {
  session: SessionRecordSchema,
  messages: z.array(MessageRecordSchema),
  contextEdits: z.array(HandoffContextEditSchema),
  queued: z.array(QueuedMessageRecordSchema),
  git: HandoffGitStateSchema.optional(),
  security: HandoffSecurityStateSchema,
};

/** Depth 3 subagent leaf: further nested subagents are strictly rejected (max tree depth <= 3). */
export const HandoffSubagentDepth3Schema = z.object({
  ...HandoffSubagentCommonShape,
  subagents: z.array(z.never()).max(0).default([]),
});
export type HandoffSubagentDepth3 = z.infer<typeof HandoffSubagentDepth3Schema>;

/** Depth 2 subagent node. */
export const HandoffSubagentDepth2Schema = z.object({
  ...HandoffSubagentCommonShape,
  subagents: z.array(HandoffSubagentDepth3Schema).default([]),
});
export type HandoffSubagentDepth2 = z.infer<typeof HandoffSubagentDepth2Schema>;

/** Depth 1 subagent node (direct child of root handoff session). */
export const HandoffSubagentBundleSchema = z.object({
  ...HandoffSubagentCommonShape,
  subagents: z.array(HandoffSubagentDepth2Schema).default([]),
});
export type HandoffSubagentBundle = z.infer<typeof HandoffSubagentBundleSchema>;

export const ThreadHandoffBundleV2Schema = z.object({
  version: z.literal(2),
  handoffId: z.string().min(1).max(256),
  sourceNodeId: z.string().min(1).max(256).optional(),
  session: SessionRecordSchema,
  messages: z.array(MessageRecordSchema),
  contextEdits: z.array(HandoffContextEditSchema),
  queued: z.array(QueuedMessageRecordSchema),
  subagents: z.array(HandoffSubagentBundleSchema),
  git: HandoffGitStateSchema.optional(),
  security: HandoffSecurityStateSchema,
  exportedAt: z.number().int().optional(),
});
export type ThreadHandoffBundleV2 = z.infer<typeof ThreadHandoffBundleV2Schema>;

// ---------------------------------------------------------------------------
// Collaborative Rooms & Multi-User RBAC
// ---------------------------------------------------------------------------

export const GUEST_ACCESS_ROLES = ['view', 'comment', 'participate'] as const;
export const GuestAccessRoleSchema = z.enum(GUEST_ACCESS_ROLES);
export type GuestAccessRole = z.infer<typeof GuestAccessRoleSchema>;

export const USER_WORKSPACE_ROLES = ['viewer', 'participant', 'editor', 'admin'] as const;
export const UserWorkspaceRoleSchema = z.enum(USER_WORKSPACE_ROLES);
export type UserWorkspaceRole = z.infer<typeof UserWorkspaceRoleSchema>;

export const ROOM_PARTICIPANT_KINDS = ['owner', 'user', 'guest', 'agent'] as const;
export const RoomParticipantKindSchema = z.enum(ROOM_PARTICIPANT_KINDS);
export type RoomParticipantKind = z.infer<typeof RoomParticipantKindSchema>;

export const RoomParticipantRoleSchema = z.union([
  z.literal('owner'),
  UserWorkspaceRoleSchema,
  GuestAccessRoleSchema,
  z.literal('agent'),
]);
export type RoomParticipantRole = z.infer<typeof RoomParticipantRoleSchema>;

export const RoomParticipantSchema = z.object({
  id: z.string().min(1).max(256),
  roomId: z.string().min(1).max(256),
  principalId: z.string().min(1).max(256),
  kind: RoomParticipantKindSchema,
  displayName: z.string().min(1).max(256),
  role: RoomParticipantRoleSchema,
  driverId: DriverIdSchema.optional(),
  joinedAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type RoomParticipant = z.infer<typeof RoomParticipantSchema>;

export const RoomMessageSchema = z.object({
  id: z.string().min(1).max(256),
  roomId: z.string().min(1).max(256),
  senderId: z.string().min(1).max(256),
  senderKind: RoomParticipantKindSchema,
  senderDisplayName: z.string().min(1).max(256),
  content: z.string(),
  mentions: z.array(z.string().min(1).max(256)).max(32).optional(),
  replyToMessageId: z.string().min(1).max(256).optional(),
  attachments: z.array(AttachmentRecordSchema).max(32).optional(),
  createdAt: z.number().int(),
});
export type RoomMessage = z.infer<typeof RoomMessageSchema>;

export const RoomRecordSchema = z.object({
  id: z.string().min(1).max(256),
  projectId: z.string().min(1).max(256).optional(),
  sessionId: z.string().min(1).max(256).optional(),
  title: z.string().min(1).max(256),
  createdBy: z.string().min(1).max(256),
  participants: z.array(RoomParticipantSchema),
  status: z.enum(['active', 'archived']).default('active'),
  guestAccessRole: GuestAccessRoleSchema.optional(),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type RoomRecord = z.infer<typeof RoomRecordSchema>;

export const RoomCreatedEventSchema = z.object({
  type: z.literal('room.created'),
  room: RoomRecordSchema,
});
export type RoomCreatedEvent = z.infer<typeof RoomCreatedEventSchema>;

export const RoomMessageEventSchema = z.object({
  type: z.literal('room.message'),
  roomId: z.string().min(1).max(256),
  message: RoomMessageSchema,
});
export type RoomMessageEvent = z.infer<typeof RoomMessageEventSchema>;

export const RoomParticipantUpdatedEventSchema = z.object({
  type: z.literal('room.participant.updated'),
  roomId: z.string().min(1).max(256),
  participant: RoomParticipantSchema,
  action: z.enum(['joined', 'updated', 'removed']).default('updated'),
});
export type RoomParticipantUpdatedEvent = z.infer<typeof RoomParticipantUpdatedEventSchema>;

export const RoomAgentMentionedEventSchema = z.object({
  type: z.literal('room.agent.mentioned'),
  roomId: z.string().min(1).max(256),
  messageId: z.string().min(1).max(256),
  agentId: z.string().min(1).max(256),
  mentionedBy: z.string().min(1).max(256),
  sessionId: z.string().min(1).max(256).optional(),
  driverId: DriverIdSchema.optional(),
  prompt: z.string().optional(),
  at: z.number().int(),
});
export type RoomAgentMentionedEvent = z.infer<typeof RoomAgentMentionedEventSchema>;

export const RoomEventSchema = z.discriminatedUnion('type', [
  RoomCreatedEventSchema,
  RoomMessageEventSchema,
  RoomParticipantUpdatedEventSchema,
  RoomAgentMentionedEventSchema,
]);
export type RoomEvent = z.infer<typeof RoomEventSchema>;
