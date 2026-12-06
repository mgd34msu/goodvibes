/**
 * operator-contract-schemas-fleet.ts
 *
 * (see CHANGELOG 1.0.0), contract schemas for fleet.*, checkpoints.*, and sessions.search.
 * Split out of operator-contract-schemas-runtime.ts (which was already at
 * the 800-line source-file cap) rather than grown into it; re-exported
 * through operator-contract-schemas.ts alongside the other schema modules.
 */
import {
  BOOLEAN_SCHEMA,
  NUMBER_SCHEMA,
  STRING_SCHEMA,
  arraySchema,
  objectSchema,
} from './method-catalog-shared.js';
import {
  STRING_LIST_SCHEMA,
  enumSchema,
  nullableSchema,
} from './operator-contract-schemas-shared.js';
import { SHARED_SESSION_KIND_READ_SCHEMA, SHARED_SESSION_RECORD_SCHEMA } from './operator-contract-schemas-runtime.js';
import { FLEET_ATTENTION_REASONS, FLEET_NODE_KINDS, FLEET_NODE_STATES } from '../../events/fleet.js';
import { CHECKPOINT_DIFF_REVISION_PATTERN } from '../workspace/checkpoint/diff-observation-contract.js';

const PROCESS_KIND_SCHEMA = enumSchema(FLEET_NODE_KINDS);
const PROCESS_STATE_SCHEMA = enumSchema(FLEET_NODE_STATES);
const PROCESS_COST_STATE_SCHEMA = enumSchema(['priced', 'unpriced', 'estimated']);
// Where priced dollars came from: 'user' (manual/registration, "your price"),
// 'provider' (provider-served rates), 'catalog' (dated catalog), 'mixed'
// (aggregate whose priced contributors disagree). Absent when nothing priced.
// pricingAsOf is the oldest ISO date among the dated snapshots that contributed.
const PROCESS_COST_SOURCE_SCHEMA = enumSchema(['user', 'provider', 'catalog', 'mixed']);

const PROCESS_USAGE_SCHEMA = objectSchema({
  inputTokens: NUMBER_SCHEMA,
  outputTokens: NUMBER_SCHEMA,
  cacheReadTokens: NUMBER_SCHEMA,
  cacheWriteTokens: NUMBER_SCHEMA,
  reasoningTokens: NUMBER_SCHEMA,
  llmCallCount: NUMBER_SCHEMA,
  turnCount: NUMBER_SCHEMA,
  toolCallCount: NUMBER_SCHEMA,
}, ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'llmCallCount', 'turnCount', 'toolCallCount']);

const PROCESS_ACTIVITY_SCHEMA = objectSchema({
  kind: enumSchema(['tool', 'output-line', 'phase']),
  text: STRING_SCHEMA,
  toolName: STRING_SCHEMA,
  at: NUMBER_SCHEMA,
}, ['kind', 'text', 'at']);

const PROCESS_CAPABILITIES_SCHEMA = objectSchema({
  interruptible: BOOLEAN_SCHEMA,
  killable: BOOLEAN_SCHEMA,
  pausable: BOOLEAN_SCHEMA,
  resumable: BOOLEAN_SCHEMA,
  steerable: BOOLEAN_SCHEMA,
}, ['interruptible', 'killable', 'pausable', 'resumable', 'steerable']);

const PROCESS_SESSION_REF_SCHEMA = objectSchema({
  sessionId: STRING_SCHEMA,
  agentId: STRING_SCHEMA,
}, []);

const PROCESS_ATTENTION_SCHEMA = objectSchema({
  // ONE waiting-on-human class: approval ask, operator input, a ready
  // best-of-N pick, and a merge conflict are all first-class reasons.
  reason: enumSchema(FLEET_ATTENTION_REASONS),
  detail: STRING_SCHEMA,
}, ['reason']);

// Observed foreign-agent facts, present ONLY on an 'observed-external' node.
const OBSERVED_LIVENESS_SCHEMA = objectSchema({
  // 'active', CPU advanced since the last sample; 'quiet', it did not (NOT
  // proof of idle; the detail says so).
  state: enumSchema(['active', 'quiet']),
  cpuSeconds: NUMBER_SCHEMA,
  detail: STRING_SCHEMA,
}, ['state', 'cpuSeconds', 'detail']);
const OBSERVED_STEER_CHANNEL_SCHEMA = objectSchema({
  // 'tmux', steerable via tmux send-keys (paneId/tty present); 'none', no
  // channel exists (reason present). Stop is never represented here.
  kind: enumSchema(['tmux', 'none']),
  paneId: STRING_SCHEMA,
  tty: STRING_SCHEMA,
  reason: STRING_SCHEMA,
}, ['kind']);
const PROCESS_OBSERVED_SCHEMA = objectSchema({
  externalKind: enumSchema(['claude-code', 'codex', 'opencode', 'unknown']),
  pid: NUMBER_SCHEMA,
  cwd: STRING_SCHEMA,
  liveness: OBSERVED_LIVENESS_SCHEMA,
  steer: OBSERVED_STEER_CHANNEL_SCHEMA,
  // UX weight: steering a foreign agent is a drill-in capability, never primary/bulk.
  steerDrillInOnly: BOOLEAN_SCHEMA,
}, ['externalKind', 'pid', 'liveness', 'steer', 'steerDrillInOnly']);

// Where a contract, contract-group or contract-unit node stands against its
// criteria: each judged criterion's latest reading (verdict, and the outcome
// and severity of the reading behind it), how many are met, the corrections
// sent, and when it was last checked. Present only on a node with judged
// criteria.
const PROCESS_CHECK_CRITERION_SCHEMA = objectSchema({
  id: STRING_SCHEMA,
  text: STRING_SCHEMA,
  verdict: enumSchema(['unread', 'met', 'unmet', 'unshown']),
  outcome: enumSchema(['act', 'confirm', 'escalate']),
  severity: enumSchema(['critical', 'major', 'minor']),
}, ['id', 'text', 'verdict']);
const PROCESS_CHECK_SUMMARY_SCHEMA = objectSchema({
  criteria: arraySchema(PROCESS_CHECK_CRITERION_SCHEMA),
  met: NUMBER_SCHEMA,
  judged: NUMBER_SCHEMA,
  nudges: NUMBER_SCHEMA,
  lastCheckAt: NUMBER_SCHEMA,
}, ['criteria', 'met', 'judged', 'nudges']);

// When a scheduled node runs and how its last run went (contracts/src/schedule-words.ts reads it).
const PROCESS_SCHEDULE_CADENCE_SCHEMA: Record<string, unknown> = {
  anyOf: [
    objectSchema({ kind: enumSchema(['every']), intervalMs: NUMBER_SCHEMA }, ['kind', 'intervalMs']),
    objectSchema({ kind: enumSchema(['cron']), expression: STRING_SCHEMA, timezone: STRING_SCHEMA }, ['kind', 'expression']),
    objectSchema({ kind: enumSchema(['at']), at: NUMBER_SCHEMA }, ['kind', 'at']),
  ],
};
const PROCESS_SCHEDULE_FACTS_SCHEMA = objectSchema({
  cadence: PROCESS_SCHEDULE_CADENCE_SCHEMA,
  lastRunAt: NUMBER_SCHEMA,
  lastOutcome: enumSchema(['delivered', 'partly-delivered', 'not-delivered', 'inbox', 'failed']),
  firedCount: NUMBER_SCHEMA,
  lastFiredAt: NUMBER_SCHEMA,
  since: NUMBER_SCHEMA,
}, []);

export const PROCESS_ORIGIN_SCHEMA = objectSchema({
  host: STRING_SCHEMA,
  program: STRING_SCHEMA,
  pid: NUMBER_SCHEMA,
  startedAt: NUMBER_SCHEMA,
  processIdentity: STRING_SCHEMA,
  device: STRING_SCHEMA,
  principal: STRING_SCHEMA,
  sessionId: STRING_SCHEMA,
  projectRoot: STRING_SCHEMA,
  detached: BOOLEAN_SCHEMA,
  alive: BOOLEAN_SCHEMA,
}, []);

export const FLEET_DAEMON_INFO_SCHEMA = objectSchema({
  host: STRING_SCHEMA,
  pid: NUMBER_SCHEMA,
  version: STRING_SCHEMA,
  startedAt: NUMBER_SCHEMA,
}, ['host', 'pid', 'version', 'startedAt']);

export const PROCESS_NODE_SCHEMA = objectSchema({
  id: STRING_SCHEMA,
  kind: PROCESS_KIND_SCHEMA,
  // Whom the node works for: the person ('you') or the platform's own upkeep ('system').
  serves: enumSchema(['you', 'system']),
  // An agent's files read and changed so far.
  progress: objectSchema({ filesRead: NUMBER_SCHEMA, filesChanged: NUMBER_SCHEMA }, ['filesRead', 'filesChanged']),
  schedule: PROCESS_SCHEDULE_FACTS_SCHEMA,
  parentId: STRING_SCHEMA,
  label: STRING_SCHEMA,
  task: STRING_SCHEMA,
  state: PROCESS_STATE_SCHEMA,
  startedAt: NUMBER_SCHEMA,
  completedAt: NUMBER_SCHEMA,
  elapsedMs: NUMBER_SCHEMA,
  usage: PROCESS_USAGE_SCHEMA,
  model: STRING_SCHEMA,
  provider: STRING_SCHEMA,
  costUsd: nullableSchema(NUMBER_SCHEMA),
  costState: PROCESS_COST_STATE_SCHEMA,
  costSource: PROCESS_COST_SOURCE_SCHEMA,
  pricingAsOf: STRING_SCHEMA,
  currentActivity: PROCESS_ACTIVITY_SCHEMA,
  capabilities: PROCESS_CAPABILITIES_SCHEMA,
  needsAttention: PROCESS_ATTENTION_SCHEMA,
  sessionRef: PROCESS_SESSION_REF_SCHEMA,
  check: PROCESS_CHECK_SUMMARY_SCHEMA,
  observed: PROCESS_OBSERVED_SCHEMA,
  origin: PROCESS_ORIGIN_SCHEMA,
  projectRoot: STRING_SCHEMA,
}, ['id', 'kind', 'serves', 'label', 'state', 'elapsedMs', 'costState', 'capabilities'], { additionalProperties: true });

export const FLEET_SNAPSHOT_OUTPUT_SCHEMA = objectSchema({
  capturedAt: NUMBER_SCHEMA,
  nodes: arraySchema(PROCESS_NODE_SCHEMA),
  truncated: BOOLEAN_SCHEMA,
  totalCount: NUMBER_SCHEMA,
  daemon: FLEET_DAEMON_INFO_SCHEMA,
}, ['capturedAt', 'nodes', 'truncated', 'totalCount']);

export const FLEET_LIST_INPUT_SCHEMA = objectSchema({
  kinds: STRING_LIST_SCHEMA,
  states: STRING_LIST_SCHEMA,
  limit: NUMBER_SCHEMA,
  cursor: STRING_SCHEMA,
}, []);

export const FLEET_LIST_OUTPUT_SCHEMA = objectSchema({
  items: arraySchema(PROCESS_NODE_SCHEMA),
  nextCursor: STRING_SCHEMA,
  hasMore: BOOLEAN_SCHEMA,
  capturedAt: NUMBER_SCHEMA,
  daemon: FLEET_DAEMON_INFO_SCHEMA,
}, ['items', 'hasMore', 'capturedAt']);

export const FLEET_CLEAN_INPUT_SCHEMA = objectSchema({
  dryRun: BOOLEAN_SCHEMA,
  orphaned: BOOLEAN_SCHEMA,
  hung: BOOLEAN_SCHEMA,
  stalledForMs: NUMBER_SCHEMA,
  projectRoot: STRING_SCHEMA,
  includeDetached: BOOLEAN_SCHEMA,
  kinds: arraySchema(PROCESS_KIND_SCHEMA),
}, []);

const FLEET_CLEAN_MATCH_SCHEMA = objectSchema({
  id: STRING_SCHEMA,
  kind: PROCESS_KIND_SCHEMA,
  label: STRING_SCHEMA,
  state: PROCESS_STATE_SCHEMA,
  reason: enumSchema(['orphaned', 'hung']),
  detail: STRING_SCHEMA,
  projectRoot: STRING_SCHEMA,
  origin: PROCESS_ORIGIN_SCHEMA,
  stopped: BOOLEAN_SCHEMA,
}, ['id', 'kind', 'label', 'state', 'reason', 'detail', 'stopped']);

export const FLEET_CLEAN_OUTPUT_SCHEMA = objectSchema({
  dryRun: BOOLEAN_SCHEMA,
  daemonHost: STRING_SCHEMA,
  daemon: FLEET_DAEMON_INFO_SCHEMA,
  inspected: NUMBER_SCHEMA,
  matched: arraySchema(FLEET_CLEAN_MATCH_SCHEMA),
  stopped: NUMBER_SCHEMA,
  affected: STRING_LIST_SCHEMA,
  skipped: NUMBER_SCHEMA,
}, ['dryRun', 'daemonHost', 'inspected', 'matched', 'stopped', 'affected', 'skipped']);

export const FLEET_ARCHIVE_INPUT_SCHEMA = objectSchema({
  id: STRING_SCHEMA,
}, ['id']);

export const FLEET_ARCHIVE_OUTPUT_SCHEMA = objectSchema({
  archived: BOOLEAN_SCHEMA,
  count: NUMBER_SCHEMA,
  reason: STRING_SCHEMA,
}, ['archived', 'count']);

export const FLEET_UNARCHIVE_OUTPUT_SCHEMA = objectSchema({
  restored: NUMBER_SCHEMA,
}, ['restored']);

export const FLEET_ARCHIVE_FINISHED_OUTPUT_SCHEMA = objectSchema({
  archivedCount: NUMBER_SCHEMA,
}, ['archivedCount']);

export const FLEET_ARCHIVED_LIST_OUTPUT_SCHEMA = objectSchema({
  capturedAt: NUMBER_SCHEMA,
  nodes: arraySchema(PROCESS_NODE_SCHEMA),
}, ['capturedAt', 'nodes']);

export const FLEET_STEER_INPUT_SCHEMA = objectSchema({
  id: STRING_SCHEMA,
  text: { ...STRING_SCHEMA, maxLength: 20_000 },
}, ['id', 'text']);

export const FLEET_STEER_OUTPUT_SCHEMA = objectSchema({
  queued: BOOLEAN_SCHEMA,
  messageId: STRING_SCHEMA,
  woke: BOOLEAN_SCHEMA,
  reason: STRING_SCHEMA,
}, ['queued']);

// ── fleet.observed.steer, drill-in steer of an observed foreign agent ──────
// Rides the foreign session's own control channel (tmux send-keys). STOP is
// never offered on an observed row; this is steer only. ws-only invoke verb.
export const FLEET_OBSERVED_STEER_INPUT_SCHEMA = objectSchema({
  // The observed node id (e.g. `observed:3289628`).
  id: STRING_SCHEMA,
  text: STRING_SCHEMA,
  // Press Enter after typing the text; absent or false types it only.
  submit: BOOLEAN_SCHEMA,
}, ['id', 'text']);

export const FLEET_OBSERVED_STEER_OUTPUT_SCHEMA = objectSchema({
  // queued:true, the text (and Enter, when submitted) reached the pane;
  // submitted says whether Enter was sent. queued:false carries the honest
  // reason (declined, no channel, or a failure of the first send-keys) and
  // nothing was sent; declined:true when the owner said no. queued:'partial',
  // some steps reached the pane before one failed: `sent` lists them in order
  // ('text', then 'Enter' per Enter press), `failed` names the step that did
  // not go out, and submitted says whether an Enter was sent. Do not send the
  // same steer again after 'partial': the text is already in the pane.
  queued: { anyOf: [BOOLEAN_SCHEMA, enumSchema(['partial'])] },
  submitted: BOOLEAN_SCHEMA,
  declined: BOOLEAN_SCHEMA,
  messageId: STRING_SCHEMA,
  reason: STRING_SCHEMA,
  sent: arraySchema(enumSchema(['text', 'Enter'])),
  failed: enumSchema(['text', 'Enter']),
}, ['queued']);

const CHECKPOINT_KIND_SCHEMA = enumSchema(['turn', 'agent-run', 'manual']);
const RETENTION_CLASS_SCHEMA = enumSchema(['short', 'standard', 'forensic']);

export const WORKSPACE_CHECKPOINT_SCHEMA = objectSchema({
  id: STRING_SCHEMA,
  kind: CHECKPOINT_KIND_SCHEMA,
  label: STRING_SCHEMA,
  createdAt: NUMBER_SCHEMA,
  parentId: nullableSchema(STRING_SCHEMA),
  turnId: STRING_SCHEMA,
  agentId: STRING_SCHEMA,
  sessionId: STRING_SCHEMA,
  retentionClass: RETENTION_CLASS_SCHEMA,
  commit: STRING_SCHEMA,
  sizeBytes: NUMBER_SCHEMA,
}, ['id', 'kind', 'label', 'createdAt', 'parentId', 'retentionClass', 'commit', 'sizeBytes']);

export const CHECKPOINTS_LIST_INPUT_SCHEMA = objectSchema({
  kind: CHECKPOINT_KIND_SCHEMA,
  sessionId: STRING_SCHEMA,
  since: NUMBER_SCHEMA,
  limit: NUMBER_SCHEMA,
}, []);

export const CHECKPOINTS_LIST_OUTPUT_SCHEMA = objectSchema({
  checkpoints: arraySchema(WORKSPACE_CHECKPOINT_SCHEMA),
  retentionFailure: objectSchema({
    error: STRING_SCHEMA,
    at: NUMBER_SCHEMA,
  }, ['error', 'at']),
  historyTrimmed: objectSchema({
    count: NUMBER_SCHEMA,
    reason: STRING_SCHEMA,
    at: NUMBER_SCHEMA,
  }, ['count', 'reason', 'at']),
}, ['checkpoints']);

export const CHECKPOINTS_CREATE_INPUT_SCHEMA = objectSchema({
  kind: CHECKPOINT_KIND_SCHEMA,
  label: STRING_SCHEMA,
  retentionClass: RETENTION_CLASS_SCHEMA,
  turnId: STRING_SCHEMA,
  agentId: STRING_SCHEMA,
  sessionId: STRING_SCHEMA,
  paths: STRING_LIST_SCHEMA,
}, ['kind']);

export const CHECKPOINTS_CREATE_OUTPUT_SCHEMA = objectSchema({
  checkpoint: nullableSchema(WORKSPACE_CHECKPOINT_SCHEMA),
  noop: BOOLEAN_SCHEMA,
}, ['checkpoint', 'noop']);

export const CHECKPOINT_DIFF_SCHEMA = objectSchema({
  from: STRING_SCHEMA,
  to: STRING_SCHEMA,
  files: STRING_LIST_SCHEMA,
  nativeRevision: { type: 'string', maxLength: 200, pattern: CHECKPOINT_DIFF_REVISION_PATTERN },
  unifiedDiff: STRING_SCHEMA,
  stat: STRING_SCHEMA,
}, ['from', 'to', 'files', 'unifiedDiff', 'stat']);

export const CHECKPOINTS_DIFF_INPUT_SCHEMA = objectSchema({
  a: STRING_SCHEMA,
  b: STRING_SCHEMA,
}, ['a']);

export const CHECKPOINTS_DIFF_OUTPUT_SCHEMA = objectSchema({
  diff: CHECKPOINT_DIFF_SCHEMA,
}, ['diff']);

export const CHECKPOINT_RESTORE_RESULT_SCHEMA = objectSchema({
  checkpointId: STRING_SCHEMA,
  safetyCheckpointId: nullableSchema(STRING_SCHEMA),
  restoredFiles: STRING_LIST_SCHEMA,
  removedFiles: STRING_LIST_SCHEMA,
  failedPaths: arraySchema(objectSchema({ path: STRING_SCHEMA, reason: STRING_SCHEMA }, ['path', 'reason'])),
}, ['checkpointId', 'safetyCheckpointId', 'restoredFiles', 'removedFiles']);

/**
 * The structured, non-error body returned when `checkpoints.restore` is called
 * WITHOUT confirmation (`result` is null, `refused` is true). It names both
 * acknowledgment paths so a caller can act without guessing, this is an
 * honest "here is how to proceed", not a failure.
 */
/** Another session's changes a restore takes back: that session, its agents that made some of them, the files. */
export const CHECKPOINT_OTHER_SESSION_CHANGES_SCHEMA = objectSchema({
  sessionId: STRING_SCHEMA,
  agentIds: STRING_LIST_SCHEMA,
  files: STRING_LIST_SCHEMA,
}, ['sessionId', 'agentIds', 'files']);

export const CHECKPOINT_RESTORE_REFUSAL_SCHEMA = objectSchema({
  reason: STRING_SCHEMA,
  confirmField: STRING_SCHEMA,
  previewMethod: STRING_SCHEMA,
  options: STRING_LIST_SCHEMA,
  /** confirm:true without naming them: the other sessions whose changes it would take back. */
  otherSessions: arraySchema(CHECKPOINT_OTHER_SESSION_CHANGES_SCHEMA),
}, ['reason', 'confirmField', 'previewMethod', 'options']);

export const CHECKPOINTS_RESTORE_INPUT_SCHEMA = objectSchema({
  id: STRING_SCHEMA,
  paths: STRING_LIST_SCHEMA,
  safetyCheckpoint: BOOLEAN_SCHEMA,
  confirm: BOOLEAN_SCHEMA,
  confirmToken: STRING_SCHEMA,
  /** With confirm:true: the other sessions whose changes the caller takes back, as checkpoints.restorePreview listed them. */
  takeBack: STRING_LIST_SCHEMA,
  /** The caller's own session (its changes are not another's), when its call does not carry it. */
  sessionId: STRING_SCHEMA,
}, ['id']);

export const CHECKPOINTS_RESTORE_OUTPUT_SCHEMA = objectSchema({
  result: nullableSchema(CHECKPOINT_RESTORE_RESULT_SCHEMA),
  refused: BOOLEAN_SCHEMA,
  refusal: nullableSchema(CHECKPOINT_RESTORE_REFUSAL_SCHEMA),
}, ['result', 'refused', 'refusal']);

/** What a restore of a given checkpoint would change, computed from the manager's own diff. */
export const CHECKPOINT_RESTORE_PREVIEW_SCHEMA = objectSchema({
  checkpointId: STRING_SCHEMA,
  label: STRING_SCHEMA,
  affectedPathCount: NUMBER_SCHEMA,
  affectedPathSample: STRING_LIST_SCHEMA,
  stat: STRING_SCHEMA,
  /** The other sessions whose changes this restore takes back (empty: none); the token confirms exactly these. */
  otherSessions: arraySchema(CHECKPOINT_OTHER_SESSION_CHANGES_SCHEMA),
  /** The same, as one sentence a person reads; absent when it takes back no other session's change. */
  takesBack: STRING_SCHEMA,
}, ['checkpointId', 'label', 'affectedPathCount', 'affectedPathSample', 'stat', 'otherSessions']);

// No `paths`: the preview always describes the whole-tree restore, and its token
// is bound to the checkpoint id (and the other sessions' changes it takes back), so
// a scoped preview would describe an action the token does not confirm. A scoped
// restore is requested on checkpoints.restore itself.
export const CHECKPOINTS_RESTORE_PREVIEW_INPUT_SCHEMA = objectSchema({
  id: STRING_SCHEMA,
  /** The caller's own session (its changes are not another's), when its call does not carry it. */
  sessionId: STRING_SCHEMA,
}, ['id']);

export const CHECKPOINTS_RESTORE_PREVIEW_OUTPUT_SCHEMA = objectSchema({
  token: STRING_SCHEMA,
  expiresAt: NUMBER_SCHEMA,
  preview: CHECKPOINT_RESTORE_PREVIEW_SCHEMA,
}, ['token', 'expiresAt', 'preview']);

// ── Per-hunk revert (checkpoints.revertHunkPreview / checkpoints.revertHunk) ──
// A confirm-gated reverse-apply of ONE unified-diff hunk (copied out of a
// checkpoints.diff / sessions.changes.get diff) against the live working tree.
// The preview validates the hunk still reverse-applies cleanly and mints a
// single-use token; the apply consumes it, snapshots, and writes. Both ws-only.

export const CHECKPOINTS_REVERT_HUNK_PREVIEW_INPUT_SCHEMA = objectSchema({
  path: STRING_SCHEMA,
  hunk: STRING_SCHEMA,
  sessionId: STRING_SCHEMA,
}, ['path', 'hunk']);

/**
 * Whether reverting `hunk` in `path` would apply cleanly right now (read-only).
 * `applies:false` with a human-readable `conflict` (and null token) is an honest
 * "this hunk is stale", NOT an error. A token is minted only when `applies:true`.
 */
export const CHECKPOINTS_REVERT_HUNK_PREVIEW_OUTPUT_SCHEMA = objectSchema({
  path: STRING_SCHEMA,
  applies: BOOLEAN_SCHEMA,
  conflict: nullableSchema(STRING_SCHEMA),
  hunkHeader: nullableSchema(STRING_SCHEMA),
  addedLinesRemoved: NUMBER_SCHEMA,
  removedLinesRestored: NUMBER_SCHEMA,
  matchedAtLine: nullableSchema(NUMBER_SCHEMA),
  token: nullableSchema(STRING_SCHEMA),
  expiresAt: nullableSchema(NUMBER_SCHEMA),
}, ['path', 'applies', 'conflict', 'hunkHeader', 'addedLinesRemoved', 'removedLinesRestored', 'matchedAtLine', 'token', 'expiresAt']);

export const CHECKPOINTS_REVERT_HUNK_INPUT_SCHEMA = objectSchema({
  path: STRING_SCHEMA,
  hunk: STRING_SCHEMA,
  sessionId: STRING_SCHEMA,
  confirm: BOOLEAN_SCHEMA,
  confirmToken: STRING_SCHEMA,
}, ['path', 'hunk']);

/** The undo handle recorded before the revert: restore this checkpoint to reverse it. */
export const CHECKPOINTS_REVERT_HUNK_UNDO_SCHEMA = objectSchema({
  restoreCheckpointId: STRING_SCHEMA,
}, ['restoreCheckpointId']);

/** The receipt of a single applied hunk revert, reversible via `undo`. */
export const CHECKPOINTS_REVERT_HUNK_RECEIPT_SCHEMA = objectSchema({
  reverted: BOOLEAN_SCHEMA,
  path: STRING_SCHEMA,
  hunkHeader: STRING_SCHEMA,
  addedLinesRemoved: NUMBER_SCHEMA,
  removedLinesRestored: NUMBER_SCHEMA,
  safetyCheckpointId: nullableSchema(STRING_SCHEMA),
  undo: nullableSchema(CHECKPOINTS_REVERT_HUNK_UNDO_SCHEMA),
  /** The workspace root the hunk was reverted in: the previewed one when a confirmToken was spent. */
  workspaceRoot: STRING_SCHEMA,
}, ['reverted', 'path', 'hunkHeader', 'addedLinesRemoved', 'removedLinesRestored', 'safetyCheckpointId', 'undo']);

/**
 * The non-error body returned when checkpoints.revertHunk is called WITHOUT
 * confirmation (`receipt` null, `refused` true), naming both acknowledgment
 * paths, the same honest-refusal shape checkpoints.restore / rewind.apply use.
 */
export const CHECKPOINTS_REVERT_HUNK_REFUSAL_SCHEMA = objectSchema({
  reason: STRING_SCHEMA,
  confirmField: STRING_SCHEMA,
  previewMethod: STRING_SCHEMA,
  options: STRING_LIST_SCHEMA,
}, ['reason', 'confirmField', 'previewMethod', 'options']);

export const CHECKPOINTS_REVERT_HUNK_OUTPUT_SCHEMA = objectSchema({
  receipt: nullableSchema(CHECKPOINTS_REVERT_HUNK_RECEIPT_SCHEMA),
  refused: BOOLEAN_SCHEMA,
  refusal: nullableSchema(CHECKPOINTS_REVERT_HUNK_REFUSAL_SCHEMA),
}, ['receipt', 'refused', 'refusal']);

// ── Best-of-N held-merge (fleet.attempts.list / .pick / .judge) ─────────────
// Sibling attempts that ran in isolated worktrees and are HELD for a winner
// pick instead of auto-merging (see platform/orchestration/attempts.ts). All
// ws-only invoke verbs.

const ATTEMPT_CANDIDATE_DIFF_SCHEMA = objectSchema({
  files: STRING_LIST_SCHEMA,
  unifiedDiff: STRING_SCHEMA,
  stat: STRING_SCHEMA,
}, ['files', 'unifiedDiff', 'stat']);

const ATTEMPT_USAGE_SCHEMA = objectSchema({
  inputTokens: NUMBER_SCHEMA,
  outputTokens: NUMBER_SCHEMA,
  cacheReadTokens: NUMBER_SCHEMA,
  cacheWriteTokens: NUMBER_SCHEMA,
  reasoningTokens: NUMBER_SCHEMA,
  llmCallCount: NUMBER_SCHEMA,
  turnCount: NUMBER_SCHEMA,
  toolCallCount: NUMBER_SCHEMA,
  costUsd: nullableSchema(NUMBER_SCHEMA),
  costState: enumSchema(['priced', 'unpriced', 'estimated']),
  // Provenance stamped at pricing time (absent on records committed before
  // provenance stamping existed, honest absence, never back-filled).
  costSource: PROCESS_COST_SOURCE_SCHEMA,
  pricingAsOf: STRING_SCHEMA,
}, ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'llmCallCount', 'turnCount', 'toolCallCount', 'costUsd', 'costState']);

const ATTEMPT_CANDIDATE_SCHEMA = objectSchema({
  itemId: STRING_SCHEMA,
  attemptIndex: NUMBER_SCHEMA,
  state: enumSchema(['held-merge', 'failed']),
  title: STRING_SCHEMA,
  worktreePath: nullableSchema(STRING_SCHEMA),
  branch: nullableSchema(STRING_SCHEMA),
  usage: ATTEMPT_USAGE_SCHEMA,
  failureReason: nullableSchema(STRING_SCHEMA),
  diff: nullableSchema(ATTEMPT_CANDIDATE_DIFF_SCHEMA),
}, ['itemId', 'attemptIndex', 'state', 'title', 'worktreePath', 'branch', 'usage', 'failureReason', 'diff']);

/** A model judge's verdict, CLEARLY a model judgment (scoredBy:'model'), always a PROPOSAL. */
export const ATTEMPT_JUDGMENT_SCHEMA = objectSchema({
  proposedWinnerItemId: nullableSchema(STRING_SCHEMA),
  reasons: STRING_LIST_SCHEMA,
  model: nullableSchema(STRING_SCHEMA),
  scoredBy: enumSchema(['model']),
}, ['proposedWinnerItemId', 'reasons', 'model', 'scoredBy']);

/** Actual unresolved siblings are visible without becoming merge candidates. */
const UNRESOLVED_ATTEMPT_SCHEMA = objectSchema({
  itemId: STRING_SCHEMA,
  attemptIndex: NUMBER_SCHEMA,
  title: STRING_SCHEMA,
  // Open scheduling state, as in fleet.graph.get; never a candidate verdict.
  state: STRING_SCHEMA,
  reason: nullableSchema(STRING_SCHEMA),
}, ['itemId', 'attemptIndex', 'title', 'state', 'reason']);

const HELD_MERGE_GROUP_SCHEMA = objectSchema({
  groupId: STRING_SCHEMA,
  workstreamId: STRING_SCHEMA,
  sourceTitle: STRING_SCHEMA,
  ready: BOOLEAN_SCHEMA,
  candidates: arraySchema(ATTEMPT_CANDIDATE_SCHEMA),
  // Additive metadata: old responses remain valid, current owners supply all three.
  attemptCount: NUMBER_SCHEMA,
  selectableCandidateCount: NUMBER_SCHEMA,
  unresolved: arraySchema(UNRESOLVED_ATTEMPT_SCHEMA),
  autoAccept: BOOLEAN_SCHEMA,
  judgment: nullableSchema(ATTEMPT_JUDGMENT_SCHEMA),
}, ['groupId', 'workstreamId', 'sourceTitle', 'ready', 'candidates', 'autoAccept', 'judgment']);

export const FLEET_ATTEMPTS_LIST_INPUT_SCHEMA = objectSchema({
  workstreamId: STRING_SCHEMA,
}, []);

export const FLEET_ATTEMPTS_LIST_OUTPUT_SCHEMA = objectSchema({
  groups: arraySchema(HELD_MERGE_GROUP_SCHEMA),
}, ['groups']);

export const FLEET_ATTEMPTS_PICK_INPUT_SCHEMA = objectSchema({
  groupId: STRING_SCHEMA,
  winnerItemId: STRING_SCHEMA,
  // The confirm step of the one-act pick: absent/false returns the group's
  // candidates + diffs WITHOUT applying (the confirm preview); true applies.
  confirm: BOOLEAN_SCHEMA,
}, ['groupId', 'winnerItemId']);

/** One losing sibling's worktree clean-up as observed (an `EffectOutcome`): done, pending with the check to run, or failed with its refusal. */
const ATTEMPT_LOSER_OUTCOME_SCHEMA = objectSchema({
  id: STRING_SCHEMA,
  outcome: objectSchema({
    state: enumSchema(['done', 'pending', 'unknown', 'failed']),
    observed: objectSchema({ how: STRING_SCHEMA, at: NUMBER_SCHEMA }, ['how', 'at']),
    check: STRING_SCHEMA,
    since: NUMBER_SCHEMA,
    refusal: objectSchema({
      code: STRING_SCHEMA,
      state: STRING_SCHEMA,
      reason: STRING_SCHEMA,
      next: STRING_LIST_SCHEMA,
      retryable: BOOLEAN_SCHEMA,
    }, ['code', 'state', 'reason', 'next', 'retryable']),
  }, ['state']),
}, ['id', 'outcome']);

export const FLEET_ATTEMPTS_PICK_OUTPUT_SCHEMA = objectSchema({
  // True when the winner was actually merged and the losers cleaned; false is
  // the structured confirm refusal carrying the group so a surface renders
  // choice -> confirm -> applied through this ONE verb.
  applied: BOOLEAN_SCHEMA,
  groupId: STRING_SCHEMA,
  winnerItemId: STRING_SCHEMA,
  loserItemIds: STRING_LIST_SCHEMA,
  losers: arraySchema(ATTEMPT_LOSER_OUTCOME_SCHEMA),
  auto: BOOLEAN_SCHEMA,
  requiresConfirm: BOOLEAN_SCHEMA,
  group: HELD_MERGE_GROUP_SCHEMA,
}, ['applied', 'groupId', 'winnerItemId']);

// ── Merge-conflict rows (fleet.conflicts.list / .resolve) ───────────────────
// A conflicted item's KEPT worktree needs a human resolution; the resolve verb
// spawns a seeded session inside that tree (the CI fix-session machinery) and
// the tree is reclaimed when the re-merge lands.

const CONFLICT_ITEM_SCHEMA = objectSchema({
  workstreamId: STRING_SCHEMA,
  itemId: STRING_SCHEMA,
  title: STRING_SCHEMA,
  worktreePath: STRING_SCHEMA,
  branch: STRING_SCHEMA,
  files: STRING_LIST_SCHEMA,
  resolutionSessionId: STRING_SCHEMA,
}, ['workstreamId', 'itemId', 'title', 'worktreePath', 'files']);

export const FLEET_CONFLICTS_LIST_INPUT_SCHEMA = objectSchema({
  workstreamId: STRING_SCHEMA,
}, []);

export const FLEET_CONFLICTS_LIST_OUTPUT_SCHEMA = objectSchema({
  conflicts: arraySchema(CONFLICT_ITEM_SCHEMA),
}, ['conflicts']);

export const FLEET_CONFLICTS_RESOLVE_INPUT_SCHEMA = objectSchema({
  itemId: STRING_SCHEMA,
}, ['itemId']);

export const FLEET_CONFLICTS_RESOLVE_OUTPUT_SCHEMA = objectSchema({
  itemId: STRING_SCHEMA,
  sessionId: STRING_SCHEMA,
  worktreePath: STRING_SCHEMA,
  files: STRING_LIST_SCHEMA,
}, ['itemId', 'sessionId', 'worktreePath', 'files']);

export const FLEET_ATTEMPTS_JUDGE_INPUT_SCHEMA = objectSchema({
  groupId: STRING_SCHEMA,
}, ['groupId']);

export const FLEET_ATTEMPTS_JUDGE_OUTPUT_SCHEMA = ATTEMPT_JUDGMENT_SCHEMA;

export const SESSIONS_SEARCH_INPUT_SCHEMA = objectSchema({
  query: STRING_SCHEMA,
  project: STRING_SCHEMA,
  kind: SHARED_SESSION_KIND_READ_SCHEMA,
  surfaceKind: STRING_SCHEMA,
  status: enumSchema(['active', 'closed']),
  includeClosed: BOOLEAN_SCHEMA,
  limit: NUMBER_SCHEMA,
  cursor: STRING_SCHEMA,
}, []);

export const SESSIONS_SEARCH_OUTPUT_SCHEMA = objectSchema({
  sessions: arraySchema(SHARED_SESSION_RECORD_SCHEMA),
  nextCursor: STRING_SCHEMA,
  hasMore: BOOLEAN_SCHEMA,
}, ['sessions', 'hasMore']);

export const SESSIONS_CHANGES_GET_INPUT_SCHEMA = objectSchema({
  sessionId: STRING_SCHEMA,
}, ['sessionId']);

/**
 * The aggregate workspace file changes a session made, joined over its
 * session-stamped checkpoints (see WorkspaceCheckpointManager.sessionChanges).
 * `checkpointCount: 0` with an empty diff is an honest "nothing recorded for
 * this session", not an error.
 */
export const SESSIONS_CHANGES_GET_OUTPUT_SCHEMA = objectSchema({
  sessionId: STRING_SCHEMA,
  checkpointCount: NUMBER_SCHEMA,
  checkpointIds: STRING_LIST_SCHEMA,
  from: STRING_SCHEMA,
  baseUnavailable: BOOLEAN_SCHEMA,
  attributionApproximate: BOOLEAN_SCHEMA,
  to: STRING_SCHEMA,
  files: STRING_LIST_SCHEMA,
  nativeRevision: { type: 'string', maxLength: 200, pattern: CHECKPOINT_DIFF_REVISION_PATTERN },
  unifiedDiff: STRING_SCHEMA,
  stat: STRING_SCHEMA,
}, ['sessionId', 'checkpointCount', 'checkpointIds', 'from', 'to', 'files', 'unifiedDiff', 'stat']);
