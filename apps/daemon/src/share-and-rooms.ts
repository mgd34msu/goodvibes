import { randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  DriverIdSchema,
  GuestAccessRoleSchema,
  PermissionModeSchema,
  type DriverId,
  type ModuleContext,
  type PermissionMode,
  type RoomMessage,
  type RoomParticipant,
  type RoomParticipantKind,
  type RoomParticipantRole,
  type RoomRecord,
} from '@goodvibes/contracts';
import { ShareLinkStore } from '@goodvibes/mod-remote-access';
import { redactLocalText, redactValue } from '@goodvibes/redaction';
import {
  assertPrincipalCanAccessSession,
  buildDefaultExportRedactionContext,
  intersectPermissionModes,
  isAdminPrincipal,
  isAllowedWsOrigin,
  isNonOwnerTurnPrincipal,
  isOwnerPrincipal,
  isPrincipalAllowedProject,
  isPrincipalAllowedSession,
  isRestrictedDevicePrincipal,
  isWorkspaceScopedAdminPrincipal,
  makeRoomForSessionEntry,
  reclampSessionCeilingForLiveGlobal,
  registerPrincipalRedactionProvider,
  requestPrincipalStorage,
  securityHeaders,
  toPrincipalKey,
  type AuthPrincipal,
} from './auth-principals.ts';
import type { DaemonContext } from './daemon-context.ts';
import {
  BodyTooLargeError,
  createBoundedPerIpRateLimiter,
  readBoundedRequestBytes,
  type HttpRequestHelpers,
} from './http/shared.ts';
import {
  applyNonOwnerPostureAndReclamp,
  getEffectivePrincipalPermissionCeiling,
} from './non-owner-posture.ts';

const SHARE_REDEEM_MAX_BODY_BYTES = 16 * 1024;
const MAX_ROOM_MESSAGES_RETURNED = 500;
const MENTION_REGEX = /@([a-zA-Z0-9._-]{1,64})/g;

const DRIVER_MENTION_ALIASES: Readonly<Record<string, DriverId>> = Object.freeze({
  claude: 'claude-code',
  'claude-code': 'claude-code',
  codex: 'codex',
  native: 'native',
  opencode: 'opencode',
  muse: 'muse',
  acp: 'acp',
});

interface RoomRow {
  readonly id: string;
  readonly project_id: string | null;
  readonly session_id: string | null;
  readonly title: string;
  readonly created_by: string;
  readonly status: string;
  readonly guest_access_role: string | null;
  readonly permission_ceiling: string | null;
  readonly created_at: number;
  readonly updated_at: number;
}

interface RoomParticipantRow {
  readonly id: string;
  readonly room_id: string;
  readonly principal_id: string;
  readonly kind: string;
  readonly display_name: string;
  readonly role: string;
  readonly driver_id: string | null;
  readonly session_id: string | null;
  readonly joined_at: number;
  readonly updated_at: number;
}

interface RoomMessageRow {
  readonly id: string;
  readonly room_id: string;
  readonly sender_id: string;
  readonly sender_kind: string;
  readonly sender_display_name: string;
  readonly content: string;
  readonly mentions_json: string | null;
  readonly reply_to_message_id: string | null;
  readonly attachments_json: string | null;
  readonly created_at: number;
}

export interface DaemonShareAndRoomsService {
  readonly registerRpcs: (ctx: ModuleContext) => void;
  readonly handleShareRedeem: (req: Request, helpers: HttpRequestHelpers) => Promise<Response>;
  readonly isShareLinkActive: (shareId: string) => boolean;
}

function parseJsonStringArray(raw: string | null): string[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return undefined;
    const filtered = parsed.filter((x): x is string => typeof x === 'string' && x.length > 0);
    return filtered.length > 0 ? filtered : undefined;
  } catch {
    return undefined;
  }
}

function mapParticipantRow(row: RoomParticipantRow): RoomParticipant & { readonly sessionId?: string | undefined } {
  const parsedDriver = row.driver_id ? DriverIdSchema.safeParse(row.driver_id) : undefined;
  return {
    id: row.id,
    roomId: row.room_id,
    principalId: row.principal_id,
    kind: (row.kind === 'owner' || row.kind === 'user' || row.kind === 'guest' || row.kind === 'agent'
      ? row.kind
      : 'user') as RoomParticipantKind,
    displayName: row.display_name,
    role: row.role as RoomParticipantRole,
    ...(parsedDriver?.success ? { driverId: parsedDriver.data } : {}),
    ...(row.session_id ? { sessionId: row.session_id } : {}),
    joinedAt: row.joined_at,
    updatedAt: row.updated_at,
  };
}

function mapMessageRow(row: RoomMessageRow): RoomMessage {
  const mentions = parseJsonStringArray(row.mentions_json);
  return {
    id: row.id,
    roomId: row.room_id,
    senderId: row.sender_id,
    senderKind: (row.sender_kind === 'owner' || row.sender_kind === 'user' || row.sender_kind === 'guest' || row.sender_kind === 'agent'
      ? row.sender_kind
      : 'user') as RoomParticipantKind,
    senderDisplayName: row.sender_display_name,
    content: row.content,
    ...(mentions ? { mentions } : {}),
    ...(row.reply_to_message_id ? { replyToMessageId: row.reply_to_message_id } : {}),
    createdAt: row.created_at,
  };
}

function extractMentions(content: string): string[] {
  const found = new Set<string>();
  let match: RegExpExecArray | null;
  MENTION_REGEX.lastIndex = 0;
  while ((match = MENTION_REGEX.exec(content)) !== null) {
    const token = match[1]?.trim().toLowerCase();
    if (token) found.add(token);
    if (found.size >= 32) break;
  }
  return [...found];
}

function callerToParticipantIdentity(caller: AuthPrincipal | undefined): {
  readonly principalId: string;
  readonly kind: RoomParticipantKind;
  readonly displayName: string;
  readonly role: RoomParticipantRole;
} {
  if (!caller || caller.kind === 'owner') {
    return {
      principalId: 'owner',
      kind: 'owner',
      displayName: 'Owner',
      role: 'owner',
    };
  }
  if (caller.kind === 'guest') {
    return {
      principalId: `guest:${caller.shareId}`,
      kind: 'guest',
      displayName: `Guest (${caller.shareId.slice(0, 10)})`,
      role: caller.role,
    };
  }
  if (caller.kind === 'user') {
    return {
      principalId: `user:${caller.userId}`,
      kind: 'user',
      displayName: caller.displayName ?? caller.email ?? caller.userId,
      role: caller.role,
    };
  }
  return {
    principalId: `device:${caller.deviceId}`,
    kind: 'user',
    displayName: `Device (${caller.deviceId})`,
    role: caller.scopes.includes('admin') ? 'admin' : 'editor',
  };
}

export function createDaemonShareAndRoomsService(daemon: DaemonContext): DaemonShareAndRoomsService {
  let shareStore: ShareLinkStore | null = null;
  const revokedShareIds = new Set<string>();
  const shareRedeemLimiter = createBoundedPerIpRateLimiter(15, 60_000, 1024);

  // Lazy ShareLinkStore creation keeps default daemon boot free of eager `mod_share_links` DDL
  // (required by `module-abi:check` lazy-DDL boot proof).
  const getShareStore = (): ShareLinkStore => {
    if (!shareStore) {
      shareStore = new ShareLinkStore(daemon.sink.db, daemon.clockNow, daemon.secretValuesProvider);
    }
    return shareStore;
  };

  const hasShareLinksTable = (): boolean => {
    if (shareStore) return true;
    try {
      const row = daemon.sink.db
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'mod_share_links'",
        )
        .get();
      return Boolean(row);
    } catch {
      return false;
    }
  };

  const isShareLinkActive = (shareId: string): boolean => {
    if (revokedShareIds.has(shareId)) return false;
    if (!hasShareLinksTable()) return false;
    try {
      const now = daemon.clockNow();
      const row = daemon.sink.db
        .query<{ revoked_at: number | null; expires_at: number }, [string]>(
          'SELECT revoked_at, expires_at FROM mod_share_links WHERE id = ? LIMIT 1',
        )
        .get(shareId);
      if (!row) return false;
      if (row.revoked_at !== null) {
        revokedShareIds.add(shareId);
        return false;
      }
      return row.expires_at > now;
    } catch {
      return false;
    }
  };

  const loadRoomParticipants = (roomId: string): Array<RoomParticipant & { readonly sessionId?: string | undefined }> => {
    const rows = daemon.sink.db
      .query<RoomParticipantRow, [string]>(
        'SELECT * FROM room_participants WHERE room_id = ? ORDER BY joined_at ASC',
      )
      .all(roomId);
    return rows.map(mapParticipantRow);
  };

  const loadRoomRecord = (roomId: string): {
    readonly room: RoomRecord;
    readonly permissionCeiling?: PermissionMode | undefined;
    readonly participantsWithSessions: readonly (RoomParticipant & { readonly sessionId?: string | undefined })[];
  } | null => {
    const row = daemon.sink.db
      .query<RoomRow, [string]>('SELECT * FROM rooms WHERE id = ? LIMIT 1')
      .get(roomId);
    if (!row) return null;
    const participantsWithSessions = loadRoomParticipants(roomId);
    const participants: RoomParticipant[] = participantsWithSessions.map(
      ({ sessionId: _sid, ...rest }) => rest,
    );
    const parsedGuestRole = row.guest_access_role
      ? GuestAccessRoleSchema.safeParse(row.guest_access_role)
      : undefined;
    const parsedCeiling = row.permission_ceiling
      ? PermissionModeSchema.safeParse(row.permission_ceiling)
      : undefined;
    const room: RoomRecord = {
      id: row.id,
      ...(row.project_id ? { projectId: row.project_id } : {}),
      ...(row.session_id ? { sessionId: row.session_id } : {}),
      title: row.title,
      createdBy: row.created_by,
      participants,
      status: row.status === 'archived' ? 'archived' : 'active',
      ...(parsedGuestRole?.success ? { guestAccessRole: parsedGuestRole.data } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
    return {
      room,
      ...(parsedCeiling?.success ? { permissionCeiling: parsedCeiling.data } : {}),
      participantsWithSessions,
    };
  };

  const canPrincipalAccessRoom = (
    caller: AuthPrincipal | undefined,
    room: RoomRecord,
  ): boolean => {
    if (!caller || isOwnerPrincipal(caller) || isAdminPrincipal(caller)) return true;
    if (caller.kind === 'guest') {
      return Boolean(caller.roomId && caller.roomId === room.id);
    }
    if (caller.kind === 'user') {
      if (room.projectId && !isPrincipalAllowedProject(caller, room.projectId)) {
        return false;
      }
      const key = toPrincipalKey(caller);
      const isParticipant = room.participants.some((p) => p.principalId === key);
      if (caller.workspaceIds !== undefined) {
        return Boolean((room.projectId && caller.workspaceIds.includes(room.projectId)) || isParticipant);
      }
      return true;
    }
    if (caller.sessionId) {
      return room.sessionId === caller.sessionId;
    }
    return true;
  };

  const sanitizeRoomOutput = <T>(value: T, caller: AuthPrincipal | undefined): T => {
    const secretVals = daemon.secretValuesProvider();
    if (isRestrictedDevicePrincipal(caller)) {
      return redactValue(
        value,
        'export',
        buildDefaultExportRedactionContext({
          secretValues: secretVals,
          profileValues: daemon.live.ownerProfileStore?.exportMaskValues() ?? [],
        }),
      ) as T;
    }
    return redactValue(value, 'local', { secretValues: secretVals }) as T;
  };

  const handleShareRedeem: DaemonShareAndRoomsService['handleShareRedeem'] = async (req, helpers) => {
    const { url, originCheckOpts, isHttpsRequest, withCors, resolveClientIp } = helpers;
    if (req.method !== 'POST') {
      return withCors(
        new Response('Method Not Allowed', {
          status: 405,
          headers: { ...securityHeaders(), allow: 'POST, OPTIONS', 'cache-control': 'no-store' },
        }),
      );
    }
    // Never accept share tokens in URL query parameters (prevents Referer/history/log leaks)
    if (url.searchParams.has('token') || url.searchParams.has('shareToken')) {
      return withCors(
        Response.json(
          { ok: false, code: 'TOKEN_IN_URL_FORBIDDEN', message: 'Share token must be sent in the JSON request body, never in URL query parameters' },
          { status: 400, headers: { 'cache-control': 'no-store', ...securityHeaders() } },
        ),
      );
    }
    if (!isAllowedWsOrigin(req.headers.get('origin'), originCheckOpts)) {
      return withCors(Response.json({ ok: false, code: 'FORBIDDEN_ORIGIN', message: 'Disallowed Origin' }, { status: 403 }));
    }
    const badRelay = daemon.auth.rejectInvalidPresentedRelayCode(req.headers);
    if (badRelay) {
      return withCors(badRelay);
    }
    const ct = (req.headers.get('content-type') ?? '').toLowerCase();
    if (!ct.startsWith('application/json')) {
      return withCors(Response.json({ ok: false, code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Content-Type must be application/json' }, { status: 415 }));
    }
    const nowMs = daemon.clockNow();
    const clientIp = resolveClientIp();
    const rateCheck = shareRedeemLimiter.consume(clientIp, nowMs);
    if (!rateCheck.allowed) {
      return withCors(
        Response.json(
          { ok: false, code: 'RATE_LIMITED', message: 'Too many share redeem attempts; retry later' },
          { status: 429, headers: { 'retry-after': String(rateCheck.retryAfterSec), 'cache-control': 'no-store', ...securityHeaders() } },
        ),
      );
    }

    let rawBytes: Buffer;
    try {
      rawBytes = await readBoundedRequestBytes(req, SHARE_REDEEM_MAX_BODY_BYTES);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        return withCors(Response.json({ ok: false, code: 'INVALID_BODY', message: 'Invalid share redeem payload size' }, { status: 400 }));
      }
      return withCors(Response.json({ ok: false, code: 'INVALID_BODY', message: 'Failed to read share redeem payload' }, { status: 400 }));
    }
    if (rawBytes.byteLength === 0 || rawBytes.byteLength > SHARE_REDEEM_MAX_BODY_BYTES) {
      return withCors(Response.json({ ok: false, code: 'INVALID_BODY', message: 'Invalid share redeem payload size' }, { status: 400 }));
    }
    let bodyObj: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(rawBytes.toString('utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Body must be an object');
      }
      bodyObj = parsed as Record<string, unknown>;
    } catch {
      return withCors(Response.json({ ok: false, code: 'INVALID_JSON', message: 'Share redeem body must be valid JSON' }, { status: 400 }));
    }

    const token = typeof bodyObj['token'] === 'string' ? bodyObj['token'].trim() : '';
    const passcode = typeof bodyObj['passcode'] === 'string' ? bodyObj['passcode'] : undefined;
    const mode = bodyObj['mode'] === 'ticket' ? 'ticket' : 'cookie';
    const includeTicket = bodyObj['includeTicket'] === true;

    const redeemed = getShareStore().redeemShareLink({ token, passcode });
    if (!redeemed.ok) {
      const status =
        redeemed.reason === 'passcode_required' || redeemed.reason === 'invalid_passcode'
          ? 403
          : 401;
      return withCors(
        Response.json(
          { ok: false, code: `SHARE_${redeemed.reason.toUpperCase()}`, reason: redeemed.reason, message: `Share link rejected (${redeemed.reason})` },
          { status, headers: { 'cache-control': 'no-store', ...securityHeaders() } },
        ),
      );
    }

    const link = redeemed.link;
    const targetSession = daemon.sink.getSession(link.sessionId);
    const guestPrincipal: AuthPrincipal = {
      kind: 'guest',
      shareId: link.id,
      role: link.role,
      sessionId: link.sessionId,
      ...(link.roomId ? { roomId: link.roomId } : {}),
      ...(targetSession ? { workspaceId: targetSession.projectId } : {}),
      authSource: 'share-link',
      expiresAt: link.expiresAt,
      credentialExpiresAt: link.expiresAt,
    };
    registerPrincipalRedactionProvider(guestPrincipal, () =>
      buildDefaultExportRedactionContext({
        secretValues: daemon.secretValuesProvider(),
        profileValues: daemon.live.ownerProfileStore?.exportMaskValues() ?? [],
      }),
    );

    const principalKey = toPrincipalKey(guestPrincipal);
    const reqOrigin = req.headers.get('origin')?.trim() || null;

    if (mode === 'ticket') {
      if (
        !makeRoomForSessionEntry(
          daemon.auth.wsTickets,
          principalKey,
          daemon.auth.MAX_WS_TICKETS,
          daemon.auth.MAX_WS_TICKETS_PER_DEVICE,
          nowMs,
        )
      ) {
        return withCors(Response.json({ ok: false, code: 'RATE_LIMITED', message: 'Too many active WS tickets' }, { status: 429 }));
      }
      const ticket = randomBytes(24).toString('base64url');
      const ticketExpiresAt = Math.min(nowMs + daemon.auth.WS_TICKET_TTL_MS, link.expiresAt);
      daemon.auth.wsTickets.set(ticket, {
        rawToken: '',
        principal: guestPrincipal,
        authSource: 'share-link',
        origin: reqOrigin,
        expiresAt: ticketExpiresAt,
        principalKey,
      });
      return withCors(
        Response.json(
          {
            ok: true,
            mode: 'ticket',
            principalKind: 'guest',
            shareId: link.id,
            role: link.role,
            sessionId: link.sessionId,
            ...(link.roomId ? { roomId: link.roomId } : {}),
            ticket,
            expiresAt: ticketExpiresAt,
          },
          { status: 200, headers: { 'cache-control': 'no-store', ...securityHeaders() } },
        ),
      );
    }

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
      return withCors(Response.json({ ok: false, code: 'RATE_LIMITED', message: 'Too many active sessions' }, { status: 429 }));
    }

    const cookieExpiresAt = Math.min(nowMs + daemon.auth.BROWSER_SESSION_TTL_MS, link.expiresAt);
    const maxAgeSec = Math.max(1, Math.floor((cookieExpiresAt - nowMs) / 1000));
    const sessionCookie = randomBytes(24).toString('base64url');
    daemon.auth.browserSessions.set(sessionCookie, {
      rawToken: '',
      principal: guestPrincipal,
      authSource: 'share-link',
      principalKey,
      expiresAt: cookieExpiresAt,
    });

    let wsTicket: string | undefined;
    if (includeTicket) {
      if (
        makeRoomForSessionEntry(
          daemon.auth.wsTickets,
          principalKey,
          daemon.auth.MAX_WS_TICKETS,
          daemon.auth.MAX_WS_TICKETS_PER_DEVICE,
          nowMs,
        )
      ) {
        wsTicket = randomBytes(24).toString('base64url');
        daemon.auth.wsTickets.set(wsTicket, {
          rawToken: '',
          principal: guestPrincipal,
          authSource: 'share-link',
          origin: reqOrigin,
          expiresAt: Math.min(nowMs + daemon.auth.WS_TICKET_TTL_MS, link.expiresAt),
          principalKey,
          cookieId: sessionCookie,
        });
      }
    }

    const secureAttr = isHttpsRequest ? '; Secure' : '';
    return withCors(
      Response.json(
        {
          ok: true,
          principalKind: 'guest',
          shareId: link.id,
          role: link.role,
          sessionId: link.sessionId,
          ...(link.roomId ? { roomId: link.roomId } : {}),
          ...(wsTicket ? { ticket: wsTicket } : {}),
          expiresAt: cookieExpiresAt,
        },
        {
          status: 200,
          headers: {
            'cache-control': 'no-store',
            'set-cookie': `gv_session=${sessionCookie}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSec}${secureAttr}`,
            ...securityHeaders(),
          },
        },
      ),
    );
  };

  const registerRpcs = (ctx: ModuleContext): void => {
    // -----------------------------------------------------------------------
    // Guest Share Link RPCs
    // -----------------------------------------------------------------------
    ctx.registerRpc({
      method: 'share.create',
      riskClass: 'admin',
      description: 'Create a time-bounded, role-scoped guest share link for a session or collaborative room',
      inputSchema: z.object({
        sessionId: z.string().trim().min(1).max(256),
        roomId: z.string().trim().min(1).max(256).optional(),
        role: GuestAccessRoleSchema.optional(),
        ttlMs: z.number().int().positive().optional(),
        expiresAt: z.number().int().positive().optional(),
        maxUses: z.number().int().min(1).max(10_000).optional(),
        passcode: z.string().max(128).optional(),
      }),
      handler: async (p) => {
        const caller = requestPrincipalStorage.getStore();
        if (caller && !isAdminPrincipal(caller) && !isWorkspaceScopedAdminPrincipal(caller)) {
          throw new Error('Forbidden: only owner or admin principals may create share links');
        }
        const sess = daemon.sink.getSession(p.sessionId);
        if (!sess) {
          throw new Error(`Session not found: ${p.sessionId}`);
        }
        assertPrincipalCanAccessSession(caller, sess, 'create share link for session');
        if (p.roomId) {
          const loadedRoom = loadRoomRecord(p.roomId);
          if (!loadedRoom) {
            throw new Error(`Room not found: ${p.roomId}`);
          }
          if (!canPrincipalAccessRoom(caller, loadedRoom.room)) {
            throw new Error(`Forbidden: principal cannot create share link for room "${p.roomId}"`);
          }
        }
        const createdBy = caller ? toPrincipalKey(caller) : 'owner';
        const created = getShareStore().createShareLink({
          sessionId: p.sessionId,
          ...(p.roomId ? { roomId: p.roomId } : {}),
          ...(p.role ? { role: p.role } : {}),
          ...(p.ttlMs !== undefined ? { ttlMs: p.ttlMs } : {}),
          ...(p.expiresAt !== undefined ? { expiresAt: p.expiresAt } : {}),
          ...(p.maxUses !== undefined ? { maxUses: p.maxUses } : {}),
          ...(p.passcode !== undefined ? { passcode: p.passcode } : {}),
          createdBy,
        });
        return { ok: true, link: created.link, token: created.token };
      },
    });

    ctx.registerRpc({
      method: 'share.list',
      riskClass: 'admin',
      description: 'List active or revoked guest share links',
      inputSchema: z.object({
        sessionId: z.string().trim().min(1).max(256).optional(),
        roomId: z.string().trim().min(1).max(256).optional(),
        includeRevoked: z.boolean().optional(),
        limit: z.number().int().min(1).max(500).optional(),
      }).optional(),
      handler: async (p) => {
        const caller = requestPrincipalStorage.getStore();
        if (caller && !isAdminPrincipal(caller) && !isWorkspaceScopedAdminPrincipal(caller)) {
          throw new Error('Forbidden: only owner or admin principals may list share links');
        }
        const rawLinks = getShareStore().listShareLinks(p);
        const links = caller?.kind === 'user' && caller.workspaceIds !== undefined
          ? rawLinks.filter((l) => {
              const s = daemon.sink.getSession(l.sessionId);
              return Boolean(s && isPrincipalAllowedSession(caller, s));
            })
          : rawLinks;
        return { links };
      },
    });

    ctx.registerRpc({
      method: 'share.revoke',
      riskClass: 'admin',
      description: 'Revoke a guest share link and immediately terminate all active browser/WS/SSE sessions using it',
      inputSchema: z.object({
        id: z.string().trim().min(1).max(256),
      }),
      handler: async (p) => {
        const caller = requestPrincipalStorage.getStore();
        if (caller && !isAdminPrincipal(caller) && !isWorkspaceScopedAdminPrincipal(caller)) {
          throw new Error('Forbidden: only owner or admin principals may revoke share links');
        }
        if (!hasShareLinksTable()) {
          return { ok: true, id: p.id, revoked: false };
        }
        const existingRow = daemon.sink.db
          .query<{ id: string; session_id: string }, [string]>(
            'SELECT id, session_id FROM mod_share_links WHERE id = ? LIMIT 1',
          )
          .get(p.id);
        if (!existingRow) {
          return { ok: true, id: p.id, revoked: false };
        }
        if (caller?.kind === 'user' && caller.workspaceIds !== undefined) {
          const s = daemon.sink.getSession(existingRow.session_id);
          if (!s || !isPrincipalAllowedSession(caller, s)) {
            throw new Error(`Forbidden: principal cannot revoke share link "${p.id}"`);
          }
        }
        const revoked = getShareStore().revokeShareLink(p.id);
        revokedShareIds.add(p.id);
        daemon.auth.revokePrincipalSessions(`guest:${p.id}`);
        return { ok: true, id: p.id, revoked };
      },
    });

    // -----------------------------------------------------------------------
    // Hosted Multi-Agent Room RPCs
    // -----------------------------------------------------------------------
    ctx.registerRpc({
      method: 'rooms.create',
      riskClass: 'write',
      description: 'Create a hosted multi-human / multi-agent collaborative room with optional permission ceiling',
      inputSchema: z.object({
        title: z.string().trim().min(1).max(256),
        projectId: z.string().trim().min(1).max(256).optional(),
        sessionId: z.string().trim().min(1).max(256).optional(),
        guestAccessRole: GuestAccessRoleSchema.optional(),
        permissionCeiling: PermissionModeSchema.optional(),
      }),
      handler: async (p) => {
        const caller = requestPrincipalStorage.getStore();
        if (caller?.kind === 'guest') {
          throw new Error('Forbidden: guest principals cannot create rooms');
        }
        if (caller?.kind === 'user' && caller.role !== 'admin' && caller.role !== 'editor') {
          throw new Error(`Forbidden: user role "${caller.role}" cannot create rooms`);
        }
        if (p.projectId && !isPrincipalAllowedProject(caller, p.projectId)) {
          throw new Error(`Forbidden: principal cannot create room in workspace "${p.projectId}"`);
        }
        let attachedSessProjectId: string | undefined;
        if (p.sessionId) {
          const sess = daemon.sink.getSession(p.sessionId);
          if (!sess) {
            throw new Error(`Session not found: ${p.sessionId}`);
          }
          if (sess.status === 'closed') {
            throw new Error(`Session "${p.sessionId}" is closed and cannot be attached to a room`);
          }
          assertPrincipalCanAccessSession(caller, sess, 'attach session to room');
          if (p.projectId && sess.projectId !== p.projectId) {
            throw new Error(`Session "${p.sessionId}" belongs to workspace "${sess.projectId}", not "${p.projectId}"`);
          }
          attachedSessProjectId = sess.projectId;
        }
        const effectiveProjectId = p.projectId ?? attachedSessProjectId;
        const project = effectiveProjectId
          ? daemon.resolveTargetProject(effectiveProjectId, 'create room')
          : daemon.sink.listProjects().find((pr) => isPrincipalAllowedProject(caller, pr.id));
        const now = daemon.clockNow();
        const roomId = `room_${randomUUID().slice(0, 12)}`;
        const creator = callerToParticipantIdentity(caller);
        const safeTitle = redactLocalText(p.title, daemon.secretValuesProvider());
        const callerCeiling = getEffectivePrincipalPermissionCeiling(caller);
        const requestedCeiling: PermissionMode = p.permissionCeiling ?? 'ask';
        const boundedCeiling = callerCeiling
          ? intersectPermissionModes(requestedCeiling, callerCeiling)
          : requestedCeiling;
        const ceiling: PermissionMode = daemon.policy.clampPermissionMode(boundedCeiling);

        if (p.sessionId) {
          daemon.narrowSessionCeiling(p.sessionId, undefined, { permissionMode: ceiling });
          const isNonOwner = applyNonOwnerPostureAndReclamp(
            daemon,
            p.sessionId,
            caller,
            'rooms.create',
            safeTitle || 'rooms.create',
          );
          if (!isNonOwner) {
            reclampSessionCeilingForLiveGlobal(
              daemon.sink,
              daemon.engine,
              daemon.policy,
              p.sessionId,
              daemon.isPeerExposed(p.sessionId),
            );
          } else {
            const active = daemon.activeDriverSessions.get(p.sessionId);
            if (active) {
              daemon.activeDriverSessions.delete(p.sessionId);
              await active.session.stop().catch(() => {});
            }
            await daemon.nativeDriver?.evictSession(p.sessionId).catch(() => {});
          }
        }

        daemon.sink.db.query(`
          INSERT INTO rooms (id, project_id, session_id, title, created_by, status, guest_access_role, permission_ceiling, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)
        `).run(
          roomId,
          project?.id ?? p.projectId ?? null,
          p.sessionId ?? null,
          safeTitle,
          creator.principalId,
          p.guestAccessRole ?? null,
          ceiling,
          now,
          now,
        );

        const partId = `rp_${randomUUID().slice(0, 12)}`;
        daemon.sink.db.query(`
          INSERT INTO room_participants (id, room_id, principal_id, kind, display_name, role, driver_id, session_id, joined_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)
        `).run(partId, roomId, creator.principalId, creator.kind, creator.displayName, creator.role, now, now);

        const loaded = loadRoomRecord(roomId)!;
        daemon.sink.commit([{
          ...(loaded.room.sessionId ? { sessionId: loaded.room.sessionId } : {}),
          event: { type: 'room.created', room: loaded.room },
        }]);
        return sanitizeRoomOutput({ ok: true, room: loaded.room, permissionCeiling: ceiling }, caller);
      },
    });

    ctx.registerRpc({
      method: 'rooms.list',
      riskClass: 'read',
      description: 'List collaborative rooms visible to the caller',
      inputSchema: z.object({
        projectId: z.string().trim().min(1).max(256).optional(),
        limit: z.number().int().min(1).max(200).optional(),
      }).optional(),
      handler: async (p) => {
        const caller = requestPrincipalStorage.getStore();
        const limit = Math.max(1, Math.min(200, p?.limit ?? 100));
        const rows = p?.projectId
          ? daemon.sink.db
              .query<RoomRow, [string, number]>(
                'SELECT * FROM rooms WHERE project_id = ? ORDER BY updated_at DESC LIMIT ?',
              )
              .all(p.projectId, limit)
          : daemon.sink.db
              .query<RoomRow, [number]>('SELECT * FROM rooms ORDER BY updated_at DESC LIMIT ?')
              .all(limit);
        const rooms: RoomRecord[] = [];
        for (const r of rows) {
          const loaded = loadRoomRecord(r.id);
          if (!loaded) continue;
          if (!canPrincipalAccessRoom(caller, loaded.room)) continue;
          rooms.push(loaded.room);
        }
        return sanitizeRoomOutput({ rooms }, caller);
      },
    });

    ctx.registerRpc({
      method: 'rooms.get',
      riskClass: 'read',
      description: 'Get room metadata, participants, and message history',
      inputSchema: z.object({
        roomId: z.string().trim().min(1).max(256),
        limit: z.number().int().min(1).max(MAX_ROOM_MESSAGES_RETURNED).optional(),
      }),
      handler: async (p) => {
        const caller = requestPrincipalStorage.getStore();
        const loaded = loadRoomRecord(p.roomId);
        if (!loaded) throw new Error(`Room not found: ${p.roomId}`);
        if (!canPrincipalAccessRoom(caller, loaded.room)) {
          throw new Error(`Forbidden: principal cannot access room "${p.roomId}"`);
        }
        const limit = Math.max(1, Math.min(MAX_ROOM_MESSAGES_RETURNED, p.limit ?? 200));
        const rows = daemon.sink.db
          .query<RoomMessageRow, [string, number]>(
            'SELECT * FROM room_messages WHERE room_id = ? ORDER BY created_at ASC LIMIT ?',
          )
          .all(p.roomId, limit);
        const messages = rows.map(mapMessageRow);
        return sanitizeRoomOutput(
          {
            room: loaded.room,
            messages,
            ...(loaded.permissionCeiling ? { permissionCeiling: loaded.permissionCeiling } : {}),
          },
          caller,
        );
      },
    });

    ctx.registerRpc({
      method: 'rooms.join',
      riskClass: 'write',
      description: 'Join a collaborative room as a participant',
      inputSchema: z.object({
        roomId: z.string().trim().min(1).max(256),
        displayName: z.string().trim().min(1).max(128).optional(),
      }),
      handler: async (p) => {
        const caller = requestPrincipalStorage.getStore();
        const loaded = loadRoomRecord(p.roomId);
        if (!loaded) throw new Error(`Room not found: ${p.roomId}`);
        if (!canPrincipalAccessRoom(caller, loaded.room)) {
          throw new Error(`Forbidden: principal cannot join room "${p.roomId}"`);
        }
        if (caller?.kind === 'guest' && caller.role === 'view') {
          throw new Error('Forbidden: view-only guest cannot join room as an active participant');
        }
        const identity = callerToParticipantIdentity(caller);
        const displayName = redactLocalText(p.displayName ?? identity.displayName, daemon.secretValuesProvider());
        const now = daemon.clockNow();
        const existing = loaded.participantsWithSessions.find((x) => x.principalId === identity.principalId);
        const participantId = existing?.id ?? `rp_${randomUUID().slice(0, 12)}`;

        daemon.sink.db.query(`
          INSERT INTO room_participants (id, room_id, principal_id, kind, display_name, role, driver_id, session_id, joined_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)
          ON CONFLICT(room_id, principal_id) DO UPDATE SET
            display_name = excluded.display_name,
            role = excluded.role,
            updated_at = excluded.updated_at
        `).run(participantId, p.roomId, identity.principalId, identity.kind, displayName, identity.role, existing?.joinedAt ?? now, now);

        daemon.sink.db.query('UPDATE rooms SET updated_at = ? WHERE id = ?').run(now, p.roomId);
        const participant: RoomParticipant = {
          id: participantId,
          roomId: p.roomId,
          principalId: identity.principalId,
          kind: identity.kind,
          displayName,
          role: identity.role,
          joinedAt: existing?.joinedAt ?? now,
          updatedAt: now,
        };
        daemon.sink.commit([{
          ...(loaded.room.sessionId ? { sessionId: loaded.room.sessionId } : {}),
          event: { type: 'room.participant.updated', roomId: p.roomId, participant, action: existing ? 'updated' : 'joined' },
        }]);
        return sanitizeRoomOutput({ ok: true, participant }, caller);
      },
    });

    ctx.registerRpc({
      method: 'rooms.leave',
      riskClass: 'write',
      description: 'Leave a collaborative room',
      inputSchema: z.object({
        roomId: z.string().trim().min(1).max(256),
      }),
      handler: async (p) => {
        const caller = requestPrincipalStorage.getStore();
        const loaded = loadRoomRecord(p.roomId);
        if (!loaded) throw new Error(`Room not found: ${p.roomId}`);
        if (!canPrincipalAccessRoom(caller, loaded.room)) {
          throw new Error(`Forbidden: principal cannot leave room "${p.roomId}"`);
        }
        const identity = callerToParticipantIdentity(caller);
        const existing = loaded.participantsWithSessions.find((x) => x.principalId === identity.principalId);
        if (!existing) {
          return { ok: true, removed: false };
        }
        const now = daemon.clockNow();
        daemon.sink.db.query('DELETE FROM room_participants WHERE room_id = ? AND principal_id = ?')
          .run(p.roomId, identity.principalId);
        daemon.sink.db.query('UPDATE rooms SET updated_at = ? WHERE id = ?').run(now, p.roomId);
        const { sessionId: _sid, ...participant } = existing;
        daemon.sink.commit([{
          ...(loaded.room.sessionId ? { sessionId: loaded.room.sessionId } : {}),
          event: { type: 'room.participant.updated', roomId: p.roomId, participant, action: 'removed' },
        }]);
        return { ok: true, removed: true };
      },
    });

    ctx.registerRpc({
      method: 'rooms.addAgent',
      riskClass: 'write',
      description: 'Attach an agent participant (@claude, @codex, @native, etc.) to a collaborative room',
      inputSchema: z.object({
        roomId: z.string().trim().min(1).max(256),
        driverId: DriverIdSchema,
        displayName: z.string().trim().min(1).max(128).optional(),
        model: z.string().trim().min(1).max(128).optional(),
        sessionId: z.string().trim().min(1).max(256).optional(),
      }),
      handler: async (p) => {
        const caller = requestPrincipalStorage.getStore();
        if (caller?.kind === 'guest') {
          throw new Error('Forbidden: guest principals cannot add agents to a room');
        }
        if (caller?.kind === 'user' && caller.role !== 'admin' && caller.role !== 'editor') {
          throw new Error(`Forbidden: user role "${caller.role}" cannot add agents to a room`);
        }
        const loaded = loadRoomRecord(p.roomId);
        if (!loaded) throw new Error(`Room not found: ${p.roomId}`);
        if (!canPrincipalAccessRoom(caller, loaded.room)) {
          throw new Error(`Forbidden: principal cannot modify room "${p.roomId}"`);
        }
        if (p.driverId === 'antigravity') {
          throw new Error('Antigravity driver is paused for live execution pending ToS/AUP clarification');
        }
        daemon.assertDriverAllowedByManagedPolicy(p.driverId);

        const defaultName = p.driverId === 'claude-code' ? 'claude' : p.driverId;
        const displayName = redactLocalText(p.displayName ?? defaultName, daemon.secretValuesProvider());
        const agentPrincipalId = `agent:${p.driverId}:${displayName.toLowerCase().replace(/[^a-z0-9._-]+/g, '-')}`;
        let backingSessionId = p.sessionId;
        const attachedExisting = Boolean(backingSessionId);
        if (backingSessionId) {
          const existingSess = daemon.sink.getSession(backingSessionId);
          if (!existingSess) {
            throw new Error(`Session not found: ${backingSessionId}`);
          }
          if (existingSess.status === 'closed') {
            throw new Error(`Session "${backingSessionId}" is closed and cannot be attached to a room agent`);
          }
          assertPrincipalCanAccessSession(caller, existingSess, 'attach session to room agent');
          if (loaded.room.projectId && existingSess.projectId !== loaded.room.projectId) {
            throw new Error(
              `Forbidden: session "${backingSessionId}" belongs to workspace "${existingSess.projectId}", not room workspace "${loaded.room.projectId}"`,
            );
          }
        } else {
          const project = daemon.resolveTargetProject(loaded.room.projectId, 'create room agent session');
          const created = daemon.engine.createSession({
            projectId: project.id,
            title: `${loaded.room.title} [@${displayName}]`,
            driverId: p.driverId,
            ...(p.model ? { model: p.model } : {}),
          });
          backingSessionId = created.id;
        }
        if (loaded.permissionCeiling) {
          daemon.narrowSessionCeiling(backingSessionId, undefined, { permissionMode: loaded.permissionCeiling });
        }
        const isNonOwner = applyNonOwnerPostureAndReclamp(
          daemon,
          backingSessionId,
          caller,
          'rooms.addAgent',
          [loaded.room.title, displayName, p.driverId, p.model].filter(Boolean).join(' ') || 'rooms.addAgent',
        );
        if (isNonOwner && attachedExisting) {
          const active = daemon.activeDriverSessions.get(backingSessionId);
          if (active) {
            daemon.activeDriverSessions.delete(backingSessionId);
            await active.session.stop().catch(() => {});
          }
          await daemon.nativeDriver?.evictSession(backingSessionId).catch(() => {});
        }

        const now = daemon.clockNow();
        const participantId = `rp_${randomUUID().slice(0, 12)}`;
        daemon.sink.db.query(`
          INSERT INTO room_participants (id, room_id, principal_id, kind, display_name, role, driver_id, session_id, joined_at, updated_at)
          VALUES (?, ?, ?, 'agent', ?, 'agent', ?, ?, ?, ?)
          ON CONFLICT(room_id, principal_id) DO UPDATE SET
            display_name = excluded.display_name,
            driver_id = excluded.driver_id,
            session_id = excluded.session_id,
            updated_at = excluded.updated_at
        `).run(participantId, p.roomId, agentPrincipalId, displayName, p.driverId, backingSessionId, now, now);
        daemon.sink.db.query('UPDATE rooms SET updated_at = ? WHERE id = ?').run(now, p.roomId);

        const participant: RoomParticipant = {
          id: participantId,
          roomId: p.roomId,
          principalId: agentPrincipalId,
          kind: 'agent',
          displayName,
          role: 'agent',
          driverId: p.driverId,
          joinedAt: now,
          updatedAt: now,
        };
        daemon.sink.commit([{
          ...(loaded.room.sessionId ? { sessionId: loaded.room.sessionId } : {}),
          event: { type: 'room.participant.updated', roomId: p.roomId, participant, action: 'joined' },
        }]);
        return sanitizeRoomOutput({ ok: true, participant, sessionId: backingSessionId }, caller);
      },
    });

    ctx.registerRpc({
      method: 'rooms.removeAgent',
      riskClass: 'write',
      description: 'Remove an agent participant from a collaborative room',
      inputSchema: z.object({
        roomId: z.string().trim().min(1).max(256),
        participantId: z.string().trim().min(1).max(256).optional(),
        principalId: z.string().trim().min(1).max(256).optional(),
      }).refine((d) => Boolean(d.participantId || d.principalId), {
        message: 'rooms.removeAgent requires participantId or principalId',
      }),
      handler: async (p) => {
        const caller = requestPrincipalStorage.getStore();
        if (caller?.kind === 'guest') {
          throw new Error('Forbidden: guest principals cannot remove agents from a room');
        }
        if (caller?.kind === 'user' && caller.role !== 'admin' && caller.role !== 'editor') {
          throw new Error(`Forbidden: user role "${caller.role}" cannot remove agents from a room`);
        }
        const loaded = loadRoomRecord(p.roomId);
        if (!loaded) throw new Error(`Room not found: ${p.roomId}`);
        if (!canPrincipalAccessRoom(caller, loaded.room)) {
          throw new Error(`Forbidden: principal cannot modify room "${p.roomId}"`);
        }
        const existing = loaded.participantsWithSessions.find(
          (x) =>
            x.kind === 'agent'
            && ((p.participantId && x.id === p.participantId) || (p.principalId && x.principalId === p.principalId)),
        );
        if (!existing) {
          return { ok: true, removed: false };
        }
        const now = daemon.clockNow();
        daemon.sink.db.query('DELETE FROM room_participants WHERE room_id = ? AND id = ?')
          .run(p.roomId, existing.id);
        daemon.sink.db.query('UPDATE rooms SET updated_at = ? WHERE id = ?').run(now, p.roomId);
        const { sessionId: _sid, ...participant } = existing;
        daemon.sink.commit([{
          ...(loaded.room.sessionId ? { sessionId: loaded.room.sessionId } : {}),
          event: { type: 'room.participant.updated', roomId: p.roomId, participant, action: 'removed' },
        }]);
        return { ok: true, removed: true };
      },
    });

    ctx.registerRpc({
      method: 'rooms.postMessage',
      riskClass: 'write',
      description: 'Post a message to a collaborative room and route @claude/@codex/@native mentions to room agents under strict taint/ceiling isolation',
      inputSchema: z.object({
        roomId: z.string().trim().min(1).max(256),
        content: z.string().trim().min(1).max(64_000),
        replyToMessageId: z.string().trim().min(1).max(256).optional(),
      }),
      handler: async (p) => {
        const caller = requestPrincipalStorage.getStore();
        const loaded = loadRoomRecord(p.roomId);
        if (!loaded) throw new Error(`Room not found: ${p.roomId}`);
        if (!canPrincipalAccessRoom(caller, loaded.room)) {
          throw new Error(`Forbidden: principal cannot post to room "${p.roomId}"`);
        }
        if (caller?.kind === 'guest' && caller.role === 'view') {
          throw new Error('Forbidden: view-only guest cannot post messages to room');
        }
        if (caller?.kind === 'user' && caller.role === 'viewer') {
          throw new Error('Forbidden: viewer user cannot post messages to room');
        }

        const now = daemon.clockNow();
        const sender = callerToParticipantIdentity(caller);
        const safeContent = redactLocalText(p.content, daemon.secretValuesProvider());
        const mentions = extractMentions(safeContent);
        const messageId = `rm_${randomUUID().slice(0, 12)}`;

        daemon.sink.db.query(`
          INSERT INTO room_messages (id, room_id, sender_id, sender_kind, sender_display_name, content, mentions_json, reply_to_message_id, attachments_json, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
        `).run(
          messageId,
          p.roomId,
          sender.principalId,
          sender.kind,
          sender.displayName,
          safeContent,
          mentions.length > 0 ? JSON.stringify(mentions) : null,
          p.replyToMessageId ?? null,
          now,
        );
        daemon.sink.db.query('UPDATE rooms SET updated_at = ? WHERE id = ?').run(now, p.roomId);

        const message: RoomMessage = {
          id: messageId,
          roomId: p.roomId,
          senderId: sender.principalId,
          senderKind: sender.kind,
          senderDisplayName: sender.displayName,
          content: safeContent,
          ...(mentions.length > 0 ? { mentions } : {}),
          ...(p.replyToMessageId ? { replyToMessageId: p.replyToMessageId } : {}),
          createdAt: now,
        };
        daemon.sink.commit([{
          ...(loaded.room.sessionId ? { sessionId: loaded.room.sessionId } : {}),
          event: { type: 'room.message', roomId: p.roomId, message },
        }]);

        // Comment-only guests can post comments, but NEVER trigger agent turns
        const canTriggerAgents = !(caller?.kind === 'guest' && caller.role === 'comment');
        const triggeredAgents: Array<{
          readonly agentId: string;
          readonly driverId: DriverId;
          readonly sessionId: string;
          readonly turnId?: string | undefined;
        }> = [];

        if (canTriggerAgents && mentions.length > 0) {
          const roomAgents = loaded.participantsWithSessions.filter((x) => x.kind === 'agent');
          const matchedAgents = new Map<string, RoomParticipant & { readonly sessionId?: string | undefined }>();
          for (const mention of mentions) {
            const aliasDriver = DRIVER_MENTION_ALIASES[mention];
            for (const agent of roomAgents) {
              const nameNorm = agent.displayName.trim().toLowerCase();
              if (
                nameNorm === mention
                || agent.id.toLowerCase() === mention
                || (aliasDriver && agent.driverId === aliasDriver)
              ) {
                matchedAgents.set(agent.id, agent);
              }
            }
          }

          const hostMode = daemon.policy.clampPermissionMode(
            daemon.sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides'),
          );
          const roomCeiling = loaded.permissionCeiling ?? 'ask';
          const callerCeiling = getEffectivePrincipalPermissionCeiling(caller);
          let effectiveCeiling = intersectPermissionModes(hostMode, roomCeiling);
          if (callerCeiling) {
            effectiveCeiling = intersectPermissionModes(effectiveCeiling, callerCeiling);
          }
          const isNonOwnerTrigger = isNonOwnerTurnPrincipal(caller) || (caller !== undefined && !isOwnerPrincipal(caller));
          const hasNonOwnerRoomMember =
            loaded.room.participants.some((x) => x.kind === 'guest' || x.kind === 'user')
            || loaded.room.guestAccessRole !== undefined
            || Boolean(
              daemon.sink.db
                .query<{ id: string }, [string]>(
                  "SELECT id FROM room_messages WHERE room_id = ? AND sender_kind != 'owner' LIMIT 1",
                )
                .get(p.roomId),
            );
          const forceNonOwnerPosture = isNonOwnerTrigger || hasNonOwnerRoomMember;

          for (const agent of matchedAgents.values()) {
            const agentDriver: DriverId = agent.driverId ?? 'native';
            if (agentDriver === 'antigravity') continue;
            daemon.assertDriverAllowedByManagedPolicy(agentDriver);

            let targetSessionId = agent.sessionId ?? loaded.room.sessionId;
            const targetSess = targetSessionId ? daemon.sink.getSession(targetSessionId) : undefined;
            if (targetSess?.status === 'suspended') {
              throw new Error(`Session "${targetSessionId}" is suspended and cannot accept room messages`);
            }
            const reusedExisting = Boolean(targetSessionId && targetSess && targetSess.status !== 'closed');
            if (!targetSessionId || !targetSess || targetSess.status === 'closed') {
              const project = daemon.resolveTargetProject(loaded.room.projectId, 'room agent mention');
              const created = daemon.engine.createSession({
                projectId: project.id,
                title: `${loaded.room.title} [@${agent.displayName}]`,
                driverId: agentDriver,
              });
              targetSessionId = created.id;
              daemon.sink.db
                .query('UPDATE room_participants SET session_id = ?, updated_at = ? WHERE id = ?')
                .run(targetSessionId, now, agent.id);
            }

            const prevOv = reusedExisting ? daemon.engine.getSessionOverrides(targetSessionId) : undefined;
            if (forceNonOwnerPosture) {
              const taintOrigin = `room:${p.roomId}:${sender.principalId}`;
              daemon.exposure.record(targetSessionId, 'channel', taintOrigin);
              daemon.policy.taintLedger.recordRead(targetSessionId, 'channel', taintOrigin, safeContent);
              daemon.narrowSessionCeiling(targetSessionId, undefined, {
                permissionMode: effectiveCeiling,
                turnInputParty: { party: 'other', who: sender.principalId },
              });
            } else {
              daemon.narrowSessionCeiling(targetSessionId, undefined, {
                permissionMode: effectiveCeiling,
              });
            }
            reclampSessionCeilingForLiveGlobal(
              daemon.sink,
              daemon.engine,
              daemon.policy,
              targetSessionId,
              daemon.isPeerExposed(targetSessionId),
            );
            if (reusedExisting) {
              const nextOv = daemon.engine.getSessionOverrides(targetSessionId);
              const postureTightened =
                (forceNonOwnerPosture && prevOv?.turnInputParty?.party !== 'other')
                || prevOv?.permissionMode !== nextOv?.permissionMode;
              if (postureTightened) {
                const active = daemon.activeDriverSessions.get(targetSessionId);
                if (active) {
                  daemon.activeDriverSessions.delete(targetSessionId);
                  await active.session.stop().catch(() => {});
                }
                await daemon.nativeDriver?.evictSession(targetSessionId).catch(() => {});
              }
            }

            daemon.sink.commit([{
              sessionId: targetSessionId,
              event: {
                type: 'room.agent.mentioned',
                roomId: p.roomId,
                messageId,
                agentId: agent.id,
                mentionedBy: sender.principalId,
                sessionId: targetSessionId,
                driverId: agentDriver,
                prompt: safeContent,
                at: now,
              },
            }]);

            const sent = daemon.engine.sendMessage(
              targetSessionId,
              `[Room "${loaded.room.title}" | ${sender.displayName}]: ${safeContent}`,
              { explicitOwnerTurn: !forceNonOwnerPosture },
            );
            triggeredAgents.push({
              agentId: agent.id,
              driverId: agentDriver,
              sessionId: targetSessionId,
              ...(sent.turnId ? { turnId: sent.turnId } : {}),
            });
          }
        }

        return sanitizeRoomOutput({ ok: true, message, triggeredAgents }, caller);
      },
    });
  };

  return {
    registerRpcs,
    handleShareRedeem,
    isShareLinkActive,
  };
}
