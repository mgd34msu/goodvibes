import type { AgentManager } from '../tools/agent/index.js';
import type { UserAuthManager, SettingsSessionAuthority } from '../security/user-auth.js';
import type { SettingsPairingAuthority } from '../pairing/pairing-token-store.js';
import type { PairingTokenAuthenticator } from '../security/http-auth.js';
import type { ControlPlaneGateway, GatewayMethodCatalog } from '../control-plane/index.js';
import type { CallContext } from '../control-plane/method-catalog-shared.js';
import type { SharedKind, SharedKindCaller } from '../control-plane/shared-kinds.js';
import type { SharedKindAnswer } from './shared-kind-gifts.js';
import type { RuntimeEventBus, RuntimeEventDomain } from '../runtime/events/index.js';
import type { DistributedRuntimeManager } from '../runtime/remote/index.js';
import type { CallerProjectVerdict, ProjectNamer } from '../workspace/caller-project.js';
import type { OwnerApprovedCallGrant } from '../control-plane/owner-approved-call.js';
import type { SettingAct } from '@goodvibes/engine/daemon-api/control-routes';
import type { IdempotentReplayStore } from '../control-plane/idempotent-replay.js';
import type { DaemonWorkAdmission } from './work-admission.js';
import type { Actor, CredentialKind, RequestPrincipal } from './http-policy.js';
import { buildErrorResponseBody } from './http/error-response.js';

export interface ControlPlaneWebSocketData {
  readonly channel: 'control-plane';
  authToken: string;
  principalId: string | null;
  principalKind: 'user' | 'bot' | 'service' | 'token' | null;
  /** Which credential the socket authenticated with; null before in-band auth. */
  credentialKind?: CredentialKind | null | undefined;
  /** A device the owner paired in person; see RequestPrincipal.ownerDevice. */
  ownerDevice?: true | undefined;
  /** Who the socket's principal is as a cause of effects; null before in-band auth. */
  actor?: Actor | null | undefined;
  /** The principal the socket authenticated as, actor included: every call on the socket is admitted as it. */
  principal?: RequestPrincipal | undefined;
  admin: boolean;
  scopes: readonly string[];
  readonly domains: readonly RuntimeEventDomain[];
  /** `?domains=` names that are not runtime event domains; the `ready` frame names them back. */
  readonly unrecognisedDomains?: readonly string[] | undefined;
  /** `?lastEventId=`: the id of the last event the client holds; the gateway replays what came after it. */
  readonly lastEventId?: string | undefined;
  readonly clientKind:
    | 'tui'
    | 'web'
    | 'slack'
    | 'discord'
    | 'ntfy'
    | 'webhook'
    | 'telegram'
    | 'google-chat'
    | 'signal'
    | 'whatsapp'
    | 'telephony'
    | 'imessage'
    | 'msteams'
    | 'bluebubbles'
    | 'mattermost'
    | 'matrix'
    | 'daemon';
  readonly remoteAddress?: string | undefined;
  /** The listener established the upgrade request as coming from the daemon's own machine (see client-address.ts). */
  readonly localOrigin?: boolean | undefined;
  /** How the upgrade request reached the listener (loopback, tls, tailnet, plain-network). */
  readonly transport?: RequestPrincipal['transport'];
  clientId?: string | undefined;
  authenticated: boolean;
  /** The daemon's authentication revision the socket's principal was read under; absent: re-read before each event. */
  authRevision?: number | undefined;
  /** When the socket's login session ends by time. */
  expiresAt?: number | undefined;
}

export interface DaemonControlPlaneContext {
  readonly authToken: () => string | null;
  /** Actual facade's private serving lifetime/token epoch. Missing means hold. */
  readonly settingsLifetime?: (() => object | null) | undefined;
  /**
   * Per-pairing token authenticator. When present, a named per-device token is
   * checked (and its revocation honored) before the legacy shared token; absent
   * ⇒ only the shared token / user sessions authenticate.
   */
  readonly pairingTokens?: PairingTokenAuthenticator | undefined;
  readonly userAuth: UserAuthManager;
  readonly agentManager: AgentManager;
  readonly controlPlaneGateway: ControlPlaneGateway;
  readonly gatewayMethods: GatewayMethodCatalog;
  readonly distributedRuntime: DistributedRuntimeManager;
  readonly host: string;
  readonly port: number;
  readonly trustProxyEnabled: () => boolean;
  /** Receives AUTH_FAILED for refused operator, peer and WebSocket credentials; absent = not reported. */
  readonly runtimeBus?: RuntimeEventBus | undefined;
  readonly allowedBrowserOrigins?: (() => readonly string[]) | undefined;
  readonly dispatchApiRoutes: (req: Request) => Promise<Response | null>;
  readonly parseJsonBody: (req: Request) => Promise<Record<string, unknown> | Response>;
  readonly requireAuthenticatedSession: (req: Request) => { username: string; roles: readonly string[] } | null;
  /** Answers repeats of a call to a method that takes the shared Idempotency-Key; absent, such a key is not honoured. */
  readonly idempotentReplay?: IdempotentReplayStore | undefined;
  /** Closed for a self-update's restart: a call that could start or change work is refused, as the HTTP router refuses it. */
  readonly workAdmission?: DaemonWorkAdmission | undefined;
  /**
   * The one check of the project a caller names (workspace/caller-project.ts `checkCallerProject`): every method call's
   * `workingDirectory` and call-context project go through it before any handler reads them, and the handler sees the
   * checked project only. Absent (a daemon composed without one): taken as given.
   */
  readonly callerProject?: ((raw: string, who: ProjectNamer) => CallerProjectVerdict) | undefined;
  /**
   * The inputs of a capability that name a folder a turn or process works in (capabilities/work-folders.ts): for a
   * `capabilities.run` call, each is checked as `inputs.<id>` with the method's own `workFolders`. Absent: none.
   */
  readonly capabilityWorkFolders?: ((capabilityId: string) => readonly string[]) | undefined;
  /**
   * Forget the projects the owner gave these principals (workspace/caller-projects-store.ts): a device unpaired or a
   * member removed keeps none, so a device paired again later, or a new member of the same name, starts with none.
   */
  readonly forgetCallerProjects?: ((principalIds: readonly string[]) => void) | undefined;
  /**
   * Run once as the daemon stops cleanly (`dispose`): it keeps which credentials exist then, so the next start tells one made
   * while this version did not run (facade-composition.ts, the carry from 3.5.0 after a rollback).
   */
  readonly onStop?: (() => void) | undefined;
  /**
   * The outside agent's projects (daemon/outside-agent.ts): for the folders a call of its own credential names, go on
   * (given, or given now on the owner's yes) or the refusal; undefined for any other caller. Absent: never asked.
   */
  readonly outsideAgentProject?: ((principalId: string, folders: readonly string[], signal?: AbortSignal) => Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string } | undefined>) | undefined;
  /**
   * Where this daemon cannot verify its programs (daemon/unverified-programs.ts): for the folders a call of the
   * operator token from this machine without a registration names, go on (given, or given now on the owner's yes) or
   * the question's id; undefined where verification works or for any other caller. Absent: never asked.
   */
  readonly unverifiedProgramProject?: ((caller: { readonly principalId: string; readonly credentialKind: string | undefined; readonly registration: string | undefined }, folders: readonly string[], signal?: AbortSignal) => Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string } | undefined>) | undefined;
  /**
   * The owner's shared things (control-plane/shared-kinds.ts, daemon/shared-kind-gifts.ts): whether this caller may
   * reach the shared kind a call acts on, or the refusal, or the one question's id. Absent: nobody but the owner in person,
   * their programs and their own turns reaches one (never "no rule, no check").
   */
  readonly sharedKind?: ((caller: SharedKindCaller, kind: SharedKind) => Promise<SharedKindAnswer>) | undefined;
}

export interface UpgradeCapableServer {
  upgrade(req: Request, options?: { data?: unknown }): boolean;
}

/**
 * Gateway calls (WS call frames and the HTTP invoke routes) in flight, counted
 * for the FULL lifetime of each call, from Request synthesis through
 * response-body buffering. Each in-flight call retains its credential and
 * frame body (the shape found ~206k times in the 2026-07-14 OOM core), so the
 * backlog is bounded. One caller (a connection; over HTTP, a principal) may
 * hold {@link CALLS_IN_FLIGHT_PER_CALLER}, so one client with many slow calls
 * does not refuse everyone else's; the daemon-wide ceiling bounds memory
 * across callers. Beyond either a call is refused with a 503 naming which
 * limit and when to retry, never retained.
 */
export const CALLS_IN_FLIGHT_PER_CALLER = 256;
export const CALLS_IN_FLIGHT_TOTAL = 1024;
export const CALLS_RETRY_AFTER_MS = 1_000;

/** Who a gateway call's in-flight budget belongs to: the connection it arrived on, else its principal. */
export function callerKey(connectionId: string | undefined, principalId: string | undefined): string {
  if (connectionId !== undefined) return `connection:${connectionId}`;
  return principalId !== undefined ? `principal:${principalId}` : 'unauthenticated';
}

/** Largest response body a call frame reads back into a string. */
export const RESPONSE_TEXT_MAX_BYTES = 128 * 1024 * 1024;

/**
 * Read a finite response body as text in memory, refusing one over `maxBytes`
 * while it streams, before it can fill the heap.
 */
export async function readResponseTextBounded(response: Response, signal?: AbortSignal, maxBytes = RESPONSE_TEXT_MAX_BYTES): Promise<string> {
  signal?.throwIfAborted();
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const abort = () => { void reader.cancel(signal?.reason).catch(() => {}); };
  signal?.addEventListener('abort', abort, { once: true });
  let total = 0;
  let text = '';
  try {
    for (;;) {
      const chunk = await reader.read();
      signal?.throwIfAborted();
      if (chunk.done) break;
      total += chunk.value.length;
      if (total > maxBytes) throw new Error(`Response body is larger than the ${maxBytes} byte limit`);
      text += decoder.decode(chunk.value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    signal?.removeEventListener('abort', abort);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** The one envelope every refusal this dispatcher mints is written in. */
export function refusalBody(message: string, code: string, status: number): ReturnType<typeof buildErrorResponseBody> {
  return buildErrorResponseBody({ message, code, status });
}

declare const settingsAdminAuthorityBrand: unique symbol;
/** Opaque current HTTP-admin precondition; not a Jev/execution grant. */
export interface SettingsAdminAuthority {
  readonly kind: 'shared-token' | 'pairing-token' | 'session';
  readonly [settingsAdminAuthorityBrand]: true;
}

export interface SettingsAdminAuthorityRecord {
  readonly token: string;
  readonly transport: 'header' | 'cookie';
  readonly lifetime: object;
  readonly pairingOwner: PairingTokenAuthenticator | undefined;
  readonly userOwner: UserAuthManager;
  readonly paired?: SettingsPairingAuthority;
  readonly session?: SettingsSessionAuthority;
}

export interface GatewayMethodCallInput {
  readonly authToken: string;
  readonly methodId: string;
  /**
   * The caller's retry key (the Idempotency-Key header of the invoke request,
   * or `idempotencyKey` beside `body`): a method that takes the shared key
   * answers a repeat under it with the first answer.
   */
  readonly idempotencyKey?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly query?: Record<string, unknown> | undefined;
  readonly body?: unknown | undefined;
  readonly context?: {
    readonly principalId?: string | undefined;
    readonly principalKind?: 'user' | 'bot' | 'service' | 'token' | 'remote-peer' | undefined;
    readonly admin?: boolean | undefined;
    readonly scopes?: readonly string[] | undefined;
    readonly clientKind?: string | undefined;
    /** Which credential the call authenticated with, taken from the principal the daemon verified. */
    readonly credentialKind?: CredentialKind | undefined;
    /** The daemon-assigned id of the connection the call arrived on; separates one client's untrusted-content window from another's under the same principal. */
    readonly connectionId?: string | undefined;
    /** Who the call is admitted as; set by dispatch from the principal it verified, never by a caller. */
    readonly actor?: Actor | undefined;
    /**
     * True when a person asked for this, now. Set ONLY by transports that
     * can honestly claim it; scheduled work and triggers leave it unset
     * because they cannot. The confirmation gate reads it and it starts a
     * new untrusted-content turn, see control-plane/confirmation-gate.ts and
     * security/turn-boundary.ts.
     */
    readonly explicitUserRequest?: boolean | undefined;
    /**
     * The sending run's own answerer (its script) decided this natively admitted call (daemon-api control-routes.ts
     * `DECIDED_IN_RUN_HEADER`). Kept only for the Agent's credential, whose calls the daemon takes as decided by the
     * program's gate already (capabilities.run): the native admission then asks nobody again.
     */
    readonly decidedInRun?: boolean | undefined;
    /**
     * The program's capability gate decided this `capabilities.run` call by the capability's own risk (daemon-api
     * control-routes.ts `CAPABILITY_GATE_DECIDED_HEADER`). Kept only for the Agent's credential: without it, a call
     * with that credential is decided by the daemon's own gate (control-plane/routes/capabilities.ts).
     */
    readonly decidedByCapabilityGate?: boolean | undefined;
    /**
     * The call context the calling program sends with every request (daemon-api control-routes.ts `readCallContext`):
     * the project folder it acts in and its conversation. Given to the handler as `context.call`.
     */
    readonly call?: CallContext | undefined;
  };
  /**
   * The principal the caller already verified for this credential on this
   * call (a socket compares its authentication revision first). Absent: the
   * call authenticates the token once itself.
   */
  readonly principal?: RequestPrincipal | undefined;
  /**
   * In process only: the owner approved the outer call this one is nested in (control-plane/owner-approved-call.ts).
   * Spent on this call, it keeps the person's claim for a method that needs one (`owner-request`), whatever the credential.
   */
  readonly ownerApproved?: OwnerApprovedCallGrant | undefined;
  /**
   * In process only: the capability this call is nested in was decided already (owner-approved-call.ts
   * `capabilityDecidedMark`); spent here, the method's risk class is not decided a second time (method-owner-decision.ts).
   */
  readonly decidedUpstream?: object | undefined;
  /**
   * In process only: the method's own handler found the call's value is the owner's to decide for a caller the rule
   * does not admit (method-owner-decision.ts `OWNER_DECISION_NEEDED`): the same call is now put to the owner's gate.
   */
  readonly ownerDecisionNeeded?: true | undefined;
  /**
   * In process only: a call nested in one of the daemon's own turns (capability-wiring.ts `daemonTurn`), sent with the
   * daemon's own credential: it names exactly that turn's project (`context.call.project`), never another, and is not
   * the owner at large (control-plane/caller-paths.ts `daemonTurnProjectOf`).
   */
  readonly daemonTurn?: true | undefined;
}

export interface WebSocketControlPlaneCallInput {
  readonly authToken: string;
  readonly signal?: AbortSignal | undefined;
  readonly method: string;
  readonly path: string;
  readonly query?: Record<string, unknown> | undefined;
  readonly body?: unknown | undefined;
  readonly context?: {
    readonly principalKind?: 'user' | 'bot' | 'service' | 'token' | 'remote-peer' | undefined;
    readonly admin?: boolean | undefined;
    readonly scopes?: readonly string[] | undefined;
    /** Who the call is admitted as (the socket's or the dispatched call's actor). */
    readonly actor?: Actor | null | undefined;
  };
  /**
   * The principal the call was authenticated as. The request this builds is
   * bound to it when the call's actor is the principal's own, so the route's
   * gate admits the very same actor instead of authenticating again.
   */
  readonly principal?: RequestPrincipal | undefined;
  /** Whose in-flight budget the call uses (see {@link callerKey}); a caller that names none shares one budget. */
  readonly caller?: string | undefined;
  /**
   * Facts of the dispatched call the route reads from its request's headers: the program's label and a person's
   * claim already kept by dispatch (only a person's credential keeps it), and the call context. Never a credential.
   */
  readonly headers?: Readonly<Record<string, string>> | undefined;
  /** Which program of the caller asked, as the router checked its registration: bound to the request in process. */
  readonly registration?: string | undefined;
  /** The dispatch made this call after deciding the method (method-owner-decision.ts): it is not decided again. */
  readonly decided?: true | undefined;
  /** The one rule admits this caller at once for a value-deciding route (bound to the request in process). */
  readonly ownerAdmitted?: true | undefined;
  /** Who made a settings write and how it was decided (bound to the request in process, control-routes.ts). */
  readonly settingAct?: SettingAct | undefined;
}

export interface ControlPlaneCallResult {
  status: number;
  ok: boolean;
  body: unknown;
}

export interface ControlPlaneGatewayCallResult {
  status: number;
  ok: boolean;
  body: unknown;
  replayed?: boolean;
}

export interface ControlPlaneWsDispatcher {
  invokeGatewayMethodCall(input: GatewayMethodCallInput): Promise<ControlPlaneGatewayCallResult>;
  invokeWebSocketControlPlaneCall(input: WebSocketControlPlaneCallInput): Promise<ControlPlaneCallResult>;
}
