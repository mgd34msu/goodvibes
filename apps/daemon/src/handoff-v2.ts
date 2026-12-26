/**
 * How chats come from another computer and go to one, and how they are saved. They come as files in many calls, which are
 * kept until the chat is there. GoodVibes 4.4.0 and older sends a chat as one file instead, in numbered pieces or in one
 * request.
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { unrefTimer, type ModuleContext } from '@goodvibes/contracts';
import { redactExportText } from '@goodvibes/redaction';
import {
  buildDefaultExportRedactionContext,
  getPrincipalRedactionContext,
  isRelayedHttpRequest,
  isRestrictedDevicePrincipal,
  relayStepUpVerifiedStorage,
  requestPrincipalStorage,
  securityHeaders,
  toPrincipalKey,
  type AuthPrincipal,
  type ResolvedRequestAuth,
} from './auth-principals.ts';
import { createChatArrivals } from './chat-arrival.ts';
import { addOnTheWay, dropOnTheWay, putStreamOnTheWay, type PartOnTheWay } from './chat-on-the-way.ts';
import { createChatSaves } from './chat-saving.ts';
import { createChatMoves, type ChatMoves } from './chat-sending.ts';
import type { DaemonContext } from './daemon-context.ts';
import { prepareForChat, PrepareSchema, Sha256Schema } from './handoff-folders.ts';
import type { HttpRequestContext } from './http/loopback-uid.ts';
import type { HttpRequestHelpers } from './http/shared.ts';
import { STEP_UP_ASSERTION_HEADER } from './opt-in-ports.ts';

const HashSchema = z.string().trim().toLowerCase().pipe(Sha256Schema);
/** So that ones that never end don't fill the memory. */
const MAX_TRANSFERS = 1_000;
const DAY_MS = 24 * 60 * 60_000;

/** A chat that comes in the numbered pieces of an older GoodVibes. */
interface Transfer {
  readonly principalKey: string;
  readonly totalBytes: number;
  readonly totalChunks: number;
  readonly sha256: string;
  readonly targetProjectId?: string | undefined;
  chunks: number;
  received: number;
  /** Once all of it is here. */
  arrived?: string | undefined;
}

export interface DaemonHandoffV2Service {
  /** The chats that go to other computers. */
  readonly moves: ChatMoves;
  readonly registerRpcs: (ctx: ModuleContext) => void;
  readonly handleHandoffUpload: (
    req: Request,
    httpCtx: HttpRequestContext,
    helpers: HttpRequestHelpers,
  ) => Promise<Response>;
}

function assertCanReceiveHandoff(principal: AuthPrincipal | undefined): void {
  if (!principal) return;
  if (principal.sessionId) {
    throw new Error('Forbidden: continuation tokens cannot invoke chunked handoff endpoints');
  }
  if (principal.kind === 'guest') {
    throw new Error('Forbidden: guest principals cannot invoke chunked handoff endpoints');
  }
  if (principal.kind === 'user' && principal.role !== 'admin' && principal.role !== 'editor') {
    throw new Error(`Forbidden: user "${principal.userId}" lacks write permission for chunked handoff`);
  }
  if (principal.kind === 'device') {
    const hasWrite =
      principal.scopes.includes('admin')
      || principal.scopes.includes('session:write')
      || principal.scopes.includes('*');
    if (!hasWrite) {
      throw new Error(`Forbidden: device "${principal.deviceId}" lacks "session:write" scope for chunked handoff`);
    }
  }
}

export function createDaemonHandoffV2Service(daemon: DaemonContext): DaemonHandoffV2Service {
  const { dataDir } = daemon;
  const arrivals = createChatArrivals(daemon);
  const saves = createChatSaves(daemon);
  const transfers = new Map<string, Transfer>();

  /** Who calls, once it is said that they may send a chat here. */
  const sender = (): AuthPrincipal | undefined => {
    const caller = requestPrincipalStorage.getStore();
    assertCanReceiveHandoff(caller);
    return caller;
  };
  const senderKey = (): string => {
    const caller = sender();
    return caller ? toPrincipalKey(caller) : 'owner';
  };
  const transferOf = (transferId: string): Transfer => {
    const principalKey = senderKey();
    const transfer = transfers.get(transferId);
    if (!transfer) throw new Error('Nothing is known here of this chat. Send it again.');
    if (transfer.principalKey !== principalKey) {
      throw new Error(`Forbidden: principal "${principalKey}" does not own handoff transfer "${transferId}"`);
    }
    return transfer;
  };

  /** Takes in a chat of an older GoodVibes. It is sent anew when that fails, so its file isn't kept. */
  const takeInWhole = async (sha256: string, caller: AuthPrincipal | undefined, targetProjectId?: string): ReturnType<typeof arrivals.takeInFile> => {
    try {
      return await arrivals.takeInFile(sha256, { caller, targetProjectId });
    } finally {
      await dropOnTheWay(dataDir, [sha256]).catch(() => {});
    }
  };

  const registerRpcs = (ctx: ModuleContext): void => {
    ctx.registerRpc({
      method: 'session.handoff.save',
      riskClass: 'read',
      description: 'Save a chat with its agents and files as one file, which session.handoff.piece then gives out. The home folder, user name and profile of the owner are left out of what was written',
      inputSchema: z.object({
        sessionId: z.string().min(1),
        /** With the files and the history of its folders. */
        includeGit: z.boolean().default(true),
      }),
      handler: ({ sessionId, includeGit = true }, call) => saves.save(sessionId, { includeGit, signal: call?.signal }),
    });

    ctx.registerRpc({
      method: 'session.handoff.piece',
      riskClass: 'read',
      description: 'Get a piece of a chat that session.handoff.save has saved. Without an offset the file is removed: the app has all of it, or needs it no more',
      inputSchema: z.object({
        file: z.string().min(1).max(256),
        /** Where to go on, as `nextOffset` said. */
        offset: z.number().int().min(0).optional(),
      }),
      handler: async ({ file, offset }) => {
        if (offset !== undefined) return saves.piece(file, offset);
        await saves.drop(file);
        return { dataBase64: '' };
      },
    });

    ctx.registerRpc({
      method: 'session.handoff.prepare',
      // Asks for the passkey where one is needed, before anything is sent.
      riskClass: 'write',
      description: 'Say what of a chat that is to come from another computer is here already: its projects, and which commits of their repositories',
      inputSchema: PrepareSchema,
      handler: (p) => prepareForChat(daemon, p, {
        caller: sender(),
        picked: p.targetProjectId ? daemon.resolveTargetProject(p.targetProjectId, 'receive a session') : undefined,
      }),
    });

    ctx.registerRpc({
      method: 'session.handoff.files',
      riskClass: 'write',
      description: 'Add pieces to the files of a chat that is on its way here. Each answer says how much of the file is here, with its SHA-256 once it is whole; a piece without data only asks',
      inputSchema: z.object({
        pieces: z.array(z.object({
          /** Its SHA-256, or another name that is the same for all pieces when the sender doesn't know that. */
          file: z.string().min(1).max(256),
          name: z.string().min(1).max(1_000).optional(),
          sizeBytes: z.number().int().min(0),
          offset: z.number().int().min(0),
          dataBase64: z.string().optional(),
          /** The piece was made smaller with zstd. */
          isPacked: z.boolean().optional(),
        })).max(1_000),
      }),
      handler: async ({ pieces }) => {
        sender();
        const files: PartOnTheWay[] = [];
        for (const piece of pieces) files.push(await addOnTheWay(dataDir, piece));
        return { files };
      },
    });

    ctx.registerRpc({
      method: 'session.handoff.commit',
      riskClass: 'write',
      description: 'Take in a chat from another computer whose files have arrived, by the SHA-256 of the one that holds the chat itself',
      inputSchema: z.object({
        sha256: HashSchema.optional(),
        targetProjectId: z.string().min(1).max(256).optional(),
        /** From an older GoodVibes. */
        transferId: z.string().trim().min(1).max(128).optional(),
      }).refine(({ sha256, transferId }) => sha256 !== undefined || transferId !== undefined, { message: 'sha256 is missing' }),
      handler: async ({ sha256, targetProjectId, transferId }, call) => {
        if (transferId === undefined) return arrivals.takeInFile(sha256!, { caller: sender(), targetProjectId, call });
        const { chunks, totalChunks, arrived, sha256: said, targetProjectId: project } = transferOf(transferId);
        transfers.delete(transferId);
        if (arrived === undefined) throw new Error(`The chat did not arrive as a whole: ${chunks} of ${totalChunks} pieces came.`);
        if (arrived !== said || (sha256 !== undefined && sha256 !== said)) {
          await dropOnTheWay(dataDir, [arrived]);
          throw new Error(`The chat was damaged on the way: SHA-256 mismatch, expected ${said}, got ${arrived}`);
        }
        return takeInWhole(arrived, sender(), project);
      },
    });

    ctx.registerRpc({
      method: 'session.handoff.init',
      riskClass: 'write',
      description: 'Begin a chat that comes in numbered pieces, as GoodVibes 4.4.0 and older send one',
      inputSchema: z.object({
        transferId: z.string().trim().min(1).max(128).optional(),
        handoffId: z.string().trim().min(1).max(256),
        totalBytes: z.number().int().min(1),
        totalChunks: z.number().int().min(1),
        sha256: HashSchema,
        targetProjectId: z.string().min(1).max(256).optional(),
      }),
      handler: ({ transferId = `htx_${randomUUID().slice(0, 12)}`, handoffId, totalBytes, totalChunks, sha256, targetProjectId }) => {
        const principalKey = senderKey();
        if (transfers.has(transferId)) throw new Error(`Handoff transfer "${transferId}" already exists`);
        const [oldest] = transfers.keys();
        if (oldest !== undefined && transfers.size >= MAX_TRANSFERS) transfers.delete(oldest);
        transfers.set(transferId, { principalKey, totalBytes, totalChunks, sha256, targetProjectId, chunks: 0, received: 0 });
        return { ok: true, transferId, handoffId };
      },
    });

    ctx.registerRpc({
      method: 'session.handoff.chunk',
      riskClass: 'write',
      description: 'Add the next numbered piece to a chat that was begun with session.handoff.init',
      inputSchema: z.object({
        transferId: z.string().trim().min(1).max(128),
        index: z.number().int().min(0),
        dataBase64: z.string().min(1),
      }),
      handler: async ({ transferId, index, dataBase64 }) => {
        const transfer = transferOf(transferId);
        if (index > transfer.chunks) throw new Error(`Piece ${index + 1} of the chat came before piece ${transfer.chunks + 1}.`);
        if (index === transfer.chunks) {
          const { received, sha256 } = await addOnTheWay(dataDir, {
            file: transferId, name: 'The chat', sizeBytes: transfer.totalBytes, offset: transfer.received, dataBase64,
          });
          transfer.chunks = index + 1;
          transfer.received = received;
          transfer.arrived = sha256;
        }
        return {
          ok: true, transferId, receivedChunks: transfer.chunks, totalChunks: transfer.totalChunks, receivedBytes: transfer.received,
        };
      },
    });
  };

  const handleHandoffUpload: DaemonHandoffV2Service['handleHandoffUpload'] = async (req, httpCtx, helpers) => {
    const { url, allowedCorsOrigin, withCors, isAllowedForRequest, classifyRequestTransport, evaluateHttpRouteStepUp } = helpers;
    const refuse = (status: number, code: string, message: string): Response =>
      withCors(Response.json({ ok: false, code, message }, { status, headers: { ...securityHeaders(), 'cache-control': 'no-store' } }));
    if (req.method !== 'POST') {
      return withCors(
        new Response('Method Not Allowed', {
          status: 405,
          headers: { ...securityHeaders(), allow: 'POST, OPTIONS', 'cache-control': 'no-store' },
        }),
      );
    }
    const syncAuthRes = daemon.auth.resolveRequestAuth(req);
    const needsAsyncCfAuth = !syncAuthRes && !daemon.auth.hasExplicitBearerAuth(req.headers) && req.headers.has('cf-access-jwt-assertion');
    const authRes = needsAsyncCfAuth ? await daemon.auth.resolveRequestAuthAsync(req) : syncAuthRes;
    if (!authRes) return refuse(401, 'UNAUTHORIZED', 'Unauthorized');
    if (!isAllowedForRequest(authRes.viaCookie)) return refuse(403, 'FORBIDDEN_ORIGIN', 'Disallowed Origin');
    const badRelayCode = daemon.auth.rejectInvalidPresentedRelayCode(req.headers);
    if (badRelayCode) return withCors(badRelayCode);

    const forbidden = (principal: AuthPrincipal | undefined): Response | null => {
      try {
        assertCanReceiveHandoff(principal);
        return null;
      } catch (err) {
        return refuse(403, 'FORBIDDEN', err instanceof Error ? err.message : 'Forbidden');
      }
    };
    const notAllowed = forbidden(authRes.principal);
    if (notAllowed) return notAllowed;

    let liveAuth: ResolvedRequestAuth = authRes;
    const recheckAuthContinuity = async (): Promise<Response | null> => {
      if (req.signal.aborted) {
        return withCors(new Response('Client Closed Request', { status: 499 }));
      }
      if (daemon.live.daemonStopped || daemon.sink.isClosed()) {
        return withCors(new Response('Service Unavailable', { status: 503 }));
      }
      const rechecked = needsAsyncCfAuth ? await daemon.auth.resolveRequestAuthAsync(req) : daemon.auth.resolveRequestAuth(req);
      if (!daemon.auth.isSameAuthContinuity(liveAuth, rechecked)) return refuse(401, 'UNAUTHORIZED', 'Unauthorized');
      const postBadRelay = daemon.auth.rejectInvalidPresentedRelayCode(req.headers, { recordLastSeen: false });
      if (postBadRelay) return withCors(postBadRelay);
      liveAuth = rechecked;
      return forbidden(liveAuth.principal);
    };

    const reqTransport = classifyRequestTransport(liveAuth);
    const reqIsRelayed = isRelayedHttpRequest(req.headers, reqTransport);
    if (helpers.shouldRequireStepUp(reqIsRelayed) && relayStepUpVerifiedStorage.getStore() !== true) {
      const assertionHeader = req.headers.get(STEP_UP_ASSERTION_HEADER)
        ?? req.headers.get('x-goodvibes-step-up-assertion')
        ?? undefined;
      const stepUpBlock = await evaluateHttpRouteStepUp({
        principal: liveAuth.principal,
        bindingMethod: 'POST',
        bindingPath: url.pathname,
        assertionHeader,
        validatedOrigin: allowedCorsOrigin,
        boundPort: httpCtx.boundPort,
      });
      if (stepUpBlock) {
        return withCors(Response.json(stepUpBlock, { status: stepUpBlock.status }));
      }
      const postStepUpErr = await recheckAuthContinuity();
      if (postStepUpErr) return postStepUpErr;
    }

    const said = HashSchema.optional().safeParse(req.headers.get('x-handoff-sha256') ?? undefined);
    if (!said.success) return refuse(400, 'INVALID_SHA256', 'Invalid X-Handoff-Sha256 header');
    if (!req.body) return refuse(400, 'INVALID_BODY', 'The chat is missing.');
    let arrived: string;
    try {
      arrived = await putStreamOnTheWay(dataDir, req.body);
    } catch (err) {
      if (req.signal.aborted) {
        return withCors(new Response('Client Closed Request', { status: 499 }));
      }
      return refuse(400, 'INVALID_BODY', err instanceof Error ? err.message : 'Failed to read handoff upload body');
    }
    const postBodyErr = await recheckAuthContinuity();
    if (postBodyErr || (said.data !== undefined && said.data !== arrived)) {
      await dropOnTheWay(dataDir, [arrived]).catch(() => {});
      return postBodyErr ?? refuse(400, 'SHA256_MISMATCH', `SHA-256 mismatch: expected ${said.data}, got ${arrived}`);
    }

    try {
      const { principal } = liveAuth;
      const committed = await requestPrincipalStorage.run(principal, () => takeInWhole(arrived, principal));
      return withCors(
        Response.json(committed, {
          status: 200,
          headers: { 'cache-control': 'no-store', ...securityHeaders() },
        }),
      );
    } catch (err) {
      const rawMsg = err instanceof Error ? err.message : String(err);
      const safeMsg = isRestrictedDevicePrincipal(liveAuth.principal)
        ? redactExportText(
            rawMsg,
            getPrincipalRedactionContext(
              liveAuth.principal,
              buildDefaultExportRedactionContext({
                profileValues: daemon.live.ownerProfileStore?.exportMaskValues() ?? [],
              }),
            ),
          )
        : rawMsg;
      return refuse(400, 'HANDOFF_IMPORT_FAILED', safeMsg);
    }
  };

  const moves = createChatMoves(daemon);
  /** What moves have left here and on the way that nobody goes on with. */
  const removeGivenUp = (): void => {
    void Promise.all([arrivals.removeGivenUp(), moves.removeGivenUp()]).catch(() => {});
  };
  removeGivenUp();
  const daily = setInterval(removeGivenUp, DAY_MS);
  unrefTimer(daily);
  daemon.daemonShutdownAbort.signal.addEventListener('abort', () => clearInterval(daily), { once: true });

  return { moves, registerRpcs, handleHandoffUpload };
}
