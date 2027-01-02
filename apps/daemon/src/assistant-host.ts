/** What the assistant has of the service: its chat, the chats it looks at things in, and the ways to the user. */
import { mkdirSync } from 'node:fs';
import { plainWords } from '@goodvibes/client-runtime';
import {
  ASSISTANT_CHAT_ID,
  AssistantPictureSchema,
  assistantRoute,
  firstChars,
  isTimeZone,
  shortTitle,
  userTimeZone,
  type AssistantPicture,
  type MessageRecord,
} from '@goodvibes/contracts';
import { isLost } from '@goodvibes/documents/pages';
import { picturesWithin } from '@goodvibes/documents/pictures';
import { groupTimeOf } from '@goodvibes/kernel';
import type { AssistantModuleHost, AssistantModuleOptions, LookState, OutsideText } from '@goodvibes/mod-assistant';
import { assistantFolder, StoreWhenPossible } from '@goodvibes/sandbox';
import { AssistantAbility } from './assistant-availability.ts';
import { AssistantAgents } from './assistant-agents.ts';
import { AssistantChatCopy } from './assistant-chat-copy.ts';
import { looksLeftSince } from './assistant-check-sessions.ts';
import { assistantClock } from './assistant-clock.ts';
import { dayForBriefing } from './assistant-briefing-data.ts';
import { AssistantFiles, clockOfFiles } from './assistant-files.ts';
import { AssistantHandoff } from './assistant-handoff.ts';
import { AssistantPlace } from './assistant-chat-placement.ts';
import { readFromIn } from './assistant-sources.ts';
import { AssistantWork, noteTextsRead } from './assistant-work.ts';
import type { ChannelReplies } from './channel-replies.ts';
import { assistantOf } from './cloned-install.ts';
import type { DaemonChannelBridge } from './daemon-channel-bridge.ts';
import type { DaemonContext } from './daemon-context.ts';
import type { DaemonTurnPipeline } from './turn-pipeline.ts';

/** The same on all of the user's machines, as the id of the chat is. */
const PROJECT_ID = 'assistant';
/** How much of a message stands below the name of the assistant. */
const LAST_CHARS = 300;
/** What the largest place it is shown at needs, also on a sharp screen. */
const PICTURE_SIDE = 512;
/** It goes to each app and each machine whole. */
const PICTURE_BYTES = 1_000_000;

/** Those of a chat that a person reads as the words of one of the two. */
const isSaid = ({ role, content, deliveryState, ownTurn, happened, isSummary }: MessageRecord): boolean => (
  (role === 'user' || role === 'assistant') && content !== '' && deliveryState !== 'streaming' && !ownTurn && !happened && !isSummary);
/** The same in the rows. */
const SAID = "content <> '' AND delivery_state <> 'streaming' AND own_turn_json IS NULL AND happened_json IS NULL AND is_summary IS NOT 1";

export interface AssistantParts {
  readonly daemon: Pick<
    DaemonContext,
    'sink' | 'engine' | 'tools' | 'policy' | 'exposure' | 'live' | 'dataDir' | 'assistantMachines' | 'clusterBridges' | 'nativeDriver' | 'activeDriverSessions' | 'idleDriverSessions' | 'execution'
    | 'cutOffWork' | 'sessionWaits' | 'isUnattended' | 'worksByItself' | 'whenToolsReady' | 'onAssistantPart' | 'projectStands' | 'assistantCards'
    | 'modelChoices' | 'pluginHost' | 'programAccounts' | 'intoReplies' | 'daemonShutdownAbort' | 'fleet' | 'narrowSessionCeiling' | 'pausedFleetSessions'
    | 'sessionMutationLocks' | 'programActivities' | 'agentChats' | 'copiedHome'
  >;
  readonly begin: DaemonTurnPipeline['spawnDelegatedSession'];
  readonly tellDevices: DaemonChannelBridge['dispatchScopedPush'];
  readonly channelReplies: Pick<ChannelReplies, 'tellOutside' | 'sayOnce' | 'takeOver' | 'letGo' | 'sendWaiting'>;
}

const timeZoneOf = ({ live, assistantMachines }: AssistantParts['daemon']): string =>
  userTimeZone([live.ownerProfileStore?.get()?.timezone?.trim(), assistantMachines.mainZone()].find((zone) => zone !== undefined && isTimeZone(zone)));

/** Makes its chat, or opens the one that is there. */
function openChat({ sink, engine, dataDir }: AssistantParts['daemon'], name: string): { readonly sessionId: string; readonly projectId: string } {
  const folder = assistantFolder(dataDir);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const project = engine.upsertProject({ id: PROJECT_ID, assistant: true, name, path: folder });
  sink.setWorkspaceTrust(folder, true);
  const there = sink.getSession(ASSISTANT_CHAT_ID);
  if (there?.status === 'closed') {
    sink.commit([{ sessionId: there.id, event: { type: 'session.updated', session: { ...there, status: 'idle', updatedAt: Date.now() } } }]);
  } else if (!there) {
    engine.createSession({ id: ASSISTANT_CHAT_ID, projectId: project.id, title: name, assistant: true });
  }
  return { sessionId: ASSISTANT_CHAT_ID, projectId: project.id };
}

async function smallPicture(bytes: Uint8Array): Promise<AssistantPicture> {
  const [picture] = await picturesWithin(bytes, { maxSide: PICTURE_SIDE, maxBytes: PICTURE_BYTES, alsoTakes: ['image/webp'] });
  if (!picture || isLost(picture)) throw new Error(picture?.problem ?? 'There is no picture in this file.');
  return AssistantPictureSchema.parse({ type: picture.mimeType, base64: Buffer.from(picture.bytes).toString('base64') });
}

function createHost({ daemon, begin, tellDevices, channelReplies }: AssistantParts, changed: () => void): AssistantModuleHost {
  const { sink, engine, policy, exposure, live, dataDir } = daemon;
  const folder = assistantFolder(dataDir);
  const timeZone = (): string => timeZoneOf(daemon);
  const clock = assistantClock(daemon);
  const notes = new StoreWhenPossible('Noting what is new for your assistant', () => live.daemonStopped || sink.isClosed());

  const stateOf = (lookId: string): LookState => {
    const session = sink.getSession(lookId);
    if (!session) return 'gone';
    // It can wait for days, for an answer to a card or because the user has paused it.
    if (session.status === 'waiting_approval' || session.status === 'suspended' || engine.isCutOffByPause(lookId)) return 'waits';
    if (session.status === 'running' || session.activeTurnId || sink.listQueued(lookId).length > 0) return 'works';
    const reply = sink.lastMessage(lookId);
    if (reply?.role !== 'assistant') return 'unanswered';
    if (reply.deliveryState === 'failed') return reply.turnId !== undefined && sink.wasUnanswered(lookId, reply.turnId) ? 'unanswered' : 'failed';
    // The user has stopped it, or GoodVibes ended.
    if (reply.deliveryState !== 'cancelled' || reply.turnId === undefined || !sink.wasCutOff(lookId, reply.turnId)) return 'done';
    return daemon.cutOffWork.isOpen(lookId) ? 'works' : 'unanswered';
  };

  const noteRead = (sessionId: string, texts: readonly OutsideText[]): void => noteTextsRead(daemon, sessionId, texts);

  const isBusy = ({ sessionId }: { readonly sessionId: string }): boolean => {
    const session = sink.getSession(sessionId);
    return !session || Boolean(session.activeTurnId) || session.status === 'running' || session.status === 'waiting_approval';
  };

  const hasMessage = (messageId: string): boolean =>
    sink.db.query('SELECT 1 FROM messages WHERE id = ?1 UNION ALL SELECT 1 FROM queued_messages WHERE id = ?1').get(messageId) !== null;

  return {
    get machines() {
      return daemon.assistantMachines;
    },
    folder,
    timeZone,
    judgmentPort: () => live.currentJudgmentPort,
    storeWhenPossible: (store) => notes.keep(store),
    changed,
    smallPicture,
    channels: () => live.channelManager?.listProfiles().map(({ id, label }) => ({ id, name: label || id })) ?? [],
    chatOf: (agentSessionId) => daemon.agentChats.find(agentSessionId),

    openChat: (name) => openChat(daemon, name),
    rename: ({ sessionId, projectId }, name) => {
      engine.updateSession(sessionId, { title: name });
      const project = sink.getProject(projectId);
      if (project) engine.upsertProject({ id: project.id, path: project.path, assistant: true, name });
    },
    isThere: (sessionId) => {
      const session = sink.getSession(sessionId);
      return session !== undefined && session.status !== 'closed';
    },
    hasMessage,

    isWriting: ({ sessionId }) => isBusy({ sessionId }) && !engine.onlyWaits(sessionId) && daemon.sessionWaits.of(sessionId) === undefined,
    write: ({ sessionId }, { id, text, about, lookId }) => {
      // What the look has read is behind these words.
      exposure.inherit(lookId, sessionId);
      policy.taintLedger.inherit(lookId, sessionId);
      const now = Date.now();
      engine.addBeside({
        id, sessionId, role: 'assistant', content: text, deliveryState: 'sent', unasked: about, createdAt: now, updatedAt: now,
      });
      daemon.intoReplies.saidByItself({ id, sessionId, content: text });
    },
    tell: async ({ sessionId }, { id, content, happened }) => {
      if (!isBusy({ sessionId })) {
        engine.sendMessage(sessionId, content, { explicitOwnerTurn: false, beganByItself: false, messageId: id, happened });
        return true;
      }
      // What can't join the reply is told after it.
      await daemon.intoReplies.put({ sessionId, content, messageId: id, happened, assertNotStopped: () => {} }).catch(() => {});
      return !sink.isClosed() && hasMessage(id);
    },
    sayOutside: ({ sessionId }, { id, text, isUrgent }, { name }) => {
      channelReplies.tellOutside(sessionId, text, isUrgent);
      tellDevices({
        title: name,
        body: text,
        data: { kind: 'assistant', sessionId, messageId: id, route: assistantRoute(sessionId, id) },
        about: `assistant:${id}`,
        requiredAnyScopes: ['admin', 'session:read'],
      });
    },
    sayOnce: ({ sessionId }, messageIds) => channelReplies.sayOnce(sessionId, messageIds.flatMap((id) => sink.getMessage(id)?.content ?? [])),
    takeBack: (_chat, messageIds) => live.assistantPlace?.copy.takeOut(messageIds),

    look: async ({ sessionId, projectId }, { id, title, prompt, outside }) => {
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
        onSessionCreated: (lookId) => noteRead(lookId, outside),
      });
    },
    readIn: (sessionId) => readFromIn(exposure, sessionId),
    noteRead,
    stateOf,
    stop: (lookId) => { engine.cancelTurn(lookId); },
    leftSince: ({ sessionId }, at) => looksLeftSince(sink.db, sessionId, clock.toOwn(at)),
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
    beginWaiting: () => {
      live.assistantHandoff?.beginWaiting();
      live.assistantAgents?.sendWaiting();
    },
    agentAway: (agentSessionId) => live.assistantAgents?.awayOf(agentSessionId),
    hasAgent: (agentSessionId) => sink.getSession(agentSessionId) !== undefined || live.assistantAgents?.titleOf(agentSessionId) !== undefined,
    note: ({ sessionId }, id, text) => engine.addNote({ sessionId, id, text, tone: 'plain' }),

    lastWritten: ({ sessionId }, count) => sink.db.query<{ at: number; text: string }, [string, number]>(
      `SELECT created_at AS at, content AS text FROM messages WHERE session_id = ? AND role = 'assistant' AND ${SAID} ORDER BY created_at DESC, rowid DESC LIMIT ?`,
    ).all(sessionId, count).map(({ at, text }) => ({ at: clock.fromOwn(at), text })).reverse(),
    lastShown: ({ sessionId }) => {
      const last = sink.newestMessages(sessionId, isSaid).find(isSaid);
      return last ? {
        messageId: last.id, text: firstChars(plainWords(firstChars(last.content, LAST_CHARS * 2)), LAST_CHARS), at: last.createdAt, isFromUser: last.role === 'user',
      } : undefined;
    },
    timeOf: (messageId) => {
      const message = sink.db.query<{ at: number }, [string]>('SELECT created_at AS at FROM messages WHERE id = ?').get(messageId);
      return message ? clock.fromOwn(message.at) : undefined;
    },
    answeredAt: ({ sessionId }) => {
      const reply = sink.db.query<{ at: number }, [string]>(
        "SELECT updated_at AS at FROM messages WHERE session_id = ? AND role = 'assistant' AND delivery_state = 'sent' AND unasked_json IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 1",
      ).get(sessionId);
      return reply ? clock.fromOwn(reply.at) : 0;
    },
    unreadSince: ({ sessionId }, at) => sink.db.query<{ count: number }, [string, number]>(
      "SELECT COUNT(*) AS count FROM messages WHERE session_id = ? AND created_at > ? AND role = 'assistant' AND delivery_state <> 'streaming' AND is_summary IS NOT 1",
    ).get(sessionId, clock.toOwn(at))!.count,
    atWork: ({ sessionId }) => [
      ...sink.db.query<{ id: string; title: string }, []>(
        "SELECT id, title FROM sessions WHERE is_agent = 1 AND status IN ('running', 'waiting_approval') ORDER BY created_at",
      ).all().filter(({ id }) => engine.userSessionOf(id) === sessionId).map(({ id, title }) => ({ sessionId: id, title })),
      ...live.assistantAgents?.atWorkElsewhere() ?? [],
    ],
    day: (chat, since, signal) => dayForBriefing(daemon, chat, { since, clock, zone: timeZone(), workspaceRoot: folder, signal }),
  };
}

export function assistantOptions(parts: AssistantParts): AssistantModuleOptions {
  const { daemon } = parts;
  let tellApps = (): void => {};
  const origin = daemon.sink.serviceId ?? 'here';
  groupTimeOf(daemon.sink.db).isCalled(origin);
  return {
    origin,
    clock: assistantClock(daemon),
    clockOfFiles: clockOfFiles(daemon.sink),
    host: (changed) => {
      tellApps = () => {
        changed();
        daemon.copiedHome.changed();
      };
      return createHost(parts, tellApps);
    },
    onReady: (made) => {
      daemon.live.assistantPlace?.dispose();
      const assistant = made && made.assistant;
      const place = made && new AssistantPlace(
        daemon,
        made.assistant,
        new AssistantChatCopy(daemon, made.assistant.store, () => { openChat(daemon, made.assistant.settings.name); }),
        new AssistantFiles(daemon, made.files),
        new AssistantAbility(daemon),
        parts.channelReplies,
        tellApps,
      );
      daemon.live.assistantPlace = place;
      daemon.live.assistantWork?.dispose();
      daemon.live.assistantWork = assistant && new AssistantWork(daemon, assistant);
      daemon.live.assistantHandoff?.dispose();
      daemon.live.assistantHandoff = assistant && new AssistantHandoff(daemon, assistant, parts.begin, () => timeZoneOf(daemon));
      daemon.live.assistant = assistant;
      daemon.live.assistantAgents?.dispose();
      daemon.live.assistantAgents = assistant && new AssistantAgents(daemon, assistant, () => timeZoneOf(daemon), tellApps);
      daemon.onAssistantPart(place ?? undefined);
      daemon.copiedHome.has('assistant', assistant && assistantOf(assistant, () => daemon.assistantMachines.where()?.isThisOne ?? true));
      place?.begin();
    },
    whenStarted: () => daemon.whenToolsReady([]),
  };
}
