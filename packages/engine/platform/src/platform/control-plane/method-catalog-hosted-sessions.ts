/**
 * method-catalog-hosted-sessions.ts, the verbs that drive a session whose loop
 * runs INSIDE the daemon.
 *
 * ── What is deliberately NOT here ──────────────────────────────────────────
 *
 * There is no `sessions.hosted.steer`, no `sessions.hosted.cancel`, no
 * `sessions.hosted.queuedMessages.*`. Those verbs exist, `sessions.steer`,
 * `sessions.followUp`, `sessions.toolCalls.cancel`,
 * `sessions.queuedMessages.list/edit/delete`, and they now resolve a hosted
 * session's id the same way they resolve the daemon's local runtime. Minting a
 * parallel family for the same operations is how two spellings of one action
 * drift apart.
 *
 * There is also no token-stream verb, and there does not need to be. The hosted
 * loop is the ordinary Orchestrator, so it emits STREAM_DELTA, tool
 * starts/results and turn transitions on the runtime bus already stamped with
 * the hosted session's id (`createEmitterContext(sessionId, turnId)`), and
 * `GET /api/sessions/:id/events` streams them.
 *
 * That route did NOT always carry all of it. It subscribed on DEFAULT_DOMAINS,
 * which includes `turn` but not `tools`, so a remote renderer received text
 * deltas, turn lifecycle and usage, and no tool call or tool result at all. It
 * also delivered every OTHER session's frames down a path that names one
 * session. Both are fixed at the route (see `openSessionEventStream` in
 * daemon/http/router.ts): it subscribes on RENDER_GRADE_SESSION_DOMAINS, the
 * defaults plus `tools`, and scopes delivery to its own session id.
 *
 * What IS here is the lifecycle nobody could express: bring a hosted session
 * into being, join it, leave it (which is where the detach policy is applied),
 * end it, and list what exists.
 */
import type { GatewayMethodDescriptor } from './method-catalog-shared.js';
import { IDEMPOTENCY_KEY_REPLAY } from './idempotent-replay.js';
import { SESSION_GATE_PRESET_NAMES } from '../gate/presets.js';
import { HOSTED_HARNESS_SELECTION_IDS } from '../harnesses/types.js';
import {
  BOOLEAN_SCHEMA,
  NUMBER_SCHEMA,
  STRING_SCHEMA,
  arraySchema,
  methodDescriptor,
  objectSchema,
} from './method-catalog-shared.js';
import { PROCESS_ORIGIN_SCHEMA } from './operator-contract-schemas-fleet.js';

/** `kill` | `survive`, see the detach descriptor for what each does. */
const DETACH_POLICY_SCHEMA: Record<string, unknown> = { type: 'string', enum: ['kill', 'survive'] };
const HOSTED_SESSION_STATUS_SCHEMA: Record<string, unknown> = { type: 'string', enum: ['idle', 'running', 'terminated'] };
const HISTORY_ROLE_SCHEMA: Record<string, unknown> = { type: 'string', enum: ['user', 'assistant', 'system', 'tool'] };

/** The record every hosted-session verb returns. */
export const HOSTED_SESSION_RECORD_SCHEMA = objectSchema({
  id: STRING_SCHEMA,
  nativeConversation: { type: 'boolean', const: true },
  workspaceRoot: STRING_SCHEMA,
  title: STRING_SCHEMA,
  status: HOSTED_SESSION_STATUS_SCHEMA,
  detachPolicy: { anyOf: [DETACH_POLICY_SCHEMA, { type: 'null' }] },
  effectiveDetachPolicy: DETACH_POLICY_SCHEMA,
  attachedClients: arraySchema(STRING_SCHEMA),
  providerId: STRING_SCHEMA,
  modelId: STRING_SCHEMA,
  createdAt: NUMBER_SCHEMA,
  updatedAt: NUMBER_SCHEMA,
  turnCount: NUMBER_SCHEMA,
  messageCount: NUMBER_SCHEMA,
  lastTurnAt: NUMBER_SCHEMA,
  terminatedAt: NUMBER_SCHEMA,
  terminatedReason: STRING_SCHEMA,
  restoredFromDisk: BOOLEAN_SCHEMA,
  originSurface: STRING_SCHEMA,
  clientOrigin: PROCESS_ORIGIN_SCHEMA,
  owners: arraySchema(STRING_SCHEMA),
  permissionMode: { type: 'string', enum: SESSION_GATE_PRESET_NAMES },
  harness: { type: 'string', enum: [...HOSTED_HARNESS_SELECTION_IDS] },
  contractIds: arraySchema(STRING_SCHEMA),
  saveError: STRING_SCHEMA,
}, [
  'id', 'workspaceRoot', 'title', 'status', 'detachPolicy', 'effectiveDetachPolicy',
  'attachedClients', 'createdAt', 'updatedAt', 'turnCount', 'messageCount', 'restoredFromDisk', 'contractIds',
]);

const HOSTED_SESSION_HISTORY_SCHEMA = arraySchema(objectSchema({
  role: HISTORY_ROLE_SCHEMA,
  content: STRING_SCHEMA,
  at: NUMBER_SCHEMA,
  /** An assistant row's tool calls. */
  toolCalls: arraySchema(objectSchema({
    id: STRING_SCHEMA,
    name: STRING_SCHEMA,
    arguments: { type: 'object', additionalProperties: true },
  }, ['id', 'name', 'arguments'])),
  /** The call a tool row answers. */
  callId: STRING_SCHEMA,
  /** A user or assistant row's request: the correlation id its turn was submitted with. */
  correlationId: STRING_SCHEMA,
}, ['role', 'content']));

export const builtinGatewayHostedSessionMethodDescriptors: readonly GatewayMethodDescriptor[] = [
  methodDescriptor({
    id: 'sessions.hosted.workspaces',
    title: 'Folders a Hosted Session May Use',
    description: 'The folders sessions.hosted.create accepts as workspaceRoot: every registered workspace (a path inside one is accepted too). The same list contract work dispatched into a hosted session is held to. ws-only invoke verb; no REST binding.',
    category: 'sessions',
    transport: ['ws'],
    effects: ['sessions.read'],
    inputSchema: objectSchema({}),
    outputSchema: objectSchema({ roots: arraySchema(STRING_SCHEMA) }, ['roots']),
  }),
  methodDescriptor({
    id: 'sessions.hosted.create',
    replay: IDEMPOTENCY_KEY_REPLAY,
    title: 'Create a Daemon-Hosted Session',
    description: 'Compose a full conversation loop INSIDE the daemon for a workspace: the same orchestrator, tool registry and permission gate a terminal runs, hosted here so the conversation does not depend on the client that started it staying open. `workspaceRoot` must be absolute, a relative path would resolve against the daemon\'s own directory, which is never what the caller meant, and must be a registered workspace (or inside one); anything else is refused with the allowed folders named (sessions.hosted.workspaces lists them). `modelId` is resolved against this daemon\'s live model registry when given, so an unknown, ambiguous or unselectable id is refused here, 400 MODEL_NOT_FOUND, MODEL_AMBIGUOUS or MODEL_NOT_SELECTABLE, rather than at the first turn; omitted, the session follows the daemon\'s current selection. `detachPolicy` overrides the `hostedSessions.detachPolicy` setting for this session alone. `originSurface` names the app the session is for (`agent`, `tui`, `webui`); its client-owned settings are that app\'s, and with `agent` the session answers as the GoodVibes Agent: the Agent\'s prompt and its tools that need no terminal, the others refused and named. Its operator tools act on this daemon with full operator authority, so `agent` is refused (HOSTED_SURFACE_FORBIDDEN) for a caller that does not hold admin. `initialPrompt` is submitted as the first user message and the call does NOT wait for that turn, watch the `turn` and `tools` event domains filtered on the returned session id. Refused (429 HOSTED_SESSION_LIMIT_REACHED) with the live count and the setting named when `hostedSessions.maxSessions` is already reached. ws-only invoke verb; no REST binding.',
    category: 'sessions',
    transport: ['ws'],
    effects: ['sessions.write'],
    // Both, honestly: the hosted lifecycle channel, and the broker's own
    // session-update, a hosted session REGISTERS on the shared spine, so it
    // shows up in `sessions.list` alongside every other kind.
    events: ['control.hosted_session_update', 'control.session_update'],
    errorCodes: [
      { code: 'INVALID_ARGUMENT', status: 400, meaning: 'workspaceRoot is relative or outside the allowed folders, or another field is malformed (named in `field`); nothing was created.' },
      { code: 'MODEL_NOT_FOUND', status: 400, meaning: 'No model in this daemon\'s registry answers to modelId; nothing was created. Name a model it holds, or none.' },
      { code: 'MODEL_AMBIGUOUS', status: 400, meaning: 'modelId is served by several providers; nothing was created. Name it provider-qualified.' },
      { code: 'MODEL_NOT_SELECTABLE', status: 400, meaning: 'The model modelId names cannot be chosen; nothing was created.' },
      { code: 'HOSTED_SURFACE_FORBIDDEN', status: 403, meaning: 'originSurface agent needs an admin credential; nothing was created.' },
      { code: 'HOSTED_SESSION_LIMIT_REACHED', status: 429, meaning: 'hostedSessions.maxSessions live sessions already exist; end one or raise the setting.' },
      { code: 'HOSTED_SESSION_UNAVAILABLE', status: 409, meaning: 'The workspace\'s provider setup failed or the daemon is shutting down; nothing was created.' },
    ],
    // The hosted conversation works in this folder: a project the caller may name (control-plane dispatch).
    workFolders: ['workspaceRoot'],
    inputSchema: objectSchema({
      workspaceRoot: STRING_SCHEMA,
      title: STRING_SCHEMA,
      modelId: STRING_SCHEMA,
      initialPrompt: STRING_SCHEMA,
      detachPolicy: DETACH_POLICY_SCHEMA,
      clientId: STRING_SCHEMA,
      originSurface: STRING_SCHEMA,
    }, ['workspaceRoot']),
    outputSchema: objectSchema({ session: HOSTED_SESSION_RECORD_SCHEMA }, ['session']),
  }),
  methodDescriptor({
    id: 'sessions.hosted.attach',
    repeat: 'safe',
    title: 'Attach to a Daemon-Hosted Session',
    description: 'Join a hosted session and receive its transcript so far, so a client that was never connected, or one reconnecting after the daemon restarted, renders what it missed instead of an empty screen. A session restored from disk has its loop rebuilt on this call, with a system line in the transcript stating that its in-flight turn did not survive the restart. Live output continues on the `turn` and `tools` event domains, filtered on this session id. Attaching is what keeps a `kill`-policy session alive: the policy is applied when the LAST client detaches. An attachment carries a LEASE, `hostedSessions.attachmentTtlMs`, ten minutes by default, or `leaseMs` for this attachment alone, because a client that crashed or closed its tab never calls detach, and a claim nothing expires would hold a kill-policy session open forever. Calling attach again with the same `clientId` renews it, and a client whose control-plane connection is still open renews automatically, so an attached client watching a long turn in silence is never reaped. When the last attachment lapses the session is treated as detached and its policy decides. A credential below admin attaches only to a session it created or an owner shared with it (sessions.hosted.share), and needs read:transcripts as well as write:sessions because the call returns the transcript; anyone else is refused 403 NOT_YOURS naming session.share. Attaching never makes the caller an owner. ws-only invoke verb; no REST binding.',
    category: 'sessions',
    transport: ['ws'],
    effects: ['session.attach', 'session.transcript.read'],
    // Attaching changes who is watching, not the shared session record, so this
    // drives the hosted lifecycle channel and honestly claims nothing else.
    events: ['control.hosted_session_update'],
    inputSchema: objectSchema({
      sessionId: STRING_SCHEMA,
      clientId: STRING_SCHEMA,
      leaseMs: NUMBER_SCHEMA,
    }, ['sessionId', 'clientId']),
    outputSchema: objectSchema({
      session: HOSTED_SESSION_RECORD_SCHEMA,
      history: HOSTED_SESSION_HISTORY_SCHEMA,
      historyAsOf: NUMBER_SCHEMA,
    }, ['session', 'history']),
  }),
  methodDescriptor({
    id: 'sessions.hosted.detach',
    repeat: 'safe',
    title: 'Detach from a Daemon-Hosted Session',
    description: 'Leave a hosted session. When other clients are still attached, nothing else happens. When this was the LAST client, the effective detach policy decides: `kill` (the default, and what closing a client has always done) terminates the session with the reason `detached`; `survive` leaves it idle and reattachable. The policy is the session\'s own override when it was created with one and the `hostedSessions.detachPolicy` setting otherwise, and the returned record says which applied and what the session now is, never a guess by the caller. ws-only invoke verb; no REST binding.',
    category: 'sessions',
    transport: ['ws'],
    effects: ['sessions.write'],
    // A detach that terminates the session also closes its spine record, but a
    // detach that does not is the common case, so only the channel this verb
    // ALWAYS drives is advertised.
    events: ['control.hosted_session_update'],
    inputSchema: objectSchema({
      sessionId: STRING_SCHEMA,
      clientId: STRING_SCHEMA,
    }, ['sessionId', 'clientId']),
    outputSchema: objectSchema({ session: HOSTED_SESSION_RECORD_SCHEMA }, ['session']),
  }),
  methodDescriptor({
    id: 'sessions.hosted.kill',
    repeat: 'safe',
    effects: ['session.end'],
    title: 'End a Daemon-Hosted Session',
    description: 'End a hosted session regardless of who is attached or what its detach policy says: the in-flight turn is interrupted, its loop is taken apart, its workspace floor is released when it was the last session using it, and the record is kept, terminated, with the reason `killed`, until `hostedSessions.terminatedRetentionMs` retires it. Killing an already-terminated session returns that record unchanged rather than reporting an error for work that is already done. A credential below admin ends only a session it created or was shared (403 NOT_YOURS otherwise). ws-only invoke verb; no REST binding.',
    category: 'sessions',
    transport: ['ws'],
    // Ending one closes its shared-spine record too, so both channels fire.
    events: ['control.hosted_session_update', 'control.session_update'],
    inputSchema: objectSchema({ sessionId: STRING_SCHEMA }, ['sessionId']),
    outputSchema: objectSchema({ session: HOSTED_SESSION_RECORD_SCHEMA }, ['session']),
  }),
  methodDescriptor({
    id: 'sessions.hosted.list',
    title: 'List Daemon-Hosted Sessions',
    description: 'Every session this daemon hosts, most recently updated first. Terminated sessions are excluded unless `includeTerminated` is set, they are kept, with the reason they ended, until the retention window retires them, so a session that stopped can be asked about instead of having simply vanished. Each record carries the policy that would apply on the next detach, so a client can show what leaving will do before it leaves. A session\'s title is its first prompt unless one was given, so it needs read:transcripts, and a credential below admin is listed only the sessions it created or was shared. ws-only invoke verb; no REST binding.',
    category: 'sessions',
    transport: ['ws'],
    effects: ['session.transcript.read'],
    inputSchema: objectSchema({ includeTerminated: BOOLEAN_SCHEMA }, []),
    outputSchema: objectSchema({
      sessions: arraySchema(HOSTED_SESSION_RECORD_SCHEMA),
    }, ['sessions']),
  }),
  methodDescriptor({
    id: 'sessions.hosted.history',
    title: 'Read a Daemon-Hosted Session\'s Transcript',
    description: 'Return a hosted session\'s record and its transcript, live or ended, without attaching. An ended session (its last client detached under the kill policy, its attachment lease lapsed, it was killed, or the daemon restarted) keeps its transcript on disk until `hostedSessions.terminatedRetentionMs` (24 hours by default) retires it, so its reply stays readable here, also after a daemon restart; after that the id answers 404 SESSION_NOT_FOUND. An admin credential reads any session; any other credential reads only a session its principal created or an owner shared with it (sessions.hosted.share), else 403 HOSTED_SESSION_NOT_OWNED. Reading changes nothing and does not keep a kill-policy session alive. ws-only invoke verb; no REST binding.',
    category: 'sessions',
    transport: ['ws'],
    effects: ['session.transcript.read'],
    errorCodes: [
      { code: 'SESSION_NOT_FOUND', status: 404, meaning: 'This daemon holds no hosted session with that id, or its retention ended; nothing was read.' },
      { code: 'HOSTED_SESSION_NOT_OWNED', status: 403, meaning: 'The session was not created by this credential or shared with it; ask an owner to share it, or read it with an admin credential.' },
    ],
    inputSchema: objectSchema({ sessionId: STRING_SCHEMA }, ['sessionId']),
    outputSchema: objectSchema({
      session: HOSTED_SESSION_RECORD_SCHEMA,
      history: HOSTED_SESSION_HISTORY_SCHEMA,
    }, ['session', 'history']),
  }),
  methodDescriptor({
    id: 'sessions.hosted.share',
    repeat: 'safe',
    title: 'Share a Daemon-Hosted Session',
    description: 'Add a principal (a user name, or `pairing:<id>` for a paired device) to a hosted session\'s owners, so it may attach, read the transcript and watch the session\'s turns live (`read:own-sessions`). Only an owner of the session or an admin shares it; anyone else is refused 403 NOT_YOURS. A principal this daemon does not know (no such user, no live pairing) is refused 404 PRINCIPAL_NOT_FOUND, naming local_auth.status and pairing.tokens.list. The owners are saved with the session and outlive its end and a restart; sharing with a principal that already owns it changes nothing (`added: false`). Attaching never adds an owner, so this is the one way another credential joins a session; sessions.hosted.unshare undoes it. ws-only invoke verb; no REST binding.',
    category: 'sessions',
    transport: ['ws'],
    effects: ['session.share'],
    errorCodes: [
      { code: 'SESSION_NOT_FOUND', status: 404, meaning: 'This daemon holds no hosted session with that id; nothing was shared.' },
      { code: 'PRINCIPAL_NOT_FOUND', status: 404, meaning: 'No user, live pairing or owner credential on this daemon has that principal id; nothing was shared.' },
      { code: 'NOT_YOURS', status: 403, meaning: 'The caller is not an owner of the session and not an admin; nothing was shared.' },
    ],
    inputSchema: objectSchema({ sessionId: STRING_SCHEMA, principalId: STRING_SCHEMA }, ['sessionId', 'principalId']),
    outputSchema: objectSchema({
      session: HOSTED_SESSION_RECORD_SCHEMA,
      owners: arraySchema(STRING_SCHEMA),
      added: BOOLEAN_SCHEMA,
    }, ['session', 'owners', 'added']),
  }),
  methodDescriptor({
    id: 'sessions.hosted.unshare',
    repeat: 'safe',
    title: 'Stop Sharing a Daemon-Hosted Session',
    description: 'Remove a principal from a hosted session\'s owners: it can no longer attach, read the transcript or watch the session, and every client it attached is detached at once (the session\'s detach policy applies when those were the last attached). Only an owner of the session or an admin does it; anyone else is refused 403 NOT_YOURS. The last owner is never removed (409 HOSTED_SESSION_LAST_OWNER): share with another principal first, or end the session. Removing a principal that is not an owner changes nothing (`removed: false`). The change is saved with the session. ws-only invoke verb; no REST binding.',
    category: 'sessions',
    transport: ['ws'],
    effects: ['session.share'],
    events: ['control.hosted_session_update'],
    errorCodes: [
      { code: 'SESSION_NOT_FOUND', status: 404, meaning: 'This daemon holds no hosted session with that id; nothing was changed.' },
      { code: 'NOT_YOURS', status: 403, meaning: 'The caller is not an owner of the session and not an admin; nothing was changed.' },
      { code: 'HOSTED_SESSION_LAST_OWNER', status: 409, meaning: 'That principal is the session\'s only owner; nothing was changed.' },
    ],
    inputSchema: objectSchema({ sessionId: STRING_SCHEMA, principalId: STRING_SCHEMA }, ['sessionId', 'principalId']),
    outputSchema: objectSchema({
      session: HOSTED_SESSION_RECORD_SCHEMA,
      owners: arraySchema(STRING_SCHEMA),
      removed: BOOLEAN_SCHEMA,
    }, ['session', 'owners', 'removed']),
  }),
];
