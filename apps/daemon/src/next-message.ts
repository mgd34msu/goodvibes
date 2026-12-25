/**
 * What a program expects the user to say next. It is offered in the empty message box after a reply to
 * something the user typed, is not stored, and holds until the next message.
 */
import { isSwitchOn, SUGGEST_NEXT_MESSAGE, type NextMessageSuggestion } from '@goodvibes/contracts';
import { isCompactCommand } from '@goodvibes/driver-core';
import type { EventSink, TurnExecutionContext } from '@goodvibes/kernel';

export class NextMessages {
  /** Messages from a message box that have not started their turn yet. */
  private readonly typed = new Set<string>();
  /** The latest of each session. */
  private readonly suggested = new Map<string, NextMessageSuggestion>();

  constructor(private readonly sink: EventSink) {}

  /** Keeps a message that was sent or put in the queue as one the user typed. */
  typedBy<Sent extends { readonly messageId: string }>(sent: Sent): Sent {
    this.typed.add(sent.messageId);
    return sent;
  }

  /**
   * Whether the program should suggest something after this turn. `undefined` leaves a program that is
   * already running as it was started: replacing it for a turn nobody typed would only cost time.
   */
  wantedAfter(turn: TurnExecutionContext): boolean | undefined {
    const isTyped = this.typed.delete(turn.userMessageId);
    if (!this.isOn) return false;
    return isTyped && !turn.continuation && !isCompactCommand(turn.prompt) && !this.sink.isAgentSession(turn.session.id)
      ? true
      : undefined;
  }

  /** What to tell the message boxes; `undefined` when there is nothing to tell. */
  suggest(turn: TurnExecutionContext, suggested: string): NextMessageSuggestion | undefined {
    if (!this.isOn) return undefined;
    const text = suggested.trim();
    const isWorthOffering = /[\p{L}\p{N}]/u.test(text)
      // Taking it over puts only text into the box, not the files that came with the message it repeats.
      && !(turn.attachments?.length && turn.prompt.trim().toLowerCase() === text.toLowerCase());
    const before = this.suggested.get(turn.session.id);
    if (!isWorthOffering && before?.messageId !== turn.assistantMessageId) return undefined;
    const suggestion = { messageId: turn.assistantMessageId, text: isWorthOffering ? text : '' };
    this.suggested.set(turn.session.id, suggestion);
    return suggestion;
  }

  /** The suggestion for what the user says after the last message of a session. */
  after(sessionId: string, lastMessageId: string | undefined): NextMessageSuggestion | undefined {
    const suggestion = this.suggested.get(sessionId);
    if (suggestion === undefined || suggestion.messageId === lastMessageId) return suggestion;
    this.suggested.delete(sessionId);
    return undefined;
  }

  private get isOn(): boolean {
    return isSwitchOn(SUGGEST_NEXT_MESSAGE, this.sink.getSetting<unknown>(SUGGEST_NEXT_MESSAGE.key, undefined));
  }
}
