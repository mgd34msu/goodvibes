import { homedir, userInfo } from 'node:os';
import { basename } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  CALLS_OF_PAGES,
  getEventDomain,
  MAY_ONLY,
  notAllowed,
  type AgentRunRecord,
  type ApprovalRecord,
  type CheckpointRecord,
  type DriverStatusRecord,
  type EventDomain,
  type EventEnvelope,
  type GuestAccessRole,
  type LimitedRights,
  type PermissionMode,
  type ProjectRecord,
  type RpcAuthPolicy,
  type SessionDetailSnapshot,
  type SessionEvent,
  type SessionRecord,
  type SessionReply,
  type ShellSnapshot,
  type UserWorkspaceRole,
} from '@goodvibes/contracts';
import type { FleetReadFilterOptions } from '@goodvibes/fleet';
import type { EventSink } from '@goodvibes/kernel';
import { redactExportText, type ExportRedactionContext } from '@goodvibes/redaction';
import { doInSteps, Pace } from '@goodvibes/sandbox';
import {
  cleanAgentRunInSteps,
  cleanShownMessage,
  cleanShownMessageInSteps,
  cleanValue,
  cleanValueInSteps,
  cleanWithFiles,
} from './export-redaction.ts';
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
  'session.file',
  'session.reply',
  'rooms.get',
  'rooms.list',
  'daemon.health',
  'calls.follow',
  'calls.stop',
]);

export const GUEST_COMMENT_RPC_METHODS = new Set<string>([
  ...GUEST_VIEW_RPC_METHODS,
  'rooms.postMessage',
  'rooms.join',
  'rooms.leave',
]);

export const GUEST_PARTICIPATE_RPC_METHODS = new Set<string>([
  ...GUEST_COMMENT_RPC_METHODS,
  'session.addFile',
  'turn.send',
  'turn.cancel',
]);

export const USER_NON_ADMIN_DENIED_PREFIXES = [
  'pty.',
  'preview.',
  'settings.',
  'secrets.',
  'plugins.',
  'mcp.',
  'phone.',
  'device.',
  'pairing.',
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
  'support.',
  'email.',
  'calendar.',
  'onepassword.',
  'ssh.',
  'tailscale.',
  'channels.',
  'schedules.',
  'triggers.',
  'watchers.',
  'workflows.',
  'ci.',
  'observe.',
  'power.',
  'memory.',
  'knowledge.',
  'exposure.',
  'hooks.',
  'ha.',
  'acp.',
  'secretPrompt.',
  'contracts.',
  'kanban.',
  'templates.',
  'bitbucket.',
  'azdo.',
  'gitlab.',
  'forgejo.',
  'linear.',
  'jira.',
  'github.',
  'occasions.',
  'checkins.',
  'bookmarks.',
  'owner.',
  'voice.',
  'workspace.',
] as const;

export const WORKSPACE_SCOPED_ADMIN_ALLOWED_METHODS = new Set<string>([
  'share.create',
  'share.list',
  'share.revoke',
  'approval.resolve',
]);

const WORKSPACE_SCOPED_ADMIN_SCOPES: ReadonlySet<string> = new Set([
  'session:read',
  'session:write',
  'room:write',
  'exec',
]);

export const USER_VIEWER_DENIED_PREFIXES = [
  ...USER_NON_ADMIN_DENIED_PREFIXES,
  'git.',
] as const;

export const PASSKEY_OFFER_RPC_METHODS = new Set([
  'stepup.registration.begin',
  'stepup.registration.complete',
]);

/** These give a paired device its own passkeys only, whatever it was paired for. */
const OWN_PASSKEY_RPC_METHODS: ReadonlySet<string> = new Set(['stepup.credentials.list', 'stepup.credentials.remove']);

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

/**
 * True only for host-global administrators: OS-local owner, admin-scoped paired devices
 * (non-peer), or OIDC/SSO `admin` users with unrestricted host scope (`workspaceIds === undefined`).
 */
export function isHostAdminPrincipal(principal: AuthPrincipal | undefined): boolean {
  if (!principal) return false;
  if (principal.kind === 'owner') return true;
  if (principal.kind === 'device') {
    return principal.peerCeiling === undefined && principal.scopes.includes('admin');
  }
  if (principal.kind === 'user') {
    return principal.role === 'admin' && principal.workspaceIds === undefined;
  }
  return false;
}

/**
 * True for an OIDC/SSO `admin` user whose privileges are bounded to specific `workspaceIds`.
 */
export function isWorkspaceScopedAdminPrincipal(principal: AuthPrincipal | undefined): boolean {
  return Boolean(principal?.kind === 'user' && principal.role === 'admin' && principal.workspaceIds !== undefined);
}

export function isAdminPrincipal(principal: AuthPrincipal | undefined): boolean {
  return isHostAdminPrincipal(principal);
}

/**
 * Returns true for any principal that must receive export-tier redaction and cannot inspect
 * host-local settings, approvals, previews, or OS processes:
 * peer links, non-admin paired devices, ANY guest, non-admin users, and workspace-scoped admins.
 */
export function isRestrictedDevicePrincipal(principal: AuthPrincipal | undefined): boolean {
  if (!principal) return false;
  if (principal.kind === 'owner') return false;
  if (principal.kind === 'guest') return true;
  if (principal.kind === 'user') {
    return principal.role !== 'admin' || principal.workspaceIds !== undefined;
  }
  return principal.peerCeiling !== undefined || !principal.scopes.includes('admin');
}

/**
 * Returns true when host filesystem paths (`worktreePath`, `binaryPath`, project absolute paths)
 * must be stripped/masked before returning data to the caller.
 */
export function shouldStripHostPathsForPrincipal(principal: AuthPrincipal | undefined): boolean {
  if (!principal) return false;
  if (principal.kind === 'guest') return true;
  if (principal.kind === 'user') {
    return principal.role !== 'admin' || principal.workspaceIds !== undefined;
  }
  return isPeerPrincipal(principal);
}

export function isSessionScopedPrincipal(principal: AuthPrincipal | undefined): boolean {
  return Boolean(principal?.sessionId);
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

/** Why GoodVibes refuses something to one that may not do everything, for the person who reads it there. */
export function whyNot(principal: AuthPrincipal | undefined): string {
  if (!principal || (isHostAdminPrincipal(principal) && !principal.sessionId)) return MAY_ONLY.onlyThere;
  if (isPeerPrincipal(principal)) return MAY_ONLY.ofOtherComputer;
  if (principal.kind === 'guest') return principal.role === 'view' ? 'This link only shows one chat.' : 'This link is for one chat only.';
  if (principal.sessionId) return MAY_ONLY.oneChat;
  if (principal.kind === 'owner') return MAY_ONLY.onlyThere;
  if (principal.kind === 'user') {
    if (principal.role === 'viewer') return MAY_ONLY.read;
    return principal.role === 'participant' ? 'This connection may only read, and write in rooms.' : MAY_ONLY[limitedKindOf(principal)];
  }
  const may = principal.scopes.includes('session:write') || principal.scopes.includes('*')
    ? 'This device may only do what it was paired for.'
    : principal.scopes.includes('session:read') ? 'This device may only read.' : 'This device may not do this.';
  return `${may} Do it on the computer GoodVibes runs on, or pair the device again and let it do everything.`;
}

/** Why it can't have to do with a chat or a project that isn't among its own. */
export const whyNotThat = (principal: AuthPrincipal | undefined): string =>
  principal?.kind === 'user' && !principal.sessionId ? MAY_ONLY.projects : whyNot(principal);

export function assertPrincipalCanAccessSession(
  principal: AuthPrincipal | undefined,
  session: Pick<SessionRecord, 'id' | 'projectId'> | null | undefined,
): void {
  if (principal && session && !isPrincipalAllowedSession(principal, session)) throw notAllowed(whyNotThat(principal));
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
  const deny = (code: RpcAuthDenialCode, message = whyNot(principal)): RpcAuthDecision => ({ ok: false, code, message });

  if (principal.kind === 'owner') {
    if (principal.sessionId) {
      if (!policy) return deny('FORBIDDEN_UNCLASSIFIED_RPC');
      if ((policy.sessionScoped ?? 'forbidden') === 'forbidden') return deny('FORBIDDEN_SESSION_SCOPED');
    }
    return { ok: true };
  }

  if (!policy) return deny('FORBIDDEN_UNCLASSIFIED_RPC');
  if (policy.access === 'owner-only') return deny('FORBIDDEN_OWNER_ONLY', MAY_ONLY.onlyThere);

  if (principal.kind === 'guest') {
    if (policy.access === 'admin') return deny('FORBIDDEN_ADMIN_REQUIRED');
    const allowedSet =
      principal.role === 'participate'
        ? GUEST_PARTICIPATE_RPC_METHODS
        : principal.role === 'comment'
          ? GUEST_COMMENT_RPC_METHODS
          : GUEST_VIEW_RPC_METHODS;
    return allowedSet.has(method) ? { ok: true } : deny('FORBIDDEN_MISSING_SCOPE');
  }

  if (principal.kind === 'user') {
    if (principal.sessionId && (policy.sessionScoped ?? 'forbidden') === 'forbidden') return deny('FORBIDDEN_SESSION_SCOPED');
    if (principal.role === 'admin' && principal.workspaceIds === undefined) {
      return { ok: true };
    }
    if (principal.role === 'admin' && principal.workspaceIds !== undefined) {
      if (WORKSPACE_SCOPED_ADMIN_ALLOWED_METHODS.has(method)) {
        return { ok: true };
      }
      if (policy.access === 'admin') return deny('FORBIDDEN_ADMIN_REQUIRED');
      const requiredScopes = policy.requiredScopes ?? [];
      return USER_NON_ADMIN_DENIED_PREFIXES.some((prefix) => method.startsWith(prefix))
        || requiredScopes.length === 0
        || !requiredScopes.every((required) => WORKSPACE_SCOPED_ADMIN_SCOPES.has(required))
        ? deny('FORBIDDEN_MISSING_SCOPE')
        : { ok: true };
    }
    if (policy.access === 'admin') return deny('FORBIDDEN_ADMIN_REQUIRED');
    const deniedPrefixes =
      principal.role === 'viewer' || principal.role === 'participant'
        ? USER_VIEWER_DENIED_PREFIXES
        : USER_NON_ADMIN_DENIED_PREFIXES;
    if (deniedPrefixes.some((prefix) => method.startsWith(prefix))) return deny('FORBIDDEN_MISSING_SCOPE');
    if (
      principal.role === 'participant'
      && (
        method === 'turn.send'
        || method === 'session.addFile'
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
    return requiredScopes.length > 0 && requiredScopes.every((required) => scopes.has(required))
      ? { ok: true }
      : deny('FORBIDDEN_MISSING_SCOPE');
  }

  // Paired device / peer link
  if (principal.sessionId && (policy.sessionScoped ?? 'forbidden') === 'forbidden') return deny('FORBIDDEN_SESSION_SCOPED');
  if (principal.peerCeiling !== undefined && policy.peerAllowed !== true) return deny('FORBIDDEN_PEER_DENIED');
  // A device adds a passkey only through the WebAuthn ceremony and only when it was offered one;
  // admin scope gives it neither.
  if (method === 'stepup.credentials.register') return deny('FORBIDDEN_OWNER_ONLY', MAY_ONLY.onlyThere);
  if (PASSKEY_OFFER_RPC_METHODS.has(method)) {
    return principal.peerCeiling === undefined && hasPasskeyRegOffer?.(principal.deviceId) === true
      ? { ok: true }
      : deny('FORBIDDEN_MISSING_SCOPE', MAY_ONLY.noPasskeyOffer);
  }
  if (OWN_PASSKEY_RPC_METHODS.has(method) && principal.peerCeiling === undefined) return { ok: true };
  const scopes = new Set(principal.scopes);
  if (scopes.has('admin')) return { ok: true };
  // Of a linked computer only what it may use comes this far, and its own scopes decide about that
  if (policy.access === 'admin' && principal.peerCeiling === undefined) return deny('FORBIDDEN_ADMIN_REQUIRED');
  const requiredScopes = policy.requiredScopes ?? [];
  const isHeld = (required: string): boolean =>
    scopes.has(required) || (scopes.has('*') && (required === 'session:read' || required === 'session:write'));
  return requiredScopes.length > 0 && requiredScopes.every(isHeld) ? { ok: true } : deny('FORBIDDEN_MISSING_SCOPE');
}

const limitedKindOf = (principal: AuthPrincipal | undefined): LimitedRights['kind'] =>
  principal?.kind === 'user' && principal.role === 'admin' ? 'projects' : 'chats';

/** For the apps, as `authorizePrincipalRpc` decides about one that may not do everything. */
const limitedRightsOf = (principal: AuthPrincipal): LimitedRights => ({
  kind: limitedKindOf(principal),
  may: CALLS_OF_PAGES.filter((call) => authorizePrincipalRpc(principal, call).ok),
});

/** The folder of a project, or the worktree of a chat. */
export interface FolderInUse {
  readonly id: string;
  readonly path: string;
}

/**
 * A folder as it is shown to a connection that may not do everything: a device sees it without the name of the user, a
 * sign-in only its last part, behind the project or the chat it belongs to.
 */
function shownFolder(principal: AuthPrincipal, { id, path }: FolderInUse): string {
  if (principal.kind === 'user') return `[workspace]/${id}/${basename(path) || id}`;
  return cleanValue(path, getPrincipalRedactionContext(principal));
}

/** The real folder of one that such a connection was shown and gives back, or undefined if none or more than one looks like it. */
export function folderMeant(principal: AuthPrincipal, given: string, folders: Iterable<FolderInUse>): string | undefined {
  let length = 0;
  let meant = new Set<string>();
  for (const folder of folders) {
    const shown = shownFolder(principal, folder);
    if (shown.length < length || (given !== shown && !given.startsWith(`${shown}/`))) continue;
    if (shown.length > length) meant = new Set();
    length = shown.length;
    meant.add(folder.path + given.slice(shown.length));
  }
  return meant.size === 1 ? [...meant][0] : undefined;
}

const strippedProjectPath = ({ id, path, name }: ProjectRecord, principal: AuthPrincipal | undefined): string =>
  principal?.kind === 'user' ? shownFolder(principal, { id, path }) : `[workspace]/${basename(path) || name}`;

function stripSessionHostPaths(session: SessionRecord, principal: AuthPrincipal | undefined): SessionRecord {
  const { worktreePath, workspaceRoots, ...others } = session;
  const rest = principal?.kind === 'user' && worktreePath !== undefined
    ? { ...others, worktreePath: shownFolder(principal, { id: session.id, path: worktreePath }) }
    : others;
  if (!workspaceRoots || workspaceRoots.length === 0) {
    return rest;
  }
  return {
    ...rest,
    workspaceRoots: workspaceRoots.map((root) => {
      const { worktreePath: _rootWt, ...rootRest } = root;
      return {
        ...rootRest,
        path: `[workspace]/${basename(root.path) || root.projectId || 'repo'}`,
      };
    }),
  };
}

/** The state as a connection may know it, or undefined when it has ended. When its rights change meanwhile, it is made anew. */
export async function snapshotForConnection(snap: ShellSnapshot, principalNow: () => AuthPrincipal | null): Promise<ShellSnapshot | undefined> {
  let principal = principalNow();
  while (principal) {
    const made = await sanitizeSnapshotForPrincipal(snap, principal);
    const now = principalNow();
    if (now && isDeepStrictEqual(now, principal)) return made;
    principal = now;
  }
  return undefined;
}

/** Whether what the computer is called may be told. A share link doesn't show it. */
export const mayKnowComputer = (principal: AuthPrincipal | undefined): boolean => isAdminPrincipal(principal) || principal?.kind === 'device';

export async function sanitizeSnapshotForPrincipal(
  snap: ShellSnapshot,
  principal: AuthPrincipal | undefined,
  redactionContext?: ExportRedactionContext | undefined,
): Promise<ShellSnapshot> {
  const { secretPrompts: _secretPrompts, failedModules, copiedHome, endsAfter, computerName, ...rest } = snap;
  let out: typeof snap = isOwnerPrincipal(principal) ? snap : {
    ...rest,
    ...(isAdminPrincipal(principal) ? { failedModules, copiedHome, endsAfter } : {}),
    ...(mayKnowComputer(principal) ? { computerName } : {}),
  };
  const stripPaths = shouldStripHostPathsForPrincipal(principal);
  const isRestricted = isRestrictedDevicePrincipal(principal);
  if (principal && isRestricted) out = { ...out, rights: limitedRightsOf(principal), drivers: [...programsFor(principal, out.drivers)] };

  if (stripPaths) {
    out = {
      ...out,
      previews: [],
      approvals: [],
      projects: out.projects.map((p) => ({ ...p, path: strippedProjectPath(p, principal) })),
      sessions: out.sessions.map((s) => stripSessionHostPaths(s, principal)),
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
      approvals: isAnswering(principal) ? snap.approvals.filter((a) => allowedSessionIds.has(a.sessionId)).map(withOwnScopes) : [],
      fleet: out.fleet.filter((f) => Boolean(f.sessionId && allowedSessionIds.has(f.sessionId))),
      previews: [],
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

  return cleanRpcOutputForPrincipal(out, principal, redactionContext);
}

/** A sign-in for some projects answers what the agent asks there, once or for the chat: `approval.resolve` refuses it the rest. */
const isAnswering = (principal: AuthPrincipal | undefined): boolean => limitedKindOf(principal) === 'projects';

const withOwnScopes = (approval: ApprovalRecord): ApprovalRecord =>
  approval.scopes ? { ...approval, scopes: approval.scopes.filter((scope) => scope === 'once' || scope === 'session') } : approval;

/** The level, the program for new chats, which programs are ready and what is switched off are in the state of every connection, and change with it. */
const isShownInChats = ({ type }: SessionEvent): boolean =>
  type === 'settings.updated' || type === 'settings.driver_statuses' || type === 'settings.modules_off';

export function sanitizeEventEnvelopeForPrincipal(
  envelope: EventEnvelope,
  principal: AuthPrincipal | undefined,
  redactionContext?: ExportRedactionContext | undefined,
  resolveSessionProjectId?: (sessionId: string) => string | undefined,
  isRoomAllowedForPrincipal?: (roomId: string, principal: AuthPrincipal) => boolean,
  sessionNow?: (sessionId: string) => SessionRecord | undefined,
): EventEnvelope | null {
  const domain = getEventDomain(envelope.event);
  const isPeer = isPeerPrincipal(principal);
  const stripPaths = shouldStripHostPathsForPrincipal(principal);
  const isRestricted = isRestrictedDevicePrincipal(principal);

  if (isRestricted && !isPeer && (envelope.event.type === 'approval.requested' || envelope.event.type === 'approval.resolved')) {
    if (!isAnswering(principal)) {
      // The question isn't for it, but that the chat waits, and that it goes on
      const session = sessionNow?.(envelope.event.approval.sessionId);
      return session
        ? sanitizeEventEnvelopeForPrincipal(
          { ...envelope, event: { type: 'session.updated', session } }, principal, redactionContext, resolveSessionProjectId, isRoomAllowedForPrincipal,
        )
        : null;
    }
  } else if ((isPeer || isRestricted) && RESTRICTED_DEVICE_DENIED_EVENT_DOMAINS.has(domain) && (isPeer || !isShownInChats(envelope.event))) {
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
    } else if (envelope.event.type === 'project.deleted') {
      if (!principal.workspaceIds.includes(envelope.event.projectId)) return null;
    } else if (envelope.event.type === 'session.created' || envelope.event.type === 'session.updated') {
      if (!principal.workspaceIds.includes(envelope.event.session.projectId)) {
        const left = envelope.event.type === 'session.updated' ? envelope.event.leftProjectId : undefined;
        // It was moved to a project that is out of reach here, so for this connection it is gone.
        return left !== undefined && principal.workspaceIds.includes(left)
          ? { ...envelope, event: { type: 'session.deleted', sessionId: envelope.event.session.id } }
          : null;
      }
    } else if (envelope.event.type === 'fleet.upserted') {
      const nodeSid = envelope.event.node.sessionId;
      if (!nodeSid) return null;
      const projId = resolveSessionProjectId?.(nodeSid);
      if (!projId || !principal.workspaceIds.includes(projId)) return null;
    } else if (envelope.event.type === 'fleet.removed') {
      if (!envelope.sessionId || !resolveSessionProjectId) return null;
      const projId = resolveSessionProjectId(envelope.sessionId);
      if (!projId || !principal.workspaceIds.includes(projId)) return null;
    } else if (domain === 'room') {
      if (envelope.event.type === 'room.created') {
        const rm = envelope.event.room;
        if (rm.projectId) {
          if (!principal.workspaceIds.includes(rm.projectId)) return null;
        } else {
          const pKey = toPrincipalKey(principal);
          if (!rm.participants.some((pt) => pt.principalId === pKey)) return null;
        }
      } else {
        const roomEv = envelope.event as { readonly roomId?: string };
        const evRoomId = roomEv.roomId;
        if (evRoomId && isRoomAllowedForPrincipal) {
          if (!isRoomAllowedForPrincipal(evRoomId, principal)) return null;
        } else {
          const allowedViaSession = Boolean(
            envelope.sessionId
            && resolveSessionProjectId
            && (() => {
              const projId = resolveSessionProjectId(envelope.sessionId);
              return Boolean(projId && principal.workspaceIds.includes(projId));
            })(),
          );
          if (!allowedViaSession) return null;
        }
      }
    } else if (envelope.sessionId) {
      const projId = resolveSessionProjectId?.(envelope.sessionId);
      if (!projId || !principal.workspaceIds.includes(projId)) return null;
    } else if (!isShownInChats(envelope.event)) {
      return null;
    }
  }

  if (principal?.sessionId) {
    if (principal.kind === 'guest') {
      if (domain !== 'room' && envelope.sessionId !== principal.sessionId) {
        return null;
      }
    } else if (domain === 'room') {
      if (envelope.event.type === 'room.created') {
        if (envelope.event.room.sessionId !== principal.sessionId) return null;
      } else if (envelope.sessionId !== principal.sessionId) {
        return null;
      }
    } else if (envelope.sessionId !== principal.sessionId) {
      return null;
    }
  }

  if (
    (envelope.event.type === 'secret_prompt.requested' || envelope.event.type === 'secret_prompt.resolved')
    && !isOwnerPrincipal(principal)
  ) {
    return null;
  }

  let sanitizedEvent: SessionEvent = envelope.event;
  if (!stripPaths && !isRestricted) {
    return envelope;
  }
  const effectiveCtx = getPrincipalRedactionContext(principal, redactionContext);
  switch (sanitizedEvent.type) {
    case 'message.upserted':
      return { ...envelope, event: { ...sanitizedEvent, message: cleanShownMessage(sanitizedEvent.message, effectiveCtx) } };
    case 'turn.delta':
    case 'turn.thinking_delta':
      // What it says depends on the pieces around it: see `CleanedReplies`.
      return { ...envelope, event: { ...sanitizedEvent, delta: '' } };
    case 'turn.tool_result':
    case 'turn.files':
    case 'queue.edited':
      return { ...envelope, event: cleanWithFiles(sanitizedEvent, effectiveCtx) };
    case 'queue.enqueued':
      return { ...envelope, event: { ...sanitizedEvent, item: cleanWithFiles(sanitizedEvent.item, effectiveCtx) } };
    case 'approval.requested':
    case 'approval.resolved':
      sanitizedEvent = { ...sanitizedEvent, approval: withOwnScopes(sanitizedEvent.approval) };
      break;
    case 'settings.driver_statuses':
      sanitizedEvent = { ...sanitizedEvent, drivers: [...programsFor(principal, sanitizedEvent.drivers)] };
      break;
    case 'pty.output':
    case 'pty.exited':
    case 'preview.updated':
    case 'settings.program_servers':
    case 'settings.program_accounts':
    case 'settings.failed_modules':
    case 'settings.copied_home':
    case 'service.ending':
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
          project: { ...sanitizedEvent.project, path: strippedProjectPath(sanitizedEvent.project, principal) },
        };
      }
      break;
    }
    case 'session.created':
    case 'session.updated': {
      if (stripPaths) {
        const strippedSession = stripSessionHostPaths(sanitizedEvent.session, principal);
        sanitizedEvent = {
          ...sanitizedEvent,
          session: stripOptionalRecordKeys(strippedSession, ['binaryPath']),
        };
      } else {
        const cleanedSession = stripOptionalRecordKeys(sanitizedEvent.session, ['binaryPath']);
        if (cleanedSession !== sanitizedEvent.session) {
          sanitizedEvent = { ...sanitizedEvent, session: cleanedSession };
        }
      }
      break;
    }
    case 'checkpoint.created':
      if (stripPaths) sanitizedEvent = { ...sanitizedEvent, checkpoint: withoutFolder(sanitizedEvent.checkpoint) };
      break;
    case 'checkpoints.updated':
      if (stripPaths) sanitizedEvent = { ...sanitizedEvent, checkpoints: sanitizedEvent.checkpoints.map(withoutFolder) };
      break;
    default:
      break;
  }

  const sanitizedEnvelope: EventEnvelope = sanitizedEvent === envelope.event
    ? envelope
    : { ...envelope, event: sanitizedEvent };
  return cleanValue(sanitizedEnvelope, effectiveCtx);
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
    ...(isRestricted ? { redactText: (text: string) => redactExportText(text, effectiveCtx), whyNot: whyNot(principal) } : {}),
  };
}

export function sanitizeSessionRecordForPrincipal(
  session: SessionRecord,
  principal: AuthPrincipal | undefined,
  redactionContext?: ExportRedactionContext | undefined,
): SessionRecord {
  const stripped = shouldStripHostPathsForPrincipal(principal) ? stripSessionHostPaths(session, principal) : session;
  return isRestrictedDevicePrincipal(principal) ? cleanValue(stripped, getPrincipalRedactionContext(principal, redactionContext)) : stripped;
}

/** A session as it is sent to a connection, made in steps. `isExport` cleans it as for a file that leaves this machine. */
export function* sanitizeSessionDetailForPrincipal(
  detail: SessionDetailSnapshot,
  principal: AuthPrincipal | undefined,
  redactionContext?: ExportRedactionContext | undefined,
  isExport = isRestrictedDevicePrincipal(principal),
): Generator<void, SessionDetailSnapshot> {
  if (!isExport) return detail;
  const stripPaths = shouldStripHostPathsForPrincipal(principal);
  const ctx = getPrincipalRedactionContext(principal, redactionContext);
  const { session, messages, queued, checkpoints, agents, notes, suggestion, activity, ...rest } = detail;
  const cleaned: { [K in 'messages' | 'queued' | 'agents' | 'notes']: NonNullable<SessionDetailSnapshot[K]> } = { messages: [], queued: [], agents: [], notes: [] };
  for (const m of messages) {
    cleaned.messages.push(yield* cleanShownMessageInSteps(m, ctx));
    yield;
  }
  for (const q of queued) {
    cleaned.queued.push(cleanWithFiles(q, ctx));
    yield;
  }
  for (const run of agents ?? []) {
    cleaned.agents.push(yield* cleanAgentRunInSteps(run, ctx));
    yield;
  }
  for (const note of notes ?? []) {
    cleaned.notes.push(cleanValue(note, ctx));
    yield;
  }
  return {
    ...rest,
    ...(suggestion ? { suggestion: cleanValue(suggestion, ctx) } : {}),
    ...(activity ? { activity: cleanValue(activity, ctx) } : {}),
    session: cleanValue(stripPaths ? stripSessionHostPaths(session, principal) : session, ctx),
    messages: cleaned.messages,
    queued: cleaned.queued,
    checkpoints: cleanCheckpoints(checkpoints, principal, ctx),
    ...(agents ? { agents: cleaned.agents } : {}),
    ...(notes ? { notes: cleaned.notes } : {}),
  };
}

const withoutFolder = ({ repoPath: _repoPath, ...checkpoint }: CheckpointRecord): CheckpointRecord => checkpoint;

function cleanCheckpoints(checkpoints: readonly CheckpointRecord[], principal: AuthPrincipal | undefined, context: ExportRedactionContext): CheckpointRecord[] {
  const stripPaths = shouldStripHostPathsForPrincipal(principal);
  return checkpoints.map((checkpoint) => cleanValue(stripPaths ? withoutFolder(checkpoint) : checkpoint, context));
}

export function sanitizeCheckpointsForPrincipal(
  checkpoints: readonly CheckpointRecord[],
  principal: AuthPrincipal | undefined,
  redactionContext?: ExportRedactionContext | undefined,
): readonly CheckpointRecord[] {
  return isRestrictedDevicePrincipal(principal) ? cleanCheckpoints(checkpoints, principal, getPrincipalRedactionContext(principal, redactionContext)) : checkpoints;
}

export function* sanitizeReplyForPrincipal(
  reply: SessionReply,
  principal: AuthPrincipal | undefined,
  redactionContext?: ExportRedactionContext | undefined,
): Generator<void, SessionReply> {
  if (!isRestrictedDevicePrincipal(principal)) return reply;
  return { ...reply, message: yield* cleanShownMessageInSteps(reply.message, getPrincipalRedactionContext(principal, redactionContext)) };
}

export async function sanitizeAgentRunsForPrincipal(
  runs: readonly AgentRunRecord[],
  principal: AuthPrincipal | undefined,
  redactionContext?: ExportRedactionContext | undefined,
): Promise<AgentRunRecord[]> {
  if (!isRestrictedDevicePrincipal(principal)) return [...runs];
  const ctx = getPrincipalRedactionContext(principal, redactionContext);
  const pace = new Pace();
  const cleaned: AgentRunRecord[] = [];
  for (const run of runs) cleaned.push(await doInSteps(cleanAgentRunInSteps(run, ctx), undefined, pace));
  return cleaned;
}

/** Where a program lies on this computer is for who may set it up. */
function programsFor(principal: AuthPrincipal | undefined, statuses: readonly DriverStatusRecord[]): readonly DriverStatusRecord[] {
  return isRestrictedDevicePrincipal(principal) ? statuses.map(({ binaryPath: _path, ...rest }) => rest) : statuses;
}

export function sanitizeDriverStatusesForPrincipal(
  statuses: readonly DriverStatusRecord[],
  principal: AuthPrincipal | undefined,
  redactionContext?: ExportRedactionContext | undefined,
): Promise<readonly DriverStatusRecord[]> {
  return cleanRpcOutputForPrincipal(programsFor(principal, statuses), principal, redactionContext);
}

/** For a device with limited rights, an answer without this machine's paths and the owner's details. */
export async function cleanRpcOutputForPrincipal<T>(
  value: T,
  principal: AuthPrincipal | undefined,
  redactionContext?: ExportRedactionContext | undefined,
): Promise<T> {
  if (!isRestrictedDevicePrincipal(principal)) return value;
  return doInSteps(cleanValueInSteps(value, getPrincipalRedactionContext(principal, redactionContext)));
}

export function sanitizeGitRpcOutputForPrincipal<T>(
  method: string,
  value: T,
  principal: AuthPrincipal | undefined,
  redactionContext?: ExportRedactionContext | undefined,
): Promise<T> {
  let out: unknown = value;
  if (shouldStripHostPathsForPrincipal(principal) && out && typeof out === 'object' && !Array.isArray(out)) {
    const rec = out as Record<string, unknown>;
    if (method === 'git.worktree.list' && Array.isArray(rec['worktrees'])) {
      out = {
        ...rec,
        worktrees: rec['worktrees'].map((entry) => {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
          const wt = entry as Record<string, unknown>;
          const rawPath = typeof wt['path'] === 'string' ? wt['path'] : '';
          return {
            ...wt,
            path: rawPath ? `[workspace]/${basename(rawPath) || 'worktree'}` : '[workspace]',
          };
        }),
      };
    } else if (method === 'git.worktree.create' && typeof rec['path'] === 'string') {
      out = {
        ...rec,
        path: `[workspace]/${basename(rec['path']) || 'worktree'}`,
      };
    } else if (method === 'git.commit.state' && typeof rec['trustFolder'] === 'string') {
      out = { ...rec, trustFolder: `[workspace]/${basename(rec['trustFolder'])}` };
    } else if (method === 'git.checkpoint.create' && 'repoPath' in rec) {
      const { repoPath: _rp, ...rest } = rec;
      out = rest;
    } else if (
      method === 'git.checkpoint.restore'
      && rec['safetyCheckpoint']
      && typeof rec['safetyCheckpoint'] === 'object'
      && !Array.isArray(rec['safetyCheckpoint'])
    ) {
      const sc = rec['safetyCheckpoint'] as Record<string, unknown>;
      if ('repoPath' in sc) {
        const { repoPath: _rp, ...restSc } = sc;
        out = { ...rec, safetyCheckpoint: restSc };
      }
    }
  }
  return cleanRpcOutputForPrincipal(out as T, principal, redactionContext);
}
