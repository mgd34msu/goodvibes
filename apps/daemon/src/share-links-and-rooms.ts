import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  CHAT_IS_CLOSED,
  DriverIdSchema,
  firstChars,
  GuestAccessRoleSchema,
  noSuchChat,
  notAllowed,
  notAskedByReason,
  PermissionModeSchema,
  type DriverId,
  type ModuleContext,
  type PermissionMode,
  type ProjectRecord,
  type RoomMessage,
  type RoomParticipant,
  type RoomParticipantKind,
  type RoomParticipantRole,
  type RoomRecord,
} from '@goodvibes/contracts';
import type { ShareLinkRecord, ShareLinkRejectReason, ShareLinkStore } from '@goodvibes/mod-remote-access';
import {
  assertPrincipalCanAccessSession,
  buildDefaultExportRedactionContext,
  cleanRpcOutputForPrincipal,
  isAdminPrincipal,
  isAllowedWsOrigin,
  isOwnerPrincipal,
  isPrincipalAllowedProject,
  isPrincipalAllowedSession,
  isWorkspaceScopedAdminPrincipal,
  makeRoomForSessionEntry,
  reclampSessionCeilingForLiveGlobal,
  registerPrincipalRedactionProvider,
  requestPrincipalStorage,
  securityHeaders,
  SHARE_COOKIE,
  toPrincipalKey,
  whyNot,
  whyNotThat,
  type AuthPrincipal,
  type BrowserSessionEntry,
} from './auth-principals.ts';
import type { DaemonContext } from './daemon-context.ts';
import { projectsToPickFrom } from './folder-project-lookup.ts';
import { FailedTries } from './http/failed-tries.ts';
import {
  BodyTooLargeError,
  notItsAddress,
  readBoundedRequestBytes,
  tryAgainIn,
  type HttpRequestHelpers,
} from './http/shared.ts';
import { keepLinkLevels, limitedMessageId } from './share-link-level.ts';

const SHARE_REDEEM_MAX_BODY_BYTES = 16 * 1024;
const WHY_NOT_OPENED: Readonly<Record<ShareLinkRejectReason, string>> = {
  not_found: 'This link leads nowhere. It is not whole, or it is from another computer.',
  revoked: 'This link no longer works, as it was taken back.',
  expired: 'This link no longer works, as its time is over.',
  exhausted: 'This link was opened as often as it allows. Make a new one.',
  passcode_required: 'This chat was shared with a passcode.',
  invalid_passcode: 'That passcode is wrong. Try again.',
};
const OTHER_PROJECT = 'That chat is in another project than the room.';
const MAX_ROOM_MESSAGES_RETURNED = 500;
const MAX_ROOM_CHARS_RETURNED = 1_000_000;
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
  /** The sign-in of a browser that a share link let in before the last restart. */
  readonly restoreShareSignIn: (cookie: string) => BrowserSessionEntry | null;
  readonly forgetShareSignIn: (cookie: string) => void;
}

const hashOf = (secret: string): string => createHash('sha256').update(secret).digest('hex');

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

/** A name can be the last word of a sentence. */
const extractMentions = (content: string): string[] =>
  [...new Set([...content.matchAll(MENTION_REGEX)].map(([, name = '']) => name.toLowerCase().replace(/\.+$/, '')).filter(Boolean))];

/** The agents of a room that are mentioned: by their name, or by that of their program. */
function mentionedAgents<T extends RoomParticipant>(participants: readonly T[], mentions: readonly string[]): T[] {
  const names = new Set(mentions);
  const programs = new Set(mentions.flatMap((name) => DRIVER_MENTION_ALIASES[name] ?? []));
  return participants.filter(({ kind, displayName, id, driverId }) => kind === 'agent'
    && (names.has(displayName.trim().toLowerCase()) || names.has(id.toLowerCase()) || (driverId !== undefined && programs.has(driverId))));
}

function callerToParticipantIdentity(caller: AuthPrincipal | undefined): {
  readonly principalId: string;
  readonly kind: RoomParticipantKind;
  readonly displayName: string;
  readonly role: RoomParticipantRole;
} {
  if (!caller || caller.kind === 'owner' || caller.kind === 'device') {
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
      displayName: `By link ${firstChars(caller.shareId, 10)}`,
      role: caller.role,
    };
  }
  return {
    principalId: `user:${caller.userId}`,
    kind: 'user',
    displayName: caller.displayName ?? caller.email ?? caller.userId,
    role: caller.role,
  };
}

export function createDaemonShareAndRoomsService(daemon: DaemonContext): DaemonShareAndRoomsService {
  let shareStore: ShareLinkStore | null = null;
  const revokedShareIds = new Set<string>();
  const failedOpenings = new FailedTries({ max: 15, withinMs: 60_000, maxCallers: 1024 });
  /** For each link, as an address can be made up where a web server hands on what it got. */
  const wrongPasscodes = new FailedTries({ max: 100, withinMs: 60_000, maxCallers: 1024 });

  // Lazy ShareLinkStore creation keeps default daemon boot free of eager `mod_share_links` DDL
  // (required by `module-abi:check` lazy-DDL boot proof) and static `mod-remote-access` imports.
  const getShareStore = async (): Promise<ShareLinkStore> => {
    if (!shareStore) {
      const { ShareLinkStore: ShareLinkStoreCtor } = await import('@goodvibes/mod-remote-access');
      shareStore = new ShareLinkStoreCtor(daemon.sink.db, daemon.clockNow);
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

  const guestOf = (link: Pick<ShareLinkRecord, 'id' | 'role' | 'sessionId' | 'roomId' | 'expiresAt'>): AuthPrincipal => {
    const session = daemon.sink.getSession(link.sessionId);
    const guest: AuthPrincipal = {
      kind: 'guest',
      shareId: link.id,
      role: link.role,
      sessionId: link.sessionId,
      ...(link.roomId ? { roomId: link.roomId } : {}),
      ...(session ? { workspaceId: session.projectId } : {}),
      authSource: 'share-link',
      expiresAt: link.expiresAt,
      credentialExpiresAt: link.expiresAt,
    };
    registerPrincipalRedactionProvider(guest, () =>
      buildDefaultExportRedactionContext({
        profileValues: daemon.live.ownerProfileStore?.exportMaskValues() ?? [],
      }),
    );
    return guest;
  };

  const restoreShareSignIn = (cookie: string): BrowserSessionEntry | null => {
    try {
      const row = daemon.sink.db
        .query<{ id: string; role: string; session_id: string; room_id: string | null; link_ends: number; ends: number }, [string, number]>(
          `SELECT l.id, l.role, l.session_id, l.room_id, l.expires_at AS link_ends, s.expires_at AS ends
           FROM mod_share_link_sign_ins s JOIN mod_share_links l ON l.id = s.share_id
           WHERE s.cookie_hash = ? AND s.expires_at > ?`,
        )
        .get(hashOf(cookie), daemon.clockNow());
      const role = GuestAccessRoleSchema.safeParse(row?.role);
      if (!row || !role.success || !isShareLinkActive(row.id)) return null;
      const principal = guestOf({
        id: row.id,
        role: role.data,
        sessionId: row.session_id,
        ...(row.room_id !== null ? { roomId: row.room_id } : {}),
        expiresAt: row.link_ends,
      });
      return { rawToken: '', principal, authSource: 'share-link', principalKey: toPrincipalKey(principal), expiresAt: row.ends };
    } catch {
      // Nobody has opened a share link here yet.
      return null;
    }
  };

  const forgetShareSignIn = (cookie: string): void => {
    try {
      daemon.sink.db.query('DELETE FROM mod_share_link_sign_ins WHERE cookie_hash = ?').run(hashOf(cookie));
    } catch {
      // As above.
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

  const roomFor = (caller: AuthPrincipal | undefined, roomId: string): NonNullable<ReturnType<typeof loadRoomRecord>> => {
    const loaded = loadRoomRecord(roomId);
    if (!loaded) throw new Error(`Room not found: ${roomId}`);
    if (!canPrincipalAccessRoom(caller, loaded.room)) throw notAllowed(whyNotThat(caller));
    return loaded;
  };

  /** The project the agents of a room work in. A room that was made before there was any gets one now, the same as a new room would. */
  const projectOf = ({ id, projectId }: RoomRecord): ProjectRecord => {
    if (projectId) return daemon.resolveTargetProject(projectId, 'find the project of a room');
    const caller = requestPrincipalStorage.getStore();
    const project = projectsToPickFrom(daemon.sink.listProjects().filter((pr) => isPrincipalAllowedProject(caller, pr.id)))[0]
      ?? daemon.resolveTargetProject(undefined, 'find the project of a room');
    daemon.sink.db.query('UPDATE rooms SET project_id = ? WHERE id = ?').run(project.id, id);
    return project;
  };

  const assertMayChangeRooms = (caller: AuthPrincipal | undefined): void => {
    if (caller?.kind === 'guest' || (caller?.kind === 'user' && caller.role !== 'admin' && caller.role !== 'editor')) {
      throw notAllowed(whyNot(caller));
    }
  };

  const assertMayShare = (caller: AuthPrincipal | undefined): void => {
    if (caller && !isAdminPrincipal(caller) && !isWorkspaceScopedAdminPrincipal(caller)) throw notAllowed(whyNot(caller));
  };

  const sanitizeRoomOutput = <T>(value: T, caller: AuthPrincipal | undefined): Promise<T> =>
    cleanRpcOutputForPrincipal(
      value,
      caller,
      buildDefaultExportRedactionContext({
        profileValues: daemon.live.ownerProfileStore?.exportMaskValues() ?? [],
      }),
    );

  const handleShareRedeem: DaemonShareAndRoomsService['handleShareRedeem'] = async (req, helpers) => {
    const { url, originCheckOpts, isCookieForHttps, withCors, resolveCaller } = helpers;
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
      return withCors(Response.json({ ok: false, code: 'FORBIDDEN_ORIGIN', message: notItsAddress(daemon.live) }, { status: 403 }));
    }
    const badRelay = daemon.auth.rejectInvalidPresentedRelayCode(req.headers);
    if (badRelay) {
      return withCors(badRelay);
    }
    const ct = (req.headers.get('content-type') ?? '').toLowerCase();
    if (!ct.startsWith('application/json')) {
      return withCors(Response.json({ ok: false, code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Content-Type must be application/json' }, { status: 415 }));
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
    const openingId = typeof bodyObj['openingId'] === 'string' ? bodyObj['openingId'] : undefined;
    const mode = bodyObj['mode'] === 'ticket' ? 'ticket' : 'cookie';
    const includeTicket = bodyObj['includeTicket'] === true;

    const store = await getShareStore();
    const nowMs = daemon.clockNow();
    const { key: caller } = resolveCaller();
    const linkHash = hashOf(token);
    const seconds = failedOpenings.secondsToWait(caller, nowMs) ?? (passcode ? wrongPasscodes.secondsToWait(linkHash, nowMs) : undefined);
    if (seconds !== undefined) {
      return withCors(
        Response.json(
          { ok: false, code: 'RATE_LIMITED', message: `Too many tries to open a shared chat have failed. ${tryAgainIn(seconds)}` },
          { status: 429, headers: { 'retry-after': String(seconds), 'cache-control': 'no-store', ...securityHeaders() } },
        ),
      );
    }
    const redeemed = store.redeemShareLink({ token, passcode, openingId });
    if (!redeemed.ok) {
      // Without a passcode nothing was guessed. The page asks for it then.
      if (redeemed.reason !== 'passcode_required') failedOpenings.count(caller, nowMs);
      if (redeemed.reason === 'invalid_passcode') wrongPasscodes.count(linkHash, nowMs);
      const status =
        redeemed.reason === 'passcode_required' || redeemed.reason === 'invalid_passcode'
          ? 403
          : 401;
      return withCors(
        Response.json(
          { ok: false, code: `SHARE_${redeemed.reason.toUpperCase()}`, reason: redeemed.reason, message: WHY_NOT_OPENED[redeemed.reason] },
          { status, headers: { 'cache-control': 'no-store', ...securityHeaders() } },
        ),
      );
    }

    const link = redeemed.link;
    const guestPrincipal = guestOf(link);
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
    (await getShareStore()).keepSignIn(sessionCookie, link.id, cookieExpiresAt);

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

    const secureAttr = isCookieForHttps ? '; Secure' : '';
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
            'set-cookie': `${SHARE_COOKIE}=${sessionCookie}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSec}${secureAttr}`,
            ...securityHeaders(),
          },
        },
      ),
    );
  };

  const registerRpcs = (ctx: ModuleContext): void => {
    keepLinkLevels(daemon);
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
        assertMayShare(caller);
        const sess = daemon.sink.getSession(p.sessionId);
        if (!sess) {
          throw noSuchChat();
        }
        assertPrincipalCanAccessSession(caller, sess);
        if (p.roomId) roomFor(caller, p.roomId);
        const createdBy = caller ? toPrincipalKey(caller) : 'owner';
        const created = (await getShareStore()).createShareLink({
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
        limit: z.number().int().min(1).max(1_000).optional(),
        offset: z.number().int().min(0).optional(),
      }).optional(),
      handler: async (p) => {
        const caller = requestPrincipalStorage.getStore();
        assertMayShare(caller);
        const all = (await getShareStore()).listShareLinks(p);
        const links = caller?.kind === 'user' && caller.workspaceIds !== undefined
          ? all.filter((l) => {
              const s = daemon.sink.getSession(l.sessionId);
              return Boolean(s && isPrincipalAllowedSession(caller, s));
            })
          : all;
        const offset = p?.offset ?? 0;
        return { links: links.slice(offset, offset + (p?.limit ?? 100)), total: links.length };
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
        assertMayShare(caller);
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
          if (!s || !isPrincipalAllowedSession(caller, s)) throw notAllowed(whyNotThat(caller));
        }
        const revoked = (await getShareStore()).revokeShareLink(p.id);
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
      description: 'Create a hosted multi-human / multi-agent collaborative room. Its agents work at the general level. With permissionCeiling their chats begin at that one at most, and so does what comes in through a share link, which is held to `ask` otherwise',
      inputSchema: z.object({
        title: z.string().trim().min(1).max(256),
        projectId: z.string().trim().min(1).max(256).optional(),
        sessionId: z.string().trim().min(1).max(256).optional(),
        guestAccessRole: GuestAccessRoleSchema.optional(),
        permissionCeiling: PermissionModeSchema.optional(),
      }),
      handler: async (p) => {
        const caller = requestPrincipalStorage.getStore();
        assertMayChangeRooms(caller);
        if (p.projectId && !isPrincipalAllowedProject(caller, p.projectId)) throw notAllowed(whyNotThat(caller));
        let attachedSessProjectId: string | undefined;
        if (p.sessionId) {
          const sess = daemon.sink.getSession(p.sessionId);
          if (!sess) {
            throw noSuchChat();
          }
          if (sess.status === 'closed') {
            throw new Error(CHAT_IS_CLOSED);
          }
          assertPrincipalCanAccessSession(caller, sess);
          if (p.projectId && sess.projectId !== p.projectId) throw new Error(OTHER_PROJECT);
          attachedSessProjectId = sess.projectId;
        }
        const effectiveProjectId = p.projectId ?? attachedSessProjectId;
        const project = effectiveProjectId
          ? daemon.resolveTargetProject(effectiveProjectId, 'create room')
          : projectsToPickFrom(daemon.sink.listProjects().filter((pr) => isPrincipalAllowedProject(caller, pr.id)))[0];
        const now = daemon.clockNow();
        const roomId = `room_${randomUUID().slice(0, 12)}`;
        const creator = callerToParticipantIdentity(caller);
        const ceiling = p.permissionCeiling && daemon.policy.clampPermissionMode(p.permissionCeiling);

        if (p.sessionId && ceiling) {
          daemon.narrowSessionCeiling(p.sessionId, undefined, { permissionMode: ceiling });
          reclampSessionCeilingForLiveGlobal(daemon.sink, daemon.engine, daemon.policy, p.sessionId);
        }

        daemon.sink.db.query(`
          INSERT INTO rooms (id, project_id, session_id, title, created_by, status, guest_access_role, permission_ceiling, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)
        `).run(
          roomId,
          project?.id ?? p.projectId ?? null,
          p.sessionId ?? null,
          p.title,
          creator.principalId,
          p.guestAccessRole ?? null,
          ceiling ?? null,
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
        return sanitizeRoomOutput({ ok: true, room: loaded.room, ...(ceiling ? { permissionCeiling: ceiling } : {}) }, caller);
      },
    });

    ctx.registerRpc({
      method: 'rooms.list',
      riskClass: 'read',
      description: 'List collaborative rooms visible to the caller',
      inputSchema: z.object({
        projectId: z.string().trim().min(1).max(256).optional(),
        limit: z.number().int().min(1).max(1_000).optional(),
        offset: z.number().int().min(0).optional(),
      }).optional(),
      handler: async (p) => {
        const caller = requestPrincipalStorage.getStore();
        const offset = p?.offset ?? 0;
        const end = offset + (p?.limit ?? 100);
        const seesAll = !caller || isOwnerPrincipal(caller) || isAdminPrincipal(caller);
        const rows = daemon.sink.db
          .query<{ readonly id: string }, [string | null]>(
            'SELECT id FROM rooms WHERE ?1 IS NULL OR project_id = ?1 ORDER BY updated_at DESC, rowid DESC',
          )
          .all(p?.projectId ?? null);
        const rooms: RoomRecord[] = [];
        let total = 0;
        for (const { id } of rows) {
          const isOnPage = total >= offset && total < end;
          if (isOnPage || !seesAll) {
            const loaded = loadRoomRecord(id);
            if (!loaded || !canPrincipalAccessRoom(caller, loaded.room)) continue;
            if (isOnPage) rooms.push(loaded.room);
          }
          total += 1;
        }
        return sanitizeRoomOutput({ rooms, total }, caller);
      },
    });

    ctx.registerRpc({
      method: 'rooms.get',
      riskClass: 'read',
      description: 'Get a room with who is in it, the chats of its agents, and its newest messages or those before one of them',
      inputSchema: z.object({
        roomId: z.string().trim().min(1).max(256),
        limit: z.number().int().min(1).max(MAX_ROOM_MESSAGES_RETURNED).optional(),
        beforeMessageId: z.string().trim().min(1).max(256).optional(),
      }),
      handler: async (p) => {
        const caller = requestPrincipalStorage.getStore();
        const loaded = roomFor(caller, p.roomId);
        const limit = p.limit ?? 200;
        const newestFirst = daemon.sink.db
          .query<{ readonly id: string; readonly chars: number }, [string, string | null, number]>(`
            SELECT id, length(content) AS chars FROM room_messages
            WHERE room_id = ?1
              AND (?2 IS NULL OR (created_at, rowid) < (SELECT created_at, rowid FROM room_messages WHERE id = ?2 AND room_id = ?1))
            ORDER BY created_at DESC, rowid DESC LIMIT ?3
          `)
          .all(p.roomId, p.beforeMessageId ?? null, limit + 1);
        // At least one, however long it is.
        let chars = 0;
        const given = newestFirst.slice(0, limit).filter((one, i) => (chars += one.chars) <= MAX_ROOM_CHARS_RETURNED || i === 0);
        const byId = daemon.sink.db.query<RoomMessageRow, [string]>('SELECT * FROM room_messages WHERE id = ?');
        const messages = given.reverse().flatMap(({ id }) => byId.all(id)).map(mapMessageRow);
        /** An agent answers in its own chat, not in the room. By the agent. */
        const agentChats: Record<string, string> = {};
        for (const { id, kind, sessionId } of loaded.participantsWithSessions) {
          const session = kind === 'agent' && sessionId ? daemon.sink.getSession(sessionId) : undefined;
          if (session && isPrincipalAllowedSession(caller, session)) agentChats[id] = session.id;
        }
        return sanitizeRoomOutput(
          {
            room: loaded.room,
            agentChats,
            messages,
            hasOlder: newestFirst.length > messages.length,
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
        const loaded = roomFor(caller, p.roomId);
        if (caller?.kind === 'guest' && caller.role === 'view') throw notAllowed(whyNot(caller));
        const identity = callerToParticipantIdentity(caller);
        const displayName = p.displayName ?? identity.displayName;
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
        const loaded = roomFor(caller, p.roomId);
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
        assertMayChangeRooms(caller);
        const loaded = roomFor(caller, p.roomId);
        daemon.assertDriverAllowedByManagedPolicy(p.driverId);

        const defaultName = p.driverId === 'claude-code' ? 'claude' : p.driverId;
        const displayName = p.displayName ?? defaultName;
        const agentPrincipalId = `agent:${p.driverId}:${displayName.toLowerCase().replace(/[^a-z0-9._-]+/g, '-')}`;
        const there = loaded.participantsWithSessions.find((x) => x.principalId === agentPrincipalId);
        const itsChat = p.sessionId === undefined && there?.sessionId ? daemon.sink.getSession(there.sessionId) : undefined;
        let backingSessionId = p.sessionId;
        if (itsChat && itsChat.status !== 'closed' && (p.model === undefined || p.model === itsChat.model)) {
          backingSessionId = itsChat.id;
        } else if (backingSessionId) {
          const existingSess = daemon.sink.getSession(backingSessionId);
          if (!existingSess) {
            throw noSuchChat();
          }
          if (existingSess.status === 'closed') {
            throw new Error(CHAT_IS_CLOSED);
          }
          assertPrincipalCanAccessSession(caller, existingSess);
          if (loaded.room.projectId && existingSess.projectId !== loaded.room.projectId) throw new Error(OTHER_PROJECT);
        } else {
          const project = projectOf(loaded.room);
          const created = daemon.engine.createSession({
            projectId: project.id,
            title: `${loaded.room.title} [@${displayName}]`,
            driverId: p.driverId,
            ...(p.model ? { model: p.model } : {}),
          });
          backingSessionId = created.id;
        }
        if (loaded.permissionCeiling && backingSessionId !== there?.sessionId) {
          daemon.narrowSessionCeiling(backingSessionId, undefined, { permissionMode: loaded.permissionCeiling });
        }

        const now = daemon.clockNow();
        const participantId = there?.id ?? `rp_${randomUUID().slice(0, 12)}`;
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
          joinedAt: there?.joinedAt ?? now,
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
        assertMayChangeRooms(caller);
        const loaded = roomFor(caller, p.roomId);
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
      description: 'Post a message to a collaborative room and route @claude/@codex/@native mentions to room agents. Each answers at the level of its chat; what comes in through a share link is held to the room\'s limit, or else to `ask`',
      inputSchema: z.object({
        roomId: z.string().trim().min(1).max(256),
        content: z.string().trim().min(1),
        replyToMessageId: z.string().trim().min(1).max(256).optional(),
      }),
      handler: async (p) => {
        const caller = requestPrincipalStorage.getStore();
        const loaded = roomFor(caller, p.roomId);
        if ((caller?.kind === 'guest' && caller.role === 'view') || (caller?.kind === 'user' && caller.role === 'viewer')) {
          throw notAllowed(whyNot(caller));
        }

        const now = daemon.clockNow();
        const sender = callerToParticipantIdentity(caller);
        const mentions = extractMentions(p.content);
        const messageId = `rm_${randomUUID().slice(0, 12)}`;

        // Comment-only guests can post comments, but NEVER trigger agent turns
        const canTriggerAgents = !(caller?.kind === 'guest' && caller.role === 'comment');
        const asked = canTriggerAgents ? mentionedAgents(loaded.participantsWithSessions, mentions) : [];
        const notAsked: { readonly agentId: string; readonly displayName: string; readonly reason: string }[] = [];
        const tryWith = <T>({ id, displayName }: RoomParticipant, act: () => T): T | undefined => {
          try {
            return act();
          } catch (err) {
            notAsked.push({ agentId: id, displayName, reason: err instanceof Error ? err.message : String(err) });
            return undefined;
          }
        };

        // Each gets its chat ready before anything is written, so a message that nobody can take can be sent again.
        const ready = asked.flatMap((agent) => tryWith(agent, () => {
          const driverId: DriverId = agent.driverId ?? 'native';
          daemon.assertDriverAllowedByManagedPolicy(driverId);
          const own = agent.sessionId ?? loaded.room.sessionId;
          const chat = own ? daemon.sink.getSession(own) : undefined;
          let sessionId = chat?.id;
          if (sessionId === undefined || chat?.status === 'closed') {
            const project = projectOf(loaded.room);
            sessionId = daemon.engine.createSession({
              projectId: project.id,
              title: `${loaded.room.title} [@${agent.displayName}]`,
              driverId,
            }).id;
            daemon.sink.db
              .query('UPDATE room_participants SET session_id = ?, updated_at = ? WHERE id = ?')
              .run(sessionId, now, agent.id);
            if (loaded.permissionCeiling) daemon.narrowSessionCeiling(sessionId, undefined, { permissionMode: loaded.permissionCeiling });
          }
          return { agent, driverId, sessionId };
        }) ?? []);
        if (asked.length > 0 && ready.length === 0) {
          throw new Error(`Nothing was sent. ${notAskedByReason(notAsked).map(({ who, reason }) => `${who} can't take it: ${reason}`).join(' ')}`);
        }

        daemon.sink.db.query(`
          INSERT INTO room_messages (id, room_id, sender_id, sender_kind, sender_display_name, content, mentions_json, reply_to_message_id, attachments_json, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)
        `).run(
          messageId,
          p.roomId,
          sender.principalId,
          sender.kind,
          sender.displayName,
          p.content,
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
          content: p.content,
          ...(mentions.length > 0 ? { mentions } : {}),
          ...(p.replyToMessageId ? { replyToMessageId: p.replyToMessageId } : {}),
          createdAt: now,
        };
        daemon.sink.commit([{
          ...(loaded.room.sessionId ? { sessionId: loaded.room.sessionId } : {}),
          event: { type: 'room.message', roomId: p.roomId, message },
        }]);

        const triggeredAgents = ready.flatMap(({ agent, driverId, sessionId }) => tryWith(agent, () => {
          const sent = daemon.engine.sendMessage(
            sessionId,
            `[Room "${loaded.room.title}" | ${sender.displayName}]: ${p.content}`,
            {
              explicitOwnerTurn: true,
              ...(caller?.kind === 'guest' ? { messageId: limitedMessageId(loaded.permissionCeiling ?? 'ask') } : {}),
            },
          );
          daemon.sink.commit([{
            sessionId,
            event: {
              type: 'room.agent.mentioned',
              roomId: p.roomId,
              messageId,
              agentId: agent.id,
              mentionedBy: sender.principalId,
              sessionId,
              driverId,
              prompt: p.content,
              at: now,
            },
          }]);
          return { agentId: agent.id, driverId, sessionId, ...(sent.turnId ? { turnId: sent.turnId } : {}) };
        }) ?? []);

        return sanitizeRoomOutput({ ok: true, message, triggeredAgents, notAsked }, caller);
      },
    });
  };

  return {
    registerRpcs,
    handleShareRedeem,
    isShareLinkActive,
    restoreShareSignIn,
    forgetShareSignIn,
  };
}
