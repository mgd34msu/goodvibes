import type { GatePresetName } from '../gate/presets.js';
import type { HostedHarnessSelectionId } from '../harnesses/index.js';
import type { ProcessOrigin } from '../runtime/fleet/types.js';
/**
 * types.ts, the vocabulary of a daemon-hosted session.
 *
 * A hosted session is a conversation whose loop runs INSIDE the daemon process
 * rather than inside the client that started it. That is the whole difference:
 * the same orchestrator, the same tool registry, the same permission manager a
 * terminal runs, composed on the other side of the wire, so the conversation
 * does not end when the client that opened it goes away.
 *
 * Whether it actually survives that departure is a POLICY, not a property of
 * the engine, and the policy's default is that it does not: users already
 * expect closing a client to end its work, and the capability landing must not
 * silently change what a familiar action does. See {@link HostedDetachPolicy}.
 */

/**
 * What happens to a hosted session when the last attached client detaches.
 *
 * - `kill`, the session is terminated with the reason `detached`. This is the
 *   DEFAULT, and it is the behavior every surface has always had. A session
 *   that no client ever attached to (created without a `clientId`) meets the
 *   same end once it has sat idle, unattached, for one attachment lease.
 * - `survive`, the session stays alive, idle, and reattachable; a later
 *   `sessions.hosted.attach` resumes it with its history.
 *
 * The effective policy for a session is its own override when it was created
 * with one, and the `hostedSessions.detachPolicy` setting otherwise.
 */
export type HostedDetachPolicy = 'kill' | 'survive';

/** Where a hosted session is in its life. */
export type HostedSessionStatus =
  /** Composed and reattachable; no turn is running. */
  | 'idle'
  /** A turn is in flight. */
  | 'running'
  /** Over. `terminatedReason` says why, and it is never empty. */
  | 'terminated';

/**
 * Why a hosted session ended.
 *
 * Every terminal transition carries one of these. A session that vanished for a
 * reason nobody recorded is the failure mode the durability treatment exists to
 * remove, a restart that cannot resume a session reports `restart-unresumable`
 * rather than quietly dropping the record.
 */
export type HostedSessionTerminationReason =
  /**
   * The effective policy was `kill` and no client is attached: the last client
   * detached, or none attached within one attachment lease while the session
   * sat idle (a session created without a `clientId`).
   */
  | 'detached'
  /** An explicit `sessions.hosted.kill`. */
  | 'killed'
  /** The daemon shut down while hosting it. */
  | 'daemon-shutdown'
  /** Restored from disk after a restart, but its composition could not be rebuilt. */
  | 'restart-unresumable'
  /** Dropped at restart because more sessions were on disk than `hostedSessions.maxSessions`. */
  | 'evicted';

/**
 * The record a client sees. Everything here is the daemon's own observation of
 * the session; nothing is a claim the client made about it.
 */
export interface HostedSessionRecord {
  readonly id: string;
  /** Host-written classification only; journal and live authority still prove ownership. */
  readonly nativeConversation?: true;
  /** The absolute workspace root this session's tools operate in. */
  readonly workspaceRoot: string;
  /** A short human label, from the first user message when none was given. */
  readonly title: string;
  readonly status: HostedSessionStatus;
  /**
   * The per-session detach override, or `null` when the session follows the
   * `hostedSessions.detachPolicy` setting. Null is the normal case.
   */
  readonly detachPolicy: HostedDetachPolicy | null;
  /** The policy that WOULD apply right now, the override, else the setting. */
  readonly effectiveDetachPolicy: HostedDetachPolicy;
  /** Client ids currently attached. A session with none is not necessarily dead. */
  readonly attachedClients: readonly string[];
  readonly providerId?: string | undefined;
  readonly modelId?: string | undefined;
  /** Session-owned execution policy, independent of the shared workspace floor. */
  readonly permissionMode?: GatePresetName | undefined;
  /** Active execution harness for this session (`'native'` or a hosted CLI harness id). */
  readonly harness?: HostedHarnessSelectionId | undefined;
  readonly createdAt: number;
  readonly updatedAt: number;
  /** Turns completed, errored or cancelled, every turn that ran. */
  readonly turnCount: number;
  /** Messages in the conversation, including the ones restored from disk. */
  readonly messageCount: number;
  readonly lastTurnAt?: number | undefined;
  readonly terminatedAt?: number | undefined;
  readonly terminatedReason?: HostedSessionTerminationReason | undefined;
  /**
   * True when this record came back from disk after a daemon restart and its
   * loop has not been rebuilt yet. It is reattachable; the rebuild happens on
   * the first attach or turn.
   */
  readonly restoredFromDisk: boolean;
  /**
   * The surface this session was created for. Persisted so a session restored
   * after a daemon restart keeps the identity it was created with, rebuilding
   * it as the host's own surface would move its client-owned settings to a
   * different file halfway through its life.
   */
  readonly originSurface?: string | undefined;
  /** Originating client provenance (host, program, PID, principal), when known. */
  readonly clientOrigin?: ProcessOrigin | undefined;
  /**
   * The session's maker was the owner in person (daemon/method-owner-decision.ts `ownerHimself`: their signed-in session or
   * their verified program), recorded by the daemon at `sessions.hosted.create` from the credential that made it, never
   * from anything the caller wrote. In their own session, what they send in person is their own turn, decided under their mode
   * (hosted-sessions/spine-intake.ts); a session anyone else made stays someone else's input whoever types into it.
   */
  readonly madeByOwner?: true | undefined;
  /**
   * The contracts this session started, oldest first
   * (docs/design/contract-runner.md section 7.1). Their trees live in the
   * contract store; a record persisted before contracts existed loads with none.
   */
  readonly contractIds: readonly string[];
  /**
   * Why the latest save of this session to disk failed. While it is set, what
   * the session did since its last good save is lost if the daemon restarts.
   * Unset again by the next save that succeeds; never written to disk.
   */
  readonly saveError?: string | undefined;
}

/** One message of a hosted session's history, as a client renders it. */
export interface HostedSessionHistoryMessage {
  readonly role: 'user' | 'assistant' | 'system' | 'tool';
  readonly content: string;
  readonly at?: number | undefined;
  /** The tool calls an assistant row made, so a mirror keeps the model's tool history. */
  readonly toolCalls?: readonly HostedSessionHistoryToolCall[] | undefined;
  /** The call a tool row answers. */
  readonly callId?: string | undefined;
  /** On a user or assistant row: the correlation id of the submitted request whose turn wrote it; absent when that turn carried none. */
  readonly correlationId?: string | undefined;
}

/** One tool call of an assistant history row. */
export interface HostedSessionHistoryToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}

/** The lifecycle transitions published on the hosted-session event channel. */
export type HostedSessionLifecycleEvent =
  | 'hosted-session-created'
  | 'hosted-session-attached'
  | 'hosted-session-detached'
  | 'hosted-session-turn-started'
  | 'hosted-session-turn-ended'
  | 'hosted-session-terminated'
  | 'hosted-session-restored'
  /** A contract was started in the session; `detail` is its id, and the record's `contractIds` lists it. */
  | 'hosted-session-contract-started'
  /** The session said a contract's question for its owner, or the contract's outcome; `detail` is the line. */
  | 'hosted-session-contract-notice';

/** The payload of every hosted-session lifecycle notice. */
export interface HostedSessionUpdatePayload {
  readonly event: HostedSessionLifecycleEvent;
  readonly session: HostedSessionRecord;
  readonly createdAt: number;
  /**
   * Which client the transition is about, for attach/detach. Absent for
   * transitions that are not about one client.
   */
  readonly clientId?: string | undefined;
  /** Free-text detail: the termination reason, the turn outcome, the restore verdict. */
  readonly detail?: string | undefined;
}

/** What `sessions.hosted.create` was asked for. */
export interface CreateHostedSessionInput {
  /** Absolute path. A relative one is refused rather than resolved against the daemon's cwd. */
  readonly workspaceRoot: string;
  readonly title?: string | undefined;
  readonly providerId?: string | undefined;
  readonly modelId?: string | undefined;
  /** Optional initial hosted CLI harness selection (`'native'` by default). */
  readonly harness?: HostedHarnessSelectionId | undefined;
  /** Sent as the first user message once the session is composed. */
  readonly initialPrompt?: string | undefined;
  /** Per-session override of the detach policy. Omitted ⇒ follow the setting. */
  readonly detachPolicy?: HostedDetachPolicy | undefined;
  /**
   * The client creating it, attached immediately when given. Without one, a
   * session under the `kill` policy ends once it has been idle and unattached
   * for one attachment lease; pass `detachPolicy: 'survive'` to keep it.
   */
  readonly clientId?: string | undefined;
  /**
   * The authenticated principal creating it: an owner of the session from the
   * start (with or without `clientId`), and the only principal that can later
   * detach `clientId`.
   */
  readonly principalId?: string | undefined;
  /**
   * The surface this session was created FOR, `agent`, `tui`, `webui`.
   *
   * A hosted session is composed inside the host, but it does not BELONG to the
   * host. Its client-owned settings (rendering, transcript display, wake-word
   * selection) are the originating surface's, and they live in that surface's
   * own store. Without this the session silently inherited whatever identity the
   * workspace floor happened to carry, and an agent conversation ran the whole
   * way through as `tui`: every client-owned read and write it performed
   * resolved against `~/.goodvibes/tui/settings.json` while the live agent
   * process was reading `~/.goodvibes/agent/settings.json`. The model was asked
   * to turn the wake word on, wrote `voice.wake.enabled` to the TUI's store,
   * read it back as `true`, and reported success. Nothing about the agent had
   * changed.
   *
   * Omitted ⇒ the host's own surface, which is correct only for a session the
   * host created for itself.
   */
  readonly originSurface?: string | undefined;
  /**
   * Set by the create route only: the credential that asked is the owner in person (`ownerHimself`). The record keeps
   * it ({@link HostedSessionRecord.madeByOwner}) and the first prompt runs as their own turn.
   */
  readonly madeByOwner?: true | undefined;
  /** Originating client provenance resolved from `sessions.hosted.create`, when known. */
  readonly clientOrigin?: ProcessOrigin | undefined;
}
