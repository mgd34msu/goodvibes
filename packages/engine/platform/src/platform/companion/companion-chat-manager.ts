/**
 * companion-chat-manager.ts
 *
 * Disk-backed manager for companion-app chat-mode sessions.
 *
 * Design:
 * - Each session has a transcript (what clients read) and a model-facing
 *   history (a ConversationManager). Either can be absent from memory: an idle
 *   or closed chat keeps only its summary, the transcript is read from disk
 *   when the chat is opened, and the history is rebuilt from the transcript on
 *   the next send (companion-chat-history.ts).
 * - Sessions survive daemon restart via CompanionChatPersistence: a summary
 *   document per chat and an append-only transcript, so a save is one small
 *   write whatever the chat's length.
 * - Inbound messages are bounded by how many wait to be answered, per chat and
 *   per client, via CompanionChatRateLimiter (no clock: 10 waiting per chat,
 *   30 per client across chats by default, configurable).
 * - When a user message is posted, the manager appends it to the transcript
 *   and runs a turn through the one turn loop (core/turn-loop.ts). Each turn
 *   runs in its own untrusted-content scope, so what one chat reads and when
 *   its owner speaks never move another session's exposure window.
 * - Streaming chunks are fanned out via ControlPlaneGateway.publishEvent
 *   with a per-session clientId filter, so they only reach the subscribers
 *   of that specific session, never the global TUI event feed.
 * - Idleness never closes a chat; only a person (or the integration that
 *   owns it) does, and a closed chat can be reopened.
 *
 * Internal responsibilities are split across sibling modules:
 * - companion-chat-manager-state.ts: shared types, constants, pure guards/refusals
 * - companion-chat-session-store.ts: session map, message ownership, persistence, GC
 * - companion-chat-turn-runner.ts: turn scheduling, streaming, tools, failover, errors
 * - companion-chat-messaging.ts: message ingestion, steering, queue, attachments, lineage
 */

import { randomUUID } from 'node:crypto';
import { resolve as resolvePath } from 'node:path';
import { captureOwnedJson } from '../gate/judgment-input.js';
import { summarizeError } from '../utils/error-display.js';
import { logger } from '../utils/logger.js';
import type { CompanionPostMessageOptions } from './companion-chat-turn-control.js';
import type {
  BranchSwitchCompanionChatOutput,
  CancelCompanionChatTurnInput,
  CancelCompanionChatTurnOutput,
  CompanionChatMessage,
  CompanionChatMessageAttachmentInput,
  CompanionChatMessagePage,
  CompanionChatSession,
  CompanionChatTurnEvent,
  CreateCompanionChatSessionInput,
  EditCompanionChatMessageInput,
  EditCompanionChatMessageOutput,
  RegenerateCompanionChatMessageInput,
  RegenerateCompanionChatMessageOutput,
  RemoveCompanionChatAttachmentOutput,
  ReopenCompanionChatSessionOutput,
  SteerCompanionChatMessageOutput,
  UpdateCompanionChatSessionInput,
} from './companion-chat-types.js';
import type { CompanionSessionBrokerBridge } from './companion-chat-broker-bridge.js';
import { CompanionBrokerSync } from './companion-chat-broker-sync.js';
import {
  DEFAULT_MESSAGE_PAGE,
  GC_INTERVAL_MS,
  MAX_MESSAGE_PAGE,
  assertCompleteProviderModelRoute,
  chatClosedRefusal,
  parseSessionListCursor,
  prepareSessionPatch,
  type CompanionChatManagerConfig,
  type CompanionChatReplyResult,
  type InternalSession,
} from './companion-chat-manager-state.js';
import {
  HostedHarnessPausedError,
  assertProviderCompatibleWithHarness,
  isHarnessPaused,
  resolveHarnessForProvider,
  type HostedHarnessSelectionId,
} from '../harnesses/index.js';
import { CompanionChatSessionStore } from './companion-chat-session-store.js';
import { CompanionChatTurnRunner } from './companion-chat-turn-runner.js';
import { CompanionChatMessaging } from './companion-chat-messaging.js';
import type { HookDispatcherFire } from '../hooks/dispatch-helpers.js';

export type {
  CompanionLLMProvider,
  CompanionProviderChunk,
  CompanionProviderMessage,
} from './companion-chat-turn-control.js';

export type { CompanionChatArtifactStore } from './companion-chat-attachments.js';

export type {
  CompanionChatEventPublisher,
  CompanionChatManagerConfig,
  CompanionChatReplyResult,
  CompanionTurnEnvironment,
} from './companion-chat-manager-state.js';

export {
  COMPANION_MAX_TOOL_ROUNDS,
  companionChatContentScope,
  parseSessionListCursor,
} from './companion-chat-manager-state.js';

// ---------------------------------------------------------------------------
// CompanionChatManager
// ---------------------------------------------------------------------------

export class CompanionChatManager {
  private readonly store: CompanionChatSessionStore;
  private readonly turnRunner: CompanionChatTurnRunner;
  private readonly messaging: CompanionChatMessaging;
  private readonly sessionBroker: CompanionSessionBrokerBridge | null;
  private readonly failoverRegistry?: CompanionChatManagerConfig['failoverRegistry'];
  private readonly configManager?: CompanionChatManagerConfig['configManager'];
  /** Live mirror of sessions into the shared broker store. */
  private readonly _brokerSync: CompanionBrokerSync;
  private gcTimer: ReturnType<typeof setInterval> | null = null;
  /** Tracks whether the async init() has completed. */
  private initCompleted = false;
  private closing: Promise<void> | undefined;
  /** Per-session serialization chain for concurrent harness selection writes. */
  private readonly harnessSelectionWrites = new Map<string, Promise<unknown>>();

  constructor(config: CompanionChatManagerConfig) {
    this.store = new CompanionChatSessionStore(config);
    this.sessionBroker = config.sessionBroker ?? null;
    this.failoverRegistry = config.failoverRegistry;
    this.configManager = config.configManager;
    this._brokerSync = new CompanionBrokerSync(this.sessionBroker);
    this.turnRunner = new CompanionChatTurnRunner({
      store: this.store,
      provider: config.provider,
      modelReadsImages: config.modelReadsImages,
      failoverRegistry: config.failoverRegistry,
      toolRegistry: config.toolRegistry ?? null,
      turnEnvironment: config.turnEnvironment,
      automaticProject: config.automaticProject,
      permissionManager: config.permissionManager ?? null,
      hostedHarnesses: config.hostedHarnesses,
      requestApproval: config.requestApproval,
      userRuleStore: config.userRuleStore,
      workingDirectory: config.workingDirectory,
      hookDispatcher: config.hookDispatcher ?? null,
      runtimeBus: config.runtimeBus ?? null,
      configManager: config.configManager,
      moveSessionToProject: (sessionId, project) => this.moveSessionToProject(sessionId, project),
    });
    this.messaging = new CompanionChatMessaging({
      store: this.store,
      turnRunner: this.turnRunner,
      hookDispatcher: config.hookDispatcher ?? null,
      resolveDefaultRoute: config.resolveDefaultRoute,
      rateLimiter: config.rateLimiter,
    });

    const gcIntervalMs = config.gcIntervalMs ?? GC_INTERVAL_MS;
    this.gcTimer = setInterval(() => {
      this._gcSweep();
    }, gcIntervalMs);
    // Don't block node process on this timer
    this.gcTimer.unref?.();
  }

  // ---------------------------------------------------------------------------
  // Async initialisation, load persisted sessions from disk
  // ---------------------------------------------------------------------------

  /**
   * Load the summaries of sessions persisted by a previous daemon run. Their
   * transcripts are read when each chat is first opened.
   * Should be called once after construction before accepting requests.
   * Safe to call multiple times (idempotent after first call).
   */
  async init(): Promise<void> {
    if (this.initCompleted || !this.store.persistence) {
      this.initCompleted = true;
      return;
    }

    const metas = this.store.persistence.loadIndex();
    const rejected = this.store.persistence.rejectedOnLoad();
    if (rejected.length > 0) {
      // Set-aside chats are not in the list; say so at startup so a missing chat is explained.
      logger.warn('[companion-chat] saved chats could not be loaded and were set aside', {
        rejected: rejected.length,
        rejectedFiles: rejected.map((entry) => `${entry.file}: ${entry.reason}`),
      });
    }
    for (const meta of metas) {
      const session: InternalSession = {
        meta,
        messages: null,
        conversation: null,
        abortController: new AbortController(),
        lastActivityAt: meta.updatedAt,
      };
      this.store.sessions.set(meta.id, session);
      // A transcript written after its summary (the daemon stopped before the
      // summary caught up): its count and time are read from the transcript now.
      if (this.store.persistence.summaryBehindTranscript(meta.id)) {
        this.store.transcript(session);
        session.lastActivityAt = session.meta.updatedAt;
      }
    }

    this.initCompleted = true;
  }

  // ---------------------------------------------------------------------------
  // Session lifecycle
  // ---------------------------------------------------------------------------

  createSession(input: CreateCompanionChatSessionInput = {}): CompanionChatSession {
    this.store.assertAvailable();
    assertCompleteProviderModelRoute(input);
    this.store.assertEffortPublication(input.reasoningEffort);
    const id = randomUUID();
    const now = Date.now();
    const meta: CompanionChatSession = {
      id,
      kind: 'companion-chat',
      title: input.title ?? 'Chat',
      model: input.model ?? null,
      provider: input.provider ?? null,
      ...(input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort }),
      systemPrompt: input.systemPrompt ?? null,
      ...(input.project ? { project: resolvePath(input.project) } : {}),
      ...(input.createdBy ? { createdBy: input.createdBy } : {}),
      ...(input.createdBy && input.maker ? { maker: input.maker } : {}),
      status: 'active',
      createdAt: now,
      updatedAt: now,
      closedAt: null,
      messageCount: 0,
    };

    const session: InternalSession = {
      meta,
      conversation: null,
      messages: [],
      abortController: new AbortController(),
      lastActivityAt: now,
    };
    // Saved before it exists anywhere else: a chat whose summary could not be
    // written is refused rather than lost at the next restart.
    this.store.saveForRequest(session, [], meta);
    this.store.sessions.set(id, session);
    // Live spine: mirror the new session into the shared broker at write time so
    // /api/sessions reflects it same-process (no restart). Best-effort.
    this._brokerSync.track(meta.id, () => this._brokerSync.registerSession(meta));

    return meta;
  }

  getSession(sessionId: string): CompanionChatSession | null {
    if (this.store.disposed) return null;
    return this.store.sessions.get(sessionId)?.meta ?? null;
  }

  /** Whether a turn is currently active or being prepared on this chat session. */
  isTurnInFlight(sessionId: string): boolean {
    const session = this.store.sessions.get(sessionId);
    if (!session) return false;
    return Boolean(session.activeTurn || session.preparingTurns || session.acceptingSends);
  }

  /** Active execution harness for a companion chat session (honors session pin, `provider.harnesses`, and `provider.harness`). */
  getHarness(sessionId: string): HostedHarnessSelectionId | null {
    if (this.store.disposed) return null;
    const session = this.store.sessions.get(sessionId);
    if (!session) return null;
    if (session.meta.harness !== undefined) {
      return isHarnessPaused(session.meta.harness) ? 'native' : session.meta.harness;
    }
    try {
      const route = this.readActiveModelRoute(session.meta);
      const providerHarnesses = this.configManager?.get('provider.harnesses') as import('../harnesses/index.js').ProviderHarnessRoutingMap | undefined;
      const legacySessionHarness = this.configManager?.get('provider.harness') as HostedHarnessSelectionId | undefined;
      return resolveHarnessForProvider({
        ...(providerHarnesses !== undefined ? { providerHarnesses } : {}),
        ...(legacySessionHarness !== undefined ? { legacySessionHarness } : {}),
        ...(route.provider !== undefined ? { provider: route.provider } : {}),
        ...(route.model !== undefined ? { model: route.model } : {}),
      });
    } catch {
      return 'native';
    }
  }

  /**
   * Select or clear the hosted CLI harness for a companion chat session,
   * serialized per session, refusing active turns (409 SESSION_BUSY) and
   * closed sessions (409 SESSION_CLOSED), and persisting to disk.
   */
  async setHarness(sessionId: string, harness: HostedHarnessSelectionId): Promise<CompanionChatSession> {
    const previous = this.harnessSelectionWrites.get(sessionId) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(async () => {
      this.store.assertAvailable();
      const session = this.store.sessions.get(sessionId);
      if (!session) {
        throw Object.assign(new Error(`Session not found: ${sessionId}`), { code: 'SESSION_NOT_FOUND', status: 404 });
      }
      if (session.meta.status === 'closed') {
        throw chatClosedRefusal('This chat is closed and cannot change its execution harness.');
      }
      if (this.isTurnInFlight(sessionId)) {
        throw Object.assign(
          new Error('Cannot change execution harness while a reply is in flight. Wait for the turn to finish or cancel it first.'),
          { code: 'SESSION_BUSY', status: 409 },
        );
      }
      if (harness !== 'native') {
        if (isHarnessPaused(harness)) {
          throw new HostedHarnessPausedError('antigravity');
        }
        const activeRoute = this.readActiveModelRoute(session.meta);
        if (activeRoute.provider || activeRoute.model) {
          assertProviderCompatibleWithHarness(harness, activeRoute.provider, activeRoute.model);
        }
      }
      if (session.harnessSession && (harness === 'native' || session.harnessSessionId !== harness)) {
        const oldHarness = session.harnessSession;
        session.harnessSession = null;
        session.harnessSessionId = null;
        session.harnessSessionModel = undefined;
        await oldHarness.stop().catch(() => {});
      }
      this.store.assertAvailable();
      const current = this.store.sessions.get(sessionId);
      if (!current) {
        throw Object.assign(new Error(`Session not found: ${sessionId}`), { code: 'SESSION_NOT_FOUND', status: 404 });
      }
      if (current.meta.status === 'closed') {
        throw chatClosedRefusal('This chat is closed and cannot change its execution harness.');
      }
      if (this.isTurnInFlight(sessionId)) {
        throw Object.assign(
          new Error('Cannot change execution harness while a reply is in flight. Wait for the turn to finish or cancel it first.'),
          { code: 'SESSION_BUSY', status: 409 },
        );
      }
      if (harness !== 'native') {
        const latestRoute = this.readActiveModelRoute(current.meta);
        if (latestRoute.provider || latestRoute.model) {
          assertProviderCompatibleWithHarness(harness, latestRoute.provider, latestRoute.model);
        }
      }
      const updated: CompanionChatSession = { ...current.meta, harness, updatedAt: Date.now() };
      this.store.saveForRequest(current, [], updated);
      current.meta = updated;
      return updated;
    });
    this.harnessSelectionWrites.set(sessionId, run);
    try {
      return await run;
    } finally {
      if (this.harnessSelectionWrites.get(sessionId) === run) {
        this.harnessSelectionWrites.delete(sessionId);
      }
    }
  }

  /**
   * Chats newest first (by `updatedAt`, then id), one page of `limit` (default 100).
   * `cursor` is a `nextCursor` this list returned: the page starts after that chat,
   * so every chat is reachable however many there are. A chat updated between two
   * reads moves to the top and is read there, not twice in the older pages.
   */
  listSessions(input: {
    readonly includeClosed?: boolean | undefined;
    readonly limit?: number | undefined;
    readonly cursor?: string | undefined;
    /** Only the chats this keeps, before the page is cut and the totals counted (a caller's reach: caller-reach.ts). */
    readonly keep?: ((chat: CompanionChatSession) => boolean) | undefined;
  } = {}): {
    readonly sessions: readonly CompanionChatSession[];
    readonly totals: { readonly sessions: number; readonly active: number; readonly closed: number };
    readonly hasMore: boolean;
    readonly nextCursor?: string | undefined;
  } {
    const keep = input.keep;
    const all = [...this.store.sessions.values()].map((session) => session.meta).filter((chat) => !keep || keep(chat));
    const active = all.filter((session) => session.status === 'active').length;
    const closed = all.length - active;
    const limit = typeof input.limit === 'number' && Number.isFinite(input.limit)
      ? Math.max(0, Math.floor(input.limit))
      : 100;
    const after = parseSessionListCursor(input.cursor);
    if (after === null) throw new Error(`"${input.cursor}" is not a chat list cursor; pass back a nextCursor this list returned.`);
    const ordered = all
      .filter((session) => input.includeClosed || session.status !== 'closed')
      .filter((session) => !after || session.updatedAt < after.updatedAt || (session.updatedAt === after.updatedAt && session.id > after.id))
      .sort((left, right) => right.updatedAt - left.updatedAt || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
    const sessions = ordered.slice(0, limit);
    const last = sessions[sessions.length - 1];
    const hasMore = ordered.length > sessions.length && last !== undefined;
    return {
      sessions,
      totals: {
        sessions: all.length,
        active,
        closed,
      },
      hasMore,
      ...(hasMore ? { nextCursor: `${last.updatedAt}:${last.id}` } : {}),
    };
  }

  getMessages(sessionId: string): CompanionChatMessage[] {
    // Headers belong to the manager. A caller may rearrange its view, never the transcript.
    const session = this.store.sessions.get(sessionId);
    return session ? [...this.store.transcript(session)] : [];
  }

  /**
   * One page of a chat's transcript, oldest first: the `limit` messages
   * (default 100, at most 1000) before `before`, or the latest ones without it.
   */
  getMessagePage(sessionId: string, input: { readonly before?: string | undefined; readonly limit?: number | undefined } = {}): CompanionChatMessagePage {
    const session = this.store.sessions.get(sessionId);
    const all = session ? this.store.transcript(session) : [];
    const limit = Math.min(MAX_MESSAGE_PAGE, Math.max(1, Math.floor(input.limit ?? DEFAULT_MESSAGE_PAGE)));
    let end = all.length;
    if (input.before !== undefined) {
      const index = all.findIndex((message) => message.id === input.before);
      if (index === -1) {
        throw Object.assign(new Error(`Message not found: ${input.before}`), { code: 'MESSAGE_NOT_FOUND', status: 404 });
      }
      end = index;
    }
    const start = Math.max(0, end - limit);
    const messages = all.slice(start, end);
    return {
      messages,
      total: all.length,
      more: start > 0,
      ...(start > 0 && messages[0] ? { nextBefore: messages[0].id } : {}),
    };
  }

  /** Borrow one immutable header for a live source check without copying the transcript. */
  getMessage(sessionId: string, messageId: string): CompanionChatMessage | undefined {
    const session = this.store.sessions.get(sessionId);
    return session ? this.store.transcript(session).find((message) => message.id === messageId) : undefined;
  }

  updateSession(
    sessionId: string,
    input: UpdateCompanionChatSessionInput,
  ): CompanionChatSession {
    const session = this.store.requireOpenSession(sessionId);
    const admitted = captureOwnedJson(input) as UpdateCompanionChatSessionInput;
    const patch = prepareSessionPatch(session, admitted, (effort) => this.store.assertEffortPublication(effort));
    const updated: CompanionChatSession = { ...session.meta, ...patch };
    // Saved before the change takes effect: a refused save leaves the chat as it was.
    this.store.saveForRequest(session, [], updated);
    session.meta = updated;
    // Heartbeat the broker record (advances participant.lastSeenAt). The broker
    // keeps the title it was first registered with; its reads take the current
    // title and message count from this manager (SharedSessionBroker.setExternalFacts).
    this._brokerSync.track(updated.id, () => this._brokerSync.registerSession(updated));
    return updated;
  }

  /**
   * The chat moves to another project (a channel's "Project for this channel" changed), keeping its history: its next
   * turn works in `project` (its tools, tool servers, hooks and checkpoints there); undefined, no project. A turn already
   * running finishes where it started. Saved before it takes effect.
   */
  moveSessionToProject(sessionId: string, project: string | undefined): CompanionChatSession {
    const session = this.store.requireOpenSession(sessionId);
    const resolved = project ? resolvePath(project) : undefined;
    if ((session.meta.project ?? undefined) === resolved) return session.meta;
    const { project: _left, ...rest } = session.meta;
    const updated: CompanionChatSession = { ...rest, ...(resolved ? { project: resolved } : {}), updatedAt: Date.now() };
    this.store.saveForRequest(session, [], updated);
    session.meta = updated;
    if (session.harnessSession && !this.isTurnInFlight(sessionId)) {
      const harness = session.harnessSession;
      session.harnessSession = null;
      session.harnessSessionId = null;
      session.harnessSessionModel = undefined;
      void harness.stop().catch(() => {});
    }
    this._brokerSync.track(updated.id, () => this._brokerSync.registerSession(updated));
    return updated;
  }

  /** The HTTP form of {@link updateSession}: the change is saved before it is acknowledged. */
  async updateSessionPersisted(sessionId: string, input: UpdateCompanionChatSessionInput): Promise<CompanionChatSession> {
    return this.updateSession(sessionId, input);
  }

  /**
   * A reader opened a stream on the session. Events are published to every
   * stream of the session by prefix, not to one remembered client id: a second
   * reader would otherwise displace the first, and a closed last reader would
   * leave the survivor with a stale id and no events.
   */
  registerSubscriber(sessionId: string, _clientId: string): void {
    const session = this.store.sessions.get(sessionId);
    if (session) {
      session.lastActivityAt = Date.now();
    }
  }

  /**
   * Close a session cleanly (a person's or its integration's decision). Aborts
   * any in-flight turn. Returns the session snapshot, or null if not found. A
   * closed chat can be reopened with {@link reopenSession}.
   */
  closeSession(sessionId: string): CompanionChatSession | null {
    this.store.assertAvailable();
    const session = this.store.sessions.get(sessionId);
    if (!session) return null;
    if (session.meta.status === 'closed') return session.meta;

    const now = Date.now();
    const updated: CompanionChatSession = { ...session.meta, status: 'closed', closedAt: now, updatedAt: now };
    this.store.saveForRequest(session, [], updated);
    session.abortController.abort();
    if (session.harnessSession) {
      const harness = session.harnessSession;
      session.harnessSession = null;
      session.harnessSessionId = null;
      session.harnessSessionModel = undefined;
      void harness.stop().catch(() => {});
    }
    session.meta = updated;
    this.store.abandonQueuedTurns(session, 'This chat was closed before this queued message was answered.');
    // Live spine: flip the shared broker record to closed at write time.
    this._brokerSync.track(sessionId, () => this._brokerSync.closeSession(sessionId));

    return updated;
  }

  /**
   * Open a closed chat again (`companion.chat.sessions.reopen`). The model's
   * history is rebuilt from the transcript on the next send. Reopening an open
   * chat changes nothing and says so.
   */
  reopenSession(sessionId: string): ReopenCompanionChatSessionOutput {
    this.store.assertAvailable();
    const session = this.store.sessions.get(sessionId);
    if (!session) {
      throw Object.assign(new Error(`Session not found: ${sessionId}`), { code: 'SESSION_NOT_FOUND', status: 404 });
    }
    if (session.meta.status !== 'closed') return { sessionId, status: session.meta.status, reopened: false };
    const updated: CompanionChatSession = { ...session.meta, status: 'active', closedAt: null, updatedAt: Date.now() };
    this.store.saveForRequest(session, [], updated);
    session.meta = updated;
    session.abortController = new AbortController();
    session.conversation = null;
    session.lastActivityAt = updated.updatedAt;
    const broker = this.sessionBroker;
    if (broker) {
      this._brokerSync.track(sessionId, async () => {
        try {
          await broker.register({
            sessionId,
            kind: 'companion-chat',
            project: updated.project ?? 'unknown',
            title: updated.title,
            participant: { surfaceKind: 'companion', surfaceId: sessionId, lastSeenAt: Date.now() },
            reopen: true,
          });
        } catch (error) {
          logger.warn('[companion-chat] broker reopen failed', { sessionId, error: summarizeError(error) });
        }
      });
    }
    return { sessionId, status: 'active', reopened: true };
  }

  /**
   * Permanently delete a session (see CHANGELOG 1.0.0: `delete` is now a genuine removal,
   * distinct from `closeSession` above). Aborts any in-flight turn, removes
   * the on-disk files, and drops the in-memory entry, reusing
   * {@link CompanionChatSessionStore.hardRemove}, the SAME primitive the GC
   * 'delete-persistent' sweep action uses, so there is exactly one removal code path.
   *
   * Requires the session to already be closed: deleting a still-active
   * session throws `{ code: 'SESSION_ACTIVE', status: 409 }` (the caller must
   * close it first, mirroring the SESSION_CLOSED-throw convention elsewhere
   * in this file). An unknown OR already-deleted id throws
   * `{ code: 'SESSION_NOT_FOUND', status: 404 }`, delete is not a 200-noop.
   */
  async deleteSession(sessionId: string): Promise<{ readonly sessionId: string; readonly deleted: true }> {
    this.store.assertAvailable();
    const session = this.store.sessions.get(sessionId);
    if (!session) {
      throw Object.assign(new Error(`Session not found: ${sessionId}`), { code: 'SESSION_NOT_FOUND', status: 404 });
    }
    if (session.meta.status !== 'closed') {
      throw Object.assign(new Error('Session is active, close it, then delete.'), { code: 'SESSION_ACTIVE', status: 409 });
    }

    session.abortController.abort();
    this.harnessSelectionWrites.delete(sessionId);
    await this.store.hardRemove(sessionId);
    // Live spine: drop the mirrored shared broker record entirely (not just closed).
    this._brokerSync.track(sessionId, () => this._brokerSync.deleteSession(sessionId));

    return { sessionId, deleted: true };
  }

  private readActiveModelRoute(
    sessionMeta?: CompanionChatSession,
  ): { readonly provider?: string | undefined; readonly model?: string | undefined } {
    let provider: string | undefined =
      typeof sessionMeta?.provider === 'string' && sessionMeta.provider.trim()
        ? sessionMeta.provider.trim()
        : undefined;
    let model: string | undefined =
      typeof sessionMeta?.model === 'string' && sessionMeta.model.trim()
        ? sessionMeta.model.trim()
        : undefined;
    if (!provider || !model) {
      try {
        const current = this.failoverRegistry?.getCurrentModel?.();
        if (current) {
          if (!provider) provider = current.provider;
          if (!model) model = current.registryKey;
        }
      } catch {
        // Fall back to config when no registry model is active.
      }
    }
    if (!model) {
      const configuredModel = this.configManager?.get('provider.model');
      if (typeof configuredModel === 'string' && configuredModel.trim()) model = configuredModel.trim();
    }
    return {
      ...(provider !== undefined ? { provider } : {}),
      ...(model !== undefined ? { model } : {}),
    };
  }

  dispose(): void {
    void this.close().catch((error) => logger.warn('[companion-chat] close failed', { error: summarizeError(error) }));
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    const completion = Promise.withResolvers<void>();
    this.closing = completion.promise;
    // Reserve the one close operation before synchronous abort listeners can reenter.
    void this.closing.catch(() => {});
    this.store.disposed = true;
    if (this.gcTimer) { clearInterval(this.gcTimer); this.gcTimer = null; }
    for (const session of this.store.sessions.values()) {
      session.abortController.abort();
      this.store.abandonQueuedTurns(session, 'The companion chat service shut down before this queued message was answered.');
    }
    void (async () => {
      while (this.store.activeWork.size) await Promise.allSettled([...this.store.activeWork]);
      const harnessStops: Promise<void>[] = [];
      for (const session of this.store.sessions.values()) {
        if (session.harnessSession) {
          const harness = session.harnessSession;
          session.harnessSession = null;
          session.harnessSessionId = null;
          session.harnessSessionModel = undefined;
          harnessStops.push(harness.stop().catch(() => {}));
        }
      }
      if (harnessStops.length > 0) await Promise.allSettled(harnessStops);
      this.harnessSelectionWrites.clear();
      await this._brokerSync.flush();
      // One last attempt for changes whose save failed earlier; what still fails is reported.
      const owes = (session: InternalSession): boolean => Boolean(session.unsaved?.size || session.metaUnsaved);
      // The summaries whose count and time are behind their transcripts are written once here, not per message.
      for (const session of this.store.sessions.values()) if (owes(session) || session.countBehind) this.store.saveInBackground(session, [], Boolean(session.countBehind));
      const stillUnsaved = [...this.store.sessions.values()].filter(owes).length;
      try { await this.store.persistence?.flush(); } finally { this.store.persistence?.close(); }
      this.store.sessions.clear();
      if (stillUnsaved) throw new Error(`Companion chat changes were not saved for ${stillUnsaved} chat(s)`);
    })().then(completion.resolve, completion.reject);
    return this.closing;
  }

  // ---------------------------------------------------------------------------
  // Messaging, turn control, queue, attachments, and lineage
  // ---------------------------------------------------------------------------

  async cancelTurn(sessionId: string, input: CancelCompanionChatTurnInput = {}): Promise<CancelCompanionChatTurnOutput> {
    return this.messaging.cancelTurn(sessionId, input);
  }

  async postMessage(
    sessionId: string,
    content: string,
    clientId = '',
    options: CompanionPostMessageOptions = {},
  ): Promise<string> {
    return this.messaging.postMessage(sessionId, content, clientId, options);
  }

  async postMessageAndWaitForReply(
    sessionId: string,
    content: string,
    clientId = '',
    options: {
      readonly timeoutMs?: number | undefined;
      readonly attachments?: readonly CompanionChatMessageAttachmentInput[] | undefined;
      /** In-process tap for this turn's incremental events; independent of the gateway SSE fan-out. */
      readonly onTurnEvent?: ((event: CompanionChatTurnEvent) => void) | undefined;
      /** Sender-chosen id for this send, kept with the message so the sender finds it again, also after a restart. */
      readonly clientMessageId?: string | undefined;
      /** See CompanionPostOptions.ownerParty. */
      readonly ownerParty?: boolean | undefined;
    } = {},
  ): Promise<CompanionChatReplyResult> {
    return this.messaging.postMessageAndWaitForReply(sessionId, content, clientId, options);
  }

  async steerMessage(
    sessionId: string,
    content: string,
    clientId = '',
    options: CompanionPostMessageOptions = {},
  ): Promise<SteerCompanionChatMessageOutput> {
    return this.messaging.steerMessage(sessionId, content, clientId, options);
  }

  listQueuedMessages(sessionId: string): Array<{ readonly id: string; readonly queuedAt: number; readonly text: string }> {
    return this.messaging.listQueuedMessages(sessionId);
  }

  getHookDispatcher(): HookDispatcherFire | null {
    return this.messaging.getHookDispatcher();
  }

  async editQueuedMessage(sessionId: string, messageId: string, text: string): Promise<boolean> {
    return this.messaging.editQueuedMessage(sessionId, messageId, text);
  }

  deleteQueuedMessage(sessionId: string, messageId: string): boolean {
    return this.messaging.deleteQueuedMessage(sessionId, messageId);
  }

  removeAttachment(sessionId: string, messageId: string, artifactId: string): RemoveCompanionChatAttachmentOutput {
    return this.messaging.removeAttachment(sessionId, messageId, artifactId);
  }

  regenerateMessage(
    sessionId: string,
    input: RegenerateCompanionChatMessageInput = {},
    options: { readonly ownerDirect?: boolean | undefined; readonly clientId?: string | undefined } = {},
  ): RegenerateCompanionChatMessageOutput {
    return this.messaging.regenerateMessage(sessionId, input, options);
  }

  async editMessage(
    sessionId: string,
    input: EditCompanionChatMessageInput,
    options: { readonly ownerDirect?: boolean | undefined; readonly clientId?: string | undefined } = {},
  ): Promise<EditCompanionChatMessageOutput> {
    return this.messaging.editMessage(sessionId, input, options);
  }

  switchBranch(sessionId: string, messageId: string): BranchSwitchCompanionChatOutput {
    return this.messaging.switchBranch(sessionId, messageId);
  }

  // ---------------------------------------------------------------------------
  // GC sweep, broker sync, and session flush
  // ---------------------------------------------------------------------------

  _gcSweep(): void {
    this.store.gcSweep();
  }

  async flushBrokerSync(): Promise<void> {
    await this._brokerSync.flush();
  }

  async flushSession(sessionId: string): Promise<void> {
    await this.store.flushSession(sessionId);
  }
}
