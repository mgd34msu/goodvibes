import type { OperatorMethodInput, OperatorMethodOutput } from '@goodvibes/engine/contracts';
import { heldBearerSync } from '../client-lifetime';
import type {
  SessionsChangesGetResult,
  SessionsDetachResult,
  SessionsSearchInput,
  SessionsSearchResult,
  SessionsHostedListInput,
  SessionsHostedListResult,
  SessionsHostedCreateInput,
  SessionsHostedCreateResult,
  SessionsHostedAttachResult,
  SessionsHostedDetachResult,
  SessionsHostedKillResult,
  SessionsHostedShareResult,
  SessionsHostedUnshareResult,
} from '../contract-bridge-types';
import {
  buildUrl,
  invokeGatewayMethod,
  invokeOperator,
  invokeOwnerMethod,
  type WithoutSessionId,
} from './transport';

// ─── Sessions ────────────────────────────────────────────────────────────────

/** `deleted: true` means the record and its messages were removed, not merely closed. */
export type SessionDeleteResult = OperatorMethodOutput<'sessions.delete'>;

/** Result of restoring a pre-compaction snapshot for a session via `session.compactions.restore`. */
export interface SessionCompactionRestoreResult {
  readonly id: string;
  readonly ok: boolean;
  readonly text: string;
  readonly detail?: string;
  readonly data?: {
    readonly sessionId?: string;
    readonly snapshotId?: string;
    readonly messagesBefore?: number;
    readonly tokensBeforeEstimate?: number;
  };
}

/**
 * hostedSessionDetachBeacon, best-effort detach for a page teardown (pagehide /
 * visibilitychange-to-hidden, see HostedSessionsView.tsx), for when there is no time
 * left to await the ordinary async platform.operator.sessions.hosted.detach round trip. Fires
 * one `fetch` with `keepalive: true`, so the browser completes the request after the page
 * itself has gone away. On the direct route the browser adds the HttpOnly sign-in cookie by
 * itself; a bearer held in memory (signed in over the relay) is added as the header.
 *
 * SAME-ORIGIN ONLY: this always targets GOODVIBES_BASE_URL directly, never routedFetch's
 * relay path, a relay round trip involves its own encryption/signing handshake that
 * cannot complete synchronously at teardown either, so a relay-routed session gets no
 * keepalive detach here. That is an accepted, honestly-reported limitation (see this
 * function's callers), not a silent gap: the ordinary async detach still covers every
 * case where the page stays alive long enough for it to settle.
 *
 * Never throws and never rejects visibly, by the time this fires there is often no view
 * left to report a failure to.
 */
export function hostedSessionDetachBeacon(sessionId: string, clientId: string): void {
  if (typeof window === 'undefined' || typeof fetch === 'undefined') return;
  const token = heldBearerSync();
  try {
    void fetch(buildUrl('/api/control-plane/methods/sessions.hosted.detach/invoke'), {
      method: 'POST',
      credentials: 'include',
      keepalive: true,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ body: { sessionId, clientId } }),
    }).catch(() => undefined);
  } catch {
    // A synchronous throw (fetch unavailable, a keepalive body-size limit, ...),
    // nothing more can be done at teardown.
  }
}

export const sessionsClient = {
  list: (signal?: AbortSignal) => invokeOperator('sessions.list', {}, signal),
  // get/steer/followUp/create/messages.*/inputs.* are native in the browser platform
  // (SHARED_BROWSER_ROUTES): they resolve without an EXTRA_METHOD_ROUTES row, through
  // invokeOperator's scopedPlatform.operator.invoke fall-through, typed by the contract.
  get: (sessionId: string, signal?: AbortSignal) => invokeOperator('sessions.get', { sessionId }, signal),
  steer: (sessionId: string, input: WithoutSessionId<OperatorMethodInput<'sessions.steer'>>, signal?: AbortSignal) =>
    invokeOperator('sessions.steer', { sessionId, ...input }, signal),
  followUp: (sessionId: string, input: WithoutSessionId<OperatorMethodInput<'sessions.followUp'>>, signal?: AbortSignal) =>
    invokeOperator('sessions.followUp', { sessionId, ...input }, signal),
  create: (input: OperatorMethodInput<'sessions.create'>) => invokeOperator('sessions.create', input),
  close: (sessionId: string, signal?: AbortSignal) => invokeOperator('sessions.close', { sessionId }, signal),
  reopen: (sessionId: string, signal?: AbortSignal) => invokeOperator('sessions.reopen', { sessionId }, signal),
  // Stop the turn the caller saw running: compare-and-cancel on expectedTurnId. The
  // answer is one of cancellation-requested, already-ended, stale-turn (with the
  // activeTurnId now running) or turn-not-found; the turn's terminal event settles it.
  turns: {
    cancel: (sessionId: string, expectedTurnId: string, signal?: AbortSignal) =>
      invokeOperator('sessions.turns.cancel', { sessionId, expectedTurnId }, signal),
  },
  // delete: requires the session to already be closed (409 SESSION_ACTIVE otherwise),
  // callers close first. `deleted: true` means the record and its messages are gone.
  delete: (sessionId: string, signal?: AbortSignal): Promise<SessionDeleteResult> =>
    invokeOperator('sessions.delete', { sessionId }, signal),
  // sessions.search: ws-only, generic-invoke via invokeGatewayMethod.
  search: (input?: SessionsSearchInput) => invokeGatewayMethod<'sessions.search', SessionsSearchResult>('sessions.search', input ?? {}),
  messages: {
    create: (sessionId: string, input: WithoutSessionId<OperatorMethodInput<'sessions.messages.create'>>) =>
      invokeOperator('sessions.messages.create', { sessionId, ...input }),
    // One page, newest first by offset: `offset` counts back from the newest message; the answer's nextOffset reads the page before.
    list: (sessionId: string, page?: { readonly limit?: number; readonly offset?: number }) =>
      invokeOperator('sessions.messages.list', { sessionId, ...(page?.limit !== undefined ? { limit: page.limit } : {}), ...(page?.offset !== undefined ? { offset: page.offset } : {}) }),
  },
  inputs: {
    list: (sessionId: string, signal?: AbortSignal) => invokeOperator('sessions.inputs.list', { sessionId }, signal),
    cancel: (sessionId: string, inputId: string) => invokeOperator('sessions.inputs.cancel', { sessionId, inputId }),
  },
  // toolCalls.cancel: stop ONE running tool
  // call mid-flight without ending the turn, the turn continues (e.g. the model
  // sees a cancelled tool result and can respond to it), unlike
  // companion.chat.turns.cancel which stops the whole turn. REST-routed with both
  // ids as path params.
  toolCalls: {
    cancel: (sessionId: string, callId: string) => invokeOperator('sessions.toolCalls.cancel', { sessionId, callId }),
  },
  // queuedMessages.list/edit/delete: a message
  // posted while another turn is still running sits queued (not yet delivered to the
  // model) until that turn ends. This lets a caller review, edit, or drop a queued
  // message before it is ever sent. REST-routed through EXTRA_METHOD_ROUTES.
  queuedMessages: {
    list: (sessionId: string) => invokeOperator('sessions.queuedMessages.list', { sessionId }),
    edit: (sessionId: string, messageId: string, text: string) =>
      invokeOperator('sessions.queuedMessages.edit', { sessionId, messageId, text }),
    delete: (sessionId: string, messageId: string) =>
      invokeOperator('sessions.queuedMessages.delete', { sessionId, messageId }),
  },
  // detach: remove ONE participant (surfaceId) from a shared
  // session, WITHOUT closing or killing it, detach != close != kill. Idempotent:
  // detaching an already-detached surface, or detaching from a closed session, is a
  // no-op success (verified against the platform's own sessions.detach description). Used
  // by FleetView's "detach this browser" action on a session-backed fleet node: stop
  // receiving live updates for a process you're done watching without touching the
  // process itself or any other surface attached to it (e.g. the TUI).
  detach: (sessionId: string, surfaceId: string) =>
    invokeOperator<'sessions.detach', SessionsDetachResult>('sessions.detach', { sessionId, surfaceId }),
  // permissionMode.get/set + contextUsage.get: session-scoped. Both answer only for
  // the daemon's own live local session (404 SESSION_NOT_LOCAL otherwise); callers
  // must check isSessionNotLocalError (lib/errors.ts) rather than assume success.
  permissionMode: {
    get: (sessionId: string) => invokeOperator('sessions.permissionMode.get', { sessionId }),
    set: (sessionId: string, mode: OperatorMethodInput<'sessions.permissionMode.set'>['mode']) =>
      invokeOperator('sessions.permissionMode.set', { sessionId, mode }),
  },
  contextUsage: {
    get: (sessionId: string) => invokeOperator('sessions.contextUsage.get', { sessionId }),
  },
  // compaction.restore: restore pre-compaction context on a live daemon-hosted
  // session via the `session.compactions.restore` capability, naming either a
  // specific snapshot id (cmp_...) or 'latest'.
  compaction: {
    restore: (
      sessionId: string,
      snapshot = 'latest',
      signal?: AbortSignal,
    ): Promise<SessionCompactionRestoreResult> =>
      invokeOwnerMethod(
        'capabilities.run',
        { id: 'session.compactions.restore', inputs: { snapshot: snapshot.trim() || 'latest' }, sessionId },
        signal,
      ) as Promise<SessionCompactionRestoreResult>,
  },
  // changes.get: the session-scoped aggregate workspace diff, joined over checkpoints
  // stamped with this session's id (ws-only, generic-invoke). A session with no stamped
  // checkpoints answers honestly with checkpointCount:0 and an empty diff
  // (from/to:"EMPTY") rather than an error, SessionChanges.tsx renders that as an
  // explicit "no captured changes for this session" state with a workspace-scoped
  // fallback, never a blank. Older sessions predate sessionId stamping and always
  // land in that honest-empty branch; the checkpoints.* baseline picker remains the
  // explicit secondary/fallback mode for them.
  changes: {
    get: (sessionId: string) =>
      invokeGatewayMethod<'sessions.changes.get', SessionsChangesGetResult>('sessions.changes.get', { sessionId }),
  },
  // hosted.* (daemon-hosted sessions): a conversation whose loop runs INSIDE the
  // daemon rather than inside this browser tab, create/attach/detach/kill/list the
  // lifecycle; ws-only, generic-invoke like changes.get above. A
  // hosted session is steered with the ORDINARY sessions.steer/followUp/
  // toolCalls.cancel above, there is no sessions.hosted.steer (see the platform's
  // method-catalog-hosted-sessions.ts header comment), so none is wired here.
  hosted: {
    list: (input?: SessionsHostedListInput) =>
      invokeGatewayMethod<'sessions.hosted.list', SessionsHostedListResult>('sessions.hosted.list', input ?? {}),
    create: (input: SessionsHostedCreateInput) =>
      invokeGatewayMethod<'sessions.hosted.create', SessionsHostedCreateResult>('sessions.hosted.create', input),
    attach: (sessionId: string, clientId: string) =>
      invokeGatewayMethod<'sessions.hosted.attach', SessionsHostedAttachResult>('sessions.hosted.attach', { sessionId, clientId }),
    detach: (sessionId: string, clientId: string) =>
      invokeGatewayMethod<'sessions.hosted.detach', SessionsHostedDetachResult>('sessions.hosted.detach', { sessionId, clientId }),
    kill: (sessionId: string) =>
      invokeGatewayMethod<'sessions.hosted.kill', SessionsHostedKillResult>('sessions.hosted.kill', { sessionId }),
    // Add a principal (a user name, or pairing:<id>) to the session's owners: it may then attach, read and watch it.
    share: (sessionId: string, principalId: string) =>
      invokeGatewayMethod<'sessions.hosted.share', SessionsHostedShareResult>('sessions.hosted.share', { sessionId, principalId }),
    // Remove a principal from the session's owners and detach its clients; the last owner is never removed.
    unshare: (sessionId: string, principalId: string) =>
      invokeGatewayMethod<'sessions.hosted.unshare', SessionsHostedUnshareResult>('sessions.hosted.unshare', { sessionId, principalId }),
    workspaces: () => invokeGatewayMethod('sessions.hosted.workspaces', {}),
    // The transcript of a live or ended hosted session, read without attaching.
    history: (sessionId: string, signal?: AbortSignal) =>
      invokeGatewayMethod('sessions.hosted.history', { sessionId }, signal),
  },
};
