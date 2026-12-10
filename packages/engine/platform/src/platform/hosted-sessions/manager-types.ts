/**
 * manager-types.ts, public contracts, internal state, and core state guards for
 * HostedSessionManager.
 *
 * Leaf module of the manager decomposition: everything the sibling manager
 * modules share without creating circular imports back to manager.ts. All
 * public types and constants declared here are re-exported by manager.ts.
 */

import type { FailureReadOptions } from '@goodvibes/engine/errors';
import type { SessionLiveTurnControls } from '../control-plane/routes/session-runtime.js';
import {
  isHarnessPaused,
  type HostedHarnessManager,
  type HostedHarnessSelectionId,
} from '../harnesses/index.js';
import type { AnyRuntimeEvent, RuntimeEventBus, RuntimeEventEnvelope } from '../runtime/events/index.js';
import type {
  createNativeContinuationSnapshotOwner,
  NativeConversationContinuation,
} from '../workflow/work-ledger/native-continuation-context.js';
import {
  HOSTED_ATTACHMENT_DEFAULT_LEASE_MS,
  clampAttachmentLease,
  type HostedSessionAttachments,
} from './attachments.js';
import type { HostedContractWorkAdapter } from './contract-work-adapter.js';
import {
  HostedSessionArgumentError,
  HostedSessionLimitError,
  HostedSessionNotFoundError,
  HostedSessionTerminatedError,
} from './errors.js';
import type { HostedSessionRuntime } from './session-runtime.js';
import type { HostedSessionSpine, HostedSessionSpineIntake } from './spine-intake.js';
import type { HostedSessionLoadReport, HostedSessionStore } from './store.js';
import type { HostedDaemonRequestPath, HostedSurfaceTurn, HostedSurfaceTurns } from './surface-turn.js';
import type {
  CreateHostedSessionInput,
  HostedDetachPolicy,
  HostedSessionHistoryMessage,
  HostedSessionRecord,
} from './types.js';
import type {
  HostedWorkspaceFloorFactory,
  HostedWorkspaceFloorLease,
  HostedWorkspaceFloors,
} from './workspace-floor.js';
import { allowedRootFor, outsideAllowedRootsMessage } from './workspace-roots.js';

/** The wire event every hosted-session lifecycle notice is published on. */
export const HOSTED_SESSION_WIRE_EVENT = 'hosted-session-update';

/** The subset of the control-plane gateway this engine publishes through. */
export interface HostedSessionEventPublisher {
  publishEvent(event: string, payload: unknown, filter?: { clientId?: string }): void;
  /** Retention only: native turn frames can precede the first attached reader. */
  retainRuntimeEvent?(domain: 'turn' | 'tools', envelope: RuntimeEventEnvelope<AnyRuntimeEvent['type'], AnyRuntimeEvent>): void;
  /**
   * Live control-plane clients, when the publisher is the gateway. Read as the
   * second renewal signal for an attachment lease, see ./attachments.ts.
   */
  listClients?(): readonly { readonly id: string }[];
  /**
   * Whether this client's control-plane connection is open right now. Preferred
   * over `listClients`, which also lists clients that disconnected recently.
   */
  isClientConnected?(clientId: string): boolean;
  /**
   * Told which sessions a principal owns, when the publisher is the gateway:
   * a client holding `read:own-sessions` receives those sessions' frames only.
   */
  setSessionOwnership?(ownedBy: ((sessionId: string, principalId: string) => boolean) | null): void;
}

/** The live settings this engine reads. Read on every use, never cached. */
export interface HostedSessionSettings {
  /** `hostedSessions.detachPolicy`, the default when a session carries no override. */
  detachPolicy(): HostedDetachPolicy;
  /** `hostedSessions.maxSessions`, the cap on LIVE (non-terminated) sessions. */
  maxSessions(): number;
  /** `hostedSessions.attachmentTtlMs`, how long an attachment stands unrenewed. */
  attachmentTtlMs?(): number;
  /** `provider.harness`, the default session harness when a session carries no explicit override. */
  defaultHarness?(): HostedHarnessSelectionId;
}

/**
 * What the host is told about each session's live conversation, so it can
 * rewind that conversation in place and keep the turn boundaries a rewind cuts at.
 */
export interface HostedSessionConversations {
  /** The session's loop was built (create or rebuild). `save` writes the transcript after a change made outside a turn, such as a rewind. */
  opened(sessionId: string, conversation: HostedSessionRuntime['conversation'], save: () => Promise<void>): void;
  /** One of the session's turns completed; the conversation is as that turn left it. */
  turnCompleted(sessionId: string, turnId: string): void;
  /** The session's loop was taken apart; `ended` when the session was terminated and will not be built again. */
  closed(sessionId: string, ended: boolean): void;
}

/** Per-session live-turn registration, so the session verbs can reach a hosted turn. */
export interface HostedLiveTurnRegistry {
  bindSession(sessionId: string, controls: SessionLiveTurnControls): void;
  unbindSession(sessionId: string, controls: SessionLiveTurnControls): void;
}

export interface HostedSessionManagerOptions {
  readonly failureReading?: FailureReadOptions | undefined;
  readonly floorFactory: HostedWorkspaceFloorFactory;
  /** Fences and drains native dispatch ownership before runtime teardown. */
  readonly closeNativeTurns?: (() => Promise<void>) | undefined;
  readonly store: HostedSessionStore;
  readonly settings: HostedSessionSettings;
  /** The runtime bus turn events are observed on, the daemon's own. */
  readonly runtimeBus: RuntimeEventBus;
  /** The base system prompt for a hosted turn, per session. */
  readonly systemPrompt: (input: { readonly sessionId: string; readonly workspaceRoot: string }) => string;
  /**
   * The product turns this host offers by origin surface (surface-turn.ts): a
   * session created for one of them runs with that surface's tools and prompt,
   * on create and on every rebuild. Omitted, or no entry for the surface ⇒ the
   * platform tools and `systemPrompt`.
   */
  readonly surfaceTurns?: HostedSurfaceTurns | undefined;
  /** Registers each hosted session's live-turn controls; omitted ⇒ the session verbs cannot reach hosted turns. */
  readonly liveTurns?: HostedLiveTurnRegistry | undefined;
  /** Told of each session's live conversation; omitted ⇒ the host cannot rewind a hosted conversation. */
  readonly conversations?: HostedSessionConversations | undefined;
  /** The shared session broker, so hosted sessions appear in `sessions.list`. */
  readonly spine?: HostedSessionSpine | undefined;
  /** The daemon's bearer token, read live, handed to each session's tools for the Cloudflare status. */
  readonly cloudflareAuthToken?: (() => string | null) | undefined;
  /**
   * The owner inbox, handed to each session for its `query` tool. A session that
   * ends settles its questions here: open ones are withdrawn and answers still
   * waiting for it are marked not deliverable, since it cannot be opened again.
   */
  readonly ownerQuestions?: import('./session-runtime.js').HostedSessionRuntimeOptions['ownerQuestions'];
  /** The daemon's trigger supervisor, for each hosted session's `trigger` tool. */
  readonly triggers?: import('./session-runtime.js').HostedSessionRuntimeOptions['triggers'];
  /** The daemon's artifact store: a native request's attachments are read from it for its turn, as a chat message's are. */
  readonly artifacts?: Pick<import('../companion/companion-chat-attachments.js').CompanionChatArtifactStore, 'readContent'> | undefined;
  /** The daemon's project work plan, for each hosted session's `work_plan` tool. */
  readonly workPlan?: import('./session-runtime.js').HostedSessionRuntimeOptions['workPlan'];
  /** Unified manager for ToS-safe hosted CLI harnesses (`claude-code`, `codex`, `antigravity`, `opencode`, `acp`). */
  readonly hostedHarnesses?: HostedHarnessManager | undefined;
  /** Whether a workspace root is acceptable. Omitted ⇒ any absolute path. */
  readonly isWorkspaceUsable?: ((workspaceRoot: string) => boolean) | undefined;
  /**
   * The folders work may run in (see workspace-roots.ts), read at each create.
   * A workspaceRoot outside all of them is refused with them named. Omitted ⇒
   * no folder restriction (narrow compositions and tests).
   */
  readonly allowedWorkspaceRoots?: (() => readonly string[]) | undefined;
  /**
   * How often queued inputs are collected and each live session's participant
   * heartbeat is refreshed. Default 750ms, the same order as every other
   * inbound-dispatch client here, and the reason a steer reaches a hosted turn
   * in well under a second rather than on some slower sweep.
   */
  readonly intakeIntervalMs?: number | undefined;
  /** Clock seam for tests. */
  readonly now?: (() => number) | undefined;
  /** How often lapsed attachments are swept. Omitted ⇒ see attachmentSweepIntervalFor. */
  readonly attachmentSweepIntervalMs?: number | undefined;
}

/** What `attach` hands back: the record plus the history a client renders. */
export interface HostedSessionAttachment {
  readonly session: HostedSessionRecord;
  readonly history: readonly HostedSessionHistoryMessage[];
  /**
   * The daemon clock (ms) when `history` was read, present only while no turn
   * is running. Every frame the daemon replays to a new event stream that is
   * stamped at or before this is already in `history`; a running turn's frames
   * may not be, so none is promised then and a client keeps every replayed frame.
   */
  readonly historyAsOf?: number | undefined;
}

/** How long a native host waiting for its session rechecks without a wake, for a wake that was missed. */
export const NATIVE_AVAILABILITY_FALLBACK_MS = 1_000;
export const RESTART_NOTICE = 'This session was interrupted by a daemon restart. The turn that was running did not finish.';

export interface NativeCheckpointWrite {
  readonly context: NativeConversationContinuation;
  readonly done: Promise<void>;
  /** The conversation revision the saved transcript was taken at. */
  readonly revision: number;
}

export interface NativeDurableEntry {
  readonly revision: number;
  readonly context: NativeConversationContinuation | null;
}

export type NativeContinuationSnapshotOwner = ReturnType<typeof createNativeContinuationSnapshotOwner>;

export interface LiveSession {
  record: HostedSessionRecord;
  /** Composed on demand: a restored session has none until it is attached or driven. */
  runtime: HostedSessionRuntime | null;
  lease: HostedWorkspaceFloorLease | null;
  /** Restored conversation payload, replayed when the runtime is composed. */
  restoredConversation: unknown;
  readonly attached: HostedSessionAttachments;
  /** Admitted setup must settle before its final termination write. */
  initialization: Promise<void> | null;
  composition: Promise<void> | null;
  parking: Promise<void> | null;
  termination: Promise<HostedSessionRecord> | null;
  /** The final transcript is on disk and no longer held in memory; nothing may persist this session again. */
  released?: true;
  /** The session's mode was chosen for it (by its creator or since), not copied from the saved setting. */
  modeChosen?: true;
}

export interface HostedSessionManagerState {
  /** The manager instance itself, used as the hostedLifecycleCallbacks owner token. */
  readonly owner: object;
  readonly options: HostedSessionManagerOptions;
  readonly sessions: Map<string, LiveSession>;
  readonly floors: HostedWorkspaceFloors;
  readonly now: () => number;
  publisher: HostedSessionEventPublisher | null;
  alerter: ((text: string) => void) | null;
  requestPath: HostedDaemonRequestPath | null;
  readonly busUnsubscribers: (() => void)[];
  /** Waiters for a session's next turn start or end (waitForNativeAvailability). */
  readonly turnWaiters: Map<string, Set<() => void>>;
  disposed: boolean;
  disposal: Promise<void> | null;
  /** Initial registration and persistence must settle before shutdown saves. */
  readonly creations: Set<Promise<HostedSessionRecord>>;
  lastLoadReport: HostedSessionLoadReport | null;
  /** The spine half: registration, heartbeats, and collecting queued inputs. */
  readonly spine: HostedSessionSpineIntake;
  /** Sweeps attachments whose lease ran out, see ./attachments.ts. */
  attachmentTimer: ReturnType<typeof setInterval> | null;
  contractWorkAdapter: HostedContractWorkAdapter | null;
  /** Only completed, durably stored turn checkpoints may become admission context. */
  readonly nativeCheckpoints: Map<string, NativeConversationContinuation | null>;
  readonly nativeCheckpointWrites: Map<string, NativeCheckpointWrite>;
  /** The last transcript this process saved durably, by conversation revision. */
  readonly nativeDurable: Map<string, NativeDurableEntry>;
  readonly nativeContinuationOwners: WeakMap<LiveSession, NativeContinuationSnapshotOwner>;
  /** Per-session serialization chain for concurrent harness selection writes. */
  readonly harnessSelectionWrites: Map<string, Promise<unknown>>;
}

/** The product turn a session created for `originSurface` runs as, spread into its runtime options. */
export function surfaceTurnFor(
  state: HostedSessionManagerState,
  originSurface: string | undefined,
): { readonly surfaceTurn?: HostedSurfaceTurn; readonly daemonRequests?: HostedDaemonRequestPath } {
  const turn = originSurface ? state.options.surfaceTurns?.[originSurface] : undefined;
  if (!turn) return {};
  return state.requestPath ? { surfaceTurn: turn, daemonRequests: state.requestPath } : { surfaceTurn: turn };
}

/** The configured attachment lease, clamped. Read live, never cached. */
export function attachmentLeaseMs(state: HostedSessionManagerState): number {
  return clampAttachmentLease(state.options.settings.attachmentTtlMs?.(), HOSTED_ATTACHMENT_DEFAULT_LEASE_MS);
}

/** The policy that applies to a session right now. */
export function effectivePolicy(state: HostedSessionManagerState, override: HostedDetachPolicy | null): HostedDetachPolicy {
  return override ?? state.options.settings.detachPolicy();
}

/** The configured default session harness (`provider.harness`), falling back to `'native'`. */
export function defaultHarness(state: HostedSessionManagerState): HostedHarnessSelectionId {
  const raw = state.options.settings.defaultHarness?.() ?? 'native';
  return isHarnessPaused(raw) ? 'native' : raw;
}

export function refreshEffective(state: HostedSessionManagerState, live: LiveSession): HostedSessionRecord {
  const effective = effectivePolicy(state, live.record.detachPolicy);
  if (effective !== live.record.effectiveDetachPolicy) {
    live.record = { ...live.record, effectiveDetachPolicy: effective };
  }
  return live.record;
}

/** Every hosted session, newest first. Terminated ones only when asked for. */
export function listSessions(
  state: HostedSessionManagerState,
  options?: { readonly includeTerminated?: boolean | undefined },
): readonly HostedSessionRecord[] {
  const includeTerminated = options?.includeTerminated === true;
  return [...state.sessions.values()]
    .map((live) => refreshEffective(state, live))
    .filter((record) => includeTerminated || record.status !== 'terminated')
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

/** Whether a client holds an attachment to the session now, so a person there can be asked. */
export function hasAttachedClient(state: HostedSessionManagerState, sessionId: string): boolean {
  return (state.sessions.get(sessionId)?.attached.size ?? 0) > 0;
}

export function assertSessionCapacity(state: HostedSessionManagerState): void {
  const liveCount = listSessions(state).length;
  const maxSessions = state.options.settings.maxSessions();
  if (liveCount >= maxSessions) {
    throw new HostedSessionLimitError(
      `This daemon already hosts ${liveCount} sessions, the configured maximum (hostedSessions.maxSessions). Kill one, or raise the setting.`,
    );
  }
}

export function requireWorkspace(state: HostedSessionManagerState, raw: string): string {
  const workspaceRoot = raw.trim();
  if (!workspaceRoot.startsWith('/')) {
    throw new HostedSessionArgumentError(
      `workspaceRoot must be an absolute path; '${raw}' is not. A relative path would be resolved against the daemon's own directory, which is not where the caller meant.`,
    );
  }
  if (state.options.isWorkspaceUsable && !state.options.isWorkspaceUsable(workspaceRoot)) {
    throw new HostedSessionArgumentError(`workspaceRoot '${workspaceRoot}' is not a directory this daemon can host a session in.`);
  }
  const roots = state.options.allowedWorkspaceRoots?.();
  if (roots !== undefined && allowedRootFor(workspaceRoot, roots) === undefined) {
    throw new HostedSessionArgumentError(outsideAllowedRootsMessage(workspaceRoot, roots));
  }
  return workspaceRoot;
}

export function requireKnown(state: HostedSessionManagerState, sessionId: string): LiveSession {
  const live = state.sessions.get(sessionId);
  if (!live) throw new HostedSessionNotFoundError(sessionId);
  return live;
}

export function requireLive(state: HostedSessionManagerState, sessionId: string): LiveSession {
  const live = requireKnown(state, sessionId);
  if (live.record.status === 'terminated') {
    throw new HostedSessionTerminatedError(sessionId, live.record.terminatedReason);
  }
  return live;
}

export function assertUsable(state: HostedSessionManagerState): void {
  if (state.disposed) throw new Error('The hosted-session engine has been disposed.');
}

export function assertSessionUsable(state: HostedSessionManagerState, live: LiveSession): void {
  assertUsable(state);
  requireLive(state, live.record.id);
}

/** A session's keyed tool state stays while the session is live or its record is still stored. */
export function isSessionHeld(state: HostedSessionManagerState, sessionToken: string): boolean {
  return state.sessions.has(sessionToken) || state.options.store.has(sessionToken);
}

export function wakeTurnWaiters(state: HostedSessionManagerState, sessionId: string): void {
  const waiters = state.turnWaiters.get(sessionId);
  if (!waiters) return;
  state.turnWaiters.delete(sessionId);
  for (const wake of [...waiters]) wake();
}

export function defaultTitle(input: CreateHostedSessionInput, workspaceRoot: string): string {
  const prompt = input.initialPrompt?.trim();
  if (prompt) return prompt.length > 60 ? `${prompt.slice(0, 57)}...` : prompt;
  const leaf = workspaceRoot.replace(/\/+$/, '').split('/').pop();
  return leaf ? `Hosted session in ${leaf}` : 'Hosted session';
}
