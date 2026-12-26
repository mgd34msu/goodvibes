import { randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import {
  firstChars,
  isAtServerOf,
  UserWorkspaceRoleSchema,
  type ModuleContext,
  type UserWorkspaceRole,
} from '@goodvibes/contracts';
import type {
  OidcSsoConfig,
  OidcSsoService,
} from '@goodvibes/mod-remote-access';
import {
  OIDC_CLIENT_SECRET_KEY,
  OIDC_TRANSACTION_TTL_MS,
} from './opt-in-ports.ts';
import { redactLocalText } from '@goodvibes/redaction';
import {
  buildDefaultExportRedactionContext,
  isAdminPrincipal,
  makeRoomForSessionEntry,
  registerPrincipalRedactionProvider,
  requestPrincipalStorage,
  securityHeaders,
  toPrincipalKey,
  type AuthPrincipal,
} from './auth-principals.ts';
import type { DaemonContext } from './daemon-context.ts';
import type { HttpRequestHelpers } from './http/shared.ts';
import { rootFrom } from './http/web-page.ts';
import { saveWithKeys } from './save-with-keys.ts';

export const OIDC_CONFIG_SETTING_KEY = 'auth.oidc.config';
export const OIDC_REVOKED_USERS_SETTING_KEY = 'auth.oidc.revokedUsers';
export const OIDC_TX_COOKIE_NAME = 'gv_oidc_tx';

/**
 * Holds a sign-in that is under way. The browser gives it only to the address the identity provider sends it back to,
 * which has the path of a proxy in front where there is one.
 */
function transactionCookie(redirectUri: string | undefined, state: string, maxAgeSec: number, isSecure: boolean): string {
  const path = redirectUri && URL.canParse(redirectUri) ? new URL(redirectUri).pathname : '/api/auth/oidc/callback';
  return `${OIDC_TX_COOKIE_NAME}=${state}; HttpOnly; SameSite=Lax; Path=${path}; Max-Age=${maxAgeSec}${isSecure ? '; Secure' : ''}`;
}

const NOT_SET_UP = 'Single sign-on is not switched on here.';
const SECRET_ELSEWHERE = 'The client secret was saved for another address of the sign-in service. Enter it again.';
const SECRET_NOT_KEPT = 'The client secret was for the former address, so it was removed. Enter the new one if you have one.';

const escaped = (text: string): string => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');

const notSignedInPage = (message: string, back: string): string => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Not signed in - GoodVibes</title>
<style>:root{color-scheme:light dark}body{font:16px/1.5 system-ui,sans-serif;max-width:36em;margin:20vh auto;padding:0 1em;overflow-wrap:anywhere}</style></head>
<body><h1>Not signed in</h1><p>${escaped(message)}</p><p><a href="${escaped(back)}">Back to GoodVibes</a></p></body></html>`;

/** Why nobody was signed in: a page in the browser of the person, and data for a program. */
function notSignedIn(req: Request, url: URL, code: string, message: string, status: number, cookie?: string): Response {
  const headers = new Headers({ 'cache-control': 'no-store', ...securityHeaders() });
  if (cookie !== undefined) headers.append('set-cookie', cookie);
  if (!req.headers.get('accept')?.toLowerCase().includes('text/html')) {
    return Response.json({ ok: false, code, message }, { status, headers });
  }
  headers.set('content-type', 'text/html; charset=utf-8');
  return new Response(notSignedInPage(message, rootFrom(url.pathname)), { status, headers });
}

export interface StoredOidcConfig extends OidcSsoConfig {
  readonly enabled: boolean;
  readonly workspaceIds?: readonly string[] | undefined;
}

export interface RevokedUserEntry {
  readonly revokedAt: number;
  readonly epoch: number;
  readonly blocked?: boolean | undefined;
  readonly unrevokedAt?: number | undefined;
  readonly reason?: string | undefined;
}

export interface RevokedUserSummary {
  readonly userId: string;
  readonly revokedAt: number;
  readonly epoch: number;
  readonly reason?: string | undefined;
}

export interface DaemonOidcAuthService {
  readonly registerRpcs: (ctx: ModuleContext) => void;
  readonly handleOidcStatus: (req: Request, helpers: HttpRequestHelpers) => Promise<Response>;
  readonly handleOidcStart: (req: Request, helpers: HttpRequestHelpers) => Promise<Response>;
  readonly handleOidcCallback: (req: Request, helpers: HttpRequestHelpers) => Promise<Response>;
  readonly handleOidcLogout: (req: Request, helpers: HttpRequestHelpers) => Promise<Response>;
  readonly isUserPrincipalActive: (
    userId: string,
    epoch?: number,
    opts?: { readonly authSource?: 'oidc' | 'cloudflare-jwt' | undefined; readonly issuer?: string | undefined },
  ) => boolean;
  readonly revokeUserLocally: (userId: string, reason?: string) => { readonly epoch: number };
  readonly unrevokeUserLocally: (userId: string) => {
    readonly epoch: number;
    readonly wasRevoked: boolean;
    readonly unrevokedAt?: number | undefined;
  };
}

const StoredOidcConfigSchema = z.object({
  enabled: z.boolean().default(true),
  issuerUrl: z.string().trim().min(1).max(2048),
  clientId: z.string().trim().min(1).max(512),
  redirectUri: z.string().trim().min(1).max(2048),
  scopes: z.array(z.string().trim().min(1).max(128)).max(32).optional(),
  roleClaim: z.string().trim().min(1).max(128).optional(),
  roleMapping: z.record(z.string().trim().min(1).max(256), UserWorkspaceRoleSchema).optional(),
  defaultRole: UserWorkspaceRoleSchema.optional(),
  workspaceIds: z.array(z.string().trim().min(1).max(256)).max(128).optional(),
  allowedEmails: z.array(z.string().trim().min(1).max(320)).max(256).optional(),
  allowedEmailDomains: z.array(z.string().trim().min(1).max(255)).max(128).optional(),
  requireEmailVerified: z.boolean().optional(),
  allowInsecureLoopback: z.boolean().optional(),
  clockSkewSeconds: z.number().int().min(0).max(300).optional(),
});

function readStoredConfig(sink: DaemonContext['sink']): StoredOidcConfig | null {
  if (sink.isClosed()) return null;
  const raw = sink.getSetting<unknown>(OIDC_CONFIG_SETTING_KEY, null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  return StoredOidcConfigSchema.safeParse(raw).data ?? null;
}

/** Under which name the client secret is stored, and the provider it is used at. */
export const oidcSecretPlace = (sink: DaemonContext['sink']): Record<string, string | undefined> =>
  ({ [OIDC_CLIENT_SECRET_KEY]: readStoredConfig(sink)?.issuerUrl });

function constantTimeEqualUtf8(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function computeOidcOpenAllowlistStatus(cfg: {
  readonly enabled: boolean;
  readonly allowedEmails?: readonly string[] | undefined;
  readonly allowedEmailDomains?: readonly string[] | undefined;
  readonly defaultRole?: UserWorkspaceRole | undefined;
}): {
  readonly openToAllVerifiedAccounts: boolean;
  readonly warning?: string | undefined;
} {
  const emails = (cfg.allowedEmails ?? []).map((s) => s.trim()).filter(Boolean);
  const domains = (cfg.allowedEmailDomains ?? []).map((s) => s.trim()).filter(Boolean);
  const openToAllVerifiedAccounts = cfg.enabled && emails.length === 0 && domains.length === 0;
  if (!openToAllVerifiedAccounts) {
    return { openToAllVerifiedAccounts: false };
  }
  return {
    openToAllVerifiedAccounts: true,
    warning: `Every account of the sign-in service can sign in here, with the role "${cfg.defaultRole ?? 'viewer'}". Enter email addresses or domains to let in only those.`,
  };
}

export function createDaemonOidcAuthService(daemon: DaemonContext): DaemonOidcAuthService {
  let cachedConfigJson = '';
  let cachedService: OidcSsoService | null = null;

  const readRevokedUsers = (): Record<string, RevokedUserEntry> => {
    if (daemon.sink.isClosed()) return {};
    const raw = daemon.sink.getSetting<unknown>(OIDC_REVOKED_USERS_SETTING_KEY, null);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out: Record<string, RevokedUserEntry> = {};
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
      const rec = v as Record<string, unknown>;
      const revokedAt = typeof rec['revokedAt'] === 'number' && Number.isFinite(rec['revokedAt']) ? rec['revokedAt'] : 0;
      const epoch = typeof rec['epoch'] === 'number' && Number.isInteger(rec['epoch']) ? rec['epoch'] : 1;
      const blocked = typeof rec['blocked'] === 'boolean' ? rec['blocked'] : true;
      const unrevokedAt = typeof rec['unrevokedAt'] === 'number' && Number.isFinite(rec['unrevokedAt'])
        ? rec['unrevokedAt']
        : undefined;
      const reason = typeof rec['reason'] === 'string' ? rec['reason'] : undefined;
      out[k] = {
        revokedAt,
        epoch,
        blocked,
        ...(unrevokedAt !== undefined ? { unrevokedAt } : {}),
        ...(reason ? { reason } : {}),
      };
    }
    return out;
  };

  const MAX_STATUS_REVOKED_USERS = 200;

  const listBlockedRevokedUsers = (): {
    readonly total: number;
    readonly users: readonly RevokedUserSummary[];
  } => {
    const blocked = Object.entries(readRevokedUsers())
      .filter(([, entry]) => entry.blocked !== false)
      .map(([userId, entry]): RevokedUserSummary => ({
        userId,
        revokedAt: entry.revokedAt,
        epoch: entry.epoch,
        ...(entry.reason ? { reason: entry.reason } : {}),
      }))
      .sort((a, b) => (b.revokedAt - a.revokedAt) || a.userId.localeCompare(b.userId));
    return {
      total: blocked.length,
      users: blocked.slice(0, MAX_STATUS_REVOKED_USERS),
    };
  };

  /** Whether the stored client secret was saved for this provider; `former` is the one it was used at until now. */
  const isSecretFor = (issuerUrl: string, former = issuerUrl): boolean =>
    isAtServerOf(issuerUrl, daemon.secrets.savedFor(OIDC_CLIENT_SECRET_KEY) ?? former);

  /** The secret of another provider is not sent to this one. */
  const secretProblem = (cfg: StoredOidcConfig): string | undefined =>
    daemon.secrets.get(OIDC_CLIENT_SECRET_KEY) && !isSecretFor(cfg.issuerUrl) ? SECRET_ELSEWHERE : undefined;

  const getOidcService = async (): Promise<{ readonly service: OidcSsoService; readonly config: StoredOidcConfig } | null> => {
    const cfg = readStoredConfig(daemon.sink);
    if (!cfg || !cfg.enabled) {
      cachedService = null;
      cachedConfigJson = '';
      return null;
    }
    const serialized = JSON.stringify(cfg);
    if (cachedService && cachedConfigJson === serialized) {
      return { service: cachedService, config: cfg };
    }
    const { OidcSsoService: OidcSsoServiceCtor } = await import('@goodvibes/mod-remote-access');
    const svc = new OidcSsoServiceCtor(cfg, {
      secrets: {
        get: (key) => (secretProblem(cfg) ? undefined : daemon.secrets.get(key)),
        set: (key, value) => {
          if (key === OIDC_CLIENT_SECRET_KEY) {
            daemon.secrets.set('oidc.clientSecret', value, 'daemon-needed');
          } else {
            throw new Error(`Unsupported OIDC secret key: ${key}`);
          }
        },
        delete: (key) => daemon.secrets.delete(key),
      },
      nowFn: daemon.clockNow,
      getExtraSecrets: daemon.secretValuesProvider,
    });
    cachedConfigJson = serialized;
    cachedService = svc;
    return { service: svc, config: cfg };
  };

  const isUserPrincipalActive: DaemonOidcAuthService['isUserPrincipalActive'] = (userId, epoch, opts) => {
    const trimmed = userId.trim();
    if (!trimmed) return false;
    if (opts?.authSource !== 'cloudflare-jwt') {
      const cfg = readStoredConfig(daemon.sink);
      if (!cfg || !cfg.enabled) {
        return false;
      }
      if (opts?.issuer && cfg.issuerUrl.replace(/\/+$/, '') !== opts.issuer.replace(/\/+$/, '')) {
        return false;
      }
    }
    const revoked = readRevokedUsers()[trimmed];
    if (revoked) {
      if (revoked.blocked !== false) {
        return false;
      }
      if (epoch !== undefined) {
        if (epoch <= revoked.epoch) {
          return false;
        }
      } else if (opts?.authSource !== 'cloudflare-jwt') {
        return false;
      }
    }
    const cluster = daemon.live.clusterService;
    const clusterRt = daemon.live.optInRuntimes.cluster;
    if (cluster && clusterRt && cluster.group.getStatus().inGroup) {
      try {
        const doc = cluster.group.getAuthorityDocument();
        if (doc && clusterRt.isEffectivelyRevoked(doc, 'user', trimmed)) {
          return false;
        }
      } catch {
        // Non-fatal if cluster doc unavailable
      }
    }
    return true;
  };

  const revokeUserLocally = (userId: string, reason?: string): { readonly epoch: number } => {
    const trimmed = userId.trim();
    if (!trimmed) throw new Error('Say which account.');
    const currentMap = readRevokedUsers();
    const prevEpoch = currentMap[trimmed]?.epoch ?? 0;
    const nextEpoch = prevEpoch + 1;
    const nowMs = daemon.clockNow();
    const safeReason = reason ? firstChars(reason.trim(), 256) : undefined;
    const updated: Record<string, RevokedUserEntry> = {
      ...currentMap,
      [trimmed]: {
        revokedAt: nowMs,
        epoch: nextEpoch,
        blocked: true,
        ...(safeReason ? { reason: safeReason } : {}),
      },
    };
    daemon.sink.setSetting(OIDC_REVOKED_USERS_SETTING_KEY, updated);
    daemon.auth.revokePrincipalSessions(`user:${trimmed}`);
    daemon.auth.invalidateAuthCache();
    return { epoch: nextEpoch };
  };

  const unrevokeUserLocally: DaemonOidcAuthService['unrevokeUserLocally'] = (userId) => {
    const trimmed = userId.trim();
    if (!trimmed) throw new Error('Say which account.');
    const currentMap = readRevokedUsers();
    const existing = currentMap[trimmed];
    if (!existing) {
      return { epoch: 0, wasRevoked: false };
    }
    const wasBlocked = existing.blocked !== false;
    const nowMs = daemon.clockNow();
    const unrevokedAt = wasBlocked ? nowMs : (existing.unrevokedAt ?? nowMs);
    const updated: Record<string, RevokedUserEntry> = {
      ...currentMap,
      [trimmed]: {
        revokedAt: existing.revokedAt,
        epoch: existing.epoch,
        blocked: false,
        unrevokedAt,
        ...(existing.reason ? { reason: existing.reason } : {}),
      },
    };
    daemon.sink.setSetting(OIDC_REVOKED_USERS_SETTING_KEY, updated);
    daemon.auth.invalidateAuthCache();
    return {
      epoch: existing.epoch,
      wasRevoked: wasBlocked,
      unrevokedAt,
    };
  };

  const propagateUserRevocationToCluster = (userId: string, reason: string): void => {
    const cluster = daemon.live.clusterService;
    if (!cluster || !cluster.group.getStatus().inGroup) return;
    try {
      const doc = cluster.group.getAuthorityDocument();
      const key = `user:${userId}`;
      if (!doc?.entries[key]) {
        cluster.group.mutateAuthority({
          action: 'issue',
          kind: 'user',
          id: userId,
          state: { userId, authSource: 'oidc' },
        });
      }
      cluster.group.mutateAuthority({
        action: 'revoke',
        kind: 'user',
        id: userId,
        reason,
      });
    } catch {
      // Non-fatal if cluster authority cannot be mutated
    }
  };

  const handleOidcStart: DaemonOidcAuthService['handleOidcStart'] = async (req, helpers) => {
    const { url, isHttpsRequest, withCors } = helpers;
    if (req.method !== 'GET') {
      return withCors(
        new Response('Method Not Allowed', {
          status: 405,
          headers: { ...securityHeaders(), allow: 'GET, OPTIONS', 'cache-control': 'no-store' },
        }),
      );
    }
    const badRelay = daemon.auth.rejectInvalidPresentedRelayCode(req.headers);
    if (badRelay) return withCors(badRelay);
    const active = await getOidcService();
    if (!active) return withCors(notSignedIn(req, url, 'OIDC_NOT_CONFIGURED', NOT_SET_UP, 404));
    const problem = secretProblem(active.config);
    if (problem) return withCors(notSignedIn(req, url, 'OIDC_START_FAILED', problem, 409));
    try {
      const started = await active.service.beginAuthorization();
      const maxAgeSec = Math.max(60, Math.floor(OIDC_TRANSACTION_TTL_MS / 1000));
      const txCookie = transactionCookie(active.config.redirectUri, started.state, maxAgeSec, isHttpsRequest);
      const headers = new Headers({
        location: started.authorizationUrl,
        'cache-control': 'no-store',
        ...securityHeaders(),
      });
      headers.append('set-cookie', txCookie);
      return withCors(new Response(null, { status: 302, headers }));
    } catch (err) {
      const safeMsg = redactLocalText(err instanceof Error ? err.message : String(err), daemon.secretValuesProvider());
      return withCors(notSignedIn(req, url, 'OIDC_START_FAILED', safeMsg, 502));
    }
  };

  const handleOidcCallback: DaemonOidcAuthService['handleOidcCallback'] = async (req, helpers) => {
    const { url, isHttpsRequest, withCors } = helpers;
    const secureAttr = isHttpsRequest ? '; Secure' : '';
    const clearTxCookie = transactionCookie(readStoredConfig(daemon.sink)?.redirectUri, '', 0, isHttpsRequest);
    const refuse = (code: string, message: string, status: number): Response =>
      withCors(notSignedIn(req, url, code, message, status, clearTxCookie));

    if (req.method !== 'GET') {
      return withCors(
        new Response('Method Not Allowed', {
          status: 405,
          headers: { ...securityHeaders(), allow: 'GET, OPTIONS', 'cache-control': 'no-store' },
        }),
      );
    }
    const badRelay = daemon.auth.rejectInvalidPresentedRelayCode(req.headers);
    if (badRelay) return withCors(badRelay);
    const active = await getOidcService();
    if (!active) return refuse('OIDC_NOT_CONFIGURED', NOT_SET_UP, 404);

    const code = url.searchParams.get('code')?.trim() ?? '';
    const state = url.searchParams.get('state')?.trim() ?? '';
    const txCookieState = daemon.auth.readCookieValue(req, OIDC_TX_COOKIE_NAME)?.trim() ?? '';
    const isBegunHere = Boolean(state && txCookieState) && constantTimeEqualUtf8(state, txCookieState);
    const idpError = url.searchParams.get('error')?.trim();
    if (idpError) {
      // Anybody can write a link with any words in it, so they are shown only for a sign-in that this browser began
      const words = isBegunHere ? firstChars(url.searchParams.get('error_description')?.trim() || idpError, 500) : '';
      return refuse('OIDC_IDP_ERROR', words ? `The sign-in service says: ${words}` : 'The sign-in service did not sign you in.', 401);
    }
    if (!code || !isBegunHere) {
      return refuse('OIDC_STATE_MISMATCH', 'This sign-in was not begun in this browser, or too long ago. Begin it again.', 400);
    }

    let verified: Awaited<ReturnType<OidcSsoService['completeAuthorization']>>;
    try {
      verified = await active.service.completeAuthorization({ code, state });
    } catch (err) {
      const safeMsg = redactLocalText(err instanceof Error ? err.message : String(err), daemon.secretValuesProvider());
      return refuse('OIDC_VERIFICATION_FAILED', safeMsg, 401);
    }

    const userId = verified.sub;
    const nowMs = daemon.clockNow();
    const revokedRecord = readRevokedUsers()[userId];
    if (revokedRecord && revokedRecord.blocked !== false) {
      return refuse('USER_REVOKED', `The account "${userId}" is blocked here and can't sign in.`, 403);
    }
    // Re-authenticated user after explicit unrevocation receives a fresh epoch > revoked.epoch,
    // UNLESS the cluster authority document carries a permanent revocation tombstone for this user.
    const cluster = daemon.live.clusterService;
    const clusterRt = daemon.live.optInRuntimes.cluster;
    if (cluster && clusterRt && cluster.group.getStatus().inGroup) {
      try {
        const doc = cluster.group.getAuthorityDocument();
        if (doc && clusterRt.isEffectivelyRevoked(doc, 'user', userId)) {
          return refuse('USER_REVOKED', `The account "${userId}" is blocked in your group of machines and can't sign in.`, 403);
        }
      } catch {
        // ignore
      }
    }

    const sessionEpoch = (revokedRecord?.epoch ?? 0) + 1;
    const cookieExpiresAt = nowMs + daemon.auth.BROWSER_SESSION_TTL_MS;
    const userPrincipal: AuthPrincipal = {
      kind: 'user',
      userId,
      subject: verified.sub,
      issuer: verified.issuer,
      ...(verified.email ? { email: verified.email } : {}),
      ...(verified.name ? { displayName: verified.name } : {}),
      role: verified.role as UserWorkspaceRole,
      ...(active.config.workspaceIds !== undefined ? { workspaceIds: active.config.workspaceIds } : {}),
      authSource: 'oidc',
      epoch: sessionEpoch,
      credentialExpiresAt: cookieExpiresAt,
    };
    registerPrincipalRedactionProvider(userPrincipal, () =>
      buildDefaultExportRedactionContext({
        profileValues: daemon.live.ownerProfileStore?.exportMaskValues() ?? [],
      }),
    );

    const principalKey = toPrincipalKey(userPrincipal);
    if (
      !makeRoomForSessionEntry(
        daemon.auth.browserSessions,
        principalKey,
        daemon.auth.MAX_BROWSER_SESSIONS,
        daemon.auth.MAX_BROWSER_SESSIONS_PER_DEVICE,
        nowMs,
        daemon.auth.revokeCookieConnections,
      )
    ) {
      return refuse('RATE_LIMITED', 'Too many browsers are signed in here already. Sign out in one of them first.', 429);
    }

    const sessionCookie = randomBytes(24).toString('base64url');
    const maxAgeSec = Math.max(1, Math.floor((cookieExpiresAt - nowMs) / 1000));
    daemon.auth.browserSessions.set(sessionCookie, {
      rawToken: '',
      principal: userPrincipal,
      authSource: 'oidc',
      principalKey,
      expiresAt: cookieExpiresAt,
      before: daemon.auth.replacedBrowserSession(req),
    });

    const sessionSetCookie = `gv_session=${sessionCookie}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSec}${secureAttr}`;
    const accept = (req.headers.get('accept') ?? '').toLowerCase();
    const wantsJson = accept.includes('application/json') && !accept.includes('text/html');

    const headers = new Headers({
      'cache-control': 'no-store',
      ...securityHeaders(),
    });
    headers.append('set-cookie', clearTxCookie);
    headers.append('set-cookie', sessionSetCookie);

    if (wantsJson) {
      return withCors(
        Response.json(
          {
            ok: true,
            principalKind: 'user',
            userId,
            role: userPrincipal.role,
            ...(userPrincipal.email ? { email: userPrincipal.email } : {}),
            epoch: sessionEpoch,
            expiresAt: cookieExpiresAt,
          },
          { status: 200, headers },
        ),
      );
    }

    headers.set('location', rootFrom(url.pathname));
    return withCors(new Response(null, { status: 302, headers }));
  };

  const handleOidcLogout: DaemonOidcAuthService['handleOidcLogout'] = async (req, helpers) => {
    const { isHttpsRequest, withCors, isAllowedForRequest } = helpers;
    if (req.method !== 'POST') {
      return withCors(
        new Response('Method Not Allowed', {
          status: 405,
          headers: { ...securityHeaders(), allow: 'POST, OPTIONS', 'cache-control': 'no-store' },
        }),
      );
    }
    const badRelay = daemon.auth.rejectInvalidPresentedRelayCode(req.headers);
    if (badRelay) return withCors(badRelay);
    const cookieId = daemon.auth.readCookieValue(req, 'gv_session');
    if (cookieId && !isAllowedForRequest(true)) {
      return withCors(Response.json({ ok: false, code: 'FORBIDDEN_ORIGIN', message: 'Disallowed Origin' }, { status: 403 }));
    }
    if (cookieId) daemon.auth.endBrowserSession(cookieId);
    const secureAttr = isHttpsRequest ? '; Secure' : '';
    const headers = new Headers({ 'cache-control': 'no-store', ...securityHeaders() });
    headers.append('set-cookie', `gv_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secureAttr}`);
    headers.append('set-cookie', transactionCookie(readStoredConfig(daemon.sink)?.redirectUri, '', 0, isHttpsRequest));
    return withCors(Response.json({ ok: true }, { status: 200, headers }));
  };

  const registerRpcs = (ctx: ModuleContext): void => {
    ctx.registerRpc({
      method: 'auth.oidc.status',
      riskClass: 'read',
      description: 'Return non-secret OIDC SSO configuration status',
      inputSchema: z.object({}).optional(),
      handler: async () => {
        const cfg = readStoredConfig(daemon.sink);
        const hasClientSecret = Boolean(daemon.secrets.get(OIDC_CLIENT_SECRET_KEY)?.trim());
        const caller = requestPrincipalStorage.getStore();
        const canReadRevokedList = !caller || isAdminPrincipal(caller);
        const revoked = listBlockedRevokedUsers();
        if (!cfg) {
          return {
            configured: false,
            enabled: false,
            openToAllVerifiedAccounts: false,
            hasClientSecret,
            revokedUsersCount: revoked.total,
            ...(canReadRevokedList ? { revokedUsers: revoked.users } : {}),
          };
        }
        const openStatus = computeOidcOpenAllowlistStatus(cfg);
        const problem = secretProblem(cfg);
        return {
          configured: true,
          enabled: cfg.enabled,
          issuerUrl: cfg.issuerUrl,
          clientId: cfg.clientId,
          redirectUri: cfg.redirectUri,
          defaultRole: cfg.defaultRole ?? 'viewer',
          ...(cfg.roleClaim ? { roleClaim: cfg.roleClaim } : {}),
          ...(cfg.roleMapping ? { roleMapping: cfg.roleMapping } : {}),
          ...(cfg.workspaceIds ? { workspaceIds: cfg.workspaceIds } : {}),
          ...(cfg.scopes ? { scopes: cfg.scopes } : {}),
          ...(cfg.allowedEmails ? { allowedEmails: cfg.allowedEmails } : {}),
          ...(cfg.allowedEmailDomains ? { allowedEmailDomains: cfg.allowedEmailDomains } : {}),
          ...(cfg.requireEmailVerified !== undefined ? { requireEmailVerified: cfg.requireEmailVerified } : {}),
          openToAllVerifiedAccounts: openStatus.openToAllVerifiedAccounts,
          ...(openStatus.warning ? { warning: openStatus.warning } : {}),
          hasClientSecret: hasClientSecret && !problem,
          ...(problem ? { secretProblem: problem } : {}),
          revokedUsersCount: revoked.total,
          ...(canReadRevokedList ? { revokedUsers: revoked.users } : {}),
        };
      },
    });

    ctx.registerRpc({
      method: 'auth.oidc.configure',
      riskClass: 'admin',
      description: 'Configure self-hosted OIDC PKCE + JWKS SSO (storing client secret exclusively in encrypted vault)',
      inputSchema: z.object({
        enabled: z.boolean().optional(),
        issuerUrl: z.string().trim().min(1).max(2048),
        clientId: z.string().trim().min(1).max(512),
        redirectUri: z.string().trim().min(1).max(2048),
        clientSecret: z.string().max(1024).optional(),
        clearClientSecret: z.boolean().optional(),
        scopes: z.array(z.string().trim().min(1).max(128)).max(32).optional(),
        roleClaim: z.string().trim().min(1).max(128).optional(),
        roleMapping: z.record(z.string().trim().min(1).max(256), UserWorkspaceRoleSchema).optional(),
        defaultRole: UserWorkspaceRoleSchema.optional(),
        workspaceIds: z.array(z.string().trim().min(1).max(256)).max(128).optional(),
        allowedEmails: z.array(z.string().trim().min(1).max(320)).max(256).optional(),
        allowedEmailDomains: z.array(z.string().trim().min(1).max(255)).max(128).optional(),
        requireEmailVerified: z.boolean().optional(),
        allowInsecureLoopback: z.boolean().optional(),
        clockSkewSeconds: z.number().int().min(0).max(300).optional(),
      }).strict(),
      handler: async (p) => {
        const caller = requestPrincipalStorage.getStore();
        if (caller && !isAdminPrincipal(caller)) {
          throw new Error('Forbidden: only owner or admin principals may configure OIDC SSO');
        }
        const cfg: StoredOidcConfig = {
          enabled: p.enabled ?? true,
          issuerUrl: p.issuerUrl,
          clientId: p.clientId,
          redirectUri: p.redirectUri,
          ...(p.scopes ? { scopes: p.scopes } : {}),
          ...(p.roleClaim ? { roleClaim: p.roleClaim } : {}),
          ...(p.roleMapping ? { roleMapping: p.roleMapping } : {}),
          ...(p.defaultRole ? { defaultRole: p.defaultRole } : {}),
          ...(p.workspaceIds !== undefined ? { workspaceIds: p.workspaceIds } : {}),
          ...(p.allowedEmails !== undefined ? { allowedEmails: p.allowedEmails } : {}),
          ...(p.allowedEmailDomains !== undefined ? { allowedEmailDomains: p.allowedEmailDomains } : {}),
          ...(p.requireEmailVerified !== undefined ? { requireEmailVerified: p.requireEmailVerified } : {}),
          ...(p.allowInsecureLoopback !== undefined ? { allowInsecureLoopback: p.allowInsecureLoopback } : {}),
          ...(p.clockSkewSeconds !== undefined ? { clockSkewSeconds: p.clockSkewSeconds } : {}),
        };
        // Validate URLs & config immediately via constructor
        const { OidcSsoService: OidcSsoServiceCtor } = await import('@goodvibes/mod-remote-access');
        new OidcSsoServiceCtor(cfg, { nowFn: daemon.clockNow });

        const prevCfg = readStoredConfig(daemon.sink);
        const stored = daemon.secrets.get(OIDC_CLIENT_SECRET_KEY);
        const typed = p.clientSecret?.trim();
        const isElsewhere = stored !== undefined && !isSecretFor(cfg.issuerUrl, prevCfg?.issuerUrl);
        const secret = p.clearClientSecret ? null : typed || (isElsewhere ? null : stored);
        saveWithKeys(
          daemon.sink.db,
          () => daemon.sink.setSetting(OIDC_CONFIG_SETTING_KEY, cfg),
          () => daemon.secrets.setAll({ [OIDC_CLIENT_SECRET_KEY]: secret }, cfg.issuerUrl),
        );
        cachedService = null;
        cachedConfigJson = '';
        const normalizeList = (items?: readonly string[]): readonly string[] | null =>
          items && items.length > 0
            ? items.map((s) => s.trim().toLowerCase().replace(/^@/, '')).filter(Boolean)
            : null;
        const shouldRevokeOidcSessions =
          !cfg.enabled
          || Boolean(
            prevCfg
            && (
              prevCfg.issuerUrl !== cfg.issuerUrl
              || prevCfg.clientId !== cfg.clientId
              || prevCfg.defaultRole !== cfg.defaultRole
              || prevCfg.roleClaim !== cfg.roleClaim
              || prevCfg.requireEmailVerified !== cfg.requireEmailVerified
              || JSON.stringify(prevCfg.workspaceIds ?? null) !== JSON.stringify(cfg.workspaceIds ?? null)
              || JSON.stringify(prevCfg.roleMapping ?? null) !== JSON.stringify(cfg.roleMapping ?? null)
              || JSON.stringify(normalizeList(prevCfg.allowedEmails)) !== JSON.stringify(normalizeList(cfg.allowedEmails))
              || JSON.stringify(normalizeList(prevCfg.allowedEmailDomains)) !== JSON.stringify(normalizeList(cfg.allowedEmailDomains))
            ),
          );
        if (shouldRevokeOidcSessions) {
          const oidcPrincipalKeys = new Set<string>();
          for (const [cookieId, entry] of [...daemon.auth.browserSessions.entries()]) {
            if (entry.authSource === 'oidc' || (entry.principal.kind === 'user' && entry.principal.authSource === 'oidc')) {
              oidcPrincipalKeys.add(entry.principalKey);
              daemon.auth.browserSessions.delete(cookieId);
              daemon.auth.revokeCookieConnections(cookieId);
            }
          }
          for (const wsEntry of [...daemon.auth.activeDeviceWsEntries]) {
            if (wsEntry.principalKey && wsEntry.principalKey.startsWith('user:')) {
              oidcPrincipalKeys.add(wsEntry.principalKey);
            }
          }
          for (const sseClient of [...daemon.auth.activeSseClients]) {
            if (sseClient.principal?.kind === 'user' && sseClient.principal.authSource === 'oidc' && sseClient.principalKey) {
              oidcPrincipalKeys.add(sseClient.principalKey);
            }
          }
          for (const key of oidcPrincipalKeys) {
            daemon.auth.revokePrincipalSessions(key);
          }
          daemon.auth.invalidateAuthCache();
        }
        const openStatus = computeOidcOpenAllowlistStatus(cfg);
        return {
          ok: true,
          enabled: cfg.enabled,
          issuerUrl: cfg.issuerUrl,
          clientId: cfg.clientId,
          redirectUri: cfg.redirectUri,
          ...(cfg.allowedEmails ? { allowedEmails: cfg.allowedEmails } : {}),
          ...(cfg.allowedEmailDomains ? { allowedEmailDomains: cfg.allowedEmailDomains } : {}),
          openToAllVerifiedAccounts: openStatus.openToAllVerifiedAccounts,
          ...(openStatus.warning ? { warning: openStatus.warning } : {}),
          hasClientSecret: Boolean(secret),
          ...(isElsewhere && !typed && !p.clearClientSecret ? { secretProblem: SECRET_NOT_KEPT } : {}),
        };
      },
    });

    ctx.registerRpc({
      method: 'auth.oidc.revokeUser',
      riskClass: 'admin',
      description: 'Revoke an OIDC/SSO user principal immediately across local browser/WS/SSE sessions and cluster authority',
      inputSchema: z.object({
        userId: z.string().trim().min(1).max(256),
        reason: z.string().trim().max(256).optional(),
      }),
      handler: async (p) => {
        const caller = requestPrincipalStorage.getStore();
        if (caller && !isAdminPrincipal(caller)) {
          throw new Error('Forbidden: only owner or admin principals may revoke OIDC users');
        }
        const { epoch } = revokeUserLocally(p.userId, p.reason);
        propagateUserRevocationToCluster(p.userId, p.reason ?? 'oidc-user-revoked');
        return {
          ok: true,
          userId: p.userId,
          epoch,
          revoked: true,
        };
      },
    });

    ctx.registerRpc({
      method: 'auth.oidc.unrevokeUser',
      riskClass: 'admin',
      description: 'Restore a locally revoked OIDC/SSO user so they can sign in again while keeping prior session epochs permanently invalid',
      inputSchema: z.object({
        userId: z.string().trim().min(1).max(256),
      }).strict(),
      handler: async (p) => {
        const caller = requestPrincipalStorage.getStore();
        if (caller && !isAdminPrincipal(caller)) {
          throw new Error('Forbidden: only owner or admin principals may unrevoke OIDC users');
        }
        const { epoch, wasRevoked, unrevokedAt } = unrevokeUserLocally(p.userId);
        let clusterRevoked = false;
        const cluster = daemon.live.clusterService;
        const clusterRt = daemon.live.optInRuntimes.cluster;
        if (cluster && clusterRt && cluster.group.getStatus().inGroup) {
          try {
            const doc = cluster.group.getAuthorityDocument();
            if (doc && clusterRt.isEffectivelyRevoked(doc, 'user', p.userId)) {
              clusterRevoked = true;
            }
          } catch {
            // Non-fatal if cluster doc unavailable
          }
        }
        return {
          ok: true,
          userId: p.userId,
          epoch,
          revoked: clusterRevoked,
          localRevoked: false,
          wasRevoked,
          ...(unrevokedAt !== undefined ? { unrevokedAt } : {}),
          ...(clusterRevoked
            ? {
                clusterRevoked: true,
                warning: `"${p.userId}" is no longer blocked by this machine, but still in your group of machines, and can't sign in while this machine is in it.`,
              }
            : {}),
        };
      },
    });
  };

  const handleOidcStatus = async (req: Request, helpers: HttpRequestHelpers): Promise<Response> => {
    if (req.method !== 'GET') {
      return helpers.withCors(Response.json(
        { ok: false, code: 'METHOD_NOT_ALLOWED', message: 'GET required' },
        { status: 405, headers: { ...securityHeaders(), Allow: 'GET' } },
      ));
    }
    const badRelay = daemon.auth.rejectInvalidPresentedRelayCode(req.headers);
    if (badRelay) return helpers.withCors(badRelay);
    const cfg = readStoredConfig(daemon.sink);
    const enabled = Boolean(cfg?.enabled);
    return helpers.withCors(Response.json(
      {
        ok: true,
        enabled,
        configured: Boolean(cfg),
        startPath: '/api/auth/oidc/start',
      },
      { status: 200, headers: { ...securityHeaders(), 'Cache-Control': 'no-store' } },
    ));
  };

  return {
    registerRpcs,
    handleOidcStatus,
    handleOidcStart,
    handleOidcCallback,
    handleOidcLogout,
    isUserPrincipalActive,
    revokeUserLocally,
    unrevokeUserLocally,
  };
}
