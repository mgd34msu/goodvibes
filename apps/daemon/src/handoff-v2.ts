import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { homedir, userInfo } from 'node:os';
import { basename } from 'node:path';
import { z } from 'zod';
import {
  boundToolOutput,
  DriverIdSchema,
  endRunsInCopy,
  fileSizeText,
  MAX_HANDOFF_ORIGIN_CHARS,
  MAX_HANDOFF_SUBAGENT_DEPTH,
  MAX_SESSION_NOTE_CHARS,
  MAX_SESSION_NOTES,
  SessionNoteSchema,
  ThreadHandoffBundleV2Schema,
  firstChars,
  type DriverId,
  type HandoffContextEdit,
  type HandoffSecurityState,
  type HandoffSubagentBundle,
  type HandoffSubagentDepth2,
  type HandoffSubagentDepth3,
  type MessagePart,
  type MessageRecord,
  type ModuleContext,
  type SessionEvent,
  type ThreadHandoffBundleV2,
} from '@goodvibes/contracts';
import type { ContextEditEntry } from '@goodvibes/driver-native';
import { cleanMessage } from './clean-messages.ts';
import { conversationToMove, filesToMove, keepMovedConversation, MovedConversationSchema, MovedFilesSchema } from './model-conversation.ts';
import { STEP_UP_ASSERTION_HEADER } from './opt-in-ports.ts';
import {
  redactExportText,
  redactValue,
  type ExportRedactionContext,
} from '@goodvibes/redaction';
import {
  NoAnswerError,
  pinnedHttpRequestAnyAddress,
  readBoundedJsonStrict,
  resolveSafeServiceDestination,
  wasNeverSent,
} from '@goodvibes/sandbox';
import type { PeerRpcError } from '@goodvibes/mod-peer-links';
import { execHardenedGit } from '@goodvibes/vcs-git';
import {
  buildDefaultExportRedactionContext,
  deleteSessionCeiling,
  getPrincipalRedactionContext,
  isPeerPrincipal,
  isRelayedHttpRequest,
  isRestrictedDevicePrincipal,
  linkSessionLimit,
  readSessionCeiling,
  relayStepUpVerifiedStorage,
  requestPrincipalStorage,
  securityHeaders,
  shouldStripHostPathsForPrincipal,
  toPrincipalKey,
  type AuthPrincipal,
  type ResolvedRequestAuth,
} from './auth-principals.ts';
import type { DaemonContext } from './daemon-context.ts';
import { isOwnWordsExposure } from './daemon-migrations.ts';
import {
  arriveHandoffFolders,
  collectHandoffFolders,
  dropCutOffArrivals,
  handoffTree,
  HandoffFoldersSchema,
  type ArrivedHandoffFolders,
  type ArrivedPlace,
} from './handoff-folders.ts';
import { createHandoffWaiting, type HandoffWaiting } from './handoff-waiting.ts';
import { isPageRecord, pageRecordOf } from './mcp-pages.ts';
import { readSeenFile } from './seen-files.ts';
import type { HttpRequestContext } from './http/loopback-uid.ts';
import { BodyTooLargeError, readBoundedRequestBytes, type HttpRequestHelpers } from './http/shared.ts';

export const MAX_HANDOFF_V2_BYTES = 64 * 1024 * 1024; // 64 MiB hard cap
export const MAX_HANDOFF_CHUNK_BYTES = 1024 * 1024; // 1 MiB per RPC chunk
const MAX_PENDING_HANDOFFS_TOTAL = 16;
const MAX_PENDING_HANDOFFS_PER_PRINCIPAL = 4;
const MAX_PEER_BYTES_PER_WINDOW = 128 * 1024 * 1024; // 128 MiB / 10 min per peer
/** The most tool output and notes sent along, the newest first. */
const MAX_HANDOFF_SHOWN_CHARS = 16 * 1024 * 1024;
const PEER_QUOTA_WINDOW_MS = 10 * 60_000;
const HANDOFF_TRANSFER_TTL_MS = 10 * 60_000;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
/** The least that is tried for the files beside a long conversation. */
const MIN_HANDOFF_GIT_BYTES = 1024 * 1024;
/** Sessions that arrived, by the hand-over that brought them, so that one sent twice is there once. */
const ARRIVED_HANDOFFS_KEY = 'handoff.arrived';
const MAX_ARRIVED_HANDOFFS = 200;

const HandoffEnvelopeV2Schema = z.object({
  bundle: ThreadHandoffBundleV2Schema,
  targetProjectId: z.string().min(1).max(256).optional(),
  folders: HandoffFoldersSchema.optional(),
  /** What tool calls gave back, by the session they were made in. */
  toolOutputs: z.record(z.string().min(1).max(256), z.array(z.object({ turnId: z.string(), callId: z.string(), text: z.string() }))).optional(),
  /** Text shown between messages, by session. */
  notes: z.record(z.string().min(1).max(256), z.array(SessionNoteSchema).max(MAX_SESSION_NOTES)).optional(),
  /** What the model of GoodVibes' own agent was given, by session. */
  modelMessages: z.record(z.string().min(1).max(256), MovedConversationSchema).optional(),
  modelFiles: MovedFilesSchema.optional(),
  warnings: z.array(z.string()).optional(),
});

export type HandoffEnvelopeV2 = z.infer<typeof HandoffEnvelopeV2Schema>;

interface PendingHandoffTransfer {
  readonly transferId: string;
  readonly handoffId: string;
  readonly principalKey: string;
  readonly totalBytes: number;
  readonly totalChunks: number;
  readonly expectedSha256: string;
  readonly targetProjectId?: string | undefined;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly chunks: Map<number, Buffer>;
  receivedBytes: number;
}

interface PeerQuotaEntry {
  readonly at: number;
  readonly bytes: number;
}

export interface HandoffCommitResult {
  readonly ok: true;
  readonly handoffId: string;
  readonly sessionId: string;
  readonly projectId: string;
  readonly importedMessages: number;
  readonly importedSubagents: number;
  readonly importedCheckpoints: number;
  readonly quarantineBranch?: string | undefined;
  readonly quarantineWorktreePath?: string | undefined;
  readonly subagentSessionIds: readonly string[];
  readonly warnings?: readonly string[] | undefined;
}

export interface DaemonHandoffV2Service {
  readonly waiting: HandoffWaiting;
  readonly registerRpcs: (ctx: ModuleContext) => void;
  readonly exportBundleV2: (input: {
    readonly sessionId: string;
    readonly targetProjectId?: string | undefined;
    readonly includeGit?: boolean | undefined;
  }) => Promise<HandoffEnvelopeV2>;
  readonly sendChunkedHandoffV2: (input: {
    readonly sessionId: string;
    readonly linkId?: string | undefined;
    readonly targetUrl?: string | undefined;
    readonly bearerToken: string;
    readonly targetProjectId?: string | undefined;
    readonly includeGit?: boolean | undefined;
    readonly chunkBytes?: number | undefined;
  }) => Promise<{
    readonly handoffId: string;
    readonly chunksSent: number;
    readonly totalBytes: number;
    readonly sha256: string;
    readonly messageCount: number;
    readonly subagentCount: number;
    readonly warnings?: readonly string[] | undefined;
    readonly remote: unknown;
  }>;
  readonly handleHandoffUpload: (
    req: Request,
    httpCtx: HttpRequestContext,
    helpers: HttpRequestHelpers,
  ) => Promise<Response>;
}

function sha256Hex(data: Buffer | Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function buildHandoffExportRedactionContext(daemon: DaemonContext): ExportRedactionContext {
  let currentUser: string | undefined;
  try {
    currentUser = userInfo().username;
  } catch {
    /* ignore */
  }
  return {
    profileValues: daemon.live.ownerProfileStore?.exportMaskValues() ?? [],
    homeDirectory: homedir(),
    ...(currentUser ? { userName: currentUser } : {}),
  };
}

/** How long sending so much and the work with it on the other side may take, also over a slow line. */
const answerTimeoutMs = (bytes: number): number => 2 * 60_000 + Math.ceil(bytes / 64);

/** Why the other computer did not take the session, for the person who sent it. */
function notHandedOver(err: unknown, sentWhole: boolean): Error {
  const remote = err instanceof Error && err.name === 'PeerRpcError' ? (err as PeerRpcError) : undefined;
  if (remote?.status === 401) return new Error('The other computer does not accept this token.');
  if (remote?.remoteMessage) return new Error(remote.remoteMessage);
  if (remote?.status) return remote;
  if (err instanceof Error && (wasNeverSent(err) || (err instanceof NoAnswerError && err.isLookup))) {
    return new Error(`${err.message} The session stays here.`);
  }
  return new Error(sentWhole
    ? 'The other computer did not answer. The session stays here, but may have arrived there as well: sending it again makes no second copy as long as nothing changes here.'
    : 'The connection to the other computer was lost. The session stays here.');
}

/** Parts that arrived, naming only sessions that arrived with them: any other id could be one of this host's own. */
function linkParts(parts: readonly MessagePart[], sessionIds: ReadonlyMap<string, string>, now: number): MessagePart[] {
  return endRunsInCopy(parts, now).flatMap((p): MessagePart[] => {
    if (p.kind === 'agent') {
      const sessionId = sessionIds.get(p.sessionId);
      return sessionId ? [{ kind: 'agent', sessionId }] : [];
    }
    if (p.kind !== 'workflow') return [p];
    const steps = p.run.steps.map(({ sessionId: sentId, ...step }) => {
      const sessionId = sentId ? sessionIds.get(sentId) : undefined;
      return sessionId ? { ...step, sessionId } : step;
    });
    return [{ kind: 'workflow', run: { ...p.run, runId: `ho2_${randomUUID()}`, steps } }];
  });
}

const callKey = (turnId: string | undefined, callId: string): string => `${turnId ?? ''}\0${callId}`;

function toHandoffContextEdits(
  edits: readonly ContextEditEntry[] | undefined,
  exportCtx: ExportRedactionContext,
): HandoffContextEdit[] {
  if (!edits || edits.length === 0) return [];
  return edits.map((e, idx) => ({
    type: 'context_edit' as const,
    editId: e.editId,
    ...(e.targetMessageId !== undefined ? { targetMessageId: e.targetMessageId } : {}),
    ...(e.targetIndex !== undefined ? { targetIndex: e.targetIndex } : {}),
    operation: e.operation,
    ...(e.replacementContent !== undefined
      ? { replacementContent: redactExportText(e.replacementContent, exportCtx) }
      : {}),
    ...(e.reason !== undefined ? { reason: redactExportText(e.reason, exportCtx) } : {}),
    createdAt: e.createdAt,
    sequence: e.sequence ?? idx,
  }));
}

/**
 * Settle a session that moved here from another machine. What it had read before stays outside text;
 * the conversation itself is the user's own. It runs at this machine's level, limited by the level it
 * was held to before and by the one picked for the machine link it arrived over.
 */
export function applyArrivedSecurity(
  daemon: Pick<DaemonContext, 'exposure' | 'narrowSessionCeiling' | 'live'>,
  sessionId: string,
  security: HandoffSecurityState | undefined,
  caller: AuthPrincipal | undefined,
  parentSessionId?: string,
): void {
  for (const prior of security?.exposure ?? []) {
    if (isOwnWordsExposure(prior.surface, prior.origin)) continue;
    daemon.exposure.record(sessionId, 'mcp', `handoff-v2-prior:${prior.wholeOrigin ?? prior.origin}`);
  }
  const mode = security?.permissionCeiling;
  const level = security?.autonomyCeiling;
  daemon.narrowSessionCeiling(sessionId, parentSessionId, {
    ...(mode ? { permissionMode: mode } : {}),
    ...(level ? { autonomyLevel: level } : {}),
  });
  daemon.narrowSessionCeiling(sessionId, undefined, linkSessionLimit(daemon.live.peerLinksStore, caller));
}

export function collectSecurityStateForSession(
  daemon: DaemonContext,
  sessionId: string,
): HandoffSecurityState {
  const exposures = daemon.exposure.get(sessionId).map(({ surface, origin, at }) => {
    const sent = firstChars(origin, MAX_HANDOFF_ORIGIN_CHARS) || 'unknown';
    return { surface, origin: sent, ...(sent === origin ? {} : { wholeOrigin: origin }), at };
  });
  const hasTaint = daemon.policy.taintLedger.hasSources(sessionId);
  const taintIncomplete = daemon.policy.taintLedger.isIncomplete(sessionId);
  const ceiling = readSessionCeiling(daemon.sink, sessionId);
  const overrides = daemon.engine.getSessionOverrides(sessionId);
  // A level the user set on the session moves along, as it does for a fork
  const permissionCeiling = ceiling?.permissionCeiling ?? overrides?.permissionMode;
  const autonomyCeiling = ceiling?.autonomyCeiling ?? overrides?.autonomyLevel;
  const turnInputParty = overrides?.turnInputParty?.party === 'other'
    ? {
        party: 'other' as const,
        ...(overrides.turnInputParty.who ? { who: overrides.turnInputParty.who } : {}),
      }
    : { party: 'owner' as const };
  return {
    exposure: exposures,
    tainted: hasTaint || daemon.exposure.isExposed(sessionId),
    taintIncomplete,
    ...(permissionCeiling ? { permissionCeiling } : {}),
    ...(autonomyCeiling ? { autonomyCeiling } : {}),
    turnInputParty,
  };
}

export function createDaemonHandoffV2Service(daemon: DaemonContext): DaemonHandoffV2Service {
  void dropCutOffArrivals(daemon);
  const pendingTransfers = new Map<string, PendingHandoffTransfer>();
  const peerByteHistory = new Map<string, PeerQuotaEntry[]>();

  const pruneExpiredTransfers = (nowMs: number): void => {
    for (const [id, tx] of [...pendingTransfers.entries()]) {
      if (tx.expiresAt <= nowMs) {
        pendingTransfers.delete(id);
      }
    }
  };

  const assertPeerByteQuota = (principal: AuthPrincipal | undefined, bytesToAdd: number, nowMs: number): void => {
    if (!principal || !isPeerPrincipal(principal)) return;
    const key = toPrincipalKey(principal);
    const history = (peerByteHistory.get(key) ?? []).filter((e) => nowMs - e.at < PEER_QUOTA_WINDOW_MS);
    const usedBytes = history.reduce((sum, e) => sum + e.bytes, 0);
    if (usedBytes + bytesToAdd > MAX_PEER_BYTES_PER_WINDOW) {
      throw new Error(
        `Peer handoff quota exceeded for "${key}" (${usedBytes + bytesToAdd} > ${MAX_PEER_BYTES_PER_WINDOW} bytes in window)`,
      );
    }
    history.push({ at: nowMs, bytes: bytesToAdd });
    peerByteHistory.set(key, history);
  };

  const assertCanReceiveHandoff = (principal: AuthPrincipal | undefined): void => {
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
  };

  const exportBundleV2: DaemonHandoffV2Service['exportBundleV2'] = async (input) => {
    const rootDetail = daemon.sink.getSessionDetail(input.sessionId);
    if (!rootDetail) {
      throw new Error(`Session not found: ${input.sessionId}`);
    }
    const exportCtx = buildHandoffExportRedactionContext(daemon);
    const includeGit = input.includeGit !== false;
    const allSessions = daemon.sink.listSessions();

    const toolOutputs: NonNullable<HandoffEnvelopeV2['toolOutputs']> = {};
    const notes: NonNullable<HandoffEnvelopeV2['notes']> = {};
    const modelMessages: NonNullable<HandoffEnvelopeV2['modelMessages']> = {};
    /** The attachments that are kept beside the messages. */
    const attachedFiles: Array<{ readonly sessionId: string; readonly hash: string; readonly name: string; readonly sizeBytes: number }> = [];
    let shownCharsLeft = MAX_HANDOFF_SHOWN_CHARS;

    /** Take along what a session shows besides its messages, as far as there is room. */
    const exportShown = (sessionId: string, messages: readonly MessageRecord[]): void => {
      const keptNotes: NonNullable<HandoffEnvelopeV2['notes']>[string] = [];
      for (const note of [...daemon.sink.getSessionDetail(sessionId)?.notes ?? []].reverse()) {
        const text = redactExportText(note.text, exportCtx);
        if (text.length > shownCharsLeft) break;
        shownCharsLeft -= text.length;
        keptNotes.unshift({ ...note, text });
      }
      if (keptNotes.length > 0) notes[sessionId] = keptNotes;
      const outputs: NonNullable<HandoffEnvelopeV2['toolOutputs']>[string] = [];
      for (const { turnId, tools } of [...messages].reverse()) {
        const callIds = (tools ?? []).flatMap((t) => [...(t.output ? [t.callId] : []), ...(t.page ? [pageRecordOf(t.callId)] : [])]);
        if (!turnId || callIds.length === 0 || shownCharsLeft <= 0) continue;
        for (const { callId, text: kept } of daemon.sink.getToolOutputs(sessionId, turnId, callIds)) {
          const text = redactExportText(kept, exportCtx);
          if (text.length > shownCharsLeft) continue;
          shownCharsLeft -= text.length;
          outputs.push({ turnId, callId, text });
        }
      }
      if (outputs.length > 0) toolOutputs[sessionId] = outputs;
      const moved = conversationToMove(daemon.sink, sessionId, (text) => redactExportText(text, exportCtx));
      if (moved.length > 0) modelMessages[sessionId] = moved;
    };

    const exportNodeCommon = async (sessionId: string): Promise<{
      readonly session: ThreadHandoffBundleV2['session'];
      readonly messages: MessageRecord[];
      readonly contextEdits: HandoffContextEdit[];
      readonly queued: ThreadHandoffBundleV2['queued'];
      readonly security: HandoffSecurityState;
    }> => {
      const detail = daemon.sink.getSessionDetail(sessionId);
      if (!detail) {
        throw new Error(`Session not found during handoff export: ${sessionId}`);
      }
      const { worktreePath: _wt, ...sessionNoHostPath } = detail.session;
      const attachedWorkspaces = daemon.sink.listSessionWorkspaces(sessionId);
      const safeWorkspaceRoots = attachedWorkspaces.length > 0
        ? attachedWorkspaces.map((r) => {
            const { worktreePath: _rwt, ...restRoot } = r;
            return {
              ...restRoot,
              path: `[workspace]/${basename(r.path) || r.projectId || 'repo'}`,
            };
          })
        : undefined;
      const safeSession = redactValue(
        {
          ...sessionNoHostPath,
          ...(safeWorkspaceRoots ? { workspaceRoots: safeWorkspaceRoots } : {}),
        },
        'export',
        exportCtx,
      ) as ThreadHandoffBundleV2['session'];
      const sourceMessages = daemon.sink.listMessages(sessionId);
      for (const { name, sizeBytes, storedAs: hash } of [...sourceMessages, ...daemon.sink.listQueued(sessionId)].flatMap((m) => m.attachments ?? [])) {
        if (hash !== undefined) attachedFiles.push({ sessionId, hash, name, sizeBytes });
      }
      const fullMessages = sourceMessages.map((m) => cleanMessage(m, exportCtx));
      exportShown(sessionId, sourceMessages);
      const contextEdits = toHandoffContextEdits(daemon.pendingContextEdits.get(sessionId), exportCtx);
      // What the program here goes on with by itself stays with it.
      const queued = daemon.sink.listQueued(sessionId).filter((q) => !q.ownTurn).map((q) => ({
        ...q,
        content: redactExportText(q.content, exportCtx),
      }));
      const security = collectSecurityStateForSession(daemon, sessionId);
      return {
        session: safeSession,
        messages: fullMessages,
        contextEdits,
        queued,
        security,
      };
    };

    const visited = new Set<string>([input.sessionId]);

    const exportDepth3 = async (parentId: string): Promise<HandoffSubagentDepth3[]> => {
      const children = allSessions.filter((s) => s.parentSessionId === parentId && !visited.has(s.id));
      const out: HandoffSubagentDepth3[] = [];
      for (const child of children) {
        visited.add(child.id);
        const common = await exportNodeCommon(child.id);
        out.push({
          session: common.session,
          messages: common.messages,
          contextEdits: common.contextEdits,
          queued: common.queued,
          security: common.security,
          subagents: [],
        });
      }
      return out;
    };

    const exportDepth2 = async (parentId: string): Promise<HandoffSubagentDepth2[]> => {
      const children = allSessions.filter((s) => s.parentSessionId === parentId && !visited.has(s.id));
      const out: HandoffSubagentDepth2[] = [];
      for (const child of children) {
        visited.add(child.id);
        const common = await exportNodeCommon(child.id);
        const grandChildren = await exportDepth3(child.id);
        out.push({
          session: common.session,
          messages: common.messages,
          contextEdits: common.contextEdits,
          queued: common.queued,
          security: common.security,
          subagents: grandChildren,
        });
      }
      return out;
    };

    const exportDepth1 = async (parentId: string): Promise<HandoffSubagentBundle[]> => {
      const children = allSessions.filter((s) => s.parentSessionId === parentId && !visited.has(s.id));
      const out: HandoffSubagentBundle[] = [];
      for (const child of children) {
        visited.add(child.id);
        const common = await exportNodeCommon(child.id);
        const nested = await exportDepth2(child.id);
        out.push({
          session: common.session,
          messages: common.messages,
          contextEdits: common.contextEdits,
          queued: common.queued,
          security: common.security,
          subagents: nested,
        });
      }
      return out;
    };

    const rootCommon = await exportNodeCommon(input.sessionId);
    const subagents = await exportDepth1(input.sessionId);
    const conversation = { ...rootCommon, subagents };
    const conversationText = JSON.stringify(conversation);
    // Base64 makes four bytes of three, and what holds the parts together needs some room as well.
    const roomForGit = Math.floor((MAX_HANDOFF_V2_BYTES - Buffer.byteLength(conversationText) - 1024 * 1024) * 3 / 4);
    const { folders, warnings, contentKey } = await collectHandoffFolders(daemon, handoffTree(allSessions, input.sessionId), {
      includeGit,
      maxGitBytes: Math.max(MIN_HANDOFF_GIT_BYTES, roomForGit),
      cleanText: (text) => redactExportText(text, exportCtx),
    });
    // The same session with the same files is the same hand-over, however often it is sent.
    const handoffId = `ho2_${sha256Hex([conversationText, contentKey, input.targetProjectId ?? ''].join('\0')).slice(0, 26)}`;
    const own = folders.worktrees[folders.sessions[input.sessionId]!.place.worktree ?? ''];
    const bundle: ThreadHandoffBundleV2 = ThreadHandoffBundleV2Schema.parse({
      version: 2,
      handoffId,
      ...(daemon.live.clusterService ? { sourceNodeId: daemon.live.clusterService.group.nodeId } : {}),
      ...conversation,
      ...(own ? {
        git: {
          baseSha: own.filesSha,
          headSha: own.filesSha,
          branchName: 'HEAD',
          bundleSha256: folders.repositories[own.repository]!.sha256,
          bundleByteLength: 0,
          checkpoints: [],
          untrackedFiles: [],
        },
      } : {}),
      exportedAt: daemon.clockNow(),
    });

    const envelope: HandoffEnvelopeV2 = {
      bundle,
      ...(input.targetProjectId ? { targetProjectId: input.targetProjectId } : {}),
      folders,
      ...(Object.keys(toolOutputs).length > 0 ? { toolOutputs } : {}),
      ...(Object.keys(notes).length > 0 ? { notes } : {}),
      ...(Object.keys(modelMessages).length > 0 ? { modelMessages } : {}),
      ...(warnings.length > 0 ? { warnings: [...warnings] } : {}),
    };
    const files = Object.entries(modelMessages).flatMap(([sessionId, moved]) => [...filesToMove(moved)].map((hash) => ({ sessionId, hash })));
    if (files.length === 0 && attachedFiles.length === 0) return envelope;
    // What there is room for beside all the rest.
    let bytesLeft = MAX_HANDOFF_V2_BYTES - Buffer.byteLength(JSON.stringify(envelope)) - 1024;
    const modelFiles: NonNullable<HandoffEnvelopeV2['modelFiles']> = {};
    const staysHere: string[] = [];
    for (const { sessionId, hash, name, sizeBytes = 0 } of [...attachedFiles, ...files.map((file) => ({ ...file, name: undefined, sizeBytes: undefined }))]) {
      if (modelFiles[hash] !== undefined) continue;
      const isTooLarge = sizeBytes * 4 / 3 + 100 > bytesLeft;
      const content = isTooLarge ? undefined : readSeenFile(daemon.dataDir, sessionId, hash);
      if (content === undefined || content.length + 100 > bytesLeft) {
        if (name !== undefined) {
          staysHere.push(`"${name}" (${fileSizeText(sizeBytes)}) ${isTooLarge ? 'is too large to go along' : 'is not there any more'}.`);
          bytesLeft -= name.length + 100;
        }
        continue;
      }
      bytesLeft -= content.length + 100;
      modelFiles[hash] = content;
    }
    return { ...envelope, modelFiles, ...(warnings.length + staysHere.length > 0 ? { warnings: [...warnings, ...staysHere] } : {}) };
  };

  interface ImportedNodeLike {
    readonly session: ThreadHandoffBundleV2['session'];
    readonly messages: readonly MessageRecord[];
    readonly contextEdits: readonly HandoffContextEdit[];
    readonly queued: ThreadHandoffBundleV2['queued'];
    readonly security: HandoffSecurityState;
    readonly subagents: readonly ImportedNodeLike[];
  }

  const driverOf = (node: ImportedNodeLike): DriverId => {
    const sent = DriverIdSchema.safeParse(node.session.driverId);
    return sent.success ? sent.data : daemon.sink.getSetting<DriverId>('drivers.default', 'native');
  };
  const titleOf = (node: ImportedNodeLike, depth: number): string => (depth === 0 ? `${node.session.title} (handoff v2)` : node.session.title);

  /** What this session became here before, unless it was deleted since. */
  const arrivedBefore = (handoffId: string): HandoffCommitResult | undefined => {
    const known = daemon.sink.getSetting<readonly HandoffCommitResult[]>(ARRIVED_HANDOFFS_KEY, []).find((a) => a.handoffId === handoffId);
    return known && daemon.sink.getSession(known.sessionId) ? known : undefined;
  };

  const arriving = new Map<string, Promise<HandoffCommitResult>>();
  /** A session whose answer got lost is sent again: it joins the first one, or gets the same answer. */
  const commitHandoffV2Envelope = async (
    envelope: HandoffEnvelopeV2,
    caller: AuthPrincipal | undefined,
  ): Promise<HandoffCommitResult> => {
    const validated = HandoffEnvelopeV2Schema.parse(envelope);
    const { handoffId } = validated.bundle;
    const pending = arriving.get(handoffId);
    if (pending) return pending;
    const known = arrivedBefore(handoffId);
    if (known) return known;
    const arrival = takeIn(validated, caller).finally(() => arriving.delete(handoffId));
    arriving.set(handoffId, arrival);
    return arrival;
  };

  const takeIn = async (validated: HandoffEnvelopeV2, caller: AuthPrincipal | undefined): Promise<HandoffCommitResult> => {
    const { bundle } = validated;
    if (bundle.git && !validated.folders) {
      throw new Error('GoodVibes on the computer the session comes from is too old to send files along. Update it there, then send the session again.');
    }
    const walk = (node: ImportedNodeLike, depth: number): { readonly node: ImportedNodeLike; readonly depth: number }[] => {
      if (depth > MAX_HANDOFF_SUBAGENT_DEPTH) {
        throw new Error(`Handoff subagent tree exceeds maximum depth (${MAX_HANDOFF_SUBAGENT_DEPTH})`);
      }
      return [{ node, depth }, ...node.subagents.flatMap((child) => walk(child, depth + 1))];
    };
    const nodes = walk(bundle, 0);
    for (const { node } of nodes) daemon.assertDriverAllowedByManagedPolicy(driverOf(node));

    const now = daemon.clockNow();
    const commitWarnings: string[] = [];
    const createdSessionIds: string[] = [];
    const checkpointRefs: { readonly repoRoot: string; readonly refName: string; readonly commitSha: string }[] = [];

    let folders: ArrivedHandoffFolders | undefined;
    let placeOf: (sessionId: string) => ArrivedPlace;
    if (validated.folders) {
      const sent = validated.folders;
      folders = await arriveHandoffFolders(daemon, sent, {
        handoffId: bundle.handoffId,
        rootSessionId: bundle.session.id,
        rootProject: validated.targetProjectId ? daemon.resolveTargetProject(validated.targetProjectId, 'receive a session') : undefined,
        caller,
      });
      commitWarnings.push(...folders.warnings);
      const { at } = folders;
      placeOf = (sessionId) => {
        const place = sent.sessions[sessionId]?.place;
        if (!place) throw new Error('The session did not arrive as a whole.');
        return at(place);
      };
    } else {
      // Sent by a version that doesn't say which folders the session worked in.
      const project = daemon.resolveTargetProject(validated.targetProjectId, 'receive v2 handoff bundle');
      placeOf = () => ({ projectId: project.id, path: project.path, repoRoot: null });
    }

    const rollbackAll = async (): Promise<void> => {
      for (const sid of [...createdSessionIds].reverse()) {
        daemon.delegatedChildSessions.delete(sid);
        daemon.delegationDepth.delete(sid);
        daemon.deleteSessionProvenance(sid);
        daemon.exposure.clear(sid);
        daemon.policy.taintLedger.clear(sid);
        daemon.pendingContextEdits.delete(sid);
        deleteSessionCeiling(daemon.sink, sid);
        try {
          daemon.fleet.pruneBySessionId(sid);
        } catch {
          // ignore
        }
        try {
          if (!daemon.sink.isClosed() && daemon.sink.getSession(sid)) {
            daemon.engine.deleteSession(sid);
          }
        } catch {
          // ignore
        }
      }
      await folders?.undo();
    };

    let totalImportedMessages = 0;
    const subagentSessionIds: string[] = [];
    /** The sessions made here, by the ids they had where they came from. */
    const arrivedSessionIds = new Map<string, string>();

    /** Without a wait in between, so that a service that ends here leaves no half of it behind. */
    const importTreeNode = (node: ImportedNodeLike, depth: number, localParentSessionId: string | undefined): string => {
      const place = placeOf(node.session.id);
      const effectiveDriver = driverOf(node);
      const title = titleOf(node, depth);
      const created = daemon.engine.createSession({
        projectId: place.projectId!,
        ...(localParentSessionId ? { parentSessionId: localParentSessionId } : {}),
        title,
        driverId: effectiveDriver,
        ...(node.session.model ? { model: node.session.model } : {}),
        ...(place.worktreePath ? { worktreePath: place.worktreePath } : {}),
        ...(place.branchName ? { branchName: place.branchName } : {}),
      });
      createdSessionIds.push(created.id);
      arrivedSessionIds.set(node.session.id, created.id);
      if (depth > 0) {
        subagentSessionIds.push(created.id);
      }

      const sent = validated.folders?.sessions[node.session.id];
      for (const { place: sentPlace, readOnly } of sent?.attached ?? []) {
        const { path, projectId, worktreePath, branchName } = folders!.at(sentPlace);
        daemon.sink.attachSessionWorkspace(created.id, {
          path,
          role: 'attached',
          ...(projectId ? { projectId } : {}),
          ...(worktreePath && worktreePath !== path ? { worktreePath } : {}),
          ...(branchName ? { branchName } : {}),
          ...(readOnly !== undefined ? { readOnly } : {}),
          attachedAt: now,
        });
      }

      const withFolders = sent?.attached.length ? daemon.sink.getSession(created.id) : undefined;
      const batch: Array<{ readonly sessionId: string; readonly event: SessionEvent }> = withFolders
        ? [{ sessionId: created.id, event: { type: 'session.updated', session: withFolders } }] : [];
      const outputs = (validated.toolOutputs?.[node.session.id] ?? []).map((o) => ({
        ...o,
        // Without its middle, what is kept for a page could not be read any more.
        text: isPageRecord(o.callId) ? o.text : boundToolOutput({ kind: 'text', text: o.text }).text,
      }));
      const arrivedOutputs = new Set(outputs.map((o) => callKey(o.turnId, o.callId)));
      const messageIds = new Map<string, string>();
      /** Its messages, once the agents they started have sessions here. */
      const arrivedMessages = (): typeof batch => node.messages.map((m, msgIdx) => {
        const tools = m.tools?.map(({ output, ...call }) => ({
          ...call,
          ...(output && arrivedOutputs.has(callKey(m.turnId, call.callId)) ? { output } : {}),
        }));
        const parts = m.role === 'assistant' ? m.parts : undefined;
        const id = `ho2_${now}_${depth}_${msgIdx}_${randomBytes(2).toString('hex')}`;
        messageIds.set(m.id, id);
        const message: MessageRecord = {
          id,
          sessionId: created.id,
          role: m.role === 'assistant' ? 'assistant' : 'user',
          content: m.role === 'system' ? `[Transferred system note] ${m.content}` : m.content,
          deliveryState: m.deliveryState === 'failed' ? 'failed'
            : m.deliveryState === 'cancelled' || m.deliveryState === 'streaming' ? 'cancelled' : 'sent',
          ...(m.thinking ? { thinking: m.thinking } : {}),
          ...(tools ? { tools } : {}),
          ...(m.attachments ? { attachments: m.attachments } : {}),
          ...(parts ? { parts: linkParts(parts, arrivedSessionIds, now) } : {}),
          ...(m.usage ? { usage: m.usage } : {}),
          ...(m.model ? { model: m.model } : {}),
          ...(m.error ? { error: m.error } : {}),
          ...(m.isSteered ? { isSteered: true } : {}),
          ...(m.ownTurn ? { ownTurn: m.ownTurn } : {}),
          ...(m.turnId ? { turnId: m.turnId } : {}),
          createdAt: m.createdAt ?? (now + msgIdx),
          updatedAt: m.updatedAt ?? m.createdAt ?? (now + msgIdx),
        };
        return { sessionId: created.id, event: { type: 'message.upserted', message } };
      });
      const arrivedNotes = (): typeof batch => (validated.notes?.[node.session.id] ?? []).flatMap((note) => {
        const { afterMessageId: sentAfter, ...rest } = note;
        const afterMessageId = sentAfter ? messageIds.get(sentAfter) : undefined;
        if (sentAfter && !afterMessageId) return [];
        const text = firstChars(note.text, MAX_SESSION_NOTE_CHARS);
        return [{
          sessionId: created.id,
          event: { type: 'session.noted', note: { ...rest, sessionId: created.id, text, ...(afterMessageId ? { afterMessageId } : {}) } },
        }];
      });

      /** The messages left out of what the model gets, by the ids they have here. */
      const arrivedEdits = (): ContextEditEntry[] => node.contextEdits.flatMap((e, i) => {
        const targetMessageId = e.targetMessageId === undefined ? undefined : messageIds.get(e.targetMessageId);
        if (e.targetMessageId !== undefined && targetMessageId === undefined) return [];
        return [{
          type: 'context_edit' as const,
          editId: e.editId,
          ...(targetMessageId !== undefined ? { targetMessageId } : {}),
          ...(e.targetIndex !== undefined ? { targetIndex: e.targetIndex } : {}),
          operation: e.operation,
          ...(e.replacementContent !== undefined
            ? { replacementContent: e.replacementContent }
            : {}),
          ...(e.reason !== undefined ? { reason: e.reason } : {}),
          createdAt: e.createdAt,
          sequence: e.sequence ?? i,
        }];
      });

      // Restore queued messages cleanly
      for (let qIdx = 0; qIdx < node.queued.length; qIdx += 1) {
        const q = node.queued[qIdx]!;
        batch.push({
          sessionId: created.id,
          event: {
            type: 'queue.enqueued',
            item: {
              ...q,
              id: `ho2q_${now}_${randomBytes(4).toString('hex')}_${qIdx}`,
              sessionId: created.id,
              content: q.content,
            },
          },
        });
      }

      for (const { place: sentPlace, commitSha, label, turnId, groupId, createdAt } of sent?.checkpoints ?? []) {
        const { repoRoot, projectId, worktreePath } = folders!.at(sentPlace);
        if (!repoRoot || !worktreePath) continue;
        const id = `cp_${randomUUID().slice(0, 12)}`;
        const refName = `refs/goodvibes/checkpoints/${created.id}/${id}`;
        checkpointRefs.push({ repoRoot, refName, commitSha });
        batch.push({
          sessionId: created.id,
          event: {
            type: 'checkpoint.created',
            checkpoint: {
              id,
              sessionId: created.id,
              label,
              refName,
              commitSha,
              repoPath: worktreePath,
              ...(projectId ? { projectId } : {}),
              ...(turnId ? { turnId } : {}),
              ...(groupId ? { groupId } : {}),
              createdAt,
            },
          },
        });
      }

      applyArrivedSecurity(daemon, created.id, node.security, caller, localParentSessionId);

      if (depth > 0) {
        // How deep it is counts for the agents it starts; it does not work, so it takes no place among those that do.
        daemon.markDelegatedChild(created.id, depth);
        daemon.releaseDelegatedChild(created.id);
      }
      daemon.fleet.upsertNode({
        id: depth === 0 ? `session:${created.id}` : `sub_${created.id}`,
        ...(localParentSessionId
          ? { parentId: depth === 1 ? `session:${localParentSessionId}` : `sub_${localParentSessionId}` }
          : {}),
        sessionId: created.id,
        kind: depth === 0 ? 'session' : 'subagent',
        driverId: effectiveDriver,
        label: title,
        status: 'idle',
        isBackgroundService: false,
      });

      for (const child of node.subagents) importTreeNode(child, depth + 1, created.id);

      const messages = arrivedMessages();
      const arrived = [...messages, ...arrivedNotes(), ...batch];
      if (arrived.length > 0) daemon.sink.commit(arrived);
      daemon.sink.addToolOutputs(created.id, outputs);
      keepMovedConversation(daemon.sink, daemon.dataDir, created.id, {
        conversation: validated.modelMessages?.[node.session.id] ?? [],
        attached: [...node.messages, ...node.queued].flatMap((m) => m.attachments ?? []).flatMap(({ storedAs }) => storedAs ?? []),
        files: validated.modelFiles ?? {},
        messageIds,
      });
      daemon.pendingContextEdits.set(created.id, arrivedEdits());
      totalImportedMessages += messages.length;

      return created.id;
    };

    const hookWarnings: Array<() => void> = [];
    try {
      for (const { node, depth } of nodes) {
        const { projectId, path } = placeOf(node.session.id);
        const tellWarnings = await daemon.runPreSessionHooks({
          projectId: projectId!,
          title: titleOf(node, depth),
          cwd: path,
          driverId: driverOf(node),
          ...(node.session.model ? { model: node.session.model } : {}),
          source: 'handoff-v2',
        });
        hookWarnings.push(() => tellWarnings(arrivedSessionIds.get(node.session.id)!));
      }
      if (daemon.live.daemonStopped || daemon.sink.isClosed()) throw new Error('GoodVibes is stopping there.');

      const rootSessionId = importTreeNode(bundle, 0, undefined);
      for (const tell of hookWarnings) tell();
      const leftBehind = [...new Set([...(validated.warnings ?? []), ...commitWarnings])];
      if (leftBehind.length > 0) {
        daemon.engine.addNote({
          sessionId: rootSessionId,
          id: `handoff_${bundle.handoffId}`,
          text: `This session moved here from another computer.\n${leftBehind.join('\n')}`,
          tone: 'plain',
        });
      }
      const { projectId, branchName, worktreePath } = placeOf(bundle.session.id);
      const result: HandoffCommitResult = {
        ok: true,
        handoffId: bundle.handoffId,
        sessionId: rootSessionId,
        projectId: projectId!,
        importedMessages: totalImportedMessages,
        importedSubagents: subagentSessionIds.length,
        importedCheckpoints: checkpointRefs.length,
        ...(branchName ? { quarantineBranch: branchName } : {}),
        ...(branchName && worktreePath && !shouldStripHostPathsForPrincipal(caller) ? { quarantineWorktreePath: worktreePath } : {}),
        subagentSessionIds,
        ...(commitWarnings.length > 0 ? { warnings: commitWarnings } : {}),
      };
      const arrived = daemon.sink.getSetting<readonly HandoffCommitResult[]>(ARRIVED_HANDOFFS_KEY, []);
      daemon.sink.setSetting(ARRIVED_HANDOFFS_KEY, [...arrived.slice(1 - MAX_ARRIVED_HANDOFFS), result]);
      folders?.arrived();

      let named = true;
      for (const { repoRoot, refName, commitSha } of checkpointRefs) {
        const set = await execHardenedGit(repoRoot, ['update-ref', '--', refName, commitSha], {
          requireOsContainment: () => daemon.policy.requiresOsContainment(),
        }).catch(() => undefined);
        named &&= set?.ok === true;
      }
      // Until each checkpoint has its own name, what brought it here keeps Git from clearing it away.
      if (named) await folders?.settle();
      return result;
    } catch (err) {
      await rollbackAll();
      throw err;
    }
  };

  const sendChunkedHandoffV2: DaemonHandoffV2Service['sendChunkedHandoffV2'] = async (input) => {
    const trimmedBearer = input.bearerToken.trim();
    if (!trimmedBearer) {
      throw new Error('Handoff v2 requires a non-empty bearer token');
    }
    const envelope = await exportBundleV2({
      sessionId: input.sessionId,
      targetProjectId: input.targetProjectId,
      includeGit: input.includeGit,
    });
    let payloadBuf = Buffer.from(JSON.stringify(envelope), 'utf8');
    // The conversation goes before what is shown beside it.
    const withoutConversation = { modelMessages: undefined, modelFiles: undefined };
    for (const without of [
      withoutConversation,
      { ...withoutConversation, toolOutputs: undefined },
      { ...withoutConversation, toolOutputs: undefined, notes: undefined },
    ]) {
      if (payloadBuf.byteLength <= MAX_HANDOFF_V2_BYTES) break;
      payloadBuf = Buffer.from(JSON.stringify({ ...envelope, ...without }), 'utf8');
    }
    if (payloadBuf.byteLength > MAX_HANDOFF_V2_BYTES) {
      throw new Error(`Handoff v2 payload (${payloadBuf.byteLength} bytes) exceeds 64 MiB hard cap`);
    }
    const sha256 = sha256Hex(payloadBuf);
    const chunkSize = Math.max(
      4096,
      Math.min(MAX_HANDOFF_CHUNK_BYTES, Math.floor(input.chunkBytes ?? 512 * 1024)),
    );
    const totalChunks = Math.max(1, Math.ceil(payloadBuf.byteLength / chunkSize));
    const initPayload = {
      handoffId: envelope.bundle.handoffId,
      totalBytes: payloadBuf.byteLength,
      totalChunks,
      sha256,
      ...(input.targetProjectId ? { targetProjectId: input.targetProjectId } : {}),
    };

    const countSubagents = (list: readonly { readonly subagents: readonly { readonly subagents: readonly unknown[] }[] }[]): number => {
      let count = 0;
      for (const s1 of list) {
        count += 1;
        for (const s2 of s1.subagents) {
          count += 1;
          count += s2.subagents.length;
        }
      }
      return count;
    };

    let remote: unknown;
    if (input.linkId) {
      if (!daemon.live.peerLinksStore) {
        throw new Error('mod-peer-links must be enabled to forward chunked handoff via peer link');
      }
      const transferId = `htx_${randomUUID().slice(0, 12)}`;
      const chunks: Array<{ readonly transferId: string; readonly index: number; readonly dataBase64: string }> = [];
      for (let i = 0; i < totalChunks; i += 1) {
        const slice = payloadBuf.subarray(i * chunkSize, (i + 1) * chunkSize);
        chunks.push({ transferId, index: i, dataBase64: slice.toString('base64') });
      }
      try {
        const forwarded = await daemon.live.peerLinksStore.forwardHandoffChunks(
          input.linkId,
          { ...initPayload, transferId },
          chunks,
          { transferId, sha256 },
          {
            bearerToken: trimmedBearer,
            initMethod: 'session.handoff.init',
            chunkMethod: 'session.handoff.chunk',
            commitMethod: 'session.handoff.commit',
            timeoutMs: answerTimeoutMs(chunkSize),
            commitTimeoutMs: answerTimeoutMs(payloadBuf.byteLength),
          },
        );
        remote = forwarded.commitResponse;
      } catch (err) {
        throw notHandedOver(err, err instanceof Error && err.name === 'PeerRpcError' && (err as PeerRpcError).method === 'session.handoff.commit');
      }
    } else if (input.targetUrl) {
      const dest = await resolveSafeServiceDestination(input.targetUrl, 'session handoff v2 target URL');
      const uploadUrl = new URL('/api/handoff/upload', dest.url);
      try {
        const resp = await pinnedHttpRequestAnyAddress(uploadUrl, dest.addresses, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${trimmedBearer}`,
            'x-handoff-sha256': sha256,
          },
          signal: AbortSignal.timeout(answerTimeoutMs(payloadBuf.byteLength)),
          body: payloadBuf.toString('utf8'),
        });
        const answer = await readBoundedJsonStrict(resp, 1024 * 1024, 'Session handoff v2 upload response').catch((err: unknown) => {
          if (resp.ok) throw err;
          return undefined;
        });
        if (!resp.ok) {
          const message = answer && typeof answer === 'object' && 'message' in answer ? answer.message : undefined;
          throw Object.assign(new Error(`The other computer answered with HTTP ${resp.status}.`), {
            name: 'PeerRpcError',
            status: resp.status,
            ...(typeof message === 'string' && message ? { remoteMessage: message } : {}),
          });
        }
        remote = answer;
      } catch (err) {
        throw notHandedOver(err, true);
      }
    } else {
      throw new Error('sendChunkedHandoffV2 requires linkId or targetUrl');
    }

    // Over a link the answer comes as the result of a call.
    const answered = remote && typeof remote === 'object' && 'result' in remote ? remote.result : remote;
    const remoteWarnings = answered && typeof answered === 'object' && 'warnings' in answered && Array.isArray(answered.warnings)
      ? answered.warnings.filter((w: unknown): w is string => typeof w === 'string' && w.trim().length > 0)
      : [];
    const combinedWarnings = [...new Set([...(envelope.warnings ?? []), ...remoteWarnings])];

    return {
      handoffId: envelope.bundle.handoffId,
      chunksSent: totalChunks,
      totalBytes: payloadBuf.byteLength,
      sha256,
      messageCount: envelope.bundle.messages.length,
      subagentCount: countSubagents(envelope.bundle.subagents),
      ...(combinedWarnings.length > 0 ? { warnings: combinedWarnings } : {}),
      remote,
    };
  };

  const registerRpcs = (ctx: ModuleContext): void => {
    ctx.registerRpc({
      method: 'session.handoff.init',
      riskClass: 'write',
      description: 'Initialize a chunked ThreadHandoff v2 transfer (64 MiB hard cap, SHA-256 verified, single step-up bound to init/commit)',
      inputSchema: z.object({
        transferId: z.string().trim().min(1).max(128).optional(),
        handoffId: z.string().trim().min(1).max(256),
        totalBytes: z.number().int().min(1).max(MAX_HANDOFF_V2_BYTES),
        totalChunks: z.number().int().min(1).max(1024),
        sha256: z.string().regex(SHA256_HEX_RE),
        targetProjectId: z.string().min(1).max(256).optional(),
      }),
      handler: async (p) => {
        const caller = requestPrincipalStorage.getStore();
        assertCanReceiveHandoff(caller);
        const nowMs = daemon.clockNow();
        pruneExpiredTransfers(nowMs);
        assertPeerByteQuota(caller, p.totalBytes, nowMs);

        const principalKey = caller ? toPrincipalKey(caller) : 'owner';
        if (pendingTransfers.size >= MAX_PENDING_HANDOFFS_TOTAL) {
          throw new Error('Too many concurrent handoff transfers in progress');
        }
        let ownPending = 0;
        for (const tx of pendingTransfers.values()) {
          if (tx.principalKey === principalKey) ownPending += 1;
        }
        if (ownPending >= MAX_PENDING_HANDOFFS_PER_PRINCIPAL) {
          throw new Error(`Principal "${principalKey}" reached max concurrent handoff transfers (${MAX_PENDING_HANDOFFS_PER_PRINCIPAL})`);
        }
        const transferId = p.transferId ?? `htx_${randomUUID().slice(0, 12)}`;
        if (pendingTransfers.has(transferId)) {
          throw new Error(`Handoff transfer "${transferId}" already exists`);
        }
        pendingTransfers.set(transferId, {
          transferId,
          handoffId: p.handoffId,
          principalKey,
          totalBytes: p.totalBytes,
          totalChunks: p.totalChunks,
          expectedSha256: p.sha256.toLowerCase(),
          ...(p.targetProjectId ? { targetProjectId: p.targetProjectId } : {}),
          createdAt: nowMs,
          expiresAt: nowMs + HANDOFF_TRANSFER_TTL_MS,
          chunks: new Map(),
          receivedBytes: 0,
        });
        return {
          ok: true,
          transferId,
          handoffId: p.handoffId,
          maxChunkBytes: MAX_HANDOFF_CHUNK_BYTES,
          expiresAt: nowMs + HANDOFF_TRANSFER_TTL_MS,
        };
      },
    });

    ctx.registerRpc({
      method: 'session.handoff.chunk',
      riskClass: 'write',
      description: 'Append a base64-encoded chunk to an initialized ThreadHandoff v2 transfer',
      inputSchema: z.object({
        transferId: z.string().trim().min(1).max(128),
        index: z.number().int().min(0).max(1023),
        dataBase64: z.string().min(1),
      }),
      handler: async (p) => {
        const caller = requestPrincipalStorage.getStore();
        assertCanReceiveHandoff(caller);
        const nowMs = daemon.clockNow();
        pruneExpiredTransfers(nowMs);
        const tx = pendingTransfers.get(p.transferId);
        if (!tx) {
          throw new Error(`Unknown or expired handoff transfer "${p.transferId}"`);
        }
        const principalKey = caller ? toPrincipalKey(caller) : 'owner';
        if (tx.principalKey !== principalKey) {
          throw new Error(`Forbidden: principal "${principalKey}" does not own handoff transfer "${p.transferId}"`);
        }
        if (p.index >= tx.totalChunks) {
          throw new Error(`Chunk index ${p.index} out of range (totalChunks=${tx.totalChunks})`);
        }
        const buf = Buffer.from(p.dataBase64, 'base64');
        if (buf.byteLength === 0 || buf.byteLength > MAX_HANDOFF_CHUNK_BYTES) {
          throw new Error(`Handoff chunk size ${buf.byteLength} bytes out of allowed bounds`);
        }
        if (!tx.chunks.has(p.index)) {
          if (tx.receivedBytes + buf.byteLength > tx.totalBytes || tx.receivedBytes + buf.byteLength > MAX_HANDOFF_V2_BYTES) {
            pendingTransfers.delete(p.transferId);
            throw new Error('Handoff transfer byte count exceeded declared totalBytes / 64 MiB cap');
          }
          tx.chunks.set(p.index, buf);
          tx.receivedBytes += buf.byteLength;
        }
        return {
          ok: true,
          transferId: tx.transferId,
          receivedChunks: tx.chunks.size,
          totalChunks: tx.totalChunks,
          receivedBytes: tx.receivedBytes,
        };
      },
    });

    ctx.registerRpc({
      method: 'session.handoff.commit',
      riskClass: 'write',
      description: 'Verify SHA-256 and atomically commit a chunked ThreadHandoff v2 transfer with unconditional untrusted arrival fencing',
      inputSchema: z.object({
        transferId: z.string().trim().min(1).max(128),
        sha256: z.string().regex(SHA256_HEX_RE).optional(),
      }),
      handler: async (p) => {
        const caller = requestPrincipalStorage.getStore();
        assertCanReceiveHandoff(caller);
        const nowMs = daemon.clockNow();
        pruneExpiredTransfers(nowMs);
        const tx = pendingTransfers.get(p.transferId);
        if (!tx) {
          throw new Error(`Unknown or expired handoff transfer "${p.transferId}"`);
        }
        const principalKey = caller ? toPrincipalKey(caller) : 'owner';
        if (tx.principalKey !== principalKey) {
          throw new Error(`Forbidden: principal "${principalKey}" does not own handoff transfer "${p.transferId}"`);
        }
        pendingTransfers.delete(p.transferId);
        if (p.sha256 && p.sha256.toLowerCase() !== tx.expectedSha256) {
          throw new Error('Handoff commit SHA-256 does not match init SHA-256');
        }
        if (tx.chunks.size !== tx.totalChunks) {
          throw new Error(`Incomplete handoff transfer: received ${tx.chunks.size}/${tx.totalChunks} chunks`);
        }
        const ordered: Buffer[] = [];
        for (let i = 0; i < tx.totalChunks; i += 1) {
          const part = tx.chunks.get(i);
          if (!part) throw new Error(`Missing handoff chunk index ${i}`);
          ordered.push(part);
        }
        const combined = Buffer.concat(ordered);
        if (combined.byteLength !== tx.totalBytes || combined.byteLength > MAX_HANDOFF_V2_BYTES) {
          throw new Error(`Reassembled handoff byte length mismatch (${combined.byteLength} !== ${tx.totalBytes})`);
        }
        const actualSha256 = sha256Hex(combined);
        if (actualSha256 !== tx.expectedSha256) {
          throw new Error(`Handoff SHA-256 verification failed: expected ${tx.expectedSha256}, got ${actualSha256}`);
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(combined.toString('utf8'));
        } catch {
          throw new Error('Reassembled handoff v2 payload is not valid JSON');
        }
        const envelopeObj =
          parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : null;
        if (!envelopeObj) {
          throw new Error('Reassembled handoff v2 payload must be a JSON object');
        }
        const normalizedEnvelope: unknown =
          'bundle' in envelopeObj
            ? {
                ...envelopeObj,
                ...(tx.targetProjectId && !envelopeObj['targetProjectId'] ? { targetProjectId: tx.targetProjectId } : {}),
              }
            : {
                bundle: envelopeObj,
                ...(tx.targetProjectId ? { targetProjectId: tx.targetProjectId } : {}),
              };
        return commitHandoffV2Envelope(normalizedEnvelope as HandoffEnvelopeV2, caller);
      },
    });
  };

  const handleHandoffUpload: DaemonHandoffV2Service['handleHandoffUpload'] = async (req, httpCtx, helpers) => {
    const { url, allowedCorsOrigin, withCors, isAllowedForRequest, classifyRequestTransport, evaluateHttpRouteStepUp } = helpers;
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
    if (!authRes) {
      return withCors(Response.json({ ok: false, code: 'UNAUTHORIZED', message: 'Unauthorized' }, { status: 401 }));
    }
    if (!isAllowedForRequest(authRes.viaCookie)) {
      return withCors(Response.json({ ok: false, code: 'FORBIDDEN_ORIGIN', message: 'Disallowed Origin' }, { status: 403 }));
    }
    const badRelayCode = daemon.auth.rejectInvalidPresentedRelayCode(req.headers);
    if (badRelayCode) return withCors(badRelayCode);

    try {
      assertCanReceiveHandoff(authRes.principal);
    } catch (err) {
      return withCors(
        Response.json(
          { ok: false, code: 'FORBIDDEN', message: err instanceof Error ? err.message : 'Forbidden' },
          { status: 403 },
        ),
      );
    }

    let liveAuth: ResolvedRequestAuth = authRes;
    const recheckAuthContinuity = async (): Promise<Response | null> => {
      if (req.signal.aborted) {
        return withCors(new Response('Client Closed Request', { status: 499 }));
      }
      if (daemon.live.daemonStopped || daemon.sink.isClosed()) {
        return withCors(new Response('Service Unavailable', { status: 503 }));
      }
      const rechecked = needsAsyncCfAuth ? await daemon.auth.resolveRequestAuthAsync(req) : daemon.auth.resolveRequestAuth(req);
      if (!daemon.auth.isSameAuthContinuity(liveAuth, rechecked)) {
        return withCors(Response.json({ ok: false, code: 'UNAUTHORIZED', message: 'Unauthorized' }, { status: 401 }));
      }
      const postBadRelay = daemon.auth.rejectInvalidPresentedRelayCode(req.headers, { recordLastSeen: false });
      if (postBadRelay) return withCors(postBadRelay);
      liveAuth = rechecked;
      try {
        assertCanReceiveHandoff(liveAuth.principal);
      } catch (err) {
        return withCors(
          Response.json(
            { ok: false, code: 'FORBIDDEN', message: err instanceof Error ? err.message : 'Forbidden' },
            { status: 403 },
          ),
        );
      }
      return null;
    };

    const reqTransport = classifyRequestTransport(liveAuth);
    const reqIsRelayed = isRelayedHttpRequest(req.headers, reqTransport);
    if (reqIsRelayed && relayStepUpVerifiedStorage.getStore() !== true) {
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

    let rawBytes: Buffer;
    try {
      rawBytes = await readBoundedRequestBytes(req, MAX_HANDOFF_V2_BYTES);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        return withCors(
          Response.json(
            { ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'Handoff upload exceeds 64 MiB hard cap' },
            { status: 413 },
          ),
        );
      }
      if (req.signal.aborted) {
        return withCors(new Response('Client Closed Request', { status: 499 }));
      }
      return withCors(
        Response.json(
          { ok: false, code: 'INVALID_BODY', message: 'Failed to read handoff upload body' },
          { status: 400 },
        ),
      );
    }
    const postBodyErr = await recheckAuthContinuity();
    if (postBodyErr) return postBodyErr;
    if (rawBytes.byteLength === 0 || rawBytes.byteLength > MAX_HANDOFF_V2_BYTES) {
      return withCors(
        Response.json(
          { ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'Handoff upload body is empty or exceeds 64 MiB hard cap' },
          { status: rawBytes.byteLength > MAX_HANDOFF_V2_BYTES ? 413 : 400 },
        ),
      );
    }

    try {
      assertPeerByteQuota(liveAuth.principal, rawBytes.byteLength, daemon.clockNow());
    } catch (err) {
      return withCors(
        Response.json(
          { ok: false, code: 'RATE_LIMITED', message: err instanceof Error ? err.message : 'Peer quota exceeded' },
          { status: 429 },
        ),
      );
    }

    const expectedSha = req.headers.get('x-handoff-sha256')?.trim().toLowerCase();
    if (expectedSha) {
      if (!SHA256_HEX_RE.test(expectedSha)) {
        return withCors(
          Response.json({ ok: false, code: 'INVALID_SHA256', message: 'Invalid X-Handoff-Sha256 header' }, { status: 400 }),
        );
      }
      const actualSha = sha256Hex(rawBytes);
      if (actualSha !== expectedSha) {
        return withCors(
          Response.json(
            { ok: false, code: 'SHA256_MISMATCH', message: `SHA-256 mismatch: expected ${expectedSha}, got ${actualSha}` },
            { status: 400 },
          ),
        );
      }
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBytes.toString('utf8'));
    } catch {
      return withCors(
        Response.json({ ok: false, code: 'INVALID_JSON', message: 'Handoff upload body must be valid JSON' }, { status: 400 }),
      );
    }
    const obj = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
    if (!obj) {
      return withCors(
        Response.json({ ok: false, code: 'INVALID_PAYLOAD', message: 'Handoff upload body must be a JSON object' }, { status: 400 }),
      );
    }

    try {
      const normalized = 'bundle' in obj ? obj : { bundle: obj };
      const committed = await requestPrincipalStorage.run(liveAuth.principal, () =>
        commitHandoffV2Envelope(normalized as HandoffEnvelopeV2, liveAuth.principal),
      );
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
      return withCors(
        Response.json(
          { ok: false, code: 'HANDOFF_IMPORT_FAILED', message: safeMsg },
          { status: 400, headers: { 'cache-control': 'no-store', ...securityHeaders() } },
        ),
      );
    }
  };

  return {
    waiting: createHandoffWaiting(daemon),
    registerRpcs,
    exportBundleV2,
    sendChunkedHandoffV2,
    handleHandoffUpload,
  };
}
