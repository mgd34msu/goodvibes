import { intersectScopes, scopeMatches } from '@goodvibes/engine/daemon-api/route-helpers';
import type { UserAuthManager, SettingsSessionAuthority } from '../security/user-auth.js';
import { LOCAL_OWNER_CREDENTIAL, isPairingTokenShape, type NativeCredential, type SettingsPairingAuthority } from '../pairing/pairing-token-store.js';
import { PairingStoreFaultedError, SettingsAuthorityUnavailableError, runSynchronousSettingsOperation } from '../security/settings-authority.js';
import {
  authenticateOperatorToken,
  credentialKindOf,
  extractOperatorAuthToken,
  extractRemotePeerToken,
  matchesSharedToken,
  operatorPrincipalGrant,
  type AuthenticatedOperatorRequest,
  type PairingTokenAuthenticator,
  type NativeExecutionAuthority,
  type NativePairedSnapshot,
} from '../security/http-auth.js';
import { bindRequestContext, createRequestContext, isPrincipalCurrent, requestContextOf } from './request-context.js';
import type { GatewayMethodDescriptor } from '../control-plane/index.js';
import type { GatewayMethodInvocationContext } from '../control-plane/method-catalog-shared.js';
import type { DistributedPeerAuth } from '../runtime/remote/index.js';
import { extractForwardedClientIp } from '../runtime/network/index.js';
import { clientAddressOf, isLocalOrigin, resolveClientAddress } from './client-address.js';
import { requestTransport } from '../runtime/network/request-transport.js';
import { catalogGrantedScopes, refuseGatewayInvocation } from './http/gateway-binding-gate.js';
import { browserOriginAllowed, originNotAllowedResponse } from './http/browser-origin.js';
import { createAuthFailureAudit, type AuthFailureAudit } from './auth-failure-audit.js';
import { ownersOwnSession } from './method-owner-decision.js';
import { authenticationRequiredResponse, jsonErrorResponse } from './http/error-response.js';
import {
  actorFromPrincipal,
  NO_OWNER_USER,
  type Actor,
  type AuthenticatedPrincipal,
  type CredentialKind,
  type OwnerIdentity,
  type RequestContext,
  type RequestPrincipal,
} from './http-policy.js';
import type {
  DaemonControlPlaneContext,
  SettingsAdminAuthority,
  SettingsAdminAuthorityRecord,
} from './control-plane-types.js';

export class ControlPlaneAuthHelper {
  private readonly settingsLifetime: (() => object | null) | undefined;
  private readonly settingsAuthorities = new WeakMap<SettingsAdminAuthority, SettingsAdminAuthorityRecord>();
  private readonly authFailures: AuthFailureAudit;

  #lastSharedToken: string | null | undefined;
  #sharedTokenEpoch = 0;
  #stopRevocationWatch: (() => void) | undefined;
  #stopped = false;

  constructor(private readonly context: DaemonControlPlaneContext) {
    this.authFailures = createAuthFailureAudit(context.runtimeBus);
    // Capture the construction-owned accessor, never a request-provided callback.
    this.settingsLifetime = context.settingsLifetime;
  }

  private trustProxyEnabled(): boolean {
    return this.context.trustProxyEnabled();
  }

  /** The address the listener resolved for this request (see client-address.ts). */
  clientAddress(req: Request): string {
    return clientAddressOf(req) ?? resolveClientAddress(req, undefined, { trustProxy: this.trustProxyEnabled() });
  }

  /** A presented credential that did not authenticate; a request with none is a probe and is not audited. */
  recordRefusedCredential(req: Request): void {
    if (this.extractAuthToken(req)) this.authFailures.record(this.clientAddress(req), 'control-plane');
  }

  /** Record a failed authentication attempt from a known remote address (e.g., WebSocket auth frame). */
  recordAuthFailure(remoteAddress: string): void {
    this.authFailures.record(remoteAddress, 'control-plane');
  }

  extractAuthToken(req: Request): string {
    return extractOperatorAuthToken(req);
  }

  /** The shared operator-auth context: shared token + per-pairing tokens + user sessions. */
  private authContext(): {
    readonly sharedToken: string | null;
    readonly userAuth: UserAuthManager;
    readonly pairingTokens: PairingTokenAuthenticator | undefined;
  } {
    return {
      sharedToken: this.context.authToken(),
      userAuth: this.context.userAuth,
      pairingTokens: this.context.pairingTokens,
    };
  }

  /**
   * The daemon's authentication revision: local accounts and sessions, device
   * pairings and the shared operator token. It moves whenever any credential
   * changes, so a principal read under the current value is still the
   * principal. An owner without a revision source makes it NaN, which never
   * compares equal: every check then authenticates again.
   */
  authRevision(): number {
    const shared = this.context.authToken();
    if (shared !== this.#lastSharedToken) { this.#lastSharedToken = shared; this.#sharedTokenEpoch++; }
    const users = this.context.userAuth.revisionSource?.revision() ?? Number.NaN;
    const pairing = this.context.pairingTokens;
    const paired = pairing ? pairing.revisionSource?.revision() ?? Number.NaN : 0;
    return users + paired + this.#sharedTokenEpoch;
  }

  /**
   * The request's context: authenticated once where the request entered, then
   * read back. While the authentication revision has not moved this is one
   * integer compare; otherwise the request is authenticated again (one `stat`
   * of the pairing file at most) and the new context replaces the old one.
   * Null when the request carries no valid operator credential.
   */
  authenticateRequest(req: Request): RequestContext | null {
    const bound = requestContextOf(req);
    if (bound && isPrincipalCurrent(bound.principal, this.authRevision())) return this.asWhoCalls(req, bound);
    const described = this.describeRequestContext(req);
    return described ? this.asWhoCalls(req, described) : null;
  }

  /**
   * The request's context as the credential established it. The operator token and the Agent's credential are the user's
   * whether or not the request carries a program's registration, so no actor is derived from the registration any more
   * (the `script` class is applied nowhere; daemon-api actor.ts `scriptActor`).
   */
  private asWhoCalls(_req: Request, context: RequestContext): RequestContext {
    return context;
  }

  private describeRequestContext(req: Request): RequestContext | null {
    const token = extractOperatorAuthToken(req);
    const described = token ? this.describeRequestPrincipal(token, isLocalOrigin(req)) : null;
    if (!described) return null;
    // How this request reached the listener, for an effect that may only cross some links (card entry).
    const principal: RequestPrincipal = Object.freeze({ ...described,
      transport: requestTransport(req, { tls: req.url.startsWith('https:'), trustProxy: this.trustProxyEnabled() }) });
    const gateway = this.context.controlPlaneGateway;
    const context = createRequestContext(principal, req.signal,
      typeof gateway?.principalSignal === 'function' ? () => gateway.principalSignal(principal.principalId) : undefined);
    bindRequestContext(req, context);
    return context;
  }

  /** True while a context read earlier still names the current principal. */
  isRequestContextCurrent(context: RequestContext): boolean {
    return isPrincipalCurrent(context.principal, this.authRevision());
  }

  checkAuth(req: Request): boolean {
    return this.authenticateRequest(req) !== null;
  }

  requireAuthenticatedSession(req: Request): { username: string; roles: readonly string[] } | null {
    const principal = this.authenticateRequest(req)?.principal;
    if (!principal || principal.credentialKind !== 'user-session') return null;
    return {
      username: principal.principalId,
      roles: principal.roles,
    };
  }

  requireAdmin(req: Request): Response | null {
    const principal = this.authenticateRequest(req)?.principal;
    if (!principal) {
      this.recordRefusedCredential(req);
      return authenticationRequiredResponse();
    }
    // The admin role of the credential alone, as released: no gift of one of the user's shared kinds opens a route.
    if (!principal.admin) {
      return jsonErrorResponse({ error: 'Admin role required', code: 'ADMIN_REQUIRED',
        state: 'this credential is not an admin', next: ['Sign in with an admin account or use the operator token'] }, { status: 403 });
    }
    return null;
  }

  /**
   * Close every connection and abort every request of a principal whose
   * credential its owner reports revoked (a pairing, the legacy shared token,
   * all sessions of a local user), whether the change was made here or by
   * another process the owner read. Returns the unsubscribe.
   */
  watchRevocations(): void {
    if (this.#stopRevocationWatch) return;
    const gateway = this.context.controlPlaneGateway;
    const close = (principalIds: readonly string[]): void => {
      for (const principalId of principalIds) gateway.closeClientsOf(principalId);
    };
    // A device unpaired keeps no project; a member keeps theirs while they are a member (all their sessions ended is not removal).
    const forget = this.context.forgetCallerProjects;
    const unpaired = (principalIds: readonly string[]): void => { close(principalIds); forget?.(principalIds); };
    const signedOut = (principalIds: readonly string[]): void => {
      close(principalIds);
      const members = new Set(this.context.userAuth.listUsers().map((user) => user.username));
      forget?.(principalIds.filter((principalId) => !members.has(principalId)));
    };
    const stops = [this.context.pairingTokens?.onRevoked?.(unpaired), this.context.userAuth.onRevoked?.(signedOut)];
    this.#stopRevocationWatch = () => { for (const stop of stops) stop?.(); };
  }

  /** Stop following credential revocations; the daemon is stopping. */
  dispose(): void {
    this.#stopRevocationWatch?.();
    this.#stopRevocationWatch = undefined;
    const onStop = this.context.onStop;
    if (onStop && !this.#stopped) {
      this.#stopped = true;
      try { onStop(); } catch { /* not kept: the next start carries nothing it cannot tell, and takes nothing */ }
    }
  }

  /**
   * Capture after request-body awaits, using only actual auth owners.
   * @throws {PairingStoreFaultedError} when a paired or shared-token capture
   *   failed because the pairing store is faulted, not because it is stale.
   */
  captureSettingsAdminAuthority(req: Request): SettingsAdminAuthority | null {
    const lifetime = this.settingsLifetime?.();
    if (!lifetime) return null;
    const token = extractOperatorAuthToken(req);
    if (!token) return null;
    const pairingOwner = this.context.pairingTokens;
    const userOwner = this.context.userAuth;
    let paired: SettingsPairingAuthority | null = null;
    let session: SettingsSessionAuthority | null = null;
    let kind: SettingsAdminAuthority['kind'];
    try {
      // Preserve the operator credential precedence, without ordinary auth's
      // cached shared fallback or last-seen persistence side effects.
      paired = pairingOwner?.captureSettingsAuthority?.({ kind: 'pairing-token', token }) ?? null;
      // An empty capture from a faulted store is not stale; say so instead of inviting a retry.
      if (!paired && isPairingTokenShape(token) && pairingOwner?.settingsAuthorityFaulted === true) throw new PairingStoreFaultedError();
      if (paired) {
        if (!pairingOwner?.withSettingsAuthority) return null;
        kind = 'pairing-token';
      } else {
        const shared = this.context.authToken();
        if (shared && matchesSharedToken(token, shared)) {
          paired = pairingOwner?.captureSettingsAuthority?.({ kind: 'shared-token', token }) ?? null;
          if (!paired && pairingOwner?.settingsAuthorityFaulted === true) throw new PairingStoreFaultedError();
          if (!paired || !pairingOwner?.withSettingsAuthority) return null;
          kind = 'shared-token';
        } else {
          session = userOwner.captureSettingsAuthority(token);
          if (!session?.roles.includes('admin')) return null;
          kind = 'session';
        }
      }
      if (this.settingsLifetime?.() !== lifetime || this.context.pairingTokens !== pairingOwner
        || this.context.userAuth !== userOwner) return null;
      const handle = Object.freeze({ kind }) as SettingsAdminAuthority;
      this.settingsAuthorities.set(handle, { token, lifetime, pairingOwner, userOwner,
        transport: req.headers.get('authorization')?.replace(/^Bearer\s+/i, '').trim() ? 'header' : 'cookie',
        ...(paired ? { paired } : {}), ...(session ? { session } : {}) });
      return handle;
    } catch (error) {
      if (error instanceof PairingStoreFaultedError) throw error;
      return null;
    }
  }

  /**
   * Consume one captured request authority. The owner callback is synchronous
   * and must assertCurrent AFTER reentrant config preparation and immediately
   * BEFORE its effect. It is deterministic auth protection, never a Jev grant.
   * No check runs after the effect, so a truthful receipt remains truthful.
   */
  withSettingsAdminAuthority<T>(req: Request, authority: SettingsAdminAuthority,
    operation: (assertCurrent: () => void) => T): T {
    const expected = this.settingsAuthorities.get(authority);
    this.settingsAuthorities.delete(authority);
    if (!expected) throw new SettingsAuthorityUnavailableError();
    let active = true;
    const assertOwner = () => {
      const transport = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '').trim() ? 'header' : 'cookie';
      if (!active || transport !== expected.transport
        || !matchesSharedToken(extractOperatorAuthToken(req), expected.token)
        || this.settingsLifetime?.() !== expected.lifetime
        || this.context.pairingTokens !== expected.pairingOwner || this.context.userAuth !== expected.userOwner) {
        throw new SettingsAuthorityUnavailableError();
      }
      if (authority.kind === 'shared-token') {
        const shared = this.context.authToken();
        if (!shared || !matchesSharedToken(expected.token, shared)) throw new SettingsAuthorityUnavailableError();
      }
    };
    try {
      assertOwner();
      if (expected.paired) {
        if (!expected.pairingOwner?.withSettingsAuthority) throw new SettingsAuthorityUnavailableError();
        return expected.pairingOwner.withSettingsAuthority(expected.paired, assertPaired => {
          const assertCurrent = () => { assertOwner(); assertPaired(); };
          assertCurrent();
          return runSynchronousSettingsOperation(operation, assertCurrent);
        });
      }
      if (!expected.session) throw new SettingsAuthorityUnavailableError();
      const assertCurrent = () => {
        assertOwner();
        expected.userOwner.assertSettingsAuthorityCurrent(expected.session!);
      };
      assertCurrent();
      return runSynchronousSettingsOperation(operation, assertCurrent);
    } finally { active = false; }
  }

  async requireRemotePeer(req: Request, scope?: string): Promise<DistributedPeerAuth | Response> {
    const { token, viaNodeCookie } = extractRemotePeerToken(req);
    // The web UI's phone node presents its peer token as an HttpOnly cookie; a page on
    // another origin (another port of the same host carries the cookie) may not use it.
    if (viaNodeCookie) {
      const origin = req.headers.get('origin');
      if (origin === null || !browserOriginAllowed(origin, this.context.allowedBrowserOrigins?.() ?? [])) {
        return originNotAllowedResponse(origin, 'act as this device node');
      }
    }
    const auth = await this.context.distributedRuntime.authenticatePeerToken(
      token,
      extractForwardedClientIp(req, this.trustProxyEnabled()),
    );
    if (!auth) {
      this.recordRefusedCredential(req);
      return authenticationRequiredResponse('Send this daemon a valid remote peer token (Authorization: Bearer) issued when the peer was paired; pair the peer again if its token was revoked or expired.');
    }
    if (scope && !auth.token.scopes.some((granted) => scopeMatches(granted, scope))) {
      return jsonErrorResponse({ error: `Remote peer token missing required scope: ${scope}`, code: 'MISSING_SCOPE',
        state: `this peer token does not carry ${scope}`, next: [`Issue the peer a token with ${scope}`] }, { status: 403 });
    }
    return auth;
  }

  describeAuthenticatedPrincipal(token: string): AuthenticatedPrincipal | null {
    const authenticated = authenticateOperatorToken(token, this.authContext());
    return authenticated ? this.principalFor(authenticated) : null;
  }

  /**
   * Authenticate a credential once into the principal a request or a socket
   * carries: who, with which credential, which scopes, and the authentication
   * revision it was read under. `loopback`: the listener established that the
   * credential arrived straight from the daemon's own machine (not through a
   * proxy or tunnel), which makes the operator token the `local` credential.
   */
  describeRequestPrincipal(token: string, loopback = false): RequestPrincipal | null {
    const authenticated = authenticateOperatorToken(token, this.authContext());
    if (!authenticated) return null;
    const { ownerDevice: baseOwnerDevice, ...base } = this.principalFor(authenticated);
    // Read after the credential stores were consulted: this is the state the principal was checked against.
    const authRevision = this.authRevision();
    const credentialKind = credentialKindOf(authenticated, loopback);
    const ownerDevice = baseOwnerDevice === true;
    return Object.freeze({
      ...base,
      credentialKind,
      scopeSet: new Set(base.scopes),
      roles: authenticated.kind === 'session' ? authenticated.roles : [],
      authRevision,
      ...(authenticated.kind === 'session' ? { expiresAt: authenticated.expiresAt } : {}),
      ...(ownerDevice ? { ownerDevice: true as const } : {}),
      actor: actorFromPrincipal({ ...base, credentialKind, ownerDevice }, this.ownerIdentity()),
    });
  }

  /**
   * Who the owner is among the sign-in users: the first user the store holds
   * (the one created at first start). Read from the store's memory; no I/O.
   */
  ownerIdentity(): OwnerIdentity {
    const ownerUser = this.context.userAuth.ownerUsername?.() ?? null;
    return ownerUser === null ? NO_OWNER_USER : { ownerUser };
  }

  /**
   * The actor a call is admitted as: the principal the daemon verified,
   * narrowed to the admin flag and scopes the call's context carries (a
   * context never widens it).
   */
  callActor(
    principal: {
      readonly principalId: string;
      readonly principalKind: AuthenticatedPrincipal['principalKind'] | 'remote-peer';
      readonly credentialKind?: CredentialKind | null | undefined;
      readonly ownerDevice?: true | undefined;
      readonly admin: boolean;
      readonly scopes: readonly string[];
      readonly actor?: Actor | undefined;
    },
    admin: boolean,
    scopes: readonly string[],
  ): Actor {
    // The actor built when the credential was authenticated, unless the call's context narrowed it.
    if (principal.actor?.class === 'script') return principal.actor;
    if (principal.actor !== undefined && admin === principal.admin && scopes.length === principal.scopes.length) return principal.actor;
    return actorFromPrincipal({ ...principal, admin, scopes }, this.ownerIdentity());
  }

  /**
   * The grant is decided here, once, when the credential is authenticated, and
   * carried on the request or socket. The default sets come from the catalog
   * and are rebuilt only when a method or event is registered or removed. A
   * pairing token or a user that stores its own scope list is granted that
   * list, never more than the default set for its role.
   */
  private principalFor(authenticated: AuthenticatedOperatorRequest): AuthenticatedPrincipal & { readonly ownerDevice?: true | undefined } {
    // A paired device is a distinct, per-token principal (`pairing:<id>`), so
    // step-up credentials key per token and a revoked device drops out cleanly.
    // The rule is the one every listener uses (security/http-auth.ts).
    return operatorPrincipalGrant(authenticated, (includeWrite) => this.getGrantedGatewayScopes(includeWrite));
  }

  /**
   * Resolve persisted native authority: a pairing token's, or the owner's own
   * machine's for {@link LOCAL_OWNER_CREDENTIAL}, which only a caller that
   * established the local credential passes. A session named `pairing:...`
   * never qualifies. This path must not call ordinary authentication and its
   * last-seen writer.
   */
  describeNativeExecutionAuthority(credential: NativeCredential): NativePairedSnapshot | null {
    const owner = this.context.pairingTokens;
    const local = credential === LOCAL_OWNER_CREDENTIAL;
    const native = local ? owner?.ensureLocalNativeOwner?.() : owner?.authenticateNative?.(credential);
    if (!native || native.kind !== (local ? 'local' : 'pairing-token')) return null;
    return Object.freeze({ ...native, scopes: Object.freeze([...this.getGrantedGatewayScopes(true)]) });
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
  createNativeExecutionAuthority(token: string, capturedScopes?: readonly string[], credentialKind?: CredentialKind | null, ownerSession = false, ownersProgram = false): NativeExecutionAuthority | null {
    const owner = this.context.pairingTokens;
    if (!owner?.authenticateNative || !owner.withNativeAuthority) return null;
    const signedIn = ownerSession && credentialKind === 'user-session';
    if (!signedIn && !ownersProgram) return null;
    const local = credentialKind === 'local' || signedIn;
    const credential: NativeCredential = local ? LOCAL_OWNER_CREDENTIAL : token;
    // The session read again only when the credential owners' revision moved (a sign-out or a removed user moves it).
    let session: RequestPrincipal | null | undefined;
    const stillLocal = (): boolean => {
      if (signedIn) {
        if (!session || !isPrincipalCurrent(session, this.authRevision())) session = this.describeRequestPrincipal(token);
        return session !== null && ownersOwnSession({ actor: session.actor, credentialKind: session.credentialKind });
      }
      const shared = this.context.authToken();
      return typeof shared === 'string' && shared.length > 0 && matchesSharedToken(token, shared);
    };
    let initial: NativePairedSnapshot | null | undefined;
    if (!local) {
      initial = this.describeNativeExecutionAuthority(token);
      if (!initial) return null;
    }
    const base = (): NativePairedSnapshot | null => {
      if (initial === undefined) initial = stillLocal() ? this.describeNativeExecutionAuthority(LOCAL_OWNER_CREDENTIAL) : null;
      return initial;
    };
    let built: { readonly granted: readonly string[]; readonly snapshot: NativePairedSnapshot } | undefined;
    const current = (): NativePairedSnapshot | null => {
      if (this.context.pairingTokens !== owner || (local && !stillLocal())) return null;
      const expected = base();
      const fresh = expected ? owner.authenticateNative!(credential) : null;
      if (!expected || !fresh || fresh.kind !== expected.kind || fresh.tokenId !== expected.tokenId
        || fresh.authorityRevision !== expected.authorityRevision) return null;
      const granted = this.getGrantedGatewayScopes(true);
      if (built?.granted === granted) return built.snapshot;
      const ceiling = capturedScopes ?? expected.scopes;
      const scopes = intersectScopes(ceiling, granted);
      const snapshot: NativePairedSnapshot = Object.freeze({ ...fresh, scopes: Object.freeze([...scopes].sort()) });
      built = { granted, snapshot };
      return snapshot;
    };
    return Object.freeze({
      current,
      ...(owner.revokeNativeContinuation ? { revokeContinuation: owner.revokeNativeContinuation.bind(owner) } : {}),
      ...(owner.issueNativeContinuation ? { issueContinuation: (binding: string, assertSource: () => void, sourceBinding?: string) => {
        const expected = current(); if (!expected) throw new Error('Native continuation owner is unavailable');
        return owner.issueNativeContinuation!(credential, expected, binding, () => {
          assertSource(); const fresh = current();
          if (!fresh || JSON.stringify(fresh) !== JSON.stringify(expected)) throw new Error('Native continuation owner scopes changed');
        }, sourceBinding);
      } } : {}),
      withCurrent: <T>(expected: NativePairedSnapshot,
        operation: (assertCurrent: () => NativePairedSnapshot) => T | Promise<T>): Promise<T> =>
        owner.withNativeAuthority!(credential, expected, (assertPaired) => {
          const assertCurrent = (): NativePairedSnapshot => {
            assertPaired();
            const fresh = current();
            if (!fresh || fresh.scopes.length !== expected.scopes.length
              || fresh.scopes.some((scope, index) => scope !== expected.scopes[index])) {
              throw new Error('Native authority scopes are no longer current');
            }
            return fresh;
          };
          assertCurrent();
          return operation(assertCurrent);
        }),
    });
  }

  getGrantedGatewayScopes(includeWrite: boolean): readonly string[] {
    return catalogGrantedScopes(this.context.gatewayMethods, includeWrite);
  }

  validateGatewayInvocation(
    descriptor: GatewayMethodDescriptor,
    context?: { readonly actor?: Actor | null | undefined },
  ): { status: number; ok: false; body: Record<string, unknown> } | null {
    return refuseGatewayInvocation(descriptor, context?.actor ?? undefined);
  }

  /**
   * Separate construction scope: a retained handler authorization must not
   * retain or reread its request body, query, abort signal or mutable authToken
   * field. The original credential/principal/scopes and actual catalog/auth
   * owners remain restrictions after a handler returns or its socket closes.
   */
  retainGatewayAuthorization(
    token: string,
    descriptor: GatewayMethodDescriptor,
    context: GatewayMethodInvocationContext | undefined,
    /**
     * The call is made with the authority the owner's approval granted it (owner-approved-call.ts): its actor is the
     * owner (or the owner the model acts for), so the credential's own actor is not held to the method; the credential
     * must still be current, so a revoked one ends it.
     */
    ownerApproved = false,
  ): (requiredScopes?: readonly string[]) => boolean {
    const catalog = this.context.gatewayMethods, pairing = this.context.pairingTokens, users = this.context.userAuth;
    const captured = Object.freeze({ principalId: context?.principalId, principalKind: context?.principalKind, actor: context?.actor });
    // Authenticated again only when the credential owners' revision moved.
    let known: RequestPrincipal | null | undefined;
    return (requiredScopes = []) => {
      if (this.context.gatewayMethods !== catalog || catalog.get(descriptor.id) !== descriptor
        || this.context.pairingTokens !== pairing || this.context.userAuth !== users) return false;
      if (descriptor.access === 'public' || descriptor.access === 'remote-peer') return true;
      if (!known || !isPrincipalCurrent(known, this.authRevision())) known = this.describeRequestPrincipal(token);
      const fresh = known;
      return fresh !== null && fresh.principalId === captured.principalId && fresh.principalKind === captured.principalKind
        && (ownerApproved || refuseGatewayInvocation(descriptor, fresh.actor, requiredScopes) === null)
        && refuseGatewayInvocation(descriptor, captured.actor, requiredScopes) === null;
    };
  }
}
