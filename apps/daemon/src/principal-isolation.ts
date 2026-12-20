import { homedir, userInfo } from 'node:os';
import { basename } from 'node:path';
import {
  getEventDomain,
  type EventDomain,
  type EventEnvelope,
  type GuestAccessRole,
  type PermissionMode,
  type RpcAuthPolicy,
  type SessionEvent,
  type SessionRecord,
  type UserWorkspaceRole,
} from '@goodvibes/contracts';
import type { FleetReadFilterOptions } from '@goodvibes/fleet';
import type { EventSink } from '@goodvibes/kernel';
import { redactExportText, redactLocalText, redactValue, type ExportRedactionContext } from '@goodvibes/redaction';
import { resolveRpcAuthPolicy } from './rpc-auth-policy.ts';

export type ResolvedAuthSource = 'token' | 'continuation' | 'cloudflare-jwt' | 'share-link' | 'oidc';

export type AuthPrincipal =
  | {
      readonly kind: 'owner';
      readonly authSource?: ResolvedAuthSource | undefined;
      readonly sessionId?: string | undefined;
      readonly targetSurface?: string | undefined;
      readonly credentialExpiresAt?: number | undefined;
      readonly cfEmail?: string | undefined;
      readonly cfTeamDomain?: string | undefined;
      readonly cfExpectedAud?: string | undefined;
    }
  | {
      readonly kind: 'device';
      readonly deviceId: string;
      readonly scopes: readonly string[];
      readonly authSource?: ResolvedAuthSource | undefined;
      readonly peerCeiling?: PermissionMode | undefined;
      readonly sessionId?: string | undefined;
      readonly targetSurface?: string | undefined;
      readonly credentialExpiresAt?: number | undefined;
      readonly cfEmail?: string | undefined;
      readonly cfTeamDomain?: string | undefined;
      readonly cfExpectedAud?: string | undefined;
    }
  | {
      readonly kind: 'guest';
      readonly shareId: string;
      readonly role: GuestAccessRole;
      readonly sessionId: string;
      readonly roomId?: string | undefined;
      readonly workspaceId?: string | undefined;
      readonly authSource?: ResolvedAuthSource | undefined;
      readonly targetSurface?: string | undefined;
      readonly credentialExpiresAt?: number | undefined;
      readonly expiresAt?: number | undefined;
    }
  | {
      readonly kind: 'user';
      readonly userId: string;
      readonly subject?: string | undefined;
      readonly issuer?: string | undefined;
      readonly email?: string | undefined;
      readonly displayName?: string | undefined;
      readonly role: UserWorkspaceRole;
      readonly workspaceIds?: readonly string[] | undefined;
      readonly authSource: 'oidc' | 'cloudflare-jwt';
      readonly epoch?: number | undefined;
      readonly sessionId?: string | undefined;
      readonly targetSurface?: string | undefined;
      readonly credentialExpiresAt?: number | undefined;
      readonly cfEmail?: string | undefined;
      readonly cfTeamDomain?: string | undefined;
      readonly cfExpectedAud?: string | undefined;
    };

export type PrincipalRevocationKind = 'device' | 'peer' | 'guest' | 'user';

export const PEER_DENIED_EVENT_DOMAINS = new Set<EventDomain>(['pty', 'preview', 'settings', 'approval']);
export const RESTRICTED_DEVICE_DENIED_EVENT_DOMAINS = new Set<EventDomain>(['pty', 'preview', 'settings', 'approval']);

export const GUEST_VIEW_RPC_METHODS = new Set<string>([
  'shell.snapshot',
  'session.detail',
  'rooms.get',
  'rooms.list',
  'daemon.health',
]);

export const GUEST_COMMENT_RPC_METHODS = new Set<string>([
  ...GUEST_VIEW_RPC_METHODS,
  'rooms.postMessage',
  'rooms.join',
  'rooms.leave',
]);

export const GUEST_PARTICIPATE_RPC_METHODS = new Set<string>([
  ...GUEST_COMMENT_RPC_METHODS,
  'turn.send',
  'turn.cancel',
]);

export const USER_VIEWER_DENIED_PREFIXES = [
  'pty.',
  'preview.',
  'settings.',
  'secrets.',
  'plugins.',
  'mcp.',
  'cluster.',
  'cloudflare.',
  'peers.',
  'remote.',
  'relay.',
  'backup.',
  'auth.',
  'share.',
  'browser.',
  'payments.',
  'email.',
  'calendar.',
  'onepassword.',
  'ssh.',
  'tailscale.',
  'voice.capture.',
] as const;

export const PASSKEY_OFFER_RPC_METHODS = new Set([
  'stepup.registration.begin',
  'stepup.registration.complete',
]);

export type RpcAuthDenialCode =
  | 'FORBIDDEN_UNCLASSIFIED_RPC'
  | 'FORBIDDEN_OWNER_ONLY'
  | 'FORBIDDEN_ADMIN_REQUIRED'
  | 'FORBIDDEN_PEER_DENIED'
  | 'FORBIDDEN_SESSION_SCOPED'
  | 'FORBIDDEN_MISSING_SCOPE';

export type RpcAuthDecision =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: RpcAuthDenialCode; readonly message: string };

const denyRpcAuth = (code: RpcAuthDenialCode, message: string): RpcAuthDecision => ({
  ok: false,
  code,
  message,
});

export function isOwnerPrincipal(principal: AuthPrincipal | undefined): boolean {
  return principal?.kind === 'owner';
}

export function isPeerPrincipal(principal: AuthPrincipal | undefined): boolean {
  return principal?.kind === 'device' && principal.peerCeiling !== undefined;
}

export function isGuestPrincipal(principal: AuthPrincipal | undefined): principal is Extract<AuthPrincipal, { readonly kind: 'guest' }> {
  return principal?.kind === 'guest';
}

export function isUserPrincipal(principal: AuthPrincipal | undefined): principal is Extract<AuthPrincipal, { readonly kind: 'user' }> {
  return principal?.kind === 'user';
}

export function isAdminPrincipal(principal: AuthPrincipal | undefined): boolean {
  if (!principal) return false;
  if (principal.kind === 'owner') return true;
  if (principal.kind === 'device') {
    return principal.peerCeiling === undefined && principal.scopes.includes('admin');
  }
  if (principal.kind === 'user') {
    return principal.role === 'admin';
  }
  return false;
}

/**
 * Returns true for any principal that must receive export-tier redaction and cannot inspect
 * host-local settings, approvals, previews, or OS processes:
 * peer links, non-admin paired devices, ANY guest, and non-admin users.
 */
export function isRestrictedDevicePrincipal(principal: AuthPrincipal | undefined): boolean {
  if (!principal) return false;
  if (principal.kind === 'owner') return false;
  if (principal.kind === 'guest') return true;
  if (principal.kind === 'user') return principal.role !== 'admin';
  return principal.peerCeiling !== undefined || !principal.scopes.includes('admin');
}

/**
 * Returns true when host filesystem paths (`worktreePath`, `binaryPath`, project absolute paths)
 * must be stripped/masked before returning data to the caller.
 */
export function shouldStripHostPathsForPrincipal(principal: AuthPrincipal | undefined): boolean {
  if (!principal) return false;
  if (principal.kind === 'guest') return true;
  if (principal.kind === 'user') return principal.role !== 'admin';
  return isPeerPrincipal(principal);
}

export function isSessionScopedPrincipal(principal: AuthPrincipal | undefined): boolean {
  return Boolean(principal?.sessionId);
}

/**
 * True when turns initiated by this principal must carry `turnInputParty: { party: 'other' }`,
 * exposure + taint tracking, and ceiling intersection (never treated as OS-local owner).
 */
export function isNonOwnerTurnPrincipal(principal: AuthPrincipal | undefined): boolean {
  if (!principal) return false;
  if (principal.kind === 'guest') return true;
  if (principal.kind === 'user') return true;
  return isPeerPrincipal(principal);
}

export function getPrincipalPermissionCeiling(principal: AuthPrincipal | undefined): PermissionMode | undefined {
  if (!principal) return undefined;
  if (principal.kind === 'device') return principal.peerCeiling;
  if (principal.kind === 'guest') {
    return principal.role === 'participate' ? 'ask' : 'plan';
  }
  if (principal.kind === 'user') {
    switch (principal.role) {
      case 'viewer':
        return 'plan';
      case 'participant':
        return 'ask';
      case 'editor':
        return 'jev-decides';
      case 'admin':
        return undefined;
    }
  }
  return undefined;
}

export const toPrincipalKey = (principal: AuthPrincipal): string => {
  switch (principal.kind) {
    case 'owner':
      return 'owner';
    case 'device':
      return `device:${principal.deviceId}`;
    case 'guest':
      return `guest:${principal.shareId}`;
    case 'user':
      return `user:${principal.userId}`;
  }
};

export const toPrincipalIdempotencyScope = (principal: AuthPrincipal | undefined): string => {
  const base = principal ? toPrincipalKey(principal) : 'owner';
  if (principal?.kind === 'guest') {
    return `${base}:session:${principal.sessionId}`;
  }
  return principal?.sessionId ? `${base}:session:${principal.sessionId}` : base;
};

/**
 * Determine whether `principal` is allowed to access a session (enforcing guest share binding,
 * continuation session binding, and multi-user workspace isolation fail-closed).
 */
export function isPrincipalAllowedSession(
  principal: AuthPrincipal | undefined,
  session: Pick<SessionRecord, 'id' | 'projectId'>,
): boolean {
  if (!principal) return true;
  if (principal.kind === 'owner') {
    return principal.sessionId ? session.id === principal.sessionId : true;
  }
  if (principal.kind === 'device') {
    return principal.sessionId ? session.id === principal.sessionId : true;
  }
  if (principal.kind === 'guest') {
    if (session.id !== principal.sessionId) return false;
    if (principal.workspaceId !== undefined && session.projectId !== principal.workspaceId) return false;
    return true;
  }
  if (principal.sessionId && session.id !== principal.sessionId) return false;
  if (principal.workspaceIds !== undefined) {
    return principal.workspaceIds.includes(session.projectId);
  }
  return true;
}

export function isPrincipalAllowedProject(
  principal: AuthPrincipal | undefined,
  projectId: string,
): boolean {
  if (!principal) return true;
  if (principal.kind === 'owner' || principal.kind === 'device') return true;
  if (principal.kind === 'guest') {
    return principal.workspaceId === undefined || principal.workspaceId === projectId;
  }
  if (principal.workspaceIds !== undefined) {
    return principal.workspaceIds.includes(projectId);
  }
  return true;
}

export function assertPrincipalCanAccessSession(
  principal: AuthPrincipal | undefined,
  session: Pick<SessionRecord, 'id' | 'projectId'> | null | undefined,
  actionLabel = 'access session',
): void {
  if (!principal || !session) return;
  if (!isPrincipalAllowedSession(principal, session)) {
    throw new Error(`Forbidden: principal "${toPrincipalKey(principal)}" cannot ${actionLabel} "${session.id}"`);
  }
}

export function getPrincipalAllowedSessionIds(
  principal: AuthPrincipal | undefined,
  sink: EventSink,
): readonly string[] | undefined {
  if (!principal) return undefined;
  if (principal.kind === 'guest') {
    return [principal.sessionId];
  }
  if (principal.kind === 'user') {
    if (principal.sessionId) return [principal.sessionId];
    if (principal.workspaceIds !== undefined) {
      const allowedWs = new Set(principal.workspaceIds);
      return sink.listSessions().filter((s) => allowedWs.has(s.projectId)).map((s) => s.id);
    }
    if (principal.role !== 'admin') {
      return sink.listSessions().map((s) => s.id);
    }
  }
  if (principal.sessionId) {
    return [principal.sessionId];
  }
  return undefined;
}

const principalRedactionProviders = new WeakMap<AuthPrincipal, () => ExportRedactionContext>();

export function registerPrincipalRedactionProvider(
  principal: AuthPrincipal,
  provider: () => ExportRedactionContext,
): void {
  principalRedactionProviders.set(principal, provider);
}

export function getPrincipalRedactionContext(
  principal: AuthPrincipal | undefined,
  override?: ExportRedactionContext | undefined,
): ExportRedactionContext {
  return (
    override
    ?? (principal ? principalRedactionProviders.get(principal)?.() : undefined)
    ?? buildDefaultExportRedactionContext()
  );
}

export function buildDefaultExportRedactionContext(
  overrides?: Partial<ExportRedactionContext>,
): ExportRedactionContext {
  let currentUser: string | undefined;
  try {
    currentUser = userInfo().username;
  } catch {
    /* ignore */
  }
  const effectiveUser = overrides?.userName ?? currentUser;
  return {
    homeDirectory: overrides?.homeDirectory ?? homedir(),
    ...(effectiveUser ? { userName: effectiveUser } : {}),
    ...(overrides?.secretValues ? { secretValues: overrides.secretValues } : {}),
    ...(overrides?.profileValues ? { profileValues: overrides.profileValues } : {}),
  };
}

function stripOptionalRecordKeys<T extends object>(value: T, keys: readonly string[]): T {
  const rec = value as Record<string, unknown>;
  let found = false;
  for (const key of keys) {
    if (key in rec) {
      found = true;
      break;
    }
  }
  if (!found) return value;
  const clone: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (!keys.includes(k)) {
      clone[k] = v;
    }
  }
  return clone as T;
}

function userRoleScopes(role: UserWorkspaceRole): ReadonlySet<string> {
  switch (role) {
    case 'viewer':
      return new Set(['session:read']);
    case 'participant':
      return new Set(['session:read', 'room:write']);
    case 'editor':
      return new Set(['session:read', 'session:write', 'room:write']);
    case 'admin':
      return new Set(['admin', 'session:read', 'session:write', 'room:write', 'exec', 'network']);
  }
}

export function authorizePrincipalRpc(
  principal: AuthPrincipal,
  method: string,
  reg?: { readonly authPolicy?: RpcAuthPolicy | undefined },
  hasPasskeyRegOffer?: (deviceId: string) => boolean,
): RpcAuthDecision {
  const policy = resolveRpcAuthPolicy(method, reg);

  if (principal.kind === 'owner') {
    if (principal.sessionId) {
      if (!policy) {
        return denyRpcAuth('FORBIDDEN_UNCLASSIFIED_RPC', `Unclassified RPC "${method}" denied (no authPolicy registered)`);
      }
      if ((policy.sessionScoped ?? 'forbidden') === 'forbidden') {
        return denyRpcAuth('FORBIDDEN_SESSION_SCOPED', `Continuation token scoped to session "${principal.sessionId}" cannot invoke "${method}"`);
      }
    }
    return { ok: true };
  }

  if (!policy) {
    return denyRpcAuth(
      'FORBIDDEN_UNCLASSIFIED_RPC',
      `Unclassified RPC "${method}" denied for "${toPrincipalKey(principal)}" (no authPolicy registered)`,
    );
  }

  if (policy.access === 'owner-only') {
    return denyRpcAuth(
      'FORBIDDEN_OWNER_ONLY',
      `Principal "${toPrincipalKey(principal)}" cannot invoke owner-only RPC "${method}"`,
    );
  }

  if (principal.kind === 'guest') {
    if (policy.access === 'admin') {
      return denyRpcAuth('FORBIDDEN_ADMIN_REQUIRED', `Guest share "${principal.shareId}" cannot invoke admin RPC "${method}"`);
    }
    const allowedSet =
      principal.role === 'participate'
        ? GUEST_PARTICIPATE_RPC_METHODS
        : principal.role === 'comment'
          ? GUEST_COMMENT_RPC_METHODS
          : GUEST_VIEW_RPC_METHODS;
    if (!allowedSet.has(method)) {
      return denyRpcAuth(
        'FORBIDDEN_MISSING_SCOPE',
        `Guest share "${principal.shareId}" with role "${principal.role}" is not permitted to invoke "${method}"`,
      );
    }
    return { ok: true };
  }

  if (principal.kind === 'user') {
    if (principal.sessionId && (policy.sessionScoped ?? 'forbidden') === 'forbidden') {
      return denyRpcAuth(
        'FORBIDDEN_SESSION_SCOPED',
        `Session-scoped user "${principal.userId}" cannot invoke "${method}"`,
      );
    }
    if (principal.role === 'admin') {
      return { ok: true };
    }
    if (policy.access === 'admin') {
      return denyRpcAuth(
        'FORBIDDEN_ADMIN_REQUIRED',
        `User "${principal.userId}" (role="${principal.role}") lacks admin role required for "${method}"`,
      );
    }
    if (
      (principal.role === 'viewer' || principal.role === 'participant')
      && USER_VIEWER_DENIED_PREFIXES.some((prefix) => method.startsWith(prefix))
    ) {
      return denyRpcAuth(
        'FORBIDDEN_MISSING_SCOPE',
        `User "${principal.userId}" (role="${principal.role}") cannot invoke host/privileged RPC "${method}"`,
      );
    }
    if (
      principal.role === 'participant'
      && (
        method === 'turn.send'
        || method === 'turn.cancel'
        || method === 'rooms.postMessage'
        || method === 'rooms.join'
        || method === 'rooms.leave'
      )
    ) {
      return { ok: true };
    }
    const scopes = userRoleScopes(principal.role);
    const requiredScopes = policy.requiredScopes ?? [];
    if (requiredScopes.length === 0) {
      return denyRpcAuth('FORBIDDEN_MISSING_SCOPE', `User "${principal.userId}" denied "${method}" (empty requiredScopes policy)`);
    }
    for (const required of requiredScopes) {
      if (!scopes.has(required)) {
        return denyRpcAuth(
          'FORBIDDEN_MISSING_SCOPE',
          `User "${principal.userId}" (role="${principal.role}") lacks "${required}" scope required for "${method}"`,
        );
      }
    }
    return { ok: true };
  }

  // Paired device / peer link
  if (principal.sessionId && (policy.sessionScoped ?? 'forbidden') === 'forbidden') {
    return denyRpcAuth(
      'FORBIDDEN_SESSION_SCOPED',
      `Continuation token scoped to session "${principal.sessionId}" cannot invoke "${method}"`,
    );
  }
  if (principal.peerCeiling !== undefined && policy.peerAllowed !== true) {
    return denyRpcAuth('FORBIDDEN_PEER_DENIED', `Peer link "${principal.deviceId}" is not permitted to invoke "${method}"`);
  }
  const scopes = new Set(principal.scopes);
  if (scopes.has('admin')) return { ok: true };
  if (
    PASSKEY_OFFER_RPC_METHODS.has(method)
    && principal.peerCeiling === undefined
    && hasPasskeyRegOffer?.(principal.deviceId) === true
  ) {
    return { ok: true };
  }
  if (policy.access === 'admin') {
    return denyRpcAuth('FORBIDDEN_ADMIN_REQUIRED', `Paired device "${principal.deviceId}" lacks "admin" scope required for "${method}"`);
  }
  const requiredScopes = policy.requiredScopes ?? [];
  if (requiredScopes.length === 0) {
    return denyRpcAuth('FORBIDDEN_MISSING_SCOPE', `Paired device "${principal.deviceId}" denied "${method}" (empty requiredScopes policy)`);
  }
  for (const required of requiredScopes) {
    if (!scopes.has(required) && !(scopes.has('*') && (required === 'session:read' || required === 'session:write'))) {
      return denyRpcAuth('FORBIDDEN_MISSING_SCOPE', `Paired device "${principal.deviceId}" lacks "${required}" scope required for "${method}"`);
    }
  }
  return { ok: true };
}

export function sanitizeSnapshotForPrincipal(
  snap: ReturnType<EventSink['getShellSnapshot']>,
  principal: AuthPrincipal | undefined,
  redactionContext?: ExportRedactionContext | undefined,
): ReturnType<EventSink['getShellSnapshot']> {
  let out = snap;
  const stripPaths = shouldStripHostPathsForPrincipal(principal);
  const isRestricted = isRestrictedDevicePrincipal(principal);

  if (stripPaths) {
    out = {
      ...out,
      previews: [],
      approvals: [],
      projects: out.projects.map((p) => ({
        ...p,
        path: `[workspace]/${basename(p.path) || p.name}`,
      })),
      sessions: out.sessions.map((s) => {
        const { worktreePath: _wt, ...rest } = s;
        return rest;
      }),
      drivers: out.drivers.map((d) => {
        const { binaryPath: _bp, ...rest } = d;
        return rest;
      }),
      fleet: out.fleet.filter(
        (f) =>
          Boolean(f.sessionId)
          && !f.isBackgroundService
          && !f.id.startsWith('obs_')
          && !f.id.startsWith('svc_'),
      ),
    };
  } else if (isRestricted) {
    out = {
      ...out,
      previews: [],
      approvals: [],
      fleet: out.fleet.filter(
        (f) => !f.isBackgroundService && !f.id.startsWith('obs_') && !f.id.startsWith('svc_'),
      ),
    };
  }

  if (principal?.kind === 'guest') {
    const allowedSid = principal.sessionId;
    const scopedSessions = out.sessions.filter((s) => isPrincipalAllowedSession(principal, s));
    const allowedProjectIds = new Set(scopedSessions.map((s) => s.projectId));
    out = {
      ...out,
      projects: out.projects.filter((p) => allowedProjectIds.has(p.id)),
      sessions: scopedSessions,
      approvals: [],
      fleet: out.fleet.filter((f) => f.sessionId === allowedSid),
      previews: [],
    };
  } else if (principal?.kind === 'user' && principal.workspaceIds !== undefined) {
    const scopedSessions = out.sessions.filter((s) => isPrincipalAllowedSession(principal, s));
    const allowedProjectIds = new Set(principal.workspaceIds);
    const allowedSessionIds = new Set(scopedSessions.map((s) => s.id));
    out = {
      ...out,
      projects: out.projects.filter((p) => allowedProjectIds.has(p.id)),
      sessions: scopedSessions,
      approvals: principal.role === 'admin'
        ? out.approvals.filter((a) => allowedSessionIds.has(a.sessionId))
        : [],
      fleet: out.fleet.filter((f) => Boolean(f.sessionId && allowedSessionIds.has(f.sessionId))),
      previews: principal.role === 'admin' ? out.previews : [],
    };
  } else if (principal?.sessionId) {
    const allowedSid = principal.sessionId;
    const scopedSessions = out.sessions.filter((s) => s.id === allowedSid);
    const allowedProjectIds = new Set(scopedSessions.map((s) => s.projectId));
    out = {
      ...out,
      projects: out.projects.filter((p) => allowedProjectIds.has(p.id)),
      sessions: scopedSessions,
      approvals: out.approvals.filter((a) => a.sessionId === allowedSid),
      fleet: out.fleet.filter((f) => f.sessionId === allowedSid),
      previews: [],
    };
  }

  const effectiveCtx = getPrincipalRedactionContext(principal, redactionContext);
  if (isRestricted) {
    return redactValue(out, 'export', effectiveCtx) as ReturnType<EventSink['getShellSnapshot']>;
  }
  return redactValue(out, 'local', { secretValues: effectiveCtx.secretValues }) as ReturnType<EventSink['getShellSnapshot']>;
}

export function sanitizeEventEnvelopeForPrincipal(
  envelope: EventEnvelope,
  principal: AuthPrincipal | undefined,
  redactionContext?: ExportRedactionContext | undefined,
  resolveSessionProjectId?: (sessionId: string) => string | undefined,
): EventEnvelope | null {
  const domain = getEventDomain(envelope.event);
  const isPeer = isPeerPrincipal(principal);
  const stripPaths = shouldStripHostPathsForPrincipal(principal);
  const isRestricted = isRestrictedDevicePrincipal(principal);

  if ((isPeer || isRestricted) && RESTRICTED_DEVICE_DENIED_EVENT_DOMAINS.has(domain)) {
    return null;
  }

  if (principal?.kind === 'guest') {
    if (domain === 'room') {
      const roomEv = envelope.event as { readonly roomId?: string; readonly room?: { readonly id?: string } };
      const evRoomId = roomEv.roomId ?? roomEv.room?.id;
      if (!principal.roomId || evRoomId !== principal.roomId) {
        return null;
      }
    } else if (envelope.sessionId !== principal.sessionId) {
      return null;
    }
  } else if (principal?.kind === 'user' && principal.workspaceIds !== undefined) {
    if (envelope.event.type === 'project.upserted') {
      if (!principal.workspaceIds.includes(envelope.event.project.id)) return null;
    } else if (envelope.event.type === 'session.created' || envelope.event.type === 'session.updated') {
      if (!principal.workspaceIds.includes(envelope.event.session.projectId)) return null;
    } else if (envelope.sessionId && resolveSessionProjectId) {
      const projId = resolveSessionProjectId(envelope.sessionId);
      if (projId !== undefined && !principal.workspaceIds.includes(projId)) return null;
    }
  }

  if (principal?.sessionId && domain !== 'room' && envelope.sessionId !== principal.sessionId) {
    return null;
  }

  if (!stripPaths && !isRestricted) {
    return envelope;
  }

  let sanitizedEvent: SessionEvent = envelope.event;
  switch (sanitizedEvent.type) {
    case 'approval.requested':
    case 'approval.resolved':
    case 'pty.output':
    case 'pty.exited':
    case 'preview.updated':
    case 'settings.updated':
      return null;
    case 'fleet.upserted': {
      const node = sanitizedEvent.node;
      if (
        node.isBackgroundService
        || node.id.startsWith('obs_')
        || node.id.startsWith('svc_')
        || (stripPaths && !node.sessionId)
      ) {
        return null;
      }
      const cleanedNode = stripOptionalRecordKeys(
        node,
        stripPaths
          ? ['needsAttention', 'observedPid', 'binaryPath', 'worktreePath', 'hostNodeId', 'remoteSessionId', 'fencingToken']
          : ['needsAttention', 'observedPid', 'binaryPath', 'worktreePath'],
      );
      if (cleanedNode !== node) {
        sanitizedEvent = { ...sanitizedEvent, node: cleanedNode };
      }
      break;
    }
    case 'fleet.removed': {
      if (sanitizedEvent.nodeId.startsWith('obs_') || sanitizedEvent.nodeId.startsWith('svc_')) {
        return null;
      }
      break;
    }
    case 'project.upserted': {
      if (stripPaths) {
        sanitizedEvent = {
          ...sanitizedEvent,
          project: {
            ...sanitizedEvent.project,
            path: `[workspace]/${basename(sanitizedEvent.project.path) || sanitizedEvent.project.name}`,
          },
        };
      }
      break;
    }
    case 'session.created':
    case 'session.updated': {
      if (stripPaths) {
        const { worktreePath: _wt, ...rest } = sanitizedEvent.session;
        sanitizedEvent = {
          ...sanitizedEvent,
          session: stripOptionalRecordKeys(rest, ['binaryPath']),
        };
      } else {
        const cleanedSession = stripOptionalRecordKeys(sanitizedEvent.session, ['binaryPath']);
        if (cleanedSession !== sanitizedEvent.session) {
          sanitizedEvent = { ...sanitizedEvent, session: cleanedSession };
        }
      }
      break;
    }
    default:
      break;
  }

  const sanitizedEnvelope: EventEnvelope = sanitizedEvent === envelope.event
    ? envelope
    : { ...envelope, event: sanitizedEvent };
  const effectiveCtx = getPrincipalRedactionContext(principal, redactionContext);
  return redactValue(sanitizedEnvelope, 'export', effectiveCtx) as EventEnvelope;
}

export function buildFleetReadFilterForPrincipal(
  principal: AuthPrincipal | undefined,
  redactionContext?: ExportRedactionContext | undefined,
  allowedSessionIds?: readonly string[] | undefined,
): FleetReadFilterOptions {
  const isPeer = isPeerPrincipal(principal);
  const isRestricted = isRestrictedDevicePrincipal(principal);
  const effectiveCtx = getPrincipalRedactionContext(principal, redactionContext);
  const principalKind = isPeer ? 'peer' : (principal?.kind ?? 'owner');
  const principalRole =
    principal?.kind === 'guest'
      ? principal.role
      : principal?.kind === 'user'
        ? principal.role
        : principal?.kind === 'device'
          ? (principal.scopes.includes('admin') && principal.peerCeiling === undefined ? 'admin' : undefined)
          : 'owner';
  return {
    isPeer,
    hideHostProcesses: isRestricted,
    hideApprovalDetails: isRestricted,
    principalKind,
    ...(principalRole !== undefined ? { principalRole } : {}),
    principalKey: principal ? toPrincipalKey(principal) : 'owner',
    ...(principal?.sessionId ? { sessionId: principal.sessionId } : {}),
    ...(allowedSessionIds !== undefined ? { allowedSessionIds } : {}),
    redactText: isRestricted
      ? (text: string) => redactExportText(text, effectiveCtx)
      : (text: string) => redactLocalText(text, effectiveCtx.secretValues),
  };
}

export function sanitizeSessionRecordForPrincipal(
  session: SessionRecord,
  principal: AuthPrincipal | undefined,
  redactionContext?: ExportRedactionContext | undefined,
): SessionRecord {
  const stripPaths = shouldStripHostPathsForPrincipal(principal);
  const isRestricted = isRestrictedDevicePrincipal(principal);
  const stripped: SessionRecord = stripPaths
    ? (() => {
        const { worktreePath: _wt, ...rest } = session;
        return rest;
      })()
    : session;
  const effectiveCtx = getPrincipalRedactionContext(principal, redactionContext);
  if (isRestricted) {
    return redactValue(stripped, 'export', effectiveCtx) as SessionRecord;
  }
  return redactValue(stripped, 'local', { secretValues: effectiveCtx.secretValues }) as SessionRecord;
}

export function sanitizeSessionDetailForPrincipal(
  detail: NonNullable<ReturnType<EventSink['getSessionDetail']>>,
  principal: AuthPrincipal | undefined,
  redactionContext?: ExportRedactionContext | undefined,
): NonNullable<ReturnType<EventSink['getSessionDetail']>> {
  const stripPaths = shouldStripHostPathsForPrincipal(principal);
  const isRestricted = isRestrictedDevicePrincipal(principal);
  const out = stripPaths
    ? {
        ...detail,
        session: (() => {
          const { worktreePath: _wt, ...rest } = detail.session;
          return rest;
        })(),
      }
    : detail;
  const effectiveCtx = getPrincipalRedactionContext(principal, redactionContext);
  if (isRestricted) {
    return redactValue(out, 'export', effectiveCtx) as NonNullable<ReturnType<EventSink['getSessionDetail']>>;
  }
  return redactValue(out, 'local', { secretValues: effectiveCtx.secretValues }) as NonNullable<ReturnType<EventSink['getSessionDetail']>>;
}
