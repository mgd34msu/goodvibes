/**
 * Multi-session Orchestration, Core Types
 *
 * Global task references across sessions,
 * status/dependency propagation, and scoped cancellation semantics.
 */

import type { TaskLifecycleState } from '../../runtime/store/domains/tasks.js';

// ── Cross-session task reference ─────────────────────────────────────────────

/**
 * A globally addressable reference to a task that may live in any session.
 *
 * The combination of sessionId + taskId is universally unique within a
 * goodvibes-platform process. Refs survive session reconnect/resume because
 * sessionId is stable (matches the durable identity in the remote substrate).
 */
export interface CrossSessionTaskRef {
  /** Stable session ID that owns this task (matches DurableIdentity.sessionId). */
  readonly sessionId: string;
  /** Task ID within that session. */
  readonly taskId: string;
  /** Human-readable title for display in the graph view. */
  readonly title: string;
  /** Current lifecycle status, propagated on update. */
  status: TaskLifecycleState;
  /** Epoch ms when this ref was created. */
  readonly createdAt: number;
  /** Epoch ms of last status update. */
  updatedAt: number;
  /** Optional label applied at link time. */
  label?: string | undefined;
}

// ── Dependency edge ───────────────────────────────────────────────────────────

/**
 * A directed dependency edge between two cross-session task refs.
 *
 * Semantics: `from` depends on `to` (i.e., `from` should not start until
 * `to` is completed or cancelled).
 */
export interface TaskDependencyEdge {
  /** The task that depends on another. */
  readonly fromRef: Pick<CrossSessionTaskRef, 'sessionId' | 'taskId'>;
  /** The task being depended upon. */
  readonly toRef: Pick<CrossSessionTaskRef, 'sessionId' | 'taskId'>;
  /** Epoch ms when the dependency was established. */
  readonly linkedAt: number;
  /** Optional human-readable reason for the dependency. */
  readonly reason?: string | undefined;
}

// ── Handoff record ────────────────────────────────────────────────────────────

/**
 * Records a task handoff, when a task's continuation is transferred from
 * one session to another. Handoffs preserve causal context across reconnects.
 */
export interface TaskHandoffRecord {
  /** Unique handoff ID. */
  readonly handoffId: string;
  /** The task being handed off. */
  readonly taskRef: Pick<CrossSessionTaskRef, 'sessionId' | 'taskId'>;
  /** Session ID handing off the task (source). */
  readonly fromSessionId: string;
  /** Session ID receiving the task (destination). */
  readonly toSessionId: string;
  /** Human-readable reason for the handoff. */
  readonly reason?: string | undefined;
  /** Epoch ms when the handoff was initiated. */
  readonly initiatedAt: number;
  /** Whether the handoff completed (destination session acknowledged it). */
  acknowledged: boolean;
  /** Epoch ms when the destination acknowledged. */
  acknowledgedAt?: number | undefined;
  /** The source task's status before the handoff held it 'blocked'; restored on acknowledgement. */
  readonly previousStatus?: TaskLifecycleState | undefined;
}

// ── Cancellation scope ────────────────────────────────────────────────────────

/**
 * Defines the scope of a cross-session cancellation operation.
 *
 * - `task`  , Cancel only the specific task.
 * - `subtree`, Cancel the task and all transitive dependents (tasks that
 *               depend on this one directly or indirectly).
 * - `session`, Cancel all tasks owned by the given session.
 */
export type CancellationScope = 'task' | 'subtree' | 'session';

/**
 * The set of valid cancellation scope values, exported for use in command
 * handlers to avoid duplication.
 */
export const VALID_SCOPES: ReadonlyArray<CancellationScope> = ['task', 'subtree', 'session'] as const;

/**
 * Parameters for a scoped cancellation request.
 */
export interface CancellationRequest {
  /** Session ID of the task to cancel (required for task/subtree scope). */
  sessionId: string;
  /** Task ID to cancel (required for task/subtree scope; ignored for session scope). */
  taskId?: string | undefined;
  /** Cancellation scope, defaults to 'task'. */
  scope: CancellationScope;
  /** Human-readable reason surfaced to the task owner. */
  reason?: string | undefined;
  /** Epoch ms when the cancellation was requested. */
  readonly requestedAt: number;
  /** When true, subtree cancellation stays within `sessionId` and skips cross-session dependents. */
  readonly sameSessionOnly?: boolean | undefined;
}

/**
 * Result of a scoped cancellation operation.
 */
export interface CancellationResult {
  /** Whether the cancellation was fully applied. */
  ok: boolean;
  /** Task refs that were cancelled as part of this operation. */
  cancelled: Array<Pick<CrossSessionTaskRef, 'sessionId' | 'taskId' | 'title'>>;
  /** Task refs that could not be cancelled (e.g. already terminal). */
  skipped: Array<Pick<CrossSessionTaskRef, 'sessionId' | 'taskId' | 'title'> & { reason: string }>;
  /** Error message if the operation failed entirely. */
  error?: string | undefined;
}

// ── Graph snapshot ────────────────────────────────────────────────────────────

/**
 * A point-in-time snapshot of the full cross-session task graph.
 *
 * Used for persistence, reconnect hydration, and the `/session graph` display.
 */
export interface SessionTaskGraphSnapshot {
  /** Schema version, increment on breaking changes. */
  readonly version: 1;
  /** Epoch ms when this snapshot was taken. */
  readonly snapshotAt: number;
  /** All tracked cross-session task refs, keyed by `${sessionId}:${taskId}`. */
  readonly refs: Record<string, CrossSessionTaskRef>;
  /** All dependency edges. */
  readonly edges: TaskDependencyEdge[];
  /** All handoff records. */
  readonly handoffs: TaskHandoffRecord[];
}

// ── Graph key helper ──────────────────────────────────────────────────────────

/**
 * Build a stable composite key for a cross-session task ref.
 *
 * @param sessionId - The owning session ID.
 * @param taskId - The task ID within that session.
 * @returns A colon-delimited composite key suitable for Map/Record keying.
 *   A `:` or `\` inside the session id is escaped, so `a:b` + `c` and `a` + `b:c`
 *   never share a key; ids without those characters are unchanged.
 */
export function makeRefKey(sessionId: string, taskId: string): string {
  return `${sessionId.replace(/[\\:]/g, (char) => `\\${char}`)}:${taskId}`;
}

/**
 * The namespace every task ref was written under before the task tool was bound
 * to real runtime session identity.
 *
 * The tool used to take its owning `sessionId` straight from the model's tool
 * input and fall back to the literal `'local'` when it was absent, which it
 * almost always was. So a store whose whole purpose is keying work by session
 * ended up with most of its records under one shared, meaningless key.
 *
 * Those records are real user data and they stay readable. What cannot be done
 * is guess which real session each one belonged to: that information was never
 * written down and cannot be recovered. So this namespace is deliberately
 * EXEMPT from owner-existence reaping, asking "does session `local` still
 * exist?" is a question with no true answer, and answering it "no" would delete
 * the user's task graph wholesale on the first sweep after upgrading. It is
 * bounded by age and count like everything else, and what it loses is
 * disclosed separately so the drain-down is visible rather than silent.
 */
export const LEGACY_TASK_NAMESPACE = 'local';

/**
 * True when `sessionId` belongs to the pre-binding legacy namespace and must
 * therefore never be judged by an owner-existence predicate.
 *
 * Only the exact literal counts. A real session whose id happens to be typed by
 * a user as something free-form is still a real session; this is specifically
 * the default the old tool substituted when the model supplied nothing.
 */
export function isLegacyTaskNamespace(sessionId: string): boolean {
  return sessionId === LEGACY_TASK_NAMESPACE;
}
