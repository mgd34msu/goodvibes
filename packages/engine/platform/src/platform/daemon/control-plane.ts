import type { NativeCredential } from '../pairing/pairing-token-store.js';
import type { NativeExecutionAuthority, NativePairedSnapshot } from '../security/http-auth.js';
import type { GatewayMethodDescriptor } from '../control-plane/index.js';
import type { SettingAct } from '@goodvibes/engine/daemon-api/control-routes';
import type {
  Actor,
  AuthenticatedPrincipal,
  CredentialKind,
  OwnerIdentity,
  RequestContext,
  RequestPrincipal,
} from './http-policy.js';
import { ControlPlaneAuthHelper } from './control-plane-auth.js';
import { ControlPlaneDispatchHelper } from './control-plane-dispatch.js';
import { ControlPlaneWebSocketHelper } from './control-plane-ws.js';
import type {
  ControlPlaneWebSocketData,
  DaemonControlPlaneContext,
  GatewayMethodCallInput,
  SettingsAdminAuthority,
  UpgradeCapableServer,
} from './control-plane-types.js';

export type {
  ControlPlaneWebSocketData,
  DaemonControlPlaneContext,
  SettingsAdminAuthority,
} from './control-plane-types.js';
export { RESPONSE_TEXT_MAX_BYTES, readResponseTextBounded } from './control-plane-types.js';

export class DaemonControlPlaneHelper {
  private readonly auth: ControlPlaneAuthHelper;
  private readonly dispatch: ControlPlaneDispatchHelper;
  private readonly ws: ControlPlaneWebSocketHelper;

  constructor(private readonly context: DaemonControlPlaneContext) {
    this.auth = new ControlPlaneAuthHelper(this.context);
    this.dispatch = new ControlPlaneDispatchHelper(this.context, this.auth);
    this.ws = new ControlPlaneWebSocketHelper(this.context, this.auth, this.dispatch);
    // The one check of the folders and files a call names, where every call reaches its handler: this daemon's
    // dispatch and its own turns' in-process calls alike (control-plane/caller-paths.ts).
    if (this.context.callerProject) {
      this.context.gatewayMethods.setCallerPathRules?.({
        project: this.context.callerProject,
        ...(this.context.capabilityWorkFolders ? { capabilityWorkFolders: this.context.capabilityWorkFolders } : {}),
      });
    }
  }

  /** Retained-context footprint of the gateway call path, for tests and ops output. */
  wsCallStats(): { inFlight: number; refused: number; eventsDropped: number } {
    return { ...this.dispatch.inFlightStats(), eventsDropped: this.ws.eventsDropped() };
  }

  extractAuthToken(req: Request): string {
    return this.auth.extractAuthToken(req);
  }

  /**
   * The daemon's authentication revision: local accounts and sessions, device
   * pairings and the shared operator token. It moves whenever any credential
   * changes, so a principal read under the current value is still the
   * principal. An owner without a revision source makes it NaN, which never
   * compares equal: every check then authenticates again.
   */
  authRevision(): number {
    return this.auth.authRevision();
  }

  /**
   * The request's context: authenticated once where the request entered, then
   * read back. While the authentication revision has not moved this is one
   * integer compare; otherwise the request is authenticated again (one `stat`
   * of the pairing file at most) and the new context replaces the old one.
   * Null when the request carries no valid operator credential.
   */
  authenticateRequest(req: Request): RequestContext | null {
    return this.auth.authenticateRequest(req);
  }

  /** True while a context read earlier still names the current principal. */
  isRequestContextCurrent(context: RequestContext): boolean {
    return this.auth.isRequestContextCurrent(context);
  }

  checkAuth(req: Request): boolean {
    return this.auth.checkAuth(req);
  }

  requireAuthenticatedSession(req: Request): { username: string; roles: readonly string[] } | null {
    return this.auth.requireAuthenticatedSession(req);
  }

  requireAdmin(req: Request): Response | null {
    return this.auth.requireAdmin(req);
  }

  /**
   * Close every connection and abort every request of a principal whose
   * credential its owner reports revoked (a pairing, the legacy shared token,
   * all sessions of a local user), whether the change was made here or by
   * another process the owner read. Returns the unsubscribe.
   */
  watchRevocations(): void {
    this.auth.watchRevocations();
  }

  /** Stop following credential revocations; the daemon is stopping. */
  dispose(): void {
    this.auth.dispose();
  }

  /**
   * Capture after request-body awaits, using only actual auth owners.
   * @throws {PairingStoreFaultedError} when a paired or shared-token capture
   *   failed because the pairing store is faulted, not because it is stale.
   */
  captureSettingsAdminAuthority(req: Request): SettingsAdminAuthority | null {
    return this.auth.captureSettingsAdminAuthority(req);
  }

  /**
   * Consume one captured request authority. The owner callback is synchronous
   * and must assertCurrent AFTER reentrant config preparation and immediately
   * BEFORE its effect. It is deterministic auth protection, never a Jev grant.
   * No check runs after the effect, so a truthful receipt remains truthful.
   */
  withSettingsAdminAuthority<T>(
    req: Request,
    authority: SettingsAdminAuthority,
    operation: (assertCurrent: () => void) => T,
  ): T {
    return this.auth.withSettingsAdminAuthority(req, authority, operation);
  }

  async requireRemotePeer(req: Request, scope?: string): Promise<import('../runtime/remote/index.js').DistributedPeerAuth | Response> {
    return this.auth.requireRemotePeer(req, scope);
  }

  describeAuthenticatedPrincipal(token: string): AuthenticatedPrincipal | null {
    return this.auth.describeAuthenticatedPrincipal(token);
  }

  /**
   * Authenticate a credential once into the principal a request or a socket
   * carries: who, with which credential, which scopes, and the authentication
   * revision it was read under. `loopback`: the listener established that the
   * credential arrived straight from the daemon's own machine (not through a
   * proxy or tunnel), which makes the operator token the `local` credential.
   */
  describeRequestPrincipal(token: string, loopback = false): RequestPrincipal | null {
    return this.auth.describeRequestPrincipal(token, loopback);
  }

  /**
   * Who the owner is among the sign-in users: the first user the store holds
   * (the one created at first start). Read from the store's memory; no I/O.
   */
  ownerIdentity(): OwnerIdentity {
    return this.auth.ownerIdentity();
  }

  /**
   * Resolve persisted native authority: a pairing token's, or the owner's own
   * machine's for {@link LOCAL_OWNER_CREDENTIAL}, which only a caller that
   * established the local credential passes. A session named `pairing:...`
   * never qualifies. This path must not call ordinary authentication and its
   * last-seen writer.
   */
  describeNativeExecutionAuthority(credential: NativeCredential): NativePairedSnapshot | null {
    return this.auth.describeNativeExecutionAuthority(credential);
  }

  /**
   * Only the transport constructs this capability. The credential stays in its
   * closure, outside native state, durable records and returned identities.
   * Cached transport scopes are a ceiling; a later catalog cannot widen them.
   *
   * `credentialKind` is what the transport established for this request, and
   * authority goes by it, as released: the `local` credential (the operator token
   * from this machine) gets this machine's own authority while that token is
   * still the operator token; it is looked up on first use, so a call that never
   * reaches native work pays nothing for it. A signed-in user (`ownerSession`,
   * method-owner-decision.ts `ownersOwnSession`) holds the same authority as
   * this machine, the user's one native identity, while that session is still
   * current. Any pairing token is native as itself while it is still current.
   * While the native identity holds and the catalog's scopes do not move,
   * `current()` answers the snapshot it already built: one `lstat` per call.
   */
  createNativeExecutionAuthority(
    token: string,
    capturedScopes?: readonly string[],
    credentialKind?: CredentialKind | null,
    ownerSession = false,
    ownersProgram = false,
  ): NativeExecutionAuthority | null {
    return this.auth.createNativeExecutionAuthority(token, capturedScopes, credentialKind, ownerSession, ownersProgram);
  }

  getGrantedGatewayScopes(includeWrite: boolean): readonly string[] {
    return this.auth.getGrantedGatewayScopes(includeWrite);
  }

  validateGatewayInvocation(
    descriptor: GatewayMethodDescriptor,
    context?: { readonly actor?: Actor | null | undefined },
  ): { status: number; ok: false; body: Record<string, unknown> } | null {
    return this.auth.validateGatewayInvocation(descriptor, context);
  }

  tryUpgradeControlPlaneWebSocket(
    req: Request,
    server: UpgradeCapableServer,
  ): Response | 'upgraded' | null {
    return this.ws.tryUpgradeControlPlaneWebSocket(req, server);
  }

  handleControlPlaneWebSocketOpen(ws: {
    data: ControlPlaneWebSocketData;
    send(message: string): void;
    getBufferedAmount?(): number;
    close?(code?: number, reason?: string): void;
  }): void {
    this.ws.handleControlPlaneWebSocketOpen(ws);
  }

  async handleControlPlaneWebSocketMessage(
    ws: {
      data: ControlPlaneWebSocketData;
      send(message: string): void;
      close?(code?: number, reason?: string): void;
    },
    message: string | Buffer | ArrayBuffer | Uint8Array,
  ): Promise<void> {
    return this.ws.handleControlPlaneWebSocketMessage(ws, message);
  }

  handleControlPlaneWebSocketClose(ws: {
    data: ControlPlaneWebSocketData;
  }): void {
    this.ws.handleControlPlaneWebSocketClose(ws);
  }

  async invokeWebSocketControlPlaneCall(input: {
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
  }): Promise<{ status: number; ok: boolean; body: unknown }> {
    return this.dispatch.invokeWebSocketControlPlaneCall(input);
  }

  /**
   * One gateway call. Its untrusted-content turn and ingests are scoped to the
   * calling principal, so one owner's fresh request cannot move the watermark
   * past what another principal's session just read.
   */
  async invokeGatewayMethodCall(input: GatewayMethodCallInput): Promise<{ status: number; ok: boolean; body: unknown; replayed?: boolean }> {
    return this.dispatch.invokeGatewayMethodCall(input);
  }
}
