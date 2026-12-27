import type { EventEnvelope, MessageMarks, ReplyMarks, SessionDetailSnapshot, SessionEvent, SessionReply } from '@goodvibes/contracts';
import { isMarkedText, markOfText } from '@goodvibes/contracts/texts-once';
import {
  applySessionDetail,
  applySessionEvent,
  getOwn,
  recordMessageCursors,
  setOwnRecordEntry,
  type ClientRuntimeState,
} from './state-reducer.ts';

/** A reply that is not here as the service has it. */
export interface LackingReply {
  readonly sessionId: string;
  readonly messageId: string;
}

function replyOf(event: SessionEvent): LackingReply | undefined {
  switch (event.type) {
    case 'turn.completed':
    case 'turn.cancelled':
      return { sessionId: event.sessionId, messageId: event.assistantMessageId };
    case 'message.upserted':
      return { sessionId: event.message.sessionId, messageId: event.message.id };
    default:
      return undefined;
  }
}

interface ReplyTexts {
  readonly content: string;
  readonly thinking: string;
}

/** What is here of the texts of a reply; undefined when nothing is. */
function textsHere(state: ClientRuntimeState, { sessionId, messageId }: LackingReply): ReplyTexts | undefined {
  const held = getOwn(state.messagesBySession, sessionId)?.find(({ id }) => id === messageId);
  return held && { content: held.content, thinking: getOwn(state.thinkingByMessage, messageId) ?? held.thinking ?? '' };
}

/** Asks for a reply that is not here as the service has it: only for the rest, when what is here is its beginning. */
export async function askForReply(
  state: ClientRuntimeState,
  reply: LackingReply,
  ask: (params: LackingReply & { readonly held: ReplyMarks }) => Promise<SessionReply>,
): Promise<SessionReply> {
  const { content, thinking } = textsHere(state, reply) ?? { content: '', thinking: '' };
  const answer = await ask({ ...reply, held: { content: markOfText(content), thinking: markOfText(thinking) } });
  const { goesOnAt, message } = answer;
  if (!goesOnAt) return answer;
  return {
    cursor: answer.cursor,
    message: {
      ...message,
      content: content.slice(0, goesOnAt.content) + message.content,
      ...(message.thinking !== undefined ? { thinking: thinking.slice(0, goesOnAt.thinking) + message.thinking } : {}),
    },
  };
}

/** A text that is no longer than this comes once more sooner than the service is told that it is here. */
const SHORT_TEXT_CHARS = 500;

/** The texts of the messages of a session that are here, by message: of its newest ones, or of those before `before`, up to about `maxChars`. */
function textsOfSession(state: ClientRuntimeState, sessionId: string, maxChars: number, before: string | undefined): ReadonlyMap<string, ReplyTexts> {
  const messages = getOwn(state.messagesBySession, sessionId) ?? [];
  const texts = new Map<string, ReplyTexts>();
  let chars = 0;
  for (let at = (before === undefined ? messages.length : messages.findIndex(({ id }) => id === before)) - 1; at >= 0 && chars < maxChars; at -= 1) {
    const { id, content, thinking = '' } = messages[at]!;
    const held = { content, thinking: getOwn(state.thinkingByMessage, id) ?? thinking };
    const length = held.content.length + held.thinking.length;
    if (length > SHORT_TEXT_CHARS) texts.set(id, held);
    chars += length;
  }
  return texts;
}

/** Asks for a session, or the part of it before the message `before`, without the texts that are here already. */
export async function askForSession(
  state: ClientRuntimeState,
  { sessionId, maxChars, before }: { readonly sessionId: string; readonly maxChars: number; readonly before?: string | undefined },
  ask: (params: { readonly held?: readonly MessageMarks[] }) => Promise<SessionDetailSnapshot>,
): Promise<SessionDetailSnapshot> {
  const texts = textsOfSession(state, sessionId, maxChars, before);
  const held = [...texts].map(([messageId, { content, thinking }]) => ({
    messageId, content: markOfText(content), ...(thinking ? { thinking: markOfText(thinking) } : {}),
  }));
  const { goesOnAt, ...detail } = await ask(held.length > 0 ? { held } : {});
  if (!goesOnAt) return detail;
  const starts = new Map(goesOnAt.map((one) => [one.messageId, one]));
  return {
    ...detail,
    messages: detail.messages.map((message) => {
      const [start, had] = [starts.get(message.id), texts.get(message.id)];
      if (!start || !had) return message;
      return {
        ...message,
        content: had.content.slice(0, start.content) + message.content,
        ...(message.thinking !== undefined ? { thinking: had.thinking.slice(0, start.thinking) + message.thinking } : {}),
      };
    }),
  };
}

/** The event as it is with the texts that it left out (`textsLeftOut`), as far as they are here. */
export function withTextsHere(state: ClientRuntimeState, envelope: EventEnvelope): { readonly envelope: EventEnvelope; readonly lacking?: LackingReply } {
  const { textsLeftOut: left, ...rest } = envelope;
  const { event } = rest;
  const reply = left && replyOf(event);
  if (!reply) return { envelope };
  const held = textsHere(state, reply);
  const { content, thinking } = held ?? { content: '', thinking: '' };
  // What was loaded since is newer than the event
  const isWhole = (rest.seq !== 0 && rest.seq <= (getOwn(state.loadedUpToBySession, reply.sessionId) ?? 0))
    || (isMarkedText(content, left.content) && (!left.thinking || isMarkedText(thinking, left.thinking)));
  const filled: SessionEvent = event.type === 'message.upserted'
    ? { ...event, message: { ...event.message, content, ...(left.thinking ? { thinking } : {}) } }
    : event.type === 'turn.cancelled' ? { ...event, partialContent: content }
      : event.type === 'turn.completed' ? { ...event, content } : event;
  return {
    envelope: { ...rest, event: filled },
    // The end of a reply that nobody has opened here changes nothing. It comes with the session.
    ...(!isWhole && (held || event.type === 'message.upserted') ? { lacking: reply } : {}),
  };
}

/** Notes in a reply that has ended that its text is still to come. Whatever puts the reply right takes the note away with it. */
export function withTextOnItsWay(state: ClientRuntimeState, { sessionId, messageId }: LackingReply): ClientRuntimeState {
  const messages = getOwn(state.messagesBySession, sessionId);
  const at = messages?.findLastIndex(({ id, deliveryState }) => id === messageId && deliveryState !== 'streaming') ?? -1;
  if (!messages || at === -1) return state;
  return {
    ...state,
    messagesBySession: setOwnRecordEntry(state.messagesBySession, sessionId, messages.with(at, { ...messages[at]!, isTextOnItsWay: true })),
  };
}

/** Puts a reply here as the service has it. Undefined when it has changed since: then it is to be asked for once more. */
export function applyReply(state: ClientRuntimeState, { cursor, message }: SessionReply): ClientRuntimeState | undefined {
  if ((getOwn(state.messageCursorById, message.id) ?? 0) > cursor) return undefined;
  const messages = getOwn(state.messagesBySession, message.sessionId);
  // One that is written once more comes by itself.
  if (message.deliveryState === 'streaming' || !messages?.some(({ id }) => id === message.id)) return state;
  const cursors = recordMessageCursors(state.messageCursorById, [message.id], cursor);
  return {
    ...state,
    messagesBySession: setOwnRecordEntry(state.messagesBySession, message.sessionId, messages.map((held) => (held.id === message.id ? message : held))),
    ...(message.thinking ? { thinkingByMessage: setOwnRecordEntry(state.thinkingByMessage, message.id, message.thinking) } : {}),
    ...(cursors ? { messageCursorById: cursors } : {}),
  };
}

/** Whether an event may change the messages of a session. */
export const isAboutMessagesOf = (sessionId: string, { sessionId: of, event }: EventEnvelope): boolean =>
  of === sessionId || (event.type === 'session.created' && event.session.parentSessionId === sessionId);

interface AppliedDetail {
  readonly state: ClientRuntimeState;
  readonly lacking: readonly LackingReply[];
}

/** The replies that events ended which said what their texts are, and which are not here like that. */
export function lackingAfter(state: ClientRuntimeState, events: readonly EventEnvelope[]): readonly LackingReply[] {
  const ends = new Map<string, LackingReply | undefined>();
  for (const event of events) {
    const reply = event.textsLeftOut && replyOf(event.event);
    if (reply) ends.set(reply.messageId, withTextsHere(state, event).lacking);
  }
  return [...ends.values()].filter((reply) => reply !== undefined);
}

/**
 * A session that was here already, loaded once more. The events that came meanwhile have changed it here, except for
 * pieces of a reply that go on after text which only came now.
 */
export function applyDetailAgain(state: ClientRuntimeState, detail: SessionDetailSnapshot, events: readonly EventEnvelope[]): AppliedDetail {
  let now = applySessionDetail(state, detail);
  if (now === state) return { state, lacking: [] };
  for (const { event, seq, ts } of events) {
    if (event.type !== 'turn.delta' && event.type !== 'turn.thinking_delta' && event.type !== 'turn.delta_ack') continue;
    if (event.offset === undefined || (seq !== 0 && seq <= detail.cursor)) continue;
    now = applySessionEvent(now, event, seq === 0, seq || undefined, ts);
  }
  return { state: now, lacking: lackingAfter(now, events.filter(({ seq }) => seq > detail.cursor)) };
}

/**
 * A session that is loaded for the first time, or for the first time after a gap in the events: as it was after the event
 * `detail.cursor`, with what has become of it since. `events` are those that came while it was loaded.
 */
export function applyFirstDetail(state: ClientRuntimeState, detail: SessionDetailSnapshot, events: readonly EventEnvelope[]): AppliedDetail {
  const loaded = applySessionDetail(state, detail, true);
  // It was deleted meanwhile, or shows another branch.
  if (loaded === state) return { state, lacking: [] };
  const lacking = new Map<string, LackingReply>();
  let now = loaded;
  for (const one of events) {
    if (one.seq !== 0 && one.seq <= detail.cursor) continue;
    const { envelope, lacking: reply } = withTextsHere(now, one);
    now = applySessionEvent(now, envelope.event, envelope.seq === 0, envelope.seq || undefined, envelope.ts);
    if (reply) lacking.set(reply.messageId, reply);
  }
  // The rest has had these events already
  const { messagesBySession, olderMessagesBySession, queuedBySession, checkpointsBySession, notesBySession } = now;
  const { thinkingByMessage, messageCursorById, needsResync, resyncSessionIds } = now;
  return {
    state: {
      ...loaded,
      messagesBySession, olderMessagesBySession, queuedBySession, checkpointsBySession, notesBySession,
      thinkingByMessage, messageCursorById, needsResync, resyncSessionIds,
    },
    lacking: [...lacking.values()],
  };
}
