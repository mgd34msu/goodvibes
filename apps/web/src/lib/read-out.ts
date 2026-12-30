/**
 * What a screen reader says by itself of the chat that is open: that a reply has begun, its words once it has ended, and
 * what went wrong. It says nothing of what stood there when the chat was opened, nor of older messages that are loaded, nor
 * of what was written elsewhere.
 */
import type { MessageHere } from '@goodvibes/client-runtime';
import { classifyTurnFailure } from '@goodvibes/client-runtime/turn-failure';
import type { SessionNote } from '@goodvibes/contracts';
import { holdsOnlyStarted, isReplyNote } from '@goodvibes/contracts/message-parts';
import { spokenText } from '@goodvibes/contracts/spoken-text';
import { plainNote } from './ansi-renderer.tsx';
import { wordsOf } from './reply-order.ts';
import { prepareFailedAssistantDisplay } from './turn-failure.ts';

export interface ChatText {
  readonly messages: readonly MessageHere[];
  readonly notes: readonly SessionNote[];
}

/** How a reply has ended, as far as its words don't say it, and its words. */
function endOf(message: MessageHere): string {
  const { deliveryState, error, isSteered } = message;
  const failed = deliveryState === 'failed' ? prepareFailedAssistantDisplay({ message, liveFailure: error }) : undefined;
  const words = spokenText(wordsOf(message, failed?.displayContent), true).trim();
  let how = words || isSteered ? '' : 'Reply finished';
  if (failed) {
    const { title, guidance } = classifyTurnFailure(failed.extractedError ?? '');
    how = `${title}. ${guidance}`;
  } else if (deliveryState === 'cancelled' && !isSteered) {
    how = message.isCutOff ? 'Reply cut off' : 'Reply stopped';
  }
  return [how, words].filter(Boolean).join('\n');
}

/** The errors among the notes that were not there before. The same one twice after a message is shown once, and said once. */
function newErrors(notes: readonly SessionNote[], before: readonly SessionNote[]): string[] {
  const known = new Set(before.map(({ id }) => id));
  const isRepeated = (note: SessionNote): boolean => isReplyNote(note)
    && notes.find(({ text, afterMessageId }) => text === note.text && afterMessageId === note.afterMessageId) !== note;
  return notes.filter((note) => note.tone === 'error' && !known.has(note.id) && !isRepeated(note)).map(({ text }) => plainNote(text));
}

/** How far the open chat has been read out. */
export class ReadChat {
  private readonly known: Set<string>;
  /** The replies whose end is still to be said. */
  private readonly unfinished: Set<string>;
  private notes: readonly SessionNote[];

  /**
   * @param there what was there before, and is not said
   * @param before how far the chat had been read out when others of its messages came in the place of those it showed
   */
  constructor(there: ChatText, before?: ReadChat) {
    this.known = new Set(there.messages.map(({ id }) => id));
    this.unfinished = new Set(before?.unfinished);
    for (const { id, deliveryState } of there.messages) if (deliveryState === 'streaming') this.unfinished.add(id);
    this.notes = there.notes;
  }

  /** Whether none of these messages was here before, though the chat has older ones: as after a long time without a connection. */
  isFarBehind(messages: readonly MessageHere[], olderCount: number): boolean {
    return olderCount > 0 && this.known.size > 0 && !messages.some(({ id }) => this.known.has(id));
  }

  /** What is to be said now. */
  next({ messages, notes }: ChatText): readonly string[] {
    const { known, unfinished } = this;
    // Older messages come in front of the known ones, and their notes with them.
    const first = messages.findIndex(({ id }) => known.has(id));
    for (let i = 0; i < first; i += 1) known.add(messages[i]!.id);
    const lines = notes === this.notes || first > 0 ? [] : newErrors(notes, this.notes);
    this.notes = notes;

    for (const id of [...unfinished]) {
      const reply = messages.findLast((message) => message.id === id);
      if (reply) lines.push(this.lineOf(reply));
      else unfinished.delete(id);
    }
    const last = messages.findLastIndex(({ id }) => known.has(id));
    for (const message of messages.slice(Math.max(last, 0))) lines.push(this.lineOf(message));
    return lines.filter(Boolean);
  }

  private lineOf(message: MessageHere): string {
    const { known, unfinished } = this;
    const { id, deliveryState } = message;
    const isNew = !known.has(id);
    known.add(id);
    if (message.role !== 'assistant' || message.isFromElsewhere || holdsOnlyStarted(message)) return '';
    if (deliveryState === 'streaming') {
      if (unfinished.has(id)) return '';
      unfinished.add(id);
      return 'Reply started';
    }
    if (!isNew && !unfinished.has(id)) return '';
    if (message.isTextOnItsWay) {
      unfinished.add(id);
      return '';
    }
    unfinished.delete(id);
    return endOf(message);
  }
}
