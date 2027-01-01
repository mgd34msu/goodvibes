import type { MessageRecord, SessionNote } from '@goodvibes/contracts';
import { shownMessage } from '@goodvibes/contracts/message-files';
import { MISSING_OWN_TURN_NOTE, ownTurnDetail } from '@goodvibes/contracts/unprompted-turn';
import { wordsOf } from './reply-order.ts';

/** A message of a turn the program began by itself, or of the assistant that nobody asked for. */
export interface OwnTurnPlace {
  /** Goes on in the reply before, because a helper of that reply has ended. */
  readonly isFolded: boolean;
  /** A message of the user stands at the beginning of that. */
  readonly isAsked: boolean;
}

export interface OwnTurnPlaces {
  readonly byMessage: ReadonlyMap<string, OwnTurnPlace>;
  /** Replies that go on in a folded turn. */
  readonly goingOn: ReadonlySet<string>;
  /** Replies with nothing in them: the line above says it all. */
  readonly empty: ReadonlySet<string>;
}

const NONE: OwnTurnPlaces = { byMessage: new Map(), goingOn: new Set(), empty: new Set() };
/** What the assistant writes by itself, or when it was told what has happened. */
const NOT_ASKED: OwnTurnPlace = { isFolded: false, isAsked: false };

export function ownTurnPlaces(messages: readonly MessageRecord[], thinking: Readonly<Record<string, string>>): OwnTurnPlaces {
  if (!messages.some(({ ownTurn, happened, unasked }) => ownTurn ?? happened ?? unasked)) return NONE;
  const byMessage = new Map<string, OwnTurnPlace>();
  const goingOn = new Set<string>();
  const empty = new Set<string>();
  /** The calls and the last reply of the turn, with those of the turns folded into it. */
  let calls = new Set<string>();
  let reply: string | undefined;
  let place: OwnTurnPlace | undefined;
  let turnId: string | undefined;
  for (const message of messages) {
    const { id, role, ownTurn, tools = [] } = message;
    /** It was told so while it wrote a reply, which goes on below that as what it was. */
    const isInReply = message.happened !== undefined && message.turnId !== undefined && message.turnId === turnId;
    if (!message.unasked) ({ turnId } = message);
    if (isInReply) {
      if (place) byMessage.set(id, place);
      continue;
    }
    if (role === 'user') {
      const isFolded = reply !== undefined && ownTurn !== undefined && ownTurn.causes.every(({ kind, result, callId }) => (
        kind === 'helper' && result !== 'update' && callId !== undefined && calls.has(callId)
      ));
      if (!isFolded) {
        calls = new Set();
        reply = undefined;
      }
      if (ownTurn) place = { isFolded, isAsked: isFolded && (place?.isAsked ?? true) };
      else if (message.happened) place = message.happened.goesOn && place?.isAsked !== false ? undefined : NOT_ASKED;
      else place = undefined;
    } else if (message.unasked) {
      byMessage.set(id, NOT_ASKED);
      continue;
    } else if (role === 'assistant') {
      for (const { callId } of tools) calls.add(callId);
      const isEmpty = message.deliveryState === 'sent' && !message.content.trim() && tools.length === 0 && !message.thinking && !thinking[id];
      if (place && isEmpty) empty.add(id);
      else {
        if (place?.isFolded && reply !== undefined) goingOn.add(reply);
        reply = id;
      }
    }
    if (place) byMessage.set(id, place);
  }
  return { byMessage, goingOn, empty };
}

/** What of a message can be read on the screen, and so be searched. */
function shownText(message: MessageRecord): string {
  if (message.role === 'assistant') return wordsOf(message);
  if (message.isSummary) return message.content;
  if (message.happened) return message.happened.text;
  const detail = message.ownTurn && ownTurnDetail(message.ownTurn);
  return detail === undefined ? shownMessage(message) : `${shownMessage(message)}\n${detail}`;
}

/**
 * Finds the messages with `words`, which are in lower case, in a chat that goes on. A message that is still the same one is
 * not read again, so a reply that comes in costs no more than its own text.
 */
export function searchFor(words: string): (messages: readonly MessageRecord[]) => readonly string[] {
  if (!words) return () => [];
  const known = new WeakMap<MessageRecord, boolean>();
  return (messages) => messages.flatMap((message) => {
    let isFound = known.get(message);
    if (isFound === undefined) {
      isFound = shownText(message).toLowerCase().includes(words);
      known.set(message, isFound);
    }
    return isFound ? [message.id] : [];
  });
}

/** Says that a turn of the program could not be kept, by the message it would have come after. */
export function missingTurns(notes: readonly SessionNote[]): ReadonlyMap<string | undefined, string> {
  const texts = new Map<string | undefined, string>();
  for (const { id, afterMessageId, text } of notes) {
    if (!id.startsWith(MISSING_OWN_TURN_NOTE)) continue;
    texts.set(afterMessageId, [texts.get(afterMessageId), text].filter(Boolean).join('\n'));
  }
  return texts;
}
