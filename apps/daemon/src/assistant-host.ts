/** What the assistant has of the service: its chat, the chats it looks at things in, and the ways to the user. */
import { mkdirSync } from 'node:fs';
import {
  AssistantPictureSchema,
  assistantRoute,
  firstChars,
  shortTitle,
  type AssistantPicture,
  type SessionEvent,
} from '@goodvibes/contracts';
import { isLost } from '@goodvibes/documents/pages';
import { picturesWithin } from '@goodvibes/documents/pictures';
import type { Assistant, AssistantChat, AssistantModuleHost, AssistantModuleOptions, LookState } from '@goodvibes/mod-assistant';
import { assistantFolder } from '@goodvibes/sandbox';
import type { DaemonChannelBridge } from './daemon-channel-bridge.ts';
import type { DaemonContext } from './daemon-context.ts';
import type { DaemonTurnPipeline } from './turn-pipeline.ts';

/** How much of a message stands below the name of the assistant. */
const LAST_CHARS = 300;
/** What the largest place it is shown at needs, also on a sharp screen. */
const PICTURE_SIDE = 512;
/** It goes to each app and each machine whole. */
const PICTURE_BYTES = 1_000_000;

/** Those of a chat that a person reads as the words of one of the two. */
const SAID = "content <> '' AND delivery_state <> 'streaming' AND own_turn_json IS NULL AND happened_json IS NULL AND is_summary IS NOT 1";

export interface AssistantParts {
  readonly daemon: Pick<
    DaemonContext,
    'sink' | 'engine' | 'policy' | 'exposure' | 'live' | 'dataDir' | 'assistantMachines' | 'nativeDriver' | 'idleDriverSessions' | 'execution' | 'whenToolsReady' | 'onAssistantCopy'
  >;
  readonly begin: DaemonTurnPipeline['spawnDelegatedSession'];
  readonly tellDevices: DaemonChannelBridge['dispatchScopedPush'];
}

async function smallPicture(bytes: Uint8Array): Promise<AssistantPicture> {
  const [picture] = await picturesWithin(bytes, { maxSide: PICTURE_SIDE, maxBytes: PICTURE_BYTES, alsoTakes: ['image/webp'] });
  if (!picture || isLost(picture)) throw new Error(picture?.problem ?? 'There is no picture in this file.');
  return AssistantPictureSchema.parse({ type: picture.mimeType, base64: Buffer.from(picture.bytes).toString('base64') });
}

function createHost({ daemon, begin, tellDevices }: AssistantParts, changed: () => void): AssistantModuleHost {
  const { sink, engine, policy, exposure, live, dataDir } = daemon;
  const folder = assistantFolder(dataDir);

  const stateOf = (lookId: string): LookState => {
    const session = sink.getSession(lookId);
    if (!session) return 'gone';
    // It can wait for days, for an answer to a card or because the user has paused it.
    if (session.status === 'waiting_approval' || session.status === 'suspended' || engine.isCutOffByPause(lookId)) return 'waits';
    if (session.status === 'running' || session.activeTurnId || sink.listQueued(lookId).length > 0) return 'works';
    const reply = sink.lastMessage(lookId);
    if (reply?.role !== 'assistant' || reply.deliveryState === 'failed') return 'failed';
    // The user has stopped it, or GoodVibes ended and it did not go on.
    return reply.deliveryState === 'cancelled' && reply.turnId !== undefined && sink.wasCutOff(lookId, reply.turnId) ? 'failed' : 'done';
  };

  return {
    get machines() {
      return daemon.assistantMachines;
    },
    folder,
    timeZone: () => live.ownerProfileStore?.get()?.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone,
    judgmentPort: () => live.currentJudgmentPort,
    changed,
    smallPicture,
    channels: () => live.channelManager?.listProfiles().map(({ id, label }) => ({ id, name: label || id })) ?? [],

    openChat: (sessionId, name) => {
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      const project = engine.upsertProject({ assistant: true, name, path: folder });
      sink.setWorkspaceTrust(folder, true);
      const there = sessionId === undefined ? undefined : sink.getSession(sessionId);
      if (there?.status === 'closed') {
        sink.commit([{ sessionId: there.id, event: { type: 'session.updated', session: { ...there, status: 'idle', updatedAt: Date.now() } } }]);
      }
      const { id, projectId } = there ?? engine.createSession({ projectId: project.id, title: name, assistant: true });
      return Promise.resolve({ sessionId: id, projectId });
    },
    rename: ({ sessionId, projectId }, name) => {
      engine.updateSession(sessionId, { title: name });
      const project = sink.getProject(projectId);
      if (project) engine.upsertProject({ id: project.id, path: project.path, assistant: true, name });
    },
    isThere: (sessionId) => {
      const session = sink.getSession(sessionId);
      return session !== undefined && session.status !== 'closed';
    },
    hasMessage: (messageId) => sink.db.query('SELECT 1 FROM messages WHERE id = ?1 UNION ALL SELECT 1 FROM queued_messages WHERE id = ?1').get(messageId) !== null,

    write: ({ sessionId }, { id, text, about, lookId }) => {
      const session = sink.getSession(sessionId);
      if (!session || session.activeTurnId || session.status === 'running' || session.status === 'waiting_approval') return false;
      // What the look has read is behind these words.
      exposure.inherit(lookId, sessionId);
      policy.taintLedger.inherit(lookId, sessionId);
      const now = Date.now();
      sink.commit(sink.asNewestMessage({
        id, sessionId, role: 'assistant', content: text, deliveryState: 'sent', unasked: about, createdAt: now, updatedAt: now,
      }));
      return true;
    },
    tell: ({ sessionId }, { id, content, happened }) => {
      engine.sendMessage(sessionId, content, { explicitOwnerTurn: false, beganByItself: false, messageId: id, happened });
    },
    sayOutside: ({ sessionId }, { id, text }, { name }) => {
      tellDevices({
        title: name,
        body: text,
        data: { kind: 'assistant', sessionId, messageId: id, route: assistantRoute(sessionId, id) },
        about: `assistant:${id}`,
        requiredAnyScopes: ['admin', 'session:read'],
      });
    },

    look: async ({ sessionId, projectId }, { id, title, prompt, things }) => {
      const chat = sink.getSession(sessionId);
      await begin({
        parentSessionId: sessionId,
        projectId,
        title: shortTitle(title, 100),
        prompt,
        driverId: chat?.driverId,
        model: chat?.model,
        // Its folder is no repository, and it changes nothing there that another one would work on.
        worktree: false,
        session: { id, options: chat?.options, acpAgentId: engine.getSessionOverrides(sessionId)?.acpAgentId },
        onSessionCreated: (lookId) => {
          for (const { from, title: subject, text } of things) {
            if (!from) continue;
            exposure.record(lookId, from.surface, from.origin);
            policy.taintLedger.recordRead(lookId, from.surface, from.origin, `${subject}\n${text}`);
          }
        },
      });
    },
    stateOf,
    stop: (lookId) => { engine.cancelTurn(lookId); },
    forget: (lookId) => {
      const session = sink.getSession(lookId);
      if (!session || stateOf(lookId) === 'works' || stateOf(lookId) === 'waits') return;
      const { written, agents } = sink.db.query<{ written: number; agents: number }, [string]>(`
        SELECT (SELECT COUNT(*) FROM messages WHERE session_id = ?1 AND role = 'user' AND own_turn_json IS NULL) AS written,
          (SELECT COUNT(*) FROM sessions WHERE parent_session_id = ?1) AS agents
      `).get(lookId)!;
      // The first one is what the look was told.
      if (written > 1 || agents > 0) return;
      const workspaces = sink.listSessionWorkspaces(lookId);
      engine.deleteSession(lookId);
      void daemon.idleDriverSessions.closeOf(lookId).catch(() => {});
      void daemon.nativeDriver?.evictSession(lookId).catch(() => {});
      void daemon.execution?.cleanupSessionResources(lookId, session, workspaces, {}).catch(() => {});
    },
    note: ({ sessionId }, id, text) => engine.addNote({ sessionId, id, text, tone: 'plain' }),

    lastWritten: ({ sessionId }, count) => sink.db.query<{ at: number; text: string }, [string, number]>(
      `SELECT created_at AS at, content AS text FROM messages WHERE session_id = ? AND role = 'assistant' AND ${SAID} ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    ).all(sessionId, count).reverse(),
    lastShown: ({ sessionId }) => {
      const last = sink.db.query<{ messageId: string; role: string; text: string; at: number }, [string, number]>(
        `SELECT id AS messageId, role, substr(content, 1, ?2) AS text, created_at AS at FROM messages
         WHERE session_id = ?1 AND role IN ('user', 'assistant') AND ${SAID} ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      ).get(sessionId, LAST_CHARS * 2);
      return last ? {
        messageId: last.messageId, text: firstChars(last.text.replaceAll(/\s+/g, ' ').trim(), LAST_CHARS), at: last.at, isFromUser: last.role === 'user',
      } : undefined;
    },
    timeOf: (messageId) => sink.db.query<{ at: number }, [string]>('SELECT created_at AS at FROM messages WHERE id = ?').get(messageId)?.at,
    unreadSince: ({ sessionId }, at) => sink.db.query<{ count: number }, [string, number]>(
      "SELECT COUNT(*) AS count FROM messages WHERE session_id = ? AND created_at > ? AND role = 'assistant' AND delivery_state <> 'streaming' AND is_summary IS NOT 1",
    ).get(sessionId, at)!.count,
    atWork: ({ sessionId }) => sink.db.query<{ id: string; title: string }, []>(
      "SELECT id, title FROM sessions WHERE is_agent = 1 AND status IN ('running', 'waiting_approval') ORDER BY created_at",
    ).all().filter(({ id }) => engine.userSessionOf(id) === sessionId).map(({ id, title }) => ({ sessionId: id, title })),
    day: () => Promise.resolve('(nothing is known of it)'),
  };
}

/** What can change what the assistant does right now, or lets it go on. */
const MOVES_IT: ReadonlySet<SessionEvent['type']> = new Set<SessionEvent['type']>([
  'turn.started', 'turn.completed', 'turn.failed', 'turn.cancelled', 'turn.suspended', 'approval.requested', 'approval.resolved', 'session.created', 'session.deleted',
]);

/** Follows the chats of the assistant and its agents. Gives the way to stop. */
function follow(daemon: AssistantParts['daemon'], assistant: Assistant, changed: () => void): () => void {
  const { sink, engine } = daemon;
  const isOfIt = (event: SessionEvent, sessionId: string, chat: AssistantChat): boolean =>
    event.type === 'session.deleted' || engine.userSessionOf(sessionId) === chat.sessionId;
  return sink.subscribe(({ event, sessionId }) => {
    if (sessionId === undefined || !MOVES_IT.has(event.type)) return;
    const { chat } = assistant;
    if (!chat || !isOfIt(event, sessionId, chat)) return;
    changed();
    // What it writes comes after everything that hears of this event.
    queueMicrotask(() => assistant.goOn());
  });
}

export function assistantOptions(parts: AssistantParts): AssistantModuleOptions {
  const { daemon } = parts;
  let tellApps = (): void => {};
  let unfollow: (() => void) | undefined;
  return {
    origin: daemon.sink.serviceId ?? 'here',
    host: (changed) => {
      tellApps = changed;
      return createHost(parts, changed);
    },
    onReady: (assistant) => {
      unfollow?.();
      unfollow = assistant ? follow(daemon, assistant, tellApps) : undefined;
      daemon.live.assistant = assistant;
    },
    onCopy: (copy) => daemon.onAssistantCopy?.(copy),
    whenStarted: () => daemon.whenToolsReady([]),
  };
}
