import { z } from 'zod';

// ---------------------------------------------------------------------------
// Multi-Repo Workspaces
// ---------------------------------------------------------------------------

export const SessionWorkspaceRootSchema = z.object({
  path: z.string().min(1),
  projectId: z.string().min(1).optional(),
  role: z.enum(['primary', 'attached']),
  worktreePath: z.string().min(1).optional(),
  branchName: z.string().min(1).optional(),
  readOnly: z.boolean().optional(),
  attachedAt: z.number().int(),
});
export type SessionWorkspaceRoot = z.infer<typeof SessionWorkspaceRootSchema>;

// ---------------------------------------------------------------------------
// Non-Linear Session Trees & Branch Summaries
// ---------------------------------------------------------------------------

export const BranchSummaryRecordSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  branchId: z.string().min(1),
  leafMessageId: z.string().min(1),
  summary: z.string(),
  createdAt: z.number().int(),
});
export type BranchSummaryRecord = z.infer<typeof BranchSummaryRecordSchema>;

// ---------------------------------------------------------------------------
// Durable Turn Suspension & Signals
// ---------------------------------------------------------------------------

export const TURN_SUSPENSION_STATUSES = ['suspended', 'resumed', 'cancelled', 'expired'] as const;
export const TurnSuspensionStatusSchema = z.enum(TURN_SUSPENSION_STATUSES);
export type TurnSuspensionStatus = z.infer<typeof TurnSuspensionStatusSchema>;

export const TurnSuspensionRecordSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  turnId: z.string().min(1).optional(),
  reason: z.string().min(1),
  wakeAt: z.number().int().optional(),
  signalName: z.string().min(1).optional(),
  payloadJson: z.string().optional(),
  status: TurnSuspensionStatusSchema.default('suspended'),
  createdAt: z.number().int(),
  resumedAt: z.number().int().optional(),
});
export type TurnSuspensionRecord = z.infer<typeof TurnSuspensionRecordSchema>;

export const TurnSignalRecordSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  signalName: z.string().min(1),
  idempotencyKey: z.string().min(1).optional(),
  payloadJson: z.string(),
  deliveredAt: z.number().int().optional(),
  createdAt: z.number().int(),
});
export type TurnSignalRecord = z.infer<typeof TurnSignalRecordSchema>;

// ---------------------------------------------------------------------------
// Deterministic Codemode Replay Journal
// ---------------------------------------------------------------------------

export const CODEMODE_RUN_STATUSES = ['running', 'suspended', 'completed', 'failed', 'cancelled'] as const;
export const CodemodeRunStatusSchema = z.enum(CODEMODE_RUN_STATUSES);
export type CodemodeRunStatus = z.infer<typeof CodemodeRunStatusSchema>;

export const CodemodeRunRecordSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  turnId: z.string().min(1).optional(),
  scriptHash: z.string().min(1),
  status: CodemodeRunStatusSchema.default('running'),
  createdAt: z.number().int(),
  completedAt: z.number().int().optional(),
});
export type CodemodeRunRecord = z.infer<typeof CodemodeRunRecordSchema>;

export const CodemodeJournalEntrySchema = z.object({
  runId: z.string().min(1),
  seq: z.number().int().nonnegative(),
  toolName: z.string().min(1),
  argsHash: z.string().min(1),
  resultJson: z.string(),
  exposureFlagsJson: z.string().optional(),
  taintEntriesJson: z.string().optional(),
  createdAt: z.number().int(),
});
export type CodemodeJournalEntry = z.infer<typeof CodemodeJournalEntrySchema>;

// ---------------------------------------------------------------------------
// Dynamic ACP Registry
// ---------------------------------------------------------------------------

export const AcpAgentRecordSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  sourceUrl: z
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
      { message: 'ACP agent sourceUrl must use http:// or https://' },
    )
    .optional(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/i).optional(),
  enabled: z.boolean().default(true),
  updatedAt: z.number().int(),
});
export type AcpAgentRecord = z.infer<typeof AcpAgentRecordSchema>;

// ---------------------------------------------------------------------------
// One-Use Interactive Secret Prompts
// ---------------------------------------------------------------------------

export const ONE_USE_SECRET_PROMPT_STATUSES = ['pending', 'submitted', 'cancelled', 'expired'] as const;
export const OneUseSecretPromptStatusSchema = z.enum(ONE_USE_SECRET_PROMPT_STATUSES);
export type OneUseSecretPromptStatus = z.infer<typeof OneUseSecretPromptStatusSchema>;

/** Another machine of the user, on which the assistant or an agent of it asks something, and the chat there. */
export const AskingMachineSchema = z.object({
  nodeId: z.string().min(1),
  name: z.string().min(1),
  chat: z.string().optional(),
  /** The agent it works for, by its session on the machine that sent the work there. */
  agentId: z.string().optional(),
});
export type AskingMachine = z.infer<typeof AskingMachineSchema>;

export const OneUseSecretPromptRecordSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  /** The session the user writes in, when an agent it started asks. */
  userSessionId: z.string().min(1).optional(),
  turnId: z.string().min(1).optional(),
  label: z.string().min(1),
  description: z.string().optional(),
  status: OneUseSecretPromptStatusSchema.default('pending'),
  expiresAt: z.number().int(),
  createdAt: z.number().int(),
  resolvedAt: z.number().int().optional(),
  /** Set when it is asked on another machine, which gets the answer. */
  elsewhere: AskingMachineSchema.optional(),
});
export type OneUseSecretPromptRecord = z.infer<typeof OneUseSecretPromptRecordSchema>;

// ---------------------------------------------------------------------------
// Durable Execution Event Payloads
// ---------------------------------------------------------------------------

export const TurnSuspendedEventSchema = z.object({
  type: z.literal('turn.suspended'),
  sessionId: z.string().min(1),
  turnId: z.string().min(1).optional(),
  suspensionId: z.string().min(1),
  reason: z.string().min(1),
  wakeAt: z.number().int().optional(),
  signalName: z.string().min(1).optional(),
  at: z.number().int().optional(),
});
export type TurnSuspendedEvent = z.infer<typeof TurnSuspendedEventSchema>;

export const TurnResumedEventSchema = z.object({
  type: z.literal('turn.resumed'),
  sessionId: z.string().min(1),
  turnId: z.string().min(1).optional(),
  suspensionId: z.string().min(1),
  resumedBy: z.enum(['timer', 'signal', 'manual']).optional(),
  signalName: z.string().min(1).optional(),
  at: z.number().int().optional(),
});
export type TurnResumedEvent = z.infer<typeof TurnResumedEventSchema>;

export const SignalDeliveredEventSchema = z.object({
  type: z.literal('signal.delivered'),
  sessionId: z.string().min(1),
  signalId: z.string().min(1),
  signalName: z.string().min(1),
  idempotencyKey: z.string().min(1).optional(),
  at: z.number().int().optional(),
});
export type SignalDeliveredEvent = z.infer<typeof SignalDeliveredEventSchema>;

export const SecretPromptRequestedEventSchema = z.object({
  type: z.literal('secret_prompt.requested'),
  prompt: OneUseSecretPromptRecordSchema,
});
export type SecretPromptRequestedEvent = z.infer<typeof SecretPromptRequestedEventSchema>;

export const SecretPromptResolvedEventSchema = z.object({
  type: z.literal('secret_prompt.resolved'),
  promptId: z.string().min(1),
  sessionId: z.string().min(1),
  status: z.enum(['submitted', 'cancelled', 'expired']),
  resolvedAt: z.number().int(),
});
export type SecretPromptResolvedEvent = z.infer<typeof SecretPromptResolvedEventSchema>;
